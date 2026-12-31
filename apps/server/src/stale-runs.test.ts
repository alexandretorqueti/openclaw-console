import assert from "node:assert/strict";
import test from "node:test";
import type { Session } from "@alexandretorqueti/openclaw-console-contracts";
import {
  applyStaleRunGuard,
  DEFAULT_STALE_RUN_MS,
  isTerminalSessionStatus,
  resolveStaleRun,
} from "./stale-runs.js";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function session(overrides: Partial<Session> = {}): Session {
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
