// Guardião de execução (watchdog) do BFF — 2026-12-25, pedido do Alexandre:
//
//  1. CONTROLE DE LOOP: o agente repete a mesma ação (mesma ferramenta com
//     mesmos argumentos) várias vezes dentro de um run → interrompe (chat.abort)
//     e emite evento. Também detecta o MESMO texto final repetido entre runs
//     (sinal de "continua e repete") — nesse caso nada a abortar: emite
//     loop-detected e suprime continuações automáticas da sessão.
//  2. CONTINUAÇÃO APÓS ERRO: run terminal com state=error → agenda e envia
//     "Você parou por causa de erro, continue o que estava fazendo." via
//     chat.send. Proteções para o próprio guardião não virar um loop:
//     - teto de RESUME_MAX envios por RESUME_WINDOW_MS por sessão;
//     - um final com sucesso zera o contador;
//     - context_length/recusação NUNCA recebem continuação (não adianta);
//     - rate_limit espera RESUME_DELAY_RATE_LIMIT_MS antes de tentar.
//
// O watchdog é puro (dependências injetadas) para testar sem Gateway: `now`
// e `timer` entram por parâmetro; ações (abort/send/evento) vêm em `deps`.

import type { ChatActivityEvent, ChatEvent, WatchdogConfig, WatchdogEvent } from "@alexandretorqueti/openclaw-console-contracts";

export const WATCHDOG_NUDGE_TEXT = "Você parou por causa de erro, continue o que estava fazendo.";

// Mensagem de disciplina de contexto (pedido do Alexandre 2026-12-25: "muita vez
// o modelo carrega resultados imensos de teste no contexto e arquivos
// inteiros desnecessariamente").
export const WATCHDOG_CONTEXT_TEXT = "Atenção: seu último run despejou resultados imensos no contexto. Daqui pra frente: (1) nunca leia arquivos inteiros \"para conhecer\" — localize com rg/grep e leia janelas de ~40–80 linhas; (2) rode testes/builds filtrados (ex.: `... 2>&1 | tail -n 60`, `grep -E 'FAIL|Error' -m 20`); (3) se um comando for retornar muito, corte com head/tail/wc antes; (4) resuma em poucas linhas o resultado grande que já chegou e NÃO repita a coleta. Continue o que estava fazendo seguindo essas regras.";

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  loopControlEnabled: true,
  loopRepeats: 3,
  errorResumeEnabled: true,
  contextGuardEnabled: true,
  contextMaxResultChars: 20_000,
};

const RESUME_WINDOW_MS = 10 * 60_000;   // janela deslizante de tentativas por sessão
const RESUME_MAX = 2;                    // máx. de continuações automáticas na janela
const RESUME_DELAY_MS = 5_000;           // espera padrão antes de mandar "continue"
const RESUME_DELAY_RATE_LIMIT_MS = 60_000; // rate limit precisa de respiro maior
const FINAL_LOOP_WINDOW_MS = 15 * 60_000; // janela p/ detectar finals idênticos repetidos
const SIGNATURE_LIMIT = 400;             // chars da assinatura ferramenta+args
const RECENT_RING = 30;                  // eventos recentes expostos na UI
const CONTEXT_WINDOW_MS = 10 * 60_000;   // janela p/ aviso de contexto (1 por sessão)
const CONTEXT_ADVISORY_DELAY_MS = 3_000; // respiro antes de cutucar
const CONTEXT_RUN_FACTOR = 3;            // acumulado do run = 3× o limite de um resultado

export interface WatchdogDeps {
  abortRun: (input: { sessionKey: string; agentId?: string; runId?: string }) => Promise<void>;
  sendNudge: (input: { sessionKey: string; agentId?: string; message: string }) => Promise<void>;
  onEvent: (event: WatchdogEvent) => void;
  log: (level: "info" | "warn", message: string, meta?: Record<string, unknown>) => void;
  /** Injetável p/ teste: agendador da continuação (default setTimeout). */
  timer?: (fn: () => void, ms: number) => unknown;
}

