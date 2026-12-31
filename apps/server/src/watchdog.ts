// Guardião de execução (watchdog) do BFF — 2026-12-25, pedido do Alexandre:
//
//  0. ISOLAMENTO DO MOTOR V3 (2026-12-31): sessões automatizadas do Motor v3
//     (`dev-*`, `analysis-*`, `review-*`, `postdeploy-*`, `monitor-*`,
//     `baseline-fix*`, `motor-v3:*`) já possuem orquestração própria
//     (`ReadLoopGuard`, `WorkerLauncher`, `ConsoleAnalystRunner` e
//     reconciliadores). O watchdog do Console NÃO interfere nessas sessões
//     para evitar competição de orquestradores, `EmbeddedAttemptSessionTakeoverError`
//     e sessões fantasma.
//  1. CONTROLE DE LOOP (sessões interativas): o agente repete a mesma ação
//     (mesma ferramenta com mesmos argumentos) várias vezes dentro de um run →
//     emite evento `loop-detected` e ENFILEIRA o aviso "Você entrou em loop,
//     verifique" para envio via `chat.send` somente no encerramento do run
//     (nunca durante run ativo, para não disparar takeover no Gateway). Também
//     detecta o MESMO texto final repetido entre runs — nesse caso emite
//     `loop-detected` e suprime continuações automáticas da sessão.
//  2. CONTINUAÇÃO APÓS ERRO (sessões interativas): run terminal com state=error
//     → agenda e envia "Você parou por causa de erro, continue o que estava
//     fazendo." via `chat.send`. Proteções para o próprio guardião não virar um
//     loop:
//     - teto de RESUME_MAX envios por RESUME_WINDOW_MS por sessão;
//     - um final com sucesso zera o contador;
//     - context_length/recusação NUNCA recebem continuação (não adianta);
//     - rate_limit espera RESUME_DELAY_RATE_LIMIT_MS antes de tentar;
//     - erros tardios após `final` (com ou sem `runId`) e duplicatas são ignorados.
//
// O watchdog é puro (dependências injetadas) para testar sem Gateway: `now`
// e `timer` entram por parâmetro; ações (abort/send/evento) vêm em `deps`.

import type { ChatActivityEvent, ChatEvent, WatchdogConfig, WatchdogEvent } from "@alexandretorqueti/openclaw-console-contracts";

export const WATCHDOG_NUDGE_TEXT = "Você parou por causa de erro, continue o que estava fazendo."
// Mensagem enviada ao detectar loop de ferramenta (pedido do Alexandre 2026-12-29:
// avisar em vez de abortar a sessão).
export const WATCHDOG_LOOP_TEXT = "Você entrou em loop, verifique";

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
const RUN_ID_RING = 32;                  // histórico de runIds vistos por sessão
const CONTEXT_WINDOW_MS = 10 * 60_000;   // janela p/ aviso de contexto (1 por sessão)
const CONTEXT_RUN_FACTOR = 3;            // acumulado do run = 3× o limite de um resultado
const SESSION_TTL_MS = 2 * 60 * 60_000;  // expira estado de sessões ociosas após 2h
const SESSION_PRUNE_INTERVAL_MS = 10 * 60_000;
const SESSION_MAX_ENTRIES = 500;
const RUNLESS_POST_FINAL_NOISE_MS = 2 * 60_000; // erro sem runId após final sem novo run = ruído tardio
const RUNLESS_ERROR_DEDUP_MS = 15_000;          // janela de dedup para frames de erro sem runId
const SILENT_FINAL_RE = /^(NO_REPLY|HEARTBEAT_OK)$/i;

/**
 * Prefixos das chaves locais gerenciadas pelo Motor v3.
 * Chaves canônicas do Gateway chegam como `agent:<agentId>:<localKey>` — por
 * isso extraímos `<localKey>` antes de testar o prefixo, evitando falsos
 * positivos em agentIds com hífen (ex.: `agent:monitor-geral:main`).
 */
