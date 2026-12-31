// Guarda de "runs fantasmas" (2026-12-28).
//
// Sintoma relatado pelo Alexandre: sessão aparecia "em execução" no console
// horas depois de o modelo terminar (ex.: deepseek parado às 19:03 e ainda
// marcado como rodando às 23h).
//
// Causa (Gateway 2026.7.1, fora do nosso código): `sessions.list` calcula
// `hasActiveRun` a partir do Map em memória `chatAbortControllers`
// (`resolveVisibleActiveSessionRunState`). Quando o run termina por erro que
// não dispara o evento terminal esperado — ex.: "Context overflow" no
// mid-turn precheck, seguido de compactação — a entrada NUNCA é removida do
// Map. A sessão persistida já está com `status: "done"` e `endedAt` de horas
// atrás, mas o Gateway continua anunciando `hasActiveRun: true` (e o SSE
// `sessions.changed` repete isso). Consequências no console: badge eterno de
// "processando", notificação de mensagem nova suprimida e exclusão da sessão
// bloqueada (`if (session.hasActiveRun) return`).
//
// Enquanto o Gateway não corrige o vazamento, o BFF desmente o flag usando os
// dados que o próprio Gateway persiste:
//   - `status` terminal (done|failed|killed|timeout) + `endedAt` (ou
//     `updatedAt`) com mais de TERMINAL_RUN_GRACE_MS → run morto, sem dúvida.
//   - `hasActiveRun` sem NENHUM sinal de vida (updatedAt/lastActivityAt) há mais
//     de staleRunMs → run presumidamente morto (o Gateway derruba run ocioso
//     bem antes disso; 60 min é folga larga).
// Sem timestamp algum o guarda NÃO opina (conservador): não inventa ociosidade.

import type { Session } from "@alexandretorqueti/openclaw-console-contracts";

/** Sessão sem sinal de vida há mais que isso deixa de ser "em execução". */
export const DEFAULT_STALE_RUN_MS = 60 * 60_000;
/** Carência após o encerramento oficial antes de desmentir o hasActiveRun. */
export const TERMINAL_RUN_GRACE_MS = 60_000;

const TERMINAL_SESSION_STATUSES = new Set(["done", "failed", "killed", "timeout"]);

export type StaleRunReason = "terminal" | "no-activity";

export interface StaleRunOptions {
  now?: number;
  staleMs?: number;
  terminalGraceMs?: number;
}

export interface RescuedSession {
  key: string;
  agentId: string;
  reason: StaleRunReason;
  status?: string;
  idleMs: number;
}

export interface GuardedSessions {
  sessions: Session[];
  rescued: RescuedSession[];
}

export function isTerminalSessionStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_SESSION_STATUSES.has(status.trim().toLowerCase());
}

/** Decide se um `hasActiveRun` é fantasma. Puro — testável sem Gateway. */
export function resolveStaleRun(
  session: Pick<Session, "hasActiveRun" | "status" | "updatedAt" | "lastActivityAt" | "endedAt">,
  options: StaleRunOptions = {},
): { stale: boolean; reason?: StaleRunReason; idleMs?: number } {
  if (!session.hasActiveRun) return { stale: false };
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? DEFAULT_STALE_RUN_MS;
  const terminalGraceMs = options.terminalGraceMs ?? TERMINAL_RUN_GRACE_MS;
  const updatedAt = session.updatedAt ?? 0;
  const lastActivityAt = session.lastActivityAt ?? 0;
  const lastSignal = Math.max(updatedAt, lastActivityAt);
  const endedAt = session.endedAt ?? 0;

  if (isTerminalSessionStatus(session.status)) {
    const anchor = endedAt || lastSignal;
    if (anchor > 0 && now - anchor >= terminalGraceMs) {
      return { stale: true, reason: "terminal", idleMs: now - anchor };
    }
    return { stale: false };
  }

  const anchor = Math.max(lastSignal, endedAt);
  if (anchor > 0 && now - anchor >= staleMs) {
    return { stale: true, reason: "no-activity", idleMs: now - anchor };
  }
  return { stale: false };
}

/**
 * Aplica o guarda numa lista normalizada de sessões: quem for run fantasma
 * volta para "idle" (`hasActiveRun: false`, `state: "idle"`), preservando
 * `archived`. Devolve também a lista de sessões "resgatadas" para o log.
 */
export function applyStaleRunGuard(sessions: Session[], options: StaleRunOptions = {}): GuardedSessions {
  const rescued: RescuedSession[] = [];
  const guarded = sessions.map((session) => {
    const decision = resolveStaleRun(session, options);
    if (!decision.stale) return session;
    rescued.push({
      key: session.key,
      agentId: session.agentId,
      reason: decision.reason ?? "no-activity",
      ...(session.status ? { status: session.status } : {}),
      idleMs: decision.idleMs ?? 0,
    });
    return {
      ...session,
      hasActiveRun: false,
      state: session.archived ? ("archived" as const) : ("idle" as const),
    };
  });
  return { sessions: guarded, rescued };
}