interface SessionState {
  /** runId → (assinatura ferramenta+args → repetições) */
  toolCounts: Map<string, Map<string, number>>;
  /** runId → (callId → assinatura) para o resultado do command_output achar a chamada */
  callSignatures: Map<string, Map<string, string>>;
  /** runId → (assinatura → hashes das últimas saídas) — evidência de progresso real */
  runOutputs: Map<string, Map<string, string[]>>;
  /** runs já abortados por loop (dispara uma vez por run) */
  loopFired: Set<string>;
  /** hash do último final + quando ocorreu + quantas vezes seguidas */
  lastFinal?: { hash: string; at: number; repeats: number };
  /** final repetido já sinalizado (não repete o aviso a cada nova repetição) */
  finalLoopFired?: number;
  /** timestamps das continuações automáticas enviadas (janela deslizante) */
  resumeTimes: number[];
  /** runs que JÁ ganharam final — erro tardio do mesmo run é ruído, não pane */
  finalRunIds: Set<string>;
  /** runId → tamanho do maior resultado e acumulado do run (xerife de contexto) */
  contextRuns: Map<string, { max: number; total: number }>;
  /** timestamps dos avisos de contexto enviados (janela deslizante) */
  contextTimes: number[];
  /** true enquanto a sessão mostra loop de finals iguais → suprime resume */
  suppressed: boolean;
}

function formatChars(value: number): string {
  return value >= 1_000 ? `${Math.round(value / 1_000)} mil` : String(value);
}

function normalizeSignature(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ").slice(0, SIGNATURE_LIMIT);
}

function hashText(value: string): string {
  // FNV-1a simples — suficiente para comparar finals repetidos (não é segurança).
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return String(hash >>> 0);
}

function assistantText(event: ChatEvent): string {
  const message = (event as { message?: { role?: string; content?: string } }).message;
  if (!message || message.role !== "assistant") return "";
  return (message.content ?? "").trim();
}

export class RunWatchdog {
  config: WatchdogConfig = { ...DEFAULT_WATCHDOG_CONFIG };
  private sessions = new Map<string, SessionState>();
  private recentEvents: WatchdogEvent[] = [];

  constructor(private readonly deps: WatchdogDeps) {}

  configure(config: Partial<WatchdogConfig>): void {
    this.config = { ...this.config, ...config };
  }

  recent(): WatchdogEvent[] {
    return [...this.recentEvents];
  }

  private state(sessionKey: string): SessionState {
    let state = this.sessions.get(sessionKey);
    if (!state) {
      state = { toolCounts: new Map(), callSignatures: new Map(), runOutputs: new Map(), loopFired: new Set(), resumeTimes: [], finalRunIds: new Set(), contextRuns: new Map(), contextTimes: [], suppressed: false };
      this.sessions.set(sessionKey, state);
    }
    return state;
  }

  private emit(event: WatchdogEvent): void {
    this.recentEvents.unshift(event);
    if (this.recentEvents.length > RECENT_RING) this.recentEvents.length = RECENT_RING;
    try {
      this.deps.onEvent(event);
    } catch (error) {
      this.deps.log("warn", "watchdog event delivery failed", { err: String(error) });
    }
  }

