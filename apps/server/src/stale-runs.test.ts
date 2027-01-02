import assert from "node:assert/strict";
import test from "node:test";
import type { Session } from "@alexandretorqueti/openclaw-console-contracts";
import {
  applyStaleRunGuard,
  DEFAULT_STALE_RUN_MS,
  TERMINAL_RUN_GRACE_MS,
  isTerminalSessionStatus,
  resolveStaleRun,
} from "./stale-runs.js";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

// lastSeen NÃO é campo do contrato Session — é o heartbeat injetado pelo BFF.
// O helper aceita overrides extra para os testes da cascata.
type SessionOverrides = Partial<Session> & { lastSeen?: number };

function session(overrides: SessionOverrides = {}): Session {
  return {
    key: overrides.key ?? "agent:main:dashboard:a",
    sessionId: "sid-1",
    agentId: "main",
    title: "sessão",
    state: "active" as const,
    archived: false,
    pinned: false,
    unread: false,
    hasActiveRun: true,
    ...overrides,
  };
}

test("status terminal + endedAt antigo → run fantasma (motivo terminal)", () => {
  const decision = resolveStaleRun(
    session({ status: "done", endedAt: NOW - 266 * MIN, updatedAt: NOW - 266 * MIN }),
    { now: NOW },
  );
  assert.equal(decision.stale, true);
  assert.equal(decision.reason, "terminal");
  assert.equal(decision.idleMs, 266 * MIN);
});

test("status terminal recém-encerrado respeita a carência (não é fantasma)", () => {
  const decision = resolveStaleRun(session({ status: "done", endedAt: NOW - 5_000 }), { now: NOW });
  assert.equal(decision.stale, false);
});

test("status killer/timeout/failed também contam como terminais", () => {
  for (const status of ["killed", "timeout", "failed", "DONE"]) {
    assert.equal(isTerminalSessionStatus(status), true);
    const decision = resolveStaleRun(session({ status, endedAt: NOW - 38 * MIN }), { now: NOW });
    assert.equal(decision.stale, true, `status=${status}`);
  }
  assert.equal(isTerminalSessionStatus("running"), false);
  assert.equal(isTerminalSessionStatus(undefined), false);
});

test("default do cinto é 60 minutos", () => {
  assert.equal(DEFAULT_STALE_RUN_MS, 60 * 60_000);
});

test("sem status terminal, hasActiveRun sem atividade há mais de 60min → fantasma", () => {
  const decision = resolveStaleRun(session({ updatedAt: NOW - 119 * MIN }), { now: NOW });
  assert.equal(decision.stale, true);
  assert.equal(decision.reason, "no-activity");
});

test("run vivo (updatedAt recente) permanece ativo", () => {
  const decision = resolveStaleRun(session({ status: "running", updatedAt: NOW - 2 * MIN, lastActivityAt: NOW - 30_000 }), { now: NOW });
  assert.equal(decision.stale, false);
});

test("lastActivityAt recente segura a sessão mesmo com updatedAt velho", () => {
  const decision = resolveStaleRun(session({ updatedAt: NOW - 40 * MIN, lastActivityAt: NOW - MIN }), { now: NOW });
  assert.equal(decision.stale, false);
});

test("sem nenhum timestamp o guarda não opina (conservador)", () => {
  const decision = resolveStaleRun(session({}), { now: NOW });
  assert.equal(decision.stale, false);
});

test("limite exato: staleMs vale a partir do limite, não antes", () => {
  assert.equal(resolveStaleRun(session({ updatedAt: NOW - (DEFAULT_STALE_RUN_MS - 1) }), { now: NOW }).stale, false);
  assert.equal(resolveStaleRun(session({ updatedAt: NOW - DEFAULT_STALE_RUN_MS }), { now: NOW }).stale, true);
});

test("sessão já ociosa nunca é marcada (hasActiveRun false)", () => {
  const decision = resolveStaleRun(session({ hasActiveRun: false, status: "done", endedAt: NOW - 999 * MIN }), { now: NOW });
  assert.equal(decision.stale, false);
});

// ── Heartbeat lastSeen por sessão (tarefa RAIZ postdeploy-6f5b8732) ───────────────
// Falso-sucesso #817/#822/#823: run parado além da janela mas com frames WS
// recentes era marcado como fantasma. lastSeen recente deve segurar a decisão.

test("Teste 1 — heartbeat recente segura a sessão mesmo com updatedAt/lastActivityAt antigos", () => {
  // Critério exato da spec: sem status terminal, timestamps persistidos velhos
  // (NOW - 119min > staleMs de 60min), heartbeat há 30s (< threshold).
  const decision = resolveStaleRun(
    session({ updatedAt: NOW - 119 * MIN, lastActivityAt: NOW - 119 * MIN, lastSeen: NOW - 30_000 }),
    { now: NOW },
  );
  assert.equal(decision.stale, false);
});

test("Teste 2a — sem heartbeat e timestamps velhos continua no-activity (sem regressão)", () => {
  const decision = resolveStaleRun(session({ updatedAt: NOW - 119 * MIN, lastActivityAt: NOW - 119 * MIN }), { now: NOW });
  assert.equal(decision.stale, true);
  assert.equal(decision.reason, "no-activity");
});

