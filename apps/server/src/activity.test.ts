import assert from "node:assert/strict";
import test from "node:test";
import { providerIdOf, RunActivity } from "./activity.js";

const KEY = "***";

test("providerIdOf extrai o provider de refs com e sem barra", () => {
  assert.equal(providerIdOf("vllm/qwen3.8-27b-awq"), "vllm");
  assert.equal(providerIdOf("qwen3.5-4b"), "qwen3.5-4b");
});

test("noteChat acumula deltas e fecha run em final/aborted/error", () => {
  const activity = new RunActivity();
  activity.noteSend(KEY, "lmstudio/qwen3.5-4b");
  activity.noteChat({ runId: "r1", sessionKey: KEY, state: "delta", deltaText: "abcdefgh" }, 1_000);
  activity.noteChat({ runId: "r1", sessionKey: KEY, state: "delta", deltaText: "ijkl" }, 2_000);
  assert.equal(activity.active().length, 1);
  assert.equal(activity.active()[0]!.chars, 12);
  activity.noteChat({ runId: "r1", sessionKey: KEY, state: "final" }, 3_000);
  assert.equal(activity.active().length, 0);
  // fim registrado como último uso do provider
  assert.equal(activity.lastUsedByProvider(3_000).get("lmstudio"), 3_000);
});

test("delta com replace reconta chars do zero", () => {
  const activity = new RunActivity();
  activity.noteSend(KEY, "vllm/x");
  activity.noteChat({ runId: "r1", sessionKey: KEY, state: "delta", deltaText: "12345678" }, 1_000);
  activity.noteChat({ runId: "r1", sessionKey: KEY, state: "delta", deltaText: "abcd", replace: true }, 1_500);
  assert.equal(activity.active()[0]!.chars, 4);
});

test("tokPerSecByProvider estima chars/4 pelo tempo decorrido e agrupa por provider", () => {
  const activity = new RunActivity();
  activity.noteSend("s1", "vllm/a");
  activity.noteSend("s2", "vllm/b");
  activity.noteSend("s3", "deepseek/x");
  // 800 chars em 20s → 10 tok/s p/ vllm; 400 chars em 20s → 5 p/ deepseek
  activity.noteChat({ runId: "r1", sessionKey: "s1", state: "delta", deltaText: "x".repeat(800) }, 10_000);
  activity.noteChat({ runId: "r2", sessionKey: "s2", state: "delta", deltaText: "" }, 10_000);
  activity.noteChat({ runId: "r3", sessionKey: "s3", state: "delta", deltaText: "y".repeat(400) }, 10_000);
  const rates = activity.tokPerSecByProvider(30_000);
  // s1: 800/4/(30000-10000)/1000... segundos = (min(now,lastDelta)-start)/1000 = (30000→min(30000,10000)=10000? não: lastDelta=10000) → (10000-10000)/1000=0 → clamp 0.5s
  // Última amostra limita o intervalo: chars/4/0.5 = 400
  assert.ok(rates.get("vllm")! > 0);
  assert.ok(Math.abs((rates.get("deepseek") ?? 0) - 200) < 1); // 400/4/0.5 = 200
});

test("runs sem model hint ficam fora da estimativa", () => {
  const activity = new RunActivity();
  activity.noteChat({ runId: "r1", sessionKey: "s-x", state: "delta", deltaText: "hello" }, 1_000);
  assert.equal(activity.tokPerSecByProvider(2_000).size, 0);
  assert.equal(activity.active().length, 1);
});

test("sweep remove runs stale e hints vencidos", () => {
  const activity = new RunActivity();
  activity.noteSend(KEY, "vllm/a", 0);
  activity.noteChat({ runId: "r1", sessionKey: KEY, state: "delta", deltaText: "olá" }, 0);
  assert.equal(activity.active().length, 1);
  activity.sweep(6 * 60_000);
  assert.equal(activity.active().length, 0);
  assert.equal(activity.modelHint(KEY), undefined);
});

test("recentlyFinished registra run encerrado com inicio/fim/chars", () => {
  const activity = new RunActivity();
  activity.noteSend("agent:x:s-9", "vllm/m", 0);
  activity.noteChat({ runId: "r9", sessionKey: "agent:x:s-9", state: "delta", deltaText: "abcd".repeat(10) }, 1_000);
  activity.noteChat({ runId: "r9", sessionKey: "agent:x:s-9", state: "final" }, 6_000);
  assert.equal(activity.active().length, 0);
  const finished = activity.recentlyFinished(15 * 60_000, 7_000);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].sessionKey, "agent:x:s-9");
  assert.equal(finished[0].modelRef, "vllm/m");
  assert.equal(finished[0].startedAt, 1_000);
  assert.equal(finished[0].endedAt, 6_000);
  assert.equal(finished[0].chars, 40);
  assert.equal(activity.recentlyFinished(15 * 60_000, 6_000 + 16 * 60_000).length, 0);
});

test("rateBySession estimativa tok/s por sessao do tracker", () => {
  const activity = new RunActivity();
  const bloco = "xabuna";
  activity.noteSend("agent:x:s-1", "vllm/a", 0);
  activity.noteChat({ runId: "ra", sessionKey: "agent:x:s-1", state: "delta", deltaText: bloco.repeat(400) }, 1_000);
  activity.noteChat({ runId: "ra", sessionKey: "agent:x:s-1", state: "delta", deltaText: bloco }, 11_000);
  const rate = activity.rateBySession(11_000).get("agent:x:s-1");
  // 2406 chars ~ 601 tokens em ~10s => ~60 tok/s
  assert.ok(rate !== undefined && rate > 55 && rate < 65, "rate fora do esperado");
  activity.noteChat({ runId: "rb", sessionKey: "agent:x:s-2", state: "delta", deltaText: "oi" }, 11_000);
  assert.equal(activity.rateBySession(11_000).has("agent:x:s-2"), false);
});