  /** Ferramentas chamadas (eventos de atividade): loops e resultados imensos. */
  noteActivity(event: ChatActivityEvent, now = Date.now()): void {
    const message = event.message;
    // Xerife de contexto: mede os RESULTADOS de ferramenta (completed/error) do run.
    if (this.config.contextGuardEnabled && message.role === "tool" && (message.status === "completed" || message.status === "error")) {
      const chars = event.resultChars ?? (message.content ?? "").length;
      const stats = this.state(event.sessionKey).contextRuns.get(event.runId) ?? { max: 0, total: 0 };
      stats.total += chars;
      stats.max = Math.max(stats.max, chars);
      this.state(event.sessionKey).contextRuns.set(event.runId, stats);
    }
    if (!this.config.loopControlEnabled) return;
    if (message.role !== "tool") return;
    const state = this.state(event.sessionKey);
    // ── Saída como evidência: registramos o hash do resultado de cada chamada-shell
    // concluída (só command_output traz resultChars). Repetição de SAÍDA é o que
    // distingue loop de trabalho real — o `meta` do Gateway (~64 chars) colide em
    // caminhos longos com prefixo igual e abortou a sessão 'motor' 3× (26/12 15:40).
    if (message.status === "completed" || message.status === "error") {
      if (event.resultChars === undefined || !message.id) return;
      const signature = state.callSignatures.get(event.runId)?.get(message.id);
      if (!signature) return;
      const outputs = state.runOutputs.get(event.runId) ?? new Map<string, string[]>();
      const hashes = outputs.get(signature) ?? [];
      hashes.push(hashText(message.content ?? ""));
      if (hashes.length > 4) hashes.shift();
      outputs.set(signature, hashes);
      state.runOutputs.set(event.runId, outputs);
      return;
    }
    if (message.status !== "requested") return;
    const toolName = (message.toolName ?? "").trim();
    if (!toolName) return;
    // args = conteúdo após a primeira linha (o normalizador monta "nome\nargs").
    const args = (message.content ?? "").slice(toolName.length).trim();
    if (!args) return; // sem argumentos não há sinal confiável de repetição
    // `process` é o tool de ESPERA/sondagem de background (poll/log/list) — repetir é
    // o padrão NORMAL de monitorar. Dois falsos positivos hoje abortaram sessões vivas:
    // técnico-universal (10:51, polls idênticos) e 'motor' (18:35, polls com timeouts
    // DIFERENTES que colidem no `meta` humanizado de ~64 chars do Gateway). O detector
    // interno do Gateway e o detector de finals idênticos seguem cobrindo loops reais.
    if (toolName.toLowerCase() === "process") return;
    const signature = `${toolName.toLowerCase()}|${normalizeSignature(args)}`;
    if (message.id) {
      const calls = state.callSignatures.get(event.runId) ?? new Map<string, string>();
      calls.set(message.id, signature);
      const firstKey = calls.keys().next().value;
      if (calls.size > 300 && firstKey !== undefined) calls.delete(firstKey);
      state.callSignatures.set(event.runId, calls);
    }
    const bySignature = state.toolCounts.get(event.runId) ?? new Map<string, number>();
    const count = (bySignature.get(signature) ?? 0) + 1;
    bySignature.set(signature, count);
    state.toolCounts.set(event.runId, bySignature);
    if (count < this.config.loopRepeats) return;
    if (state.loopFired.has(event.runId)) return; // já abortou este run
    // Evidência de progresso: as últimas SAÍDAS desta assinatura foram DIFERENTES?
    // Então o agente está trabalhando (ex.: greps na mesma pasta, arquivos que
    // mudaram) apesar das assinaturas colidentes — não aborta.
    const outputs = state.runOutputs.get(event.runId)?.get(signature);
    if (outputs && outputs.length >= 2 && outputs[outputs.length - 1] !== outputs[outputs.length - 2]) return;
    // Ferramentas SEM saída no stream ao vivo (edit/write/browser): não há
    // evidência de progresso disponível, e a colisão de `meta` é a NORMA (mesmo
    // arquivo → mesmo prefixo de ~64 chars). Abar maior antes de cortar (26/12,
    // 'motor' abortada por 3 edits colidentes às 17:12).
    if ((!outputs || outputs.length < 2) && count < this.config.loopRepeats * 2) return;
    state.loopFired.add(event.runId);
    state.toolCounts.delete(event.runId);
    state.runOutputs.delete(event.runId);
    state.callSignatures.delete(event.runId);
    const reason = `🛑 Loop interrompido: ${toolName} chamado ${count}× com os mesmos argumentos.`;
    this.emit({
      sessionKey: event.sessionKey,
      ...(event.agentId ? { agentId: event.agentId } : {}),
      runId: event.runId,
      action: "loop-abort",
      reason,
      at: now,
    });
    void this.deps.abortRun({ sessionKey: event.sessionKey, ...(event.agentId ? { agentId: event.agentId } : {}), runId: event.runId })
      .catch((error: unknown) => this.deps.log("warn", "watchdog abort failed", { err: String(error), sessionKey: event.sessionKey, runId: event.runId }));
  }

