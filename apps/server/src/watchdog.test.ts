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

type WatchdogConfigLike = { loopControlEnabled: boolean; loopRepeats: number; errorResumeEnabled: boolean; contextGuardEnabled: boolean; contextMaxResultChars: number };

function resultEvent(runId: string, chars: number): ChatActivityEvent {
  return {
    runId, sessionKey: KEY, seq: 1, resultChars: chars,
    message: { id: `live-tool-${runId}-${chars}`, role: "tool", content: "saida", status: "completed", toolName: "exec", runId },
  } as ChatActivityEvent;
}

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

test("final e depois error no MESMO run = ruído de encerramento → não cutuca (e repeats também não)", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto."), "r1"));
  h.watchdog.noteChat(chatEvent("error", { errorKind: "unknown" }, "r1"));
  h.watchdog.noteChat(chatEvent("error", { errorKind: "unknown" }, "r1")); // segundo atraso, idem
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.events.filter((event) => event.action === "error-resume-skipped").length, 2);
});

test("erro SEM final continua cutucando; já erro com 'abort' na mensagem é ignorado", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r5"));
  assert.equal(h.scheduled.length, 1);
  const h2 = harness();
  h2.watchdog.noteChat(chatEvent("error", { errorKind: "unknown", errorMessage: "AbortError: stream aborted" }, "r6"));
  assert.equal(h2.scheduled.length, 0);
});

test("sem evidência de saída: barra maior (2×N) e aborta uma única vez por run", () => {
  const h = harness();
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 1));
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 2));
  assert.equal(h.aborts.length, 0);
  // sem command_output não há prova de estagnação: 3× NÃO basta mais (colisão de meta)
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 3));
  assert.equal(h.aborts.length, 0);
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 4));
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 5));
  assert.equal(h.aborts.length, 0);
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 6));
  assert.equal(h.aborts.length, 1);
  assert.equal(h.aborts[0]!.runId, "r1");
  assert.equal(h.events[0]?.action, "loop-abort");
  // sétima repetição não reaborta o mesmo run
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 7));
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

test("process nunca conta como loop (espera/sondagem legítima; casos 26/12)", () => {
  const h = harness();
  for (let i = 1; i <= 4; i += 1) h.watchdog.noteActivity(toolEvent("r1", "process", '{"action":"poll","sessionId":"tide-glade","timeout":30000}', i));
  assert.equal(h.aborts.length, 0);
  for (let i = 1; i <= 4; i += 1) h.watchdog.noteActivity(toolEvent("r1", "process", '{"action":"log","sessionId":"tide-glade"}', i + 10));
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

test("xerife de contexto: resultado imenso no run → uma repreensão por janela, com a mensagem certa", () => {
  const h = harness();
  h.watchdog.noteActivity(resultEvent("r1", 25_000));
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto."), "r1"));
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.events.some((event) => event.action === "context-warning"), true);
  h.runScheduled();
  assert.match(h.nudges[0] ?? "", /imensos|rg\/grep|tail/i);
  // segundo run grande na janela (10 min): silenciado
  h.watchdog.noteActivity(resultEvent("r2", 40_000));
  h.watchdog.noteChat(chatEvent("final", finalWith("De novo."), "r2"));
  assert.equal(h.scheduled.length, 0);
});

test("xerife de contexto: resultados pequenos não disparam; acumulado no run dispara", () => {
  const h = harness();
  h.watchdog.noteActivity(resultEvent("r1", 3_000));
  h.watchdog.noteChat(chatEvent("final", finalWith("ok."), "r1"));
  assert.equal(h.scheduled.length, 0);
  for (let i = 0; i < 12; i += 1) h.watchdog.noteActivity({ ...resultEvent("r2", 5_000), message: { ...resultEvent("r2", 5_000).message, id: `t${i}` } });
  h.watchdog.noteChat(chatEvent("final", finalWith("ok tambem."), "r2"));
  assert.equal(h.scheduled.length, 1); // 60k acumulado = 3× o limite de 20k
});

test("xerife desligado na config: nada de repreensão", () => {
  const h = harness({ contextGuardEnabled: false });
  h.watchdog.noteActivity(resultEvent("r1", 300_000));
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto."), "r1"));
  assert.equal(h.scheduled.length, 0);
});

test("aborted (ex.: loop-abort do próprio guardião) não ganha dupla mensagem de contexto", () => {
  const h = harness();
  h.watchdog.noteActivity(resultEvent("r1", 90_000));
  h.watchdog.noteChat(chatEvent("aborted", {}, "r1"));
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

// ── Evidência de saída (meta colidente do Gateway 2026.7.1) ──
function reqWithId(runId: string, toolName: string, args: string, id: string): ChatActivityEvent {
  return { runId, sessionKey: KEY, seq: 1,
    message: { id, role: "tool", content: `${toolName}\n${args}`, status: "requested", toolName, runId } } as ChatActivityEvent;
}
function doneWithId(runId: string, toolName: string, id: string, output: string): ChatActivityEvent {
  return { runId, sessionKey: KEY, seq: 1, resultChars: output.length,
    message: { id, role: "tool", content: output, status: "completed", toolName, runId } } as ChatActivityEvent;
}

test("assinaturas colidentes com SAÍDAS DIFERENTES = trabalhando, não aborta (sessão motor, 26/12)", () => {
  const h = harness();
  // mesmo prefixo longo (meta ~64 chars idêntico) → mesma assinatura; resultados mudam
  const args = 'cd /data/workspace/projects/codigofonte/biblioteca-global/projects/gerenteagentes/motor-v3/src; grep -n "X" a.ts';
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c1"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c1", "resultado 1"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c2"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c2", "resultado 2"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c3"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c3", "resultado 3"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c4"));
  assert.equal(h.aborts.length, 0);
});

test("repetição com SAÍDAS IDÊNTICAS aborta na terceira (loop de verdade)", () => {
  const h = harness();
  const args = 'cd /data/workspace/projects/codigofonte/biblioteca-global/projects/gerenteagentes/motor-v3/src; grep -n "X" a.ts';
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c1"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c1", "mesma saida"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c2"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c2", "mesma saida"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c3"));
  assert.equal(h.aborts.length, 1);
});