const MOTOR_MANAGED_LOCAL_KEY_RE =
  /^(?:dev-|analysis-|review-|postdeploy-|monitor-|baseline-fix|motor-v3:)/i;

export function isMotorManagedSession(sessionKey: string): boolean {
  const trimmed = sessionKey.trim();
  if (!trimmed) return false;
  const canonicalMatch = /^agent:[^:]+:(.+)$/i.exec(trimmed);
  const localKey = canonicalMatch ? canonicalMatch[1]! : trimmed;
  return MOTOR_MANAGED_LOCAL_KEY_RE.test(localKey);
}

export interface WatchdogDeps {
  abortRun: (input: { sessionKey: string; agentId?: string; runId?: string }) => Promise<void>;
  sendNudge: (input: { sessionKey: string; agentId?: string; message: string }) => Promise<void>;
  onEvent: (event: WatchdogEvent) => void;
  log: (level: "info" | "warn", message: string, meta?: Record<string, unknown>) => void;
  /** Injetável p/ teste: agendador da continuação (default setTimeout). */
  timer?: (fn: () => void, ms: number) => unknown;
  /** Injetável p/ teste: cancelador de timer (default clearTimeout). */
  clearTimer?: (handle: unknown) => void;
}

interface PendingTimer {
  handle: unknown;
  epoch: number;
}

interface PendingLoopNudge {
  runId: string;
  agentId?: string;
  epoch: number;
}

interface SessionState {
  /** runId → (assinatura ferramenta+args → repetições) */
  toolCounts: Map<string, Map<string, number>>;
  /** runId → (callId → assinatura) para o resultado do command_output achar a chamada */
  callSignatures: Map<string, Map<string, string>>;
  /** runId → (assinatura → hashes das últimas saídas) — evidência de progresso real */
  runOutputs: Map<string, Map<string, string[]>>;
  /** runs já sinalizados por loop (dispara uma vez por run) */
  loopFired: Set<string>;
  /** hash do último final + quando ocorreu + quantas vezes seguidas */
  lastFinal?: { hash: string; at: number; repeats: number };
  /** timestamp do último evento `final` observado na sessão (para filtrar erro tardio sem runId) */
  lastFinalAt?: number;
  /** true quando houve delta ou atividade de ferramenta após o último `final`/`aborted` */
  hasActiveRunSinceFinal: boolean;
  /** timestamp do último `error` sem runId processado (deduplicação) */
  lastRunlessErrorAt?: number;
  /** timestamps das continuações automáticas enviadas (janela deslizante) */
  resumeTimes: number[];
  /** runs que JÁ ganharam final — erro tardio do mesmo run é ruído, não pane */
  finalRunIds: Set<string>;
  /** runs que JÁ tiveram evento error processado/ignorado — evita duplicatas e bypass */
  handledErrorRunIds: Set<string>;
  /** runId → tamanho do maior resultado e acumulado do run (xerife de contexto) */
  contextRuns: Map<string, { max: number; total: number }>;
  /** timestamps dos avisos de contexto emitidos (janela deslizante) */
  contextTimes: number[];
  /** true enquanto a sessão mostra loop de finals iguais → suprime resume */
  suppressed: boolean;
  /** contador monotônico incrementado ao cancelar/iniciar novo turno (invalida timers/nudges obsoletos) */
  epoch: number;
  /** timer pendente de retomada após erro (cancelável) */
  pendingResume?: PendingTimer;
  /** aviso de loop adiado para o encerramento do run (evita chat.send durante run ativo) */
  pendingLoopNudge?: PendingLoopNudge;
  /** última atividade observada na sessão (para limpeza de memória) */
  lastSeenAt: number;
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
  private lastPruneAt = 0;

  constructor(private readonly deps: WatchdogDeps) {}