  /** Eventos de chat (delta/final/aborted/error): loops de texto e resume por erro. */
  noteChat(event: ChatEvent, now = Date.now()): void {
    const sessionKey = event.sessionKey;
    if (!sessionKey) return;
    const state = this.state(sessionKey);
    if (event.state === "delta") return;

    if (event.state === "aborted") {
      if (event.runId) {
        state.toolCounts.delete(event.runId);
        state.loopFired.delete(event.runId);
        state.runOutputs.delete(event.runId);
        state.callSignatures.delete(event.runId);
      }
      return;
    }

    if (event.state === "final") {
      if (event.runId) {
        state.toolCounts.delete(event.runId);
        state.loopFired.delete(event.runId);
        state.runOutputs.delete(event.runId);
        state.callSignatures.delete(event.runId);
        // lembra o run concluído: o gateway às vezes retransmite um "error" tardio
        // (limpeza/conexão) DEPOIS do final — isso não é pane.
        state.finalRunIds.add(event.runId);
        if (state.finalRunIds.size > 32) {
          const oldest = state.finalRunIds.values().next().value;
          if (oldest) state.finalRunIds.delete(oldest);
        }
      }
      this.maybeContextAdvisory(sessionKey, event.agentId, event.runId, now);
      const text = assistantText(event);
      if (text) {
        const hash = hashText(normalizeSignature(text));
        const previous = state.lastFinal;
        const repeats = previous && previous.hash === hash && now - previous.at <= FINAL_LOOP_WINDOW_MS ? previous.repeats + 1 : 1;
        state.lastFinal = { hash, at: now, repeats };
        if (state.suppressed) {
          // texto diferente = agente saiu do loop → liberar novamente
          if (repeats === 1) { state.suppressed = false; state.finalLoopFired = undefined; }
        } else if (repeats >= this.config.loopRepeats) {
          state.suppressed = true; // mesma resposta repetida = agente preso; não cutucar
          this.emit({
            sessionKey,
            ...(event.agentId ? { agentId: event.agentId } : {}),
            ...(event.runId ? { runId: event.runId } : {}),
            action: "loop-detected",
            reason: `🔁 Resposta idêntica repetida ${repeats}× — possível loop; continuações automáticas suspensas nesta sessão.`,
            at: now,
          });
        }
      }
      // concluiu com sucesso: libera o resume novamente
      state.resumeTimes = [];
      return;
    }

    // state === "error"
    if (event.runId) {
      state.toolCounts.delete(event.runId);
      state.loopFired.delete(event.runId);
    }
    // Erro que chega DEPOIS do final do mesmo run = ruído de encerramento do
    // gateway (ex.: falha tardia de limpeza/stream). O agente TERMINOU — não cutucar.
    if (event.runId && state.finalRunIds.has(event.runId)) {
      this.emit({
        sessionKey,
        ...(event.agentId ? { agentId: event.agentId } : {}),
        ...(event.runId ? { runId: event.runId } : {}),
        action: "error-resume-skipped",
        reason: "ℹ️ Erro chegou depois do final do mesmo run (ruído de encerramento) — o agente não parou, ignoro.",
        at: now,
      });
      return;
    }
    // Erros de desconexão/abort também não são pane real (ex.: aba fechada no meio).
    if (/\babort(ed)?\b/i.test(event.errorMessage ?? "")) return;
    this.maybeContextAdvisory(sessionKey, event.agentId, event.runId, now);
    if (!this.config.errorResumeEnabled) return;
    const kind = event.errorKind;
    if (kind === "context_length") {
      this.emit({
        sessionKey,
        ...(event.agentId ? { agentId: event.agentId } : {}),
        ...(event.runId ? { runId: event.runId } : {}),
        action: "error-resume-skipped",
        reason: "⚠️ Erro por contexto cheio — continuação automática não resolveria (novo chat ou modelo maior).",
        at: now,
      });
      return;
    }
    if (kind === "refusal") return; // recusa não é pane: não cutucar
    if (state.suppressed) return;   // sessão em loop de finals iguais: não cutucar
    const attempts = state.resumeTimes.filter((at) => now - at <= RESUME_WINDOW_MS);
    state.resumeTimes = attempts;
    if (attempts.length >= RESUME_MAX) {
      this.emit({
        sessionKey,
        ...(event.agentId ? { agentId: event.agentId } : {}),
        ...(event.runId ? { runId: event.runId } : {}),
        action: "error-resume-skipped",
        reason: `⚠️ Erro novamente após ${attempts.length} continuações automáticas — parei de cutucar (limite da janela de 10 min).`,
        at: now,
      });
      return;
    }
    const delayMs = kind === "rate_limit" ? RESUME_DELAY_RATE_LIMIT_MS : RESUME_DELAY_MS;
    const schedule = this.deps.timer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    state.resumeTimes.push(now); // conta já no agendamento (dois erros seguidos não disparam 2 nudges)
    schedule(() => {
      void this.deps.sendNudge({ sessionKey, ...(event.agentId ? { agentId: event.agentId } : {}), message: WATCHDOG_NUDGE_TEXT })
        .then(() => this.deps.log("info", "watchdog sent error-resume nudge", { sessionKey }))
        .catch((error: unknown) => this.deps.log("warn", "watchdog nudge failed", { err: String(error), sessionKey }));
    }, delayMs);
    this.emit({
      sessionKey,
      ...(event.agentId ? { agentId: event.agentId } : {}),
      ...(event.runId ? { runId: event.runId } : {}),
      action: "error-resume",
      reason: `♻️ Agente parou por erro (${kind ?? "desconhecido"}); vou continuar cutucando em ${Math.round(delayMs / 1000)}s: "${WATCHDOG_NUDGE_TEXT}"`,
      at: now,
    });
  }