test("Teste 2b — heartbeat antigo demais (> staleMs) não salva a sessão", () => {
  // Sem outros timestamps persistidos, o único sinal é um heartbeat velho
  // além da janela → continua fantasma no-activity.
  const decision = resolveStaleRun(session({ lastSeen: NOW - DEFAULT_STALE_RUN_MS }), { now: NOW });
  assert.equal(decision.stale, true);
  assert.equal(decision.reason, "no-activity");
});

test("Teste 3a — cascata ~83: anchor = max(lastSignal, endedAt) respeita lastSeen", () => {
  // Sem status terminal: anchor = Math.max(lastSignal, endedAt). Com endedAt
  // velho (próprio de um encerramento antigo) mas frames WS recentes,
  // lastSeen vence na cascata e o guarda NÃO opina (sem falso-positivo).
  const heldByHeartbeat = resolveStaleRun(
    session({ updatedAt: NOW - 200 * MIN, lastActivityAt: NOW - 200 * MIN, endedAt: NOW - 500 * MIN, lastSeen: NOW - MIN }),
    { now: NOW },
  );
  assert.equal(heldByHeartbeat.stale, false);

  // Ramo no-activity sem heartbeat usa os timestamps velhos e o idleMs reflete
  // a âncora Math.max(lastSignal, endedAt) — aqui todos iguais há 119min.
  const staleWithout = resolveStaleRun(session({ updatedAt: NOW - 119 * MIN }), { now: NOW });
  assert.equal(staleWithout.stale, true);
  assert.equal(staleWithout.idleMs, 119 * MIN);
});

test("Teste 3b — cascata ~76 terminal sem endedAt: âncora vira lastSignal e heartbeat recente impede fantasma", () => {
  // Status terminal SEM endedAt: anchor = endedAt || lastSignal. Antes do fix,
  // só updatedAt/lastActivityAt entravam; com lastSeen dentro da carência
  // (TERMINAL_RUN_GRACE_MS) a sessão é salva.
  const saved = resolveStaleRun(
    session({ status: "done", updatedAt: NOW - 266 * MIN, lastSeen: NOW - TERMINAL_RUN_GRACE_MS + MIN }),
    { now: NOW },
  );
  assert.equal(saved.stale, false);

  // Sem heartbeat, o mesmo estado continua fantasma terminal (sem regressão).
  const stillGhost = resolveStaleRun(session({ status: "done", updatedAt: NOW - 266 * MIN }), { now: NOW });
  assert.equal(stillGhost.stale, true);
  assert.equal(stillGhost.reason, "terminal");
});

test("applyStaleRunGuard limpa o flag, devolve a lista de resgatadas e preserva archived", () => {
  const input = [
    { ...session({ key: "agent:main:a", status: "done", endedAt: NOW - 266 * MIN }), state: "active" as const },
    { ...session({ key: "agent:main:b", updatedAt: NOW - 2 * MIN }), state: "active" as const },
    { ...session({ key: "agent:main:c", archived: true, status: "killed", endedAt: NOW - 300 * MIN }), state: "archived" as const },
  ];
  const { sessions, rescued } = applyStaleRunGuard(input, { now: NOW });

  assert.deepEqual(sessions.map((s) => ({ key: s.key, hasActiveRun: s.hasActiveRun, state: s.state })), [
    { key: "agent:main:a", hasActiveRun: false, state: "idle" },
    { key: "agent:main:b", hasActiveRun: true, state: "active" },
    { key: "agent:main:c", hasActiveRun: false, state: "archived" },
  ]);
  assert.deepEqual(rescued.map((r) => ({ key: r.key, reason: r.reason, status: r.status })), [
    { key: "agent:main:a", reason: "terminal", status: "done" },
    { key: "agent:main:c", reason: "terminal", status: "killed" },
  ]);
  // não muta a entrada original
  assert.equal(input[0]!.hasActiveRun, true);
});

test("applyStaleRunGuard injeta lastSeen via lastSeenOf e salva sessão viva", () => {
  const input = [
    { ...session({ key: "agent:main:a", updatedAt: NOW - 119 * MIN }), state: "active" as const },
    { ...session({ key: "agent:main:b", updatedAt: NOW - 119 * MIN }), state: "active" as const },
  ];
  const heartbeats = new Map<string, number>([["agent:main:a", NOW - 30_000]]);
  const { sessions, rescued } = applyStaleRunGuard(input, {
    now: NOW,
    lastSeenOf: (key) => heartbeats.get(key),
  });

  // `a` tem heartbeat recente → sobrevive; `b` sem entrada no Map → fantasma.
  assert.deepEqual(sessions.map((s) => ({ key: s.key, hasActiveRun: s.hasActiveRun })), [
    { key: "agent:main:a", hasActiveRun: true },
    { key: "agent:main:b", hasActiveRun: false },
  ]);
  assert.deepEqual(rescued.map((r) => r.key), ["agent:main:b"]);
});