  configure(config: Partial<WatchdogConfig>): void {
    this.config = { ...this.config, ...config };
    if (!this.config.errorResumeEnabled) {
      for (const sessionKey of this.sessions.keys()) {
        this.cancelPending(sessionKey);
      }
    }
    if (!this.config.loopControlEnabled) {
      for (const entry of this.sessions.values()) {
        entry.pendingLoopNudge = undefined;
      }
    }
  }

  recent(): WatchdogEvent[] {
    return [...this.recentEvents];
  }

  /** Quantidade de sessões rastreadas em memória (útil para diagnósticos/testes). */
  sessionCount(): number {
    return this.sessions.size;
  }

  /** Cancela qualquer retomada ou aviso de loop agendado para esta sessão (ex.: usuário enviou mensagem ou clicou Parar). */
  cancelPending(sessionKey: string): void {
    const state = this.sessions.get(sessionKey);
    if (!state) return;
    state.epoch += 1;
    state.pendingLoopNudge = undefined;
    if (state.pendingResume) {
      this.clearHandle(state.pendingResume.handle);
      state.pendingResume = undefined;
    }
  }

  private clearHandle(handle: unknown): void {
    if (handle === undefined || handle === null) return;
    if (this.deps.clearTimer) {
      this.deps.clearTimer(handle);
      return;
    }
    if (!this.deps.timer) {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    }
  }

  private state(sessionKey: string, now: number): SessionState {
    let state = this.sessions.get(sessionKey);
    if (!state) {
      state = {
        toolCounts: new Map(),
        callSignatures: new Map(),
        runOutputs: new Map(),
        loopFired: new Set(),
        resumeTimes: [],
        finalRunIds: new Set(),
        handledErrorRunIds: new Set(),
        contextRuns: new Map(),
        contextTimes: [],
        hasActiveRunSinceFinal: false,
        suppressed: false,
        epoch: 0,
        lastSeenAt: now,
      };
      this.sessions.set(sessionKey, state);
    } else {
      state.lastSeenAt = now;
    }
    if (this.sessions.size > SESSION_MAX_ENTRIES || (this.sessions.size > 1 && now - this.lastPruneAt >= SESSION_PRUNE_INTERVAL_MS)) {
      this.pruneSessions(now, sessionKey);
    }
    return state;
  }

  private pruneSessions(now: number, keepSessionKey?: string): void {
    this.lastPruneAt = now;
    for (const [key, entry] of this.sessions) {
      if (key === keepSessionKey || entry.pendingResume || entry.pendingLoopNudge) continue;
      if (now - entry.lastSeenAt > SESSION_TTL_MS) {
        this.sessions.delete(key);
      }
    }
    if (this.sessions.size <= SESSION_MAX_ENTRIES) return;
    const candidates = [...this.sessions.entries()]
      .filter(([key, entry]) => key !== keepSessionKey && !entry.pendingResume && !entry.pendingLoopNudge)
      .sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
    let excess = this.sessions.size - SESSION_MAX_ENTRIES;
    for (const [key] of candidates) {
      if (excess <= 0) break;
      this.sessions.delete(key);
      excess -= 1;
    }
  }

  private clearRunState(state: SessionState, runId?: string): void {
    if (!runId) return;
    state.toolCounts.delete(runId);
    state.loopFired.delete(runId);
    state.runOutputs.delete(runId);
    state.callSignatures.delete(runId);
    state.contextRuns.delete(runId);
  }

