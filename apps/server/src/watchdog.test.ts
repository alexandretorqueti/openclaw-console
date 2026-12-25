// Testes do guardião de execução (loop + continuação após erro).
import assert from "node:assert/strict";
import test from "node:test";
import type { ChatActivityEvent, ChatEvent, WatchdogEvent } from "@alexandretorqueti/openclaw-console-contracts";
import { RunWatchdog, WATCHDOG_NUDGE_TEXT, type WatchdogDeps } from "./watchdog.js";

const KEY = "***";

interface Harness {
  watchdog: RunWatchdog;
  aborts: { sessionKey: string; runId?: string }[];
  nudges: string[];
  events: WatchdogEvent[];
  scheduled: { fn: () => void; ms: number }[];
  runScheduled: () => void;
}

function harness(overrides?: Partial<WatchdogConfigLike>): Harness {
  const aborts: Harness["aborts"] = [];
  const nudges: string[] = [];
  const events: WatchdogEvent[] = [];
  const scheduled: Harness["scheduled"] = [];
  const deps: WatchdogDeps = {
    abortRun: async (input) => { aborts.push({ sessionKey: input.sessionKey, ...(input.runId ? { runId: input.runId } : {}) }); },
    sendNudge: async (input) => { nudges.push(input.message); },
    onEvent: (event) => { events.push(event); },
    log: () => {},
    timer: (fn, ms) => { scheduled.push({ fn, ms }); return undefined; },
  };
  const watchdog = new RunWatchdog(deps);
  if (overrides) watchdog.configure(overrides);
  return {
    watchdog, aborts, nudges, events, scheduled,
    runScheduled: () => { for (const item of scheduled.splice(0)) item.fn(); },
  };
}

type WatchdogConfigLike = { loopControlEnabled: boolean; loopRepeats: number; errorResumeEnabled: boolean };

function toolEvent(runId: string, toolName: string, args: string, seq = 1): ChatActivityEvent {
  return {
    runId, sessionKey: KEY, seq,
    message: { id: `live-tool-${toolName}-${seq}`, role: "tool", content: args ? `${toolName}\n${args}` : toolName, status: "requested", toolName, runId },
  } as ChatActivityEvent;
}

function chatEvent(state: ChatEvent["state"], extra: Partial<ChatEvent> = {}, runId = "r1"): ChatEvent {
  return { runId, sessionKey: KEY, seq: 1, state, ...extra } as ChatEvent;
}

const finalWith = (text: string): Partial<ChatEvent> => ({ message: { id: "m1", role: "assistant", content: text } as ChatEvent["message"] });

test("loop de ferramentas: aborta no N-ésimo chamado idêntico, uma única vez por run", () => {
  const h = harness();
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 1));
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 2));
  assert.equal(h.aborts.length, 0);
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 3));
  assert.equal(h.aborts.length, 1);
  assert.equal(h.aborts[0]!.runId, "r1");
  assert.equal(h.events[0]?.action, "loop-abort");
  // quarta repetição não reaborta o mesmo run
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 4));
  assert.equal(h.aborts.length, 1);
});

test("assinatura considera argumentos: ferramentas diferentes (ou args diferentes) não disparam", () => {
  const h = harness();
  h.watchdog.noteActivity(toolEvent("r1", "exec", "ls", 1));
  h.watchdog.noteActivity(toolEvent("r1", "read", "ls", 2));
  h.watchdog.noteActivity(toolEvent("r1", "exec", "pwd", 3));
  assert.equal(h.aborts.length, 0);
});

test("sem argumentos não conta (evita falso positivo)", () => {
  const h = harness();
  for (let i = 1; i <= 5; i += 1) h.watchdog.noteActivity(toolEvent("r1", "screenshot", "", i));
  assert.equal(h.aborts.length, 0);
});

test("erro agenda continuação com a frase pedida; rate_limit espera mais", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }));
  assert.equal(h.events[0]?.action, "error-resume");
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.scheduled[0]!.ms, 5_000);
  h.runScheduled();
  assert.deepEqual(h.nudges, [WATCHDOG_NUDGE_TEXT]);
  const h2 = harness();
  h2.watchdog.noteChat(chatEvent("error", { errorKind: "rate_limit" }, "r2"));
  assert.equal(h2.scheduled[0]!.ms, 60_000);
});

test("teto de continuações por janela: terceiro erro só é sinalizado, não cutucado", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("error", {}, "r1"));
  h.runScheduled();
  h.watchdog.noteChat(chatEvent("error", {}, "r2"));
  h.runScheduled();
  assert.equal(h.nudges.length, 2);
  h.watchdog.noteChat(chatEvent("error", {}, "r3"));
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.events[h.events.length - 1]?.action, "error-resume-skipped");
  assert.equal(h.nudges.length, 2);
});

test("final com sucesso zera o contador de continuações", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("error", {}, "r1"));
  h.runScheduled();
  h.watchdog.noteChat(chatEvent("error", {}, "r2"));
  h.runScheduled();
  assert.equal(h.nudges.length, 2); // teto atingido a partir de agora
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto, fiz tudo."), "r2"));
  h.watchdog.noteChat(chatEvent("error", {}, "r3"));
  assert.equal(h.scheduled.length, 1); // sem o reset do final, seria 0 (teto)
});

test("context_length nunca recebe continuação (e explica o porquê)", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("error", { errorKind: "context_length" }));
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.events[0]?.action, "error-resume-skipped");
});

test("config desligada: nem abort, nem nudge", () => {
  const h = harness({ loopControlEnabled: false, errorResumeEnabled: false });
  for (let i = 1; i <= 4; i += 1) h.watchdog.noteActivity(toolEvent("r1", "exec", "mesmo-cmd", i));
  h.watchdog.noteChat(chatEvent("error", {}, "r1"));
  assert.equal(h.aborts.length, 0);
  assert.equal(h.scheduled.length, 0);
});

test("finals idênticos repetidos → loop-detected e supressão de continuações", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("final", finalWith("Vou repetir sempre a mesma coisa."), "r1"));
  h.watchdog.noteChat(chatEvent("final", finalWith("Vou repetir sempre a mesma coisa."), "r2"));
  assert.equal(h.events.filter((event) => event.action === "loop-detected").length, 0);
  h.watchdog.noteChat(chatEvent("final", finalWith("Vou repetir sempre a mesma coisa."), "r3"));
  const detected = h.events.filter((event) => event.action === "loop-detected");
  assert.equal(detected.length, 1);
  // em supressão: erro não cutuca (para não realimentar o loop)
  h.watchdog.noteChat(chatEvent("error", {}, "r4"));
  assert.equal(h.scheduled.length, 0);
  // resposta diferente quebra o loop → volta a cutucar
  h.watchdog.noteChat(chatEvent("final", finalWith("Agora sim, outro conteúdo!"), "r5"));
  h.watchdog.noteChat(chatEvent("error", {}, "r6"));
  assert.equal(h.scheduled.length, 1);
});
