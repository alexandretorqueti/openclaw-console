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

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  loopControlEnabled: true,
  loopRepeats: 3,
  errorResumeEnabled: true,
};

const RESUME_WINDOW_MS = 10 * 60_000;   // janela deslizante de tentativas por sessão
const RESUME_MAX = 2;                    // máx. de continuações automáticas na janela
const RESUME_DELAY_MS = 5_000;           // espera padrão antes de mandar "continue"
const RESUME_DELAY_RATE_LIMIT_MS = 60_000; // rate limit precisa de respiro maior
const FINAL_LOOP_WINDOW_MS = 15 * 60_000; // janela p/ detectar finals idênticos repetidos
const SIGNATURE_LIMIT = 400;             // chars da assinatura ferramenta+args
const RECENT_RING = 30;                  // eventos recentes expostos na UI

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
  /** runs já abortados por loop (dispara uma vez por run) */
  loopFired: Set<string>;
  /** hash do último final + quando ocorreu + quantas vezes seguidas */
  lastFinal?: { hash: string; at: number; repeats: number };
  /** final repetido já sinalizado (não repete o aviso a cada nova repetição) */
  finalLoopFired?: number;
  /** timestamps das continuações automáticas enviadas (janela deslizante) */
  resumeTimes: number[];
  /** true enquanto a sessão mostra loop de finals iguais → suprime resume */
  suppressed: boolean;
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
      state = { toolCounts: new Map(), loopFired: new Set(), resumeTimes: [], suppressed: false };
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

  /** Ferramentas chamadas (eventos de atividade): detecta repetição exata no run. */
  noteActivity(event: ChatActivityEvent, now = Date.now()): void {
    if (!this.config.loopControlEnabled) return;
    const message = event.message;
    if (message.role !== "tool" || message.status !== "requested") return;
    const toolName = (message.toolName ?? "").trim();
    if (!toolName) return;
    // args = conteúdo após a primeira linha (o normalizador monta "nome\nargs").
    const args = (message.content ?? "").slice(toolName.length).trim();
    if (!args) return; // sem argumentos não há sinal confiável de repetição
    const signature = `${toolName.toLowerCase()}|${normalizeSignature(args)}`;
    const state = this.state(event.sessionKey);
    const bySignature = state.toolCounts.get(event.runId) ?? new Map<string, number>();
    const count = (bySignature.get(signature) ?? 0) + 1;
    bySignature.set(signature, count);
    state.toolCounts.set(event.runId, bySignature);
    if (count < this.config.loopRepeats) return;
    if (state.loopFired.has(event.runId)) return; // já abortou este run
    state.loopFired.add(event.runId);
    state.toolCounts.delete(event.runId);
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
      }
      return;
    }

    if (event.state === "final") {
      if (event.runId) {
        state.toolCounts.delete(event.runId);
        state.loopFired.delete(event.runId);
      }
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
}