  private rememberRunId(set: Set<string>, runId: string): void {
    set.add(runId);
    if (set.size > RUN_ID_RING) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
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
    if (!event.sessionKey || isMotorManagedSession(event.sessionKey)) return;
    const message = event.message;
    const state = this.state(event.sessionKey, now);
    // Se uma ferramenta começou a rodar, já existe run ativo — cancela retomada pendente.
    if (message.role === "tool" && message.status === "requested") {
      state.hasActiveRunSinceFinal = true;
      if (state.pendingResume) this.cancelPending(event.sessionKey);
    }
    // Xerife de contexto: mede os RESULTADOS de ferramenta (completed/error) do run.
    if (this.config.contextGuardEnabled && message.role === "tool" && (message.status === "completed" || message.status === "error")) {
      const chars = event.resultChars ?? (message.content ?? "").length;
      const stats = state.contextRuns.get(event.runId) ?? { max: 0, total: 0 };
      stats.total += chars;
      stats.max = Math.max(stats.max, chars);
      state.contextRuns.set(event.runId, stats);
    }
    if (!this.config.loopControlEnabled) return;
    if (message.role !== "tool") return;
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
    state.loopFired.add(event.runId); // aviso único por run
    state.toolCounts.delete(event.runId);
    state.runOutputs.delete(event.runId);
    state.callSignatures.delete(event.runId);
    // NÃO enviar chat.send enquanto o run está ativo — isso dispara
    // EmbeddedAttemptSessionTakeoverError no Gateway. Enfileira o aviso para o
    // encerramento do run (final/error), mantendo o evento visual imediato.
    state.pendingLoopNudge = {
      runId: event.runId,
      ...(event.agentId ? { agentId: event.agentId } : {}),
      epoch: state.epoch,
    };
    const reason = `🔁 Loop detectado (${toolName} chamado ${count}× com os mesmos argumentos): aviso ao agente agendado para o fim do run — sessão não interrompida.`;
    this.emit({
      sessionKey: event.sessionKey,
      ...(event.agentId ? { agentId: event.agentId } : {}),
      runId: event.runId,
      action: "loop-detected",
      reason,
      at: now,
    });
  }