  /** Run terminou com resultados imensos? Manda disciplina de contexto (1×/10min). */
  private maybeContextAdvisory(sessionKey: string, agentId: string | undefined, runId: string | undefined, now: number): void {
    const state = this.state(sessionKey);
    const stats = runId ? state.contextRuns.get(runId) : undefined;
    if (runId) state.contextRuns.delete(runId);
    if (!this.config.contextGuardEnabled || !stats) return;
    const threshold = this.config.contextMaxResultChars;
    if (stats.max < threshold && stats.total < threshold * CONTEXT_RUN_FACTOR) return;
    state.contextTimes = state.contextTimes.filter((at) => now - at <= CONTEXT_WINDOW_MS);
    if (state.contextTimes.length >= 1) return; // um aviso por janela
    state.contextTimes.push(now);
    const schedule = this.deps.timer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    schedule(() => {
      void this.deps.sendNudge({ sessionKey, ...(agentId ? { agentId } : {}), message: WATCHDOG_CONTEXT_TEXT })
        .then(() => this.deps.log("info", "watchdog sent context-discipline advisory", { sessionKey }))
        .catch((error: unknown) => this.deps.log("warn", "watchdog context advisory failed", { err: String(error), sessionKey }));
    }, CONTEXT_ADVISORY_DELAY_MS);
    this.emit({
      sessionKey,
      ...(agentId ? { agentId } : {}),
      ...(runId ? { runId } : {}),
      action: "context-warning",
      reason: `📏 Run com resultados imensos no contexto (maior ~${formatChars(stats.max)} chars, total ~${formatChars(stats.total)}). Enviei disciplina de contexto ao agente.`,
      at: now,
    });
  }
}