  /** Eventos de chat (delta/final/aborted/error): loops de texto e resume por erro. */
  noteChat(event: ChatEvent, now = Date.now()): void {
    const sessionKey = event.sessionKey;
    if (!sessionKey || isMotorManagedSession(sessionKey)) return;
    if (event.state === "delta") {
      // Caminho rápido O(1): marca run ativo e cancela timer pendente se houver.
      const existing = this.sessions.get(sessionKey);
      if (existing) {
        existing.lastSeenAt = now;
        existing.hasActiveRunSinceFinal = true;
        if (existing.pendingLoopNudge && event.runId && existing.pendingLoopNudge.runId !== event.runId) {
          existing.pendingLoopNudge = undefined;
        }
        if (existing.pendingResume) this.cancelPending(sessionKey);
      }
      return;
    }

    const state = this.state(sessionKey, now);

    if (event.state === "aborted") {
      state.hasActiveRunSinceFinal = false;
      this.cancelPending(sessionKey);
      this.clearRunState(state, event.runId);
      return;
    }

    if (event.state === "final") {
      const pendingLoop = state.pendingLoopNudge;
      const shouldSendLoopNudge = Boolean(
        pendingLoop
        && this.config.loopControlEnabled
        && pendingLoop.epoch === state.epoch
        && (!event.runId || pendingLoop.runId === event.runId),
      );
      state.hasActiveRunSinceFinal = false;
      state.lastFinalAt = now;
      this.cancelPending(sessionKey);
      const contextStats = event.runId ? state.contextRuns.get(event.runId) : undefined;
      this.clearRunState(state, event.runId);
      if (event.runId) {
        // lembra o run concluído: o gateway às vezes retransmite um "error" tardio
        // (limpeza/conexão) DEPOIS do final — isso não é pane.
        this.rememberRunId(state.finalRunIds, event.runId);
      }
      // Emite alerta de contexto para visibilidade, sem reativar a sessão já encerrada.
      this.recordContextWarning(sessionKey, event.agentId, event.runId, contextStats, now, false);
      const text = assistantText(event);
      const meaningful = text.length > 0 && !SILENT_FINAL_RE.test(text);
      if (text) {
        const hash = hashText(normalizeSignature(text));
        const previous = state.lastFinal;
        const repeats = previous && previous.hash === hash && now - previous.at <= FINAL_LOOP_WINDOW_MS ? previous.repeats + 1 : 1;
        state.lastFinal = { hash, at: now, repeats };
        if (state.suppressed) {
          // texto diferente = agente saiu do loop → liberar novamente
          if (repeats === 1) state.suppressed = false;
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
      // Só zera a cota de retomadas quando o turno concluiu com conteúdo real.
      if (meaningful && !state.suppressed) {
        state.resumeTimes = [];
      }
      // Run encerrado: agora é seguro enviar o aviso de loop sem colidir com o lock do run.
      if (shouldSendLoopNudge && !state.suppressed) {
        const agentId = pendingLoop?.agentId ?? event.agentId;
        void this.deps.sendNudge({ sessionKey, ...(agentId ? { agentId } : {}), message: WATCHDOG_LOOP_TEXT })
          .catch((error: unknown) => this.deps.log("warn", "watchdog loop nudge failed", { err: String(error), sessionKey, runId: pendingLoop?.runId ?? event.runId }));
      }
      return;
    }

    // state === "error"
    const pendingLoop = state.pendingLoopNudge;
    const hasDeferredLoopNudge = Boolean(
      pendingLoop
      && this.config.loopControlEnabled
      && pendingLoop.epoch === state.epoch
      && (!event.runId || pendingLoop.runId === event.runId),
    );
    state.pendingLoopNudge = undefined;
    const contextStats = event.runId ? state.contextRuns.get(event.runId) : undefined;
    this.clearRunState(state, event.runId);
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
    // Frame `error` SEM runId: sem guarda específica ele furava finalRunIds e
    // handledErrorRunIds, disparando nudge mesmo após resposta final entregue.
    const normalizedRunId = event.runId?.trim();
    if (!normalizedRunId) {
      if (
        !state.hasActiveRunSinceFinal
        && state.lastFinalAt !== undefined
        && now - state.lastFinalAt <= RUNLESS_POST_FINAL_NOISE_MS
      ) {
        this.emit({
          sessionKey,
          ...(event.agentId ? { agentId: event.agentId } : {}),
          action: "error-resume-skipped",
          reason: "ℹ️ Erro sem runId chegou após o final da sessão sem novo run (ruído tardio) — ignoro.",
          at: now,
        });
        return;
      }
      if (state.lastRunlessErrorAt !== undefined && now - state.lastRunlessErrorAt <= RUNLESS_ERROR_DEDUP_MS) {
        return;
      }
      state.lastRunlessErrorAt = now;
    } else {
      // Deduplica eventos `error` repetidos para o mesmo runId (evita nudge duplo
      // e impede que um segundo `error` sem errorKind burle o filtro de context_length).
      if (state.handledErrorRunIds.has(normalizedRunId)) return;
      this.rememberRunId(state.handledErrorRunIds, normalizedRunId);
    }
    state.hasActiveRunSinceFinal = false;
    // Erros de desconexão/abort também não são pane real (ex.: aba fechada no meio).
    if (/\babort(ed)?\b/i.test(event.errorMessage ?? "")) {
      this.cancelPending(sessionKey);
      return;
    }

    const kind = event.errorKind;
    const willSkipForKind = kind === "context_length" || kind === "refusal";
    if (!this.config.errorResumeEnabled || willSkipForKind || state.suppressed) {
      this.recordContextWarning(sessionKey, event.agentId, event.runId, contextStats, now, false);
      if (this.config.errorResumeEnabled && kind === "context_length") {
        this.emit({
          sessionKey,
          ...(event.agentId ? { agentId: event.agentId } : {}),
          ...(event.runId ? { runId: event.runId } : {}),
          action: "error-resume-skipped",
          reason: "⚠️ Erro por contexto cheio — continuação automática não resolveria (novo chat ou modelo maior).",
          at: now,
        });
      }
      return;
    }

    const attempts = state.resumeTimes.filter((at) => now - at <= RESUME_WINDOW_MS);
    state.resumeTimes = attempts;
    if (attempts.length >= RESUME_MAX) {
      this.recordContextWarning(sessionKey, event.agentId, event.runId, contextStats, now, false);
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

    // Se o run que falhou também despejou resultados imensos (ou tinha aviso de
    // loop adiado), incorpora tudo no MESMO nudge de retomada (evita chat.send concorrentes).
    const includeContextAdvice = this.recordContextWarning(sessionKey, event.agentId, event.runId, contextStats, now, true);
    const parts = [WATCHDOG_NUDGE_TEXT];
    if (hasDeferredLoopNudge) parts.push(WATCHDOG_LOOP_TEXT);
    if (includeContextAdvice) parts.push(WATCHDOG_CONTEXT_TEXT);
    const message = parts.join("\n\n");

    const delayMs = kind === "rate_limit" ? RESUME_DELAY_RATE_LIMIT_MS : RESUME_DELAY_MS;
    const schedule = this.deps.timer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.cancelPending(sessionKey);
    const scheduledEpoch = state.epoch;
    state.resumeTimes.push(now); // conta já no agendamento
    const handle = schedule(() => {
      if (state.pendingResume?.epoch === scheduledEpoch) {
        state.pendingResume = undefined;
      }
      if (state.epoch !== scheduledEpoch) return;
      if (!this.config.errorResumeEnabled || state.suppressed) return;
      void this.deps.sendNudge({ sessionKey, ...(event.agentId ? { agentId: event.agentId } : {}), message })
        .then(() => this.deps.log("info", "watchdog sent error-resume nudge", { sessionKey }))
        .catch((error: unknown) => this.deps.log("warn", "watchdog nudge failed", { err: String(error), sessionKey }));
    }, delayMs);
    state.pendingResume = { handle, epoch: scheduledEpoch };
    this.emit({
      sessionKey,
      ...(event.agentId ? { agentId: event.agentId } : {}),
      ...(event.runId ? { runId: event.runId } : {}),
      action: "error-resume",
      reason: `♻️ Agente parou por erro (${kind ?? "desconhecido"}); vou continuar cutucando em ${Math.round(delayMs / 1000)}s: "${WATCHDOG_NUDGE_TEXT}"`,
      at: now,
    });
  }

  /** Run terminou com resultados imensos? Emite aviso (1×/10min) e informa se deve compor o nudge. */
  private recordContextWarning(
    sessionKey: string,
    agentId: string | undefined,
    runId: string | undefined,
    stats: { max: number; total: number } | undefined,
    now: number,
    mergedIntoResume: boolean,
  ): boolean {
    if (!this.config.contextGuardEnabled || !stats) return false;
    const threshold = this.config.contextMaxResultChars;
    if (stats.max < threshold && stats.total < threshold * CONTEXT_RUN_FACTOR) return false;
    const state = this.state(sessionKey, now);
    state.contextTimes = state.contextTimes.filter((at) => now - at <= CONTEXT_WINDOW_MS);
    if (state.contextTimes.length >= 1) return false; // um aviso por janela
    state.contextTimes.push(now);
    this.emit({
      sessionKey,
      ...(agentId ? { agentId } : {}),
      ...(runId ? { runId } : {}),
      action: "context-warning",
      reason: mergedIntoResume
        ? `📏 Run com resultados imensos no contexto (maior ~${formatChars(stats.max)} chars, total ~${formatChars(stats.total)}). Disciplina de contexto incluída na retomada.`
        : `📏 Run com resultados imensos no contexto (maior ~${formatChars(stats.max)} chars, total ~${formatChars(stats.total)}).`,
      at: now,
    });
    return true;
  }
}
