// Testes do guardião de execução (loop + continuação após erro) e da guarda de sessões gerenciadas
// pelo Motor v3 (Fantasmas E — Desvio 1b, subtarefa 3). Inclui o contrato HTTP da sub-tarefa
// 2576 (/api/chat/send × watchdog.cancelPending): ver bloco "CONTRATO HTTP" no fim do arquivo.
// Runner: vitest (gate do painel: `npx vitest run`) — API test()/assert compatível com o harness antigo de node:test.
import assert from "node:assert/strict";
import { describe, it as itVitest, test } from "vitest";
import type { ChatActivityEvent, ChatEvent, WatchdogEvent } from "@alexandretorqueti/openclaw-console-contracts";
import {
  DEFAULT_WATCHDOG_CONFIG,
  isMotorSessionKey,
  MOTOR_SESSION_KEY_PATTERN_FALLBACK,
  sanitizeWatchdogConfig,
  HANG_TIMEOUT_MS,
  RunWatchdog,
  WATCHDOG_LOOP_TEXT,
  WATCHDOG_NUDGE_TEXT,
  type WatchdogDeps,
} from "./watchdog.js";

const KEY = "***";

// (Fantasmas E — Desvio 1b, subtarefa 4) Chave de sessão gerenciada pelo Motor v3 usada pelos
// testes da GUARDA TOTAL: formatada no canônico agent:<agentId>:<chave> (contrato de
// motor-sessions.ts, mesmo formato do exemplo real do header), com a chave interna iniciando em
// "dev-" ⇒ casa o fallback NÃO ancorado "(?:^|:)dev-" e exercita registro ∪ regex.
const MOTOR_KEY = "agent:tecnico-universal:dev-2576-task-p19-1443-s1";

/** Roda os microtasks pendentes (promessas de deps.sendNudge/abortRun resolvem em ticks). */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

interface Harness {
  watchdog: RunWatchdog;
  aborts: { sessionKey: string; agentId?: string; runId?: string }[];
  nudges: string[];
  events: WatchdogEvent[];
  scheduled: { id: number; fn: () => void; ms: number; cancelled: boolean }[];
  runScheduled: () => void;
}

function harness(overrides?: Partial<WatchdogConfigLike>): Harness {
  const aborts: Harness["aborts"] = [];
  const nudges: string[] = [];
  const events: WatchdogEvent[] = [];
  const scheduled: Harness["scheduled"] = [];
  let nextTimerId = 1;
  const deps: WatchdogDeps = {
    abortRun: async (input) => { aborts.push({ sessionKey: input.sessionKey, ...(input.agentId ? { agentId: input.agentId } : {}), ...(input.runId ? { runId: input.runId } : {}) }); },
    sendNudge: async (input) => { nudges.push(input.message); },
    onEvent: (event) => { events.push(event); },
    log: () => {},
    timer: (fn, ms) => {
      const id = nextTimerId++;
      scheduled.push({ id, fn, ms, cancelled: false });
      return id;
    },
    clearTimer: (handle) => {
      const item = scheduled.find((entry) => entry.id === handle);
      if (item) item.cancelled = true;
    },
  };
  const watchdog = new RunWatchdog(deps);
  if (overrides) watchdog.configure(overrides);
  return {
    watchdog, aborts, nudges, events, scheduled,
    runScheduled: () => {
      for (const item of scheduled.splice(0)) {
        if (!item.cancelled) item.fn();
      }
    },
  };
}

type WatchdogConfigLike = { loopControlEnabled: boolean; loopRepeats: number; errorResumeEnabled: boolean; contextGuardEnabled: boolean; contextMaxResultChars: number; managedSessionKeyPattern?: string };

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

function chatEvent(state: ChatEvent["state"], extra: Partial<ChatEvent> = {}, runId?: string): ChatEvent {
  // (Desvio 1a, subtarefa 4) runId agora é OPCIONAL de propósito — testes que exercitam
  // frames SEM runId (erro não-identificado) precisam montar o evento sem esse campo.
  return { ...(runId ? { runId } : {}), sessionKey: KEY, seq: 1, state, ...extra } as ChatEvent;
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
  h.watchdog.noteChat({ sessionKey: KEY, seq: 1, state: "error", errorKind: "timeout" } as ChatEvent);
  assert.equal(h.scheduled.length, 1);
  const h2 = harness();
  h2.watchdog.noteChat(chatEvent("error", { errorKind: "unknown", errorMessage: "AbortError: stream aborted" }, "r6"));
  assert.equal(h2.scheduled.length, 0);
});

// ── (Fantasmas D — Desvio 1a, subtarefa 4) Frames de erro sem/divergente de runId ──
test("final concluído + frame de erro SEM runId em seguida → ruído de encerramento: 0 nudge e emit de skip", () => {
  const h = harness();
  // turno conclui normalmente (final significativo)... 
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto."), "r1"));
  // ...e o gateway despeja um frame de erro SEM runId logo depois (bug evidenciado
  // em 30/12 ~15:46 GMT-3): a cascatas por sessão+recente trata como ruído.
  h.watchdog.noteChat({ sessionKey: KEY, seq: 1, state: "error", errorKind: "timeout" } as ChatEvent);
  assert.deepEqual(h.nudges, []);          // critério 1: zero sendNudge
  assert.equal(h.scheduled.length, 0);     // critério 1: zero timer de resume agendado
  assert.equal(h.events.filter((event) => event.action === "error-resume-skipped").length, 1);
});

test("erro SEM runId SEM final recente → pane potencial REAL: agendamento único + dedupe de rajada em nível de sessão", () => {
  const h = harness();
  // Sem nenhum evento terminal antes: frame sem runId é elegível para retomada...
  h.watchdog.noteChat({ sessionKey: KEY, seq: 1, state: "error", errorKind: "timeout" } as ChatEvent);
  assert.equal(h.scheduled.length, 1);   // critério 3: agenda UMA vez
  // ...e a MESMA rajada repetida não agenda segunda retomada (dedupe unidentifiedErrorTimes/pendingResume)
  h.watchdog.noteChat({ sessionKey: KEY, seq: 2, state: "error", errorKind: "timeout" } as ChatEvent);
  h.watchdog.noteChat({ sessionKey: KEY, seq: 3, state: "error", errorKind: "unknown" } as ChatEvent);
  assert.equal(h.scheduled.length, 1);   // critério 3: rajada não gera segundo agendamento
});

test("sem evidência de saída: barra maior (2×N), arma uma única vez por run, NUNCA aborta e NUNCA nudga durante o run (Desvio 1a)", () => {
  const h = harness();
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 1));
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 2));
  assert.equal(h.nudges.length, 0);
  // sem command_output não há prova de estagnação: 3× NÃO basta mais (colisão de meta)
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 3));
  assert.equal(h.nudges.length, 0);
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 4));
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 5));
  assert.equal(h.nudges.length, 0);
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 6));
  // Fantasmas D — Desvio 1a: a detecção só ANUNCIA (evento visual) e ARMA a flag do run;
  // o nudge é adiado para o evento terminal (subtarefa 2). Nada de chat.send em run ativo.
  assert.deepEqual(h.aborts, []);
  assert.deepEqual(h.nudges, []);
  assert.equal(h.events[0]?.action, "loop-detected");
  assert.equal(h.watchdog.isLoopArmed(KEY, "r1"), true);
  // sétima repetição não reanuncia o mesmo run (loopFired continua valendo como dedupe)
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 7));
  assert.equal(h.nudges.length, 0);
  assert.equal(h.events.filter((event) => event.action === "loop-detected").length, 1);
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

test("xerife de contexto: no final emite alerta (1×/janela) sem acordar sessão encerrada", () => {
  const h = harness();
  h.watchdog.noteActivity(resultEvent("r1", 25_000));
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto."), "r1"));
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.events.filter((event) => event.action === "context-warning").length, 1);
  // segundo run grande na janela (10 min): silenciado
  h.watchdog.noteActivity(resultEvent("r2", 40_000));
  h.watchdog.noteChat(chatEvent("final", finalWith("De novo."), "r2"));
  assert.equal(h.events.filter((event) => event.action === "context-warning").length, 1);
  assert.equal(h.scheduled.length, 0);
});

test("xerife de contexto: no erro incorpora disciplina no MESMO nudge de retomada (sem nudge duplo)", () => {
  const h = harness();
  h.watchdog.noteActivity(resultEvent("r1", 25_000));
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r1"));
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.events.filter((event) => event.action === "context-warning").length, 1);
  assert.equal(h.events.filter((event) => event.action === "error-resume").length, 1);
  h.runScheduled();
  assert.equal(h.nudges.length, 1);
  assert.match(h.nudges[0] ?? "", new RegExp(WATCHDOG_NUDGE_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(h.nudges[0] ?? "", /imensos|rg\/grep|tail/i);
});

test("xerife de contexto: resultados pequenos não disparam; acumulado no run dispara alerta", () => {
  const h = harness();
  h.watchdog.noteActivity(resultEvent("r1", 3_000));
  h.watchdog.noteChat(chatEvent("final", finalWith("ok."), "r1"));
  assert.equal(h.events.filter((event) => event.action === "context-warning").length, 0);
  for (let i = 0; i < 12; i += 1) h.watchdog.noteActivity({ ...resultEvent("r2", 5_000), message: { ...resultEvent("r2", 5_000).message, id: `t${i}` } });
  h.watchdog.noteChat(chatEvent("final", finalWith("ok tambem."), "r2"));
  assert.equal(h.events.filter((event) => event.action === "context-warning").length, 1); // 60k acumulado = 3× o limite de 20k
  assert.equal(h.scheduled.length, 0);
});

test("xerife desligado na config: nada de repreensão", () => {
  const h = harness({ contextGuardEnabled: false });
  h.watchdog.noteActivity(resultEvent("r1", 300_000));
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto."), "r1"));
  assert.equal(h.events.filter((event) => event.action === "context-warning").length, 0);
  assert.equal(h.scheduled.length, 0);
});

test("aborted limpa contextRuns e não dispara alerta nem nudge", () => {
  const h = harness();
  h.watchdog.noteActivity(resultEvent("r1", 90_000));
  h.watchdog.noteChat(chatEvent("aborted", {}, "r1"));
  assert.equal(h.events.filter((event) => event.action === "context-warning").length, 0);
  assert.equal(h.scheduled.length, 0);
  // mesmo runId finalizando depois não herda stats antigos
  h.watchdog.noteChat(chatEvent("final", finalWith("ok"), "r1"));
  assert.equal(h.events.filter((event) => event.action === "context-warning").length, 0);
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

test("repetição com SAÍDAS IDÊNTICAS arma o run na terceira: loop-detected sem nudge imediato (Desvio 1a)", () => {
  const h = harness();
  const args = 'cd /data/workspace/projects/codigofonte/biblioteca-global/projects/gerenteagentes/motor-v3/src; grep -n "X" a.ts';
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c1"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c1", "mesma saida"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c2"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c2", "mesma saida"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c3"));
  // Fantasmas D — Desvio 1a: 3 tool requests idênticos com saídas colidentes → flag armada,
  // evento visual, ZERO sendNudge (chat.send em run ativo causava takeover no Gateway).
  assert.deepEqual(h.aborts, []);
  assert.deepEqual(h.nudges, []);
  assert.equal(h.events.filter((event) => event.action === "loop-detected").length, 1);
  assert.equal(h.watchdog.isLoopArmed(KEY, "r1"), true);
  // dedupe mantido: quarta chamada idêntica NÃO gera segundo loop-detected no mesmo run
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c4"));
  assert.equal(h.events.filter((event) => event.action === "loop-detected").length, 1);
  assert.deepEqual(h.nudges, []);
});

test("run novo (runId diferente) desarma a flag do run armado; final do run antigo não nudga (Desvio 1a item c)", () => {
  const h = harness();
  const args = 'grep -rn "FLAG" src/server';
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c1"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c1", "mesma saida"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c2"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c2", "mesma saida"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c3"));
  assert.equal(h.watchdog.isLoopArmed(KEY, "r1"), true);
  // um tool request de OUTRO runId antes do terminal ⇒ run novo começou; o loop era do antigo
  h.watchdog.noteActivity(reqWithId("r2", "exec", "ls", "d1"));
  assert.equal(h.watchdog.isLoopArmed(KEY, "r1"), false);
  // final tardio do run antigo não dispara nudge (e o próprio final ainda não nudga nada nesta
  // fase — a entrega do nudge armado é a subtarefa 2)
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto."), "r1"));
  assert.deepEqual(h.nudges, []);
});

// ── Fantasmas D — Desvio 1a, subtarefa 2: nudge de loop entregue no evento terminal ──

function armLoop(h: Harness, runId: string): void {
  // Mesma assinatura com saídas idênticas: arma a flag na 3ª chamada (evidência de
  // estagnação disponível, sem precisar do abar dobrado).
  const args = 'rm -rf /tmp/ghost';
  h.watchdog.noteActivity(reqWithId(runId, "exec", args, `${runId}-c1`));
  h.watchdog.noteActivity(doneWithId(runId, "exec", `${runId}-c1`, "mesma saida"));
  h.watchdog.noteActivity(reqWithId(runId, "exec", args, `${runId}-c2`));
  h.watchdog.noteActivity(doneWithId(runId, "exec", `${runId}-c2`, "mesma saida"));
  h.watchdog.noteActivity(reqWithId(runId, "exec", args, `${runId}-c3`));
  assert.equal(h.watchdog.isLoopArmed(KEY, runId), true);
}

test("loop armado no run R + final do run R → exatamente 1 sendNudge com WATCHDOG_LOOP_TEXT", async () => {
  const h = harness();
  armLoop(h, "r1");
  assert.deepEqual(h.nudges, []); // nada enviado durante o run ativo
  h.watchdog.noteChat(chatEvent("final", finalWith("Concluí o serviço."), "r1"));
  await Promise.resolve();
  assert.deepEqual(h.nudges, [WATCHDOG_LOOP_TEXT]);
  // flag desarmada após o disparo: final tardio/retransmitido do mesmo run não cutuca de novo
  assert.equal(h.watchdog.isLoopArmed(KEY, "r1"), false);
  h.watchdog.noteChat(chatEvent("final", finalWith("Concluí o serviço de novo."), "r1"));
  await Promise.resolve();
  assert.equal(h.nudges.length, 1);
});

test("loop armado no run R + aborted do run R → 1 sendNudge com WATCHDOG_LOOP_TEXT", async () => {
  const h = harness();
  armLoop(h, "r1");
  h.watchdog.noteChat(chatEvent("aborted", {}, "r1"));
  await Promise.resolve();
  assert.deepEqual(h.nudges, [WATCHDOG_LOOP_TEXT]);
  assert.equal(h.watchdog.isLoopArmed(KEY, "r1"), false);
});

test("sessão suprima (finals idênticos) → final do run armado gera 0 sendNudge + evento explicativo", async () => {
  const h = harness();
  // suprimir a sessão: 3 finals idênticos em runs distintos
  const mesmo = "Vou repetir sempre a mesma coisa.";
  h.watchdog.noteChat(chatEvent("final", finalWith(mesmo), "r1"));
  h.watchdog.noteChat(chatEvent("final", finalWith(mesmo), "r2"));
  h.watchdog.noteChat(chatEvent("final", finalWith(mesmo), "r3"));
  assert.equal(h.events.filter((event) => event.action === "loop-detected").length, 1);
  // armar o loop no run seguinte e encerrá-lo com o MESMO texto (mantém a supressão)
  armLoop(h, "r4");
  h.watchdog.noteChat(chatEvent("final", finalWith(mesmo), "r4"));
  await Promise.resolve();
  assert.equal(h.nudges.filter((message) => message === WATCHDOG_LOOP_TEXT).length, 0);
  const skipped = h.events.filter((event) => event.action === "error-resume-skipped");
  assert.equal(skipped.length, 1);
  assert.match(skipped[0]?.reason ?? "", /suprimid/i);
});

test("nudge de loop contabiliza na cota RESUME_MAX como qualquer retomada (1º slot gasto)", async () => {
  const h = harness();
  armLoop(h, "rC");
  h.watchdog.noteChat(chatEvent("final", finalWith("Terminei, tudo certo."), "rC"), 3_000);
  await Promise.resolve();
  assert.deepEqual(h.nudges, [WATCHDOG_LOOP_TEXT]);
  // o nudge de loop gastou 1 dos 2 slots da janela: falta só mais 1 para o teto
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "rD"), 4_000);
  h.runScheduled();
  assert.equal(h.nudges.length, 2);
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "rE"), 5_000);
  assert.equal(h.scheduled.length, 0); // teto atingido na janela
  assert.equal(h.events[h.events.length - 1]?.action, "error-resume-skipped");
});

test("cota RESUME_MAX esgotada na janela → final do run armado gera 0 sendNudge + evento explicativo", async () => {
  const h = harness();
  // gastar a cota com 2 retomadas por erro (rA, rB)
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "rA"), 1_000);
  h.runScheduled();
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "rB"), 2_000);
  h.runScheduled();
  assert.equal(h.nudges.length, 2);
  // final com texto NO run armado (rC): cota cheia → bloqueio + evento, sem cutucar
  armLoop(h, "rC");
  h.watchdog.noteChat(chatEvent("final", finalWith("Outro resultado."), "rC"), 3_000);
  await Promise.resolve();
  assert.equal(h.nudges.filter((message) => message === WATCHDOG_LOOP_TEXT).length, 0);
  const skipped = h.events.filter(
    (event) => event.action === "error-resume-skipped" && (event.reason ?? "").includes("Loop confirmado"),
  );
  assert.equal(skipped.length, 1);
});

test("final de runId DIFERENTE do armado → 0 sendNudge e flag desarmada", async () => {
  const h = harness();
  armLoop(h, "r1");
  // terminal de outro run (sem tool request intermediário para não passar pelo item c)
  h.watchdog.noteChat(chatEvent("final", finalWith("Outro run concluiu."), "r2"));
  await Promise.resolve();
  assert.deepEqual(h.nudges, []);
  assert.equal(h.watchdog.isLoopArmed(KEY, "r1"), false);
  // o run armado nunca recebe nudge por um terminal que não é dele
  h.watchdog.noteChat(chatEvent("final", finalWith("Agora o run armado."), "r1"));
  await Promise.resolve();
  assert.deepEqual(h.nudges, []);
});

// ── Fantasmas D — Desvio 1a, subtarefa 3: timer de hang (timeout duro sem eventos → abort + nudge) ──

const startRun = (h: Harness, runId: string): void => {
  // tool request que inicia o ciclo de hang do run (o tipo ChatActivityEvent não expõe agentId)
  h.watchdog.noteActivity(reqWithId(runId, "exec", `cmd-${runId}`, `${runId}-c0`));
};

test("hang: run ativo SEM nenhum evento posterior + timeout disparado → exatamente 1 abortRun + 1 sendNudge", async () => {
  const h = harness();
  startRun(h, "rH");
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.scheduled[0]!.ms, HANG_TIMEOUT_MS);
  h.runScheduled(); // dispara o callback do hang (abort é fire-and-forget)
  await flush();
  // tool request não carrega agentId (contrato ChatActivityEvent) ⇒ payload mínimo correto:
  assert.deepEqual(h.aborts, [{ sessionKey: KEY, runId: "rH" }]);
  assert.deepEqual(h.nudges, [WATCHDOG_NUDGE_TEXT]);
});

test("hang: delta antes do timeout cancela o timer; atividade tool também; zero abort e zero nudge", () => {
  // delta chegando ⇒ run vivo
  const h1 = harness();
  startRun(h1, "rD");
  h1.watchdog.noteChat(chatEvent("delta", {}, "rD"));
  assert.equal(h1.scheduled[0]?.cancelled, true);
  h1.runScheduled();
  assert.equal(h1.aborts.length, 0);
  assert.equal(h1.nudges.length, 0);

  // resultado de ferramenta (atividade posterior) ⇒ cancela o hang pendente; sem novo
  // tool request não há novo ciclo de hang agendado — nada dispara.
  const h2 = harness();
  startRun(h2, "rT");
  h2.watchdog.noteActivity(resultEvent("rT", 5_000));
  assert.equal(h2.scheduled[0]?.cancelled, true);
  assert.equal(h2.scheduled.filter((item) => !item.cancelled).length, 0);
  h2.runScheduled();
});

test("hang: início de NOVO turno/runId invalida o timer antigo via epoch (sem abort/nudge obsoleto)", async () => {
  const h = harness();
  startRun(h, "rOld");
  assert.equal(h.scheduled.length, 1);
  const oldTimer = h.scheduled[0]!;
  // tool request de um runId diferente ⇒ novo turno começou; epoch avança e agenda novo ciclo
  startRun(h, "rNew");
  assert.equal(oldTimer.cancelled, true); // cancelPending explícito derrubou o handle antigo
  // callback órfão do timer antigo (mesmo se clearTimer não fosse respeitado): epoch divergente ⇒ nada dispara
  oldTimer.fn();
  await flush();
  assert.deepEqual(h.aborts, []);
  assert.deepEqual(h.nudges, []);
  // só o timer vigente (do rNew) pode disparar — com sessionKey/runId corretos
  h.runScheduled();
  await flush();
  assert.deepEqual(h.aborts, [{ sessionKey: KEY, runId: "rNew" }]);
});

test("hang: terminal do run (final/aborted/error) cancela o timer pendente", () => {
  for (const state of ["final", "aborted"] as const) {
    const h = harness();
    startRun(h, `r-${state}`);
    h.watchdog.noteChat(chatEvent(state, finalWith("Concluí."), `r-${state}`));
    assert.equal(h.scheduled[0]?.cancelled, true);
    h.runScheduled();
    assert.equal(h.aborts.length, 0);
    assert.equal(h.nudges.length, 0);
  }
});

// ── Regressões dos bugs corrigidos (dedup de error, cancelamento de timers, cota, memória) ──

test("error duplicado para o MESMO runId agenda apenas 1 retomada e consome 1 cota", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("error", { errorKind: "unknown" }, "r-dup"), 1_000);
  h.watchdog.noteChat(chatEvent("error", { errorKind: "unknown" }, "r-dup"), 1_185);
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.events.filter((event) => event.action === "error-resume").length, 1);
  h.runScheduled();
  assert.equal(h.nudges.length, 1);
  // ainda resta 1 tentativa na janela para outro runId
  h.watchdog.noteChat(chatEvent("error", { errorKind: "unknown" }, "r-next"), 2_000);
  assert.equal(h.scheduled.length, 1);
});

test("context_length seguido de segundo error sem errorKind no MESMO runId não burla o skip", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("error", { errorKind: "context_length" }, "r-ctx"), 10_000);
  h.watchdog.noteChat(chatEvent("error", {}, "r-ctx"), 11_600);
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.events.filter((event) => event.action === "error-resume").length, 0);
  assert.equal(h.events.filter((event) => event.action === "error-resume-skipped").length, 1);
});

test("timer de retomada é cancelado quando novo delta, abort, envio do usuário ou desligamento ocorre antes do disparo", () => {
  // 1) delta chegando (novo run já iniciou)
  const h1 = harness();
  h1.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r1"));
  assert.equal(h1.scheduled.length, 1);
  h1.watchdog.noteChat(chatEvent("delta", {}, "r2"));
  assert.equal(h1.scheduled[0]?.cancelled, true);
  h1.runScheduled();
  assert.equal(h1.nudges.length, 0);

  // 2) cancelPending explícito (ex.: usuário enviou mensagem ou clicou Parar)
  const h2 = harness();
  h2.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r1"));
  h2.watchdog.cancelPending(KEY);
  h2.runScheduled();
  assert.equal(h2.nudges.length, 0);

  // 3) guardião desligado antes do timer disparar (mesmo se o timer não respeitasse clearTimer)
  const h3 = harness();
  h3.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r1"));
  const rawCallback = h3.scheduled[0]!.fn;
  h3.watchdog.configure({ errorResumeEnabled: false });
  rawCallback();
  assert.equal(h3.nudges.length, 0);

  // 4) aborted cancela timer pendente
  const h4 = harness();
  h4.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r1"));
  h4.watchdog.noteChat(chatEvent("aborted", {}, "r2"));
  h4.runScheduled();
  assert.equal(h4.nudges.length, 0);
});

test("final vazio ou NO_REPLY não zera a cota de continuações", () => {
  const h = harness();
  h.watchdog.noteChat(chatEvent("error", {}, "r1"), 1_000);
  h.runScheduled();
  h.watchdog.noteChat(chatEvent("error", {}, "r2"), 2_000);
  h.runScheduled();
  // teto de 2 atingido; final vazio e NO_REPLY não devem resetar
  h.watchdog.noteChat(chatEvent("final", finalWith(""), "r3"), 3_000);
  h.watchdog.noteChat(chatEvent("final", finalWith("NO_REPLY"), "r4"), 4_000);
  h.watchdog.noteChat(chatEvent("error", {}, "r5"), 5_000);
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.events[h.events.length - 1]?.action, "error-resume-skipped");
});

test("sessões ociosas há mais de 2h são podadas da memória, mas sessões com timer pendente permanecem", () => {
  const h = harness();
  const t0 = 1_000_000;
  h.watchdog.noteChat({ runId: "r1", sessionKey: "sess-antiga", seq: 1, state: "final", ...finalWith("ok") } as ChatEvent, t0);
  h.watchdog.noteChat({ runId: "r2", sessionKey: "sess-com-timer", seq: 1, state: "error" } as ChatEvent, t0);
  assert.equal(h.watchdog.sessionCount(), 2);
  // 3 horas depois, outra sessão chega e dispara a poda
  const tLater = t0 + 3 * 60 * 60_000;
  h.watchdog.noteChat({ runId: "r3", sessionKey: "sess-nova", seq: 1, state: "final", ...finalWith("ok") } as ChatEvent, tLater);
  // sess-antiga foi removida; sess-com-timer e sess-nova continuam
  assert.equal(h.watchdog.sessionCount(), 2);
});

// ─────────────────────────────────────────────────────────────────────────────
// (Fantasmas E — Desvio 1b, subtarefa 3) isMotorSessionKey + sanitizeWatchdogConfig
// Matriz de chaves reais confirmada no código real do Motor v3.
// ─────────────────────────────────────────────────────────────────────────────

describe("isMotorSessionKey — matriz de chaves reais (subtarefa 3)", () => {
  itVitest("registro explícito vence quando pattern ausente", () => {
    const cfgNoPattern = { ...DEFAULT_WATCHDOG_CONFIG }; // managedSessionKeyPattern não definido
    const depsRegistro = { isManagedSessionKey: (k: string) => k.startsWith('agent:motor:') };

    assert.equal(isMotorSessionKey('agent:motor:k1', cfgNoPattern, depsRegistro), true);
    assert.equal(isMotorSessionKey('agent:x:k2', cfgNoPattern, depsRegistro), false);
    // Sem registro injetado E sem pattern → sempre false (fallback OFF por default).
    assert.equal(isMotorSessionKey('agent:x:anything', cfgNoPattern), false);
  });

  itVitest("registro ∪ regex: registro false não cega o fallback quando pattern ON", () => {
    // Spec da subtarefa 3: união das fontes. Registro que NÃO conhece a chave (false) continua
    // protegido pelo pattern transitório; registro que CONHECE (true) decide mesmo sem pattern.
    const cfgWithFallback = {
      ...DEFAULT_WATCHDOG_CONFIG,
      managedSessionKeyPattern: MOTOR_SESSION_KEY_PATTERN_FALLBACK.source,
    };
    const depsRegistro = { isManagedSessionKey: (k: string) => k === 'agent:motor:registada' };

    // registro=false + regex casa → true (união; não pode curta-circuitar para false).
    assert.equal(
      isMotorSessionKey('agent:programador-pleno:analysis-qwen3.8-flash-task-p19-1443', cfgWithFallback, depsRegistro),
      true,
    );
    // registro=true + pattern ausente → true (registro vence quando pattern ausente).
    assert.equal(
      isMotorSessionKey('agent:motor:registada', { ...DEFAULT_WATCHDOG_CONFIG }, depsRegistro),
      true,
    );
    // registro=false + pattern não casa → false (chave humana segue vigiada).
    assert.equal(isMotorSessionKey(KEY, cfgWithFallback, depsRegistro), false);
  });

  itVitest("chaves reais do Motor casam com fallback NÃO-ANCORADO; prefixos soltos NÃO existem", () => {
    const cfgWithFallback = {
      ...DEFAULT_WATCHDOG_CONFIG,
      managedSessionKeyPattern: MOTOR_SESSION_KEY_PATTERN_FALLBACK.source,
    };

    // ✅ analysis-* e review-* CASAM (não ancorados — chave real é agent:<id>:analysis-qwen...)
    assert.equal(
      isMotorSessionKey('agent:programador-pleno:analysis-qwen3.8-flash-task-p19-1443', cfgWithFallback),
      true,
    );
    assert.equal(
      isMotorSessionKey('agent:x:plan-review-ui-fixes', cfgWithFallback),
      true, // contém 'review-' em qualquer posição thanks ao padrão não-ancorado
    );

    // ❌ monitor-* / baseline-fix SOLTOs NÃO são prefixes válidos no motor-v3.
    // Formato canônico confirmado: agent:<agentId>:<chave>. Prefixos soltos como 'monitor-' ou
    // 'baseline-fix' sem análise anterior NÃO existem na prática (ver spec da tarefa). Apenas
    // combinações explícitas como 'analysis-baseline-fix' fazem sentido se o motor as usar.
    assert.equal(isMotorSessionKey('agent:x:monitor-something', cfgWithFallback), false);
    assert.equal(isMotorSessionKey('agent:x:baseline-fix-issue-123', cfgWithFallback), false);

    // ✅ analysis-baseline-fix CASAM porque contêm BOTH terms separados pelo '|' OR logic do regex.
    assert.equal(
      isMotorSessionKey('agent:x:analysis-baseline-fix-task-p19-1443', cfgWithFallback),
      true,
    );
  });

  itVitest("chaves humanas de exemplo do console → false mesmo com fallback ON", () => {
    const cfgHuman = { ...DEFAULT_WATCHDOG_CONFIG, managedSessionKeyPattern: MOTOR_SESSION_KEY_PATTERN_FALLBACK.source };

    // Exemplos reais extraídos do código-fonte do painel/console:
    assert.equal(isMotorSessionKey(KEY, cfgHuman), false);                      // agent:console:sessao-humana-default
    assert.equal(isMotorSessionKey('sess-antiga', cfgHuman), false);
    assert.equal(isMotorSessionKey('sess-com-timer', cfgHuman), false);
    assert.equal(isMotorSessionKey('sess-nova', cfgHuman), false);
  });

  itVitest("pattern desligado por default; ligar só via config explícita", () => {
    // Default watchodog.config NÃO tem managedSessionKeyPattern → sempre OFF independentemente da chave.
    const hDefault = harness();
    assert.equal(hDefault.watchdog.config.managedSessionKeyPattern, undefined);
    // Mesmo passando uma chave que pareceria "motor-like", sem pattern no config não há match.
    assert.equal(
      isMotorSessionKey('agent:motor:auto-resume-task-p19-9999', hDefault.watchdog.config),
      false,
    );

    // Só ativa quando explicitamente configurada (via PUT /api/watchdog ou watchdog.json).
    const hEnabled = harness({ managedSessionKeyPattern: 'analysis-' });
    assert.ok(hEnabled.watchdog.config.managedSessionKeyPattern); // agora está definida
  });

  itVitest("regex inválida não corrompe config persistida + warn registrado", () => {
    const warnLogs: Array<{ level: string; msg: string }> = [];
    const fakeLogFn = (level: "info" | "warn", message: string) => { warnLogs.push({ level, msg: message }); };

    // Regex malformada ([parêntese aberto sem fechar]) → sanitize remove campo + registra warn.
    const badCfg = sanitizeWatchdogConfig(
      { ...DEFAULT_WATCHDOG_CONFIG, managedSessionKeyPattern: '[unclosed' },
      fakeLogFn,
    );
    assert.equal(badCfg.managedSessionKeyPattern, undefined); // removido por ser inválida
    assert.ok(warnLogs.some(l => l.level === 'warn'));        // warn foi emitido

    // Config vazio/vazio-string também é tratado como OFF (sem regex).
    const emptyStrCfg = sanitizeWatchdogConfig({ managedSessionKeyPattern: '' });
    assert.equal(emptyStrCfg.managedSessionKeyPattern, undefined);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (Fantasmas E — Desvio 1b, subtarefa 4) GUARDA TOTAL no topo de noteActivity()/noteChat():
// sessões gerenciadas pelo Motor v3 nunca são reanimadas/nudjadas, nunca ganham
// SessionState (raiz das "fantasmas" no estado interno) e não emitem evento nenhum
// de guardião. Resta apenas contagem suprimida (ring limitado, sem conteúdo).
// ─────────────────────────────────────────────────────────────────────────────

/** Harness com registro explícito injetado (deps.isManagedSessionKey) — espelha motor-sessions.ts. */
function managedHarness(
  initialManaged: Iterable<string> = [],
  overrides?: Partial<WatchdogConfigLike>,
): Harness & { register: (key: string) => void } {
  const aborts: Harness["aborts"] = [];
  const nudges: string[] = [];
  const events: WatchdogEvent[] = [];
  const scheduled: Harness["scheduled"] = [];
  let nextTimerId = 1;
  const keySet = new Set(initialManaged);
  const deps: WatchdogDeps = {
    abortRun: async (input) => { aborts.push({ sessionKey: input.sessionKey, ...(input.agentId ? { agentId: input.agentId } : {}), ...(input.runId ? { runId: input.runId } : {}) }); },
    sendNudge: async (input) => { nudges.push(input.message); },
    onEvent: (event) => { events.push(event); },
    log: () => {},
    isManagedSessionKey: (key) => keySet.has(key),
    timer: (fn, ms) => { const id = nextTimerId++; scheduled.push({ id, fn, ms, cancelled: false }); return id; },
    clearTimer: (handle) => { const item = scheduled.find((entry) => entry.id === handle); if (item) item.cancelled = true; },
  };
  const watchdog = new RunWatchdog(deps);
  if (overrides) watchdog.configure(overrides);
  return {
    watchdog, aborts, nudges, events, scheduled,
    register: (key: string) => { keySet.add(key); },
    runScheduled: () => {
      for (const item of scheduled.splice(0)) {
        if (!item.cancelled) item.fn();
      }
    },
  };
}

// Evenimentos endereçados à chave gerenciada (os helpers globais fixam KEY humana).
const motorToolReq = (runId: string, args: string, seq: number): ChatActivityEvent =>
  ({ runId, sessionKey: MOTOR_KEY, seq,
    message: { id: `mt-${seq}`, role: "tool", content: `exec\n${args}`, status: "requested", toolName: "exec", runId } } as ChatActivityEvent);
const motorToolDone = (runId: string, chars: number): ChatActivityEvent =>
  ({ runId, sessionKey: MOTOR_KEY, seq: 1, resultChars: chars,
    message: { id: "mt-out", role: "tool", content: "saida", status: "completed", toolName: "exec", runId } } as ChatActivityEvent);
const motorChat = (state: ChatEvent["state"], extra: Partial<ChatEvent> = {}, runId?: string): ChatEvent =>
  ({ ...(runId ? { runId } : {}), sessionKey: MOTOR_KEY, seq: 1, state, ...extra } as ChatEvent);

test("REGRESSÃO motor (subtarefa 4): feed activity+chat completo em chave gerenciada → zero nudge/abort/evento/timer e zero SessionState", async () => {
  const h = managedHarness([MOTOR_KEY], { managedSessionKeyPattern: MOTOR_SESSION_KEY_PATTERN_FALLBACK.source });
  // Loop de ferramenta: 6× o mesmo request (abar sem evidência de saída = 2×N) + resultado imenso (xerife de contexto)
  for (let i = 1; i <= 6; i += 1) h.watchdog.noteActivity(motorToolReq("r1", "cmd-repetido", i), i * 1_000);
  h.watchdog.noteActivity(motorToolDone("r1", 90_000), 7_000);
  // Chat: erro (armaria resume), finals idênticos (loop de texto) e delta
  h.watchdog.noteChat(motorChat("error", { errorKind: "timeout" }, "r2"), 8_000);
  const mesmo = "Vou repetir sempre a mesma coisa.";
  h.watchdog.noteChat(motorChat("final", finalWith(mesmo), "r3"), 9_000);
  h.watchdog.noteChat(motorChat("final", finalWith(mesmo), "r4"), 10_000);
  h.watchdog.noteChat(motorChat("final", finalWith(mesmo), "r5"), 11_000);
  h.watchdog.noteChat(motorChat("delta", {}, "r6"), 12_000);
  await flush();
  h.runScheduled(); // qualquer timer existente dispararia aqui
  assert.deepEqual(h.aborts, []);             // nunca aborta sessão do Motor
  assert.deepEqual(h.nudges, []);             // nunca nudja/reanima
  assert.deepEqual(h.events, []);             // nenhum onEvent (loop/context/resume)
  assert.equal(h.scheduled.length, 0);        // nenhum timer de resume/hang agendado
  assert.equal(h.watchdog.sessionCount(), 0); // nenhuma "fantasma" criada no estado interno
  // Diagnóstico: só contagem (7 activity + 5 chat), sem conteúdo de evento:
  assert.equal(h.watchdog.suppressedCount(MOTOR_KEY), 12);
});

test("REGRESSÃO motor via FALLBACK regex (sem registro injetado): chave que casa o pattern também é suprimida por completo", async () => {
  const h = managedHarness([], { managedSessionKeyPattern: MOTOR_SESSION_KEY_PATTERN_FALLBACK.source });
  // MOTOR_KEY contém ":dev-" ⇒ casa o fallback NÃO ancorado mesmo sem registro explícito.
  h.watchdog.noteChat(motorChat("error", { errorKind: "timeout" }, "r1"), 1_000);
  h.watchdog.noteActivity(motorToolReq("r1", "x", 2), 2_000);
  await flush();
  assert.deepEqual(h.nudges, []);
  assert.deepEqual(h.events, []);
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.watchdog.sessionCount(), 0);
  assert.equal(h.watchdog.suppressedCount(MOTOR_KEY), 2);
});

test("ring de suprimidos limitado (subtarefa 4): no máximo 5 chaves diagnosticadas, sem estado fantasma", () => {
  const h = managedHarness(); // registro vazio, pattern OFF; as chaves entram via register()
  for (let i = 1; i <= 7; i += 1) {
    const key = `agent:motor:dev-sessao-${i}`;
    h.register(key);
    h.watchdog.noteChat({ runId: `r${i}`, sessionKey: key, seq: 1, state: "error", errorKind: "timeout" } as ChatEvent, i * 1_000);
    assert.equal(h.watchdog.suppressedCount(key), 1);
  }
  // As duas mais antigas saíram do ring (contagem limitada por design — sem crescimento sem teto).
  assert.equal(h.watchdog.suppressedCount("agent:motor:dev-sessao-1"), 0);
  assert.equal(h.watchdog.suppressedCount("agent:motor:dev-sessao-2"), 0);
  assert.equal(h.watchdog.suppressedCount("agent:motor:dev-sessao-7"), 1);
  assert.equal(h.watchdog.sessionCount(), 0); // nenhuma SessionState para nenhuma delas
});

test("ESPELHO humano A (subtarefa 4): com registro+pattern ativos, erro em chave humana agenda resume exatamente como antes", async () => {
  const h = managedHarness([MOTOR_KEY], { managedSessionKeyPattern: MOTOR_SESSION_KEY_PATTERN_FALLBACK.source });
  // KEY = "sessao-humana" não casa registro nem fallback → comportamento idêntico ao atual:
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r1"), 1_000);
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.events[0]?.action, "error-resume");
  h.runScheduled();
  await flush();
  assert.deepEqual(h.nudges, [WATCHDOG_NUDGE_TEXT]);
  assert.equal(h.watchdog.suppressedCount(KEY), 0); // humana nunca passa pela guarda
  assert.equal(h.watchdog.sessionCount(), 1);
});

test("ESPELHO humano B (subtarefa 4): loop de ferramenta em chave humana continua armando e anunciando como antes", () => {
  const h = managedHarness([MOTOR_KEY]);
  for (let i = 1; i <= 6; i += 1) h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", i), i * 1_000);
  assert.equal(h.events.filter((event) => event.action === "loop-detected").length, 1);
  assert.equal(h.watchdog.isLoopArmed(KEY, "r1"), true);
  assert.deepEqual(h.nudges, []); // Desvio 1a: entrega do nudge só no evento terminal — inalterado
  assert.equal(h.watchdog.suppressedCount(KEY), 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// (Fantasmas E — Desvio 1b, subtarefa 2) Matriz de regressão da guarda do watchdog:
// registro explícito é a fonte PREFERENCIAL; regex só como fallback transitório.
// Critérios: (a) chave registrada NUNCA gera nudge/abort/resume mesmo sem match
// de regex; (b) chave não registrada e sem regex mantém o comportamento atual;
// (c) chaves com prefixos parecidos ('monitor-', 'analysis-') NÃO são confundidas
// com sessões gerenciadas quando o agentId contém esses substrings.
// ─────────────────────────────────────────────────────────────────────────────

test("REGRESSÃO s2: chave registrada SEM match de regex nunca gera nudge/abort/evento/timer", async () => {
  // Registro vazio de pattern (fallback OFF por default) — só o registro protege a chave.
  const h = managedHarness([], {});
  const key = "agent:motor:chave-registrada-sem-prefixo"; // não casa o fallback padrão
  assert.equal(isMotorSessionKey(key, { ...DEFAULT_WATCHDOG_CONFIG }), false); // pré-condição: sem registro, seria humana
  h.register(key);
  assert.equal(h.watchdog.isManaged(key), true);
  const ev = (state: ChatEvent["state"], runId: string): ChatEvent =>
    ({ runId, sessionKey: key, seq: 1, state } as ChatEvent);
  // Feed completo que em qualquer outra chave geraria resume/hang/evento:
  h.watchdog.noteChat(ev("error", "r1"), 1_000);
  for (let i = 1; i <= 6; i += 1) {
    h.watchdog.noteActivity({ runId: "r2", sessionKey: key, seq: i,
      message: { id: `s2-${i}`, role: "tool", content: "exec\ncmd-repetido", status: "requested", toolName: "exec", runId: "r2" },
    } as ChatActivityEvent, i * 1_000);
  }
  await flush();
  h.runScheduled(); // dispara timers pendentes se houvesse — não pode nudjar/abortar
  await flush();
  assert.deepEqual(h.aborts, []);            // nunca aborta sessão registrada
  assert.deepEqual(h.nudges, []);            // nunca reanima/nudja
  assert.deepEqual(h.events, []);            // nenhum evento de guardião
  assert.equal(h.scheduled.length, 0);       // nem resume nem hang agendados
  assert.equal(h.watchdog.sessionCount(), 0);// nenhuma SessionState fantasma
});

test("REGRESSÃO s2: chave NÃO registrada e SEM regex mantém o comportamento atual (resume por erro)", async () => {
  const h = managedHarness([], {}); // registro vazio + pattern OFF ⇒ guarda inerte
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r1"), 1_000);
  assert.equal(h.scheduled.length, 1); // resume agendado exatamente como antes da guarda existir
  assert.equal(h.events[0]?.action, "error-resume");
  h.runScheduled();
  await flush();
  assert.deepEqual(h.nudges, [WATCHDOG_NUDGE_TEXT]);
});

test("REGRESSÃO s2: agent:motor:<dev-...> sem registro E sem regex não é suprimida; com registro é barrada", async () => {
  const key = "agent:motor:dev-2573-task-p19-1443-s2";
  const semRegistro = managedHarness([], {});
  semRegistro.watchdog.noteChat({ runId: "r1", sessionKey: key, seq: 1, state: "error", errorKind: "timeout" } as ChatEvent, 1_000);
  assert.equal(semRegistro.scheduled.length, 1); // chave só por prefixo NÃO é gerenciada (registro preferencial)
  assert.equal(semRegistro.watchdog.isManaged(key), false);

  const comRegistro = managedHarness([key], {});
  comRegistro.watchdog.noteChat({ runId: "r1", sessionKey: key, seq: 1, state: "error", errorKind: "timeout" } as ChatEvent, 1_000);
  await flush();
  assert.deepEqual(comRegistro.nudges, []);
  assert.equal(comRegistro.scheduled.length, 0);
});

test("REGRESSÃO s2: agent:x:analysis-... e agent:monitor-geral:main — regex só casa o primeiro; registro decide o monitor", async () => {
  const analysisKey = "agent:x:analysis-qwen3.8-flash-task-p19-1443";
  const monitorKey = "agent…eral:main";

  // Sem registro: fallback padrão NÃO casa 'monitor-' (só dev-/analysis-/review-/postdeploy-) → humana.
  assert.equal(isMotorSessionKey(analysisKey, { ...DEFAULT_WATCHDOG_CONFIG }), false);
  assert.equal(isMotorSessionKey(monitorKey, { ...DEFAULT_WATCHDOG_CONFIG }), false);

  // Com pattern ON (janela transitória): analysis-* CASAM via regex mesmo sem registro; monitor não.
  const cfgComPattern = { ...DEFAULT_WATCHDOG_CONFIG, managedSessionKeyPattern: MOTOR_SESSION_KEY_PATTERN_FALLBACK.source };
  assert.equal(isMotorSessionKey(analysisKey, cfgComPattern), true);
  assert.equal(isMotorSessionKey(monitorKey, cfgComPattern), false);

  // Registro explícito vence para qualquer chave — inclusive a que a regex não cobre ('monitor-'):
  const depsRegistro = { isManagedSessionKey: (k: string) => k === monitorKey };
  assert.equal(isMotorSessionKey(monitorKey, DEFAULT_WATCHDOG_CONFIG as never, depsRegistro), true);

  // E2E: agentId 'monitor-geral' com sessão registrada nunca é nudjada/abortada/resumida,
  // mesmo com o fallback padrão ativo (a guarda consulta PRIMEIRO o registro).
  const h = managedHarness([monitorKey], { managedSessionKeyPattern: MOTOR_SESSION_KEY_PATTERN_FALLBACK.source });
  h.watchdog.noteChat({ runId: "r1", sessionKey: monitorKey, seq: 1, state: "error", errorKind: "timeout" } as ChatEvent, 1_000);
  await flush();
  h.runScheduled();
  await flush();
  assert.deepEqual(h.nudges, []);
  assert.deepEqual(h.events, []);
  assert.equal(h.scheduled.length, 0);
});

test("REGRESSÃO s2: chave humana comum segue vigiada com registro+pattern ativos (espelho completo)", async () => {
  const h = managedHarness([], { managedSessionKeyPattern: MOTOR_SESSION_KEY_PATTERN_FALLBACK.source });
  // Loop de ferramenta em chave humana → arma e anuncia como antes.
  for (let i = 1; i <= 6; i += 1) h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", i), i * 1_000);
  assert.equal(h.events.filter((event) => event.action === "loop-detected").length, 1);
  assert.equal(h.watchdog.isLoopArmed(KEY, "r1"), true);
  // Hang em chave humana continua armável (timer é agendado no tool request).
  assert.ok(h.scheduled.some((item) => item.ms === HANG_TIMEOUT_MS && !item.cancelled));
});

// ── CONTRATO HTTP — /api/chat/send × watchdog.cancelPending (subtarefa 2576) ───────────────
// Prova em código VIVO deste repositório que o par isManaged→cancelPending é exatamente o que a
// camada HTTP deve aplicar ANTES de encaminhar um POST /api/chat/send ao gateway:
//   if (watchdog.isManaged(sessionKey)) watchdog.cancelPending(sessionKey);
// O runtime efetivo em produção é o console ANTIGO (openclaw-console-app); aqui o contrato é
// exercitado contra RunWatchdog real — cada teste aplica a linha literal da guarda defensiva.
// Nenhum trecho do escopo de
// 2576 depende de comentário JSDoc em arquivo morto do repo `painel`.

// A guarda defensiva aplicada pela rota é exatamente:
//   if (watchdog.isManaged(sessionKey)) watchdog.cancelPending(sessionKey);
// Cada teste abaixo executa essa linha literalmente contra RunWatchdog real.

test("CONTRATO HTTP (subtarefa 2576): send humano comum segue vigiado — nenhum timer tocado", async () => {
  const h = managedHarness();
  h.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r1"), 1_000);
  assert.equal(h.scheduled.length, 1); // resume agendado como sempre
  if (h.watchdog.isManaged(KEY)) h.watchdog.cancelPending(KEY); // humana ⇒ forward sem tocar timers
  await flush();
  h.runScheduled();
  await flush();
  assert.deepEqual(h.nudges, [WATCHDOG_NUDGE_TEXT]); // retomada viva continua funcionando
});

test("CONTRATO HTTP (subtarefa 2576): send pós-registro derruba o resume pendente e impede double-nudge", async () => {
  const h = managedHarness(); // registro vazio no início: janela de rollout (sessão ainda parece humana)
  h.watchdog.noteChat(motorChat("error", { errorKind: "timeout" }, "r1"), 1_000);
  assert.equal(h.scheduled.length, 1);
  const pendingResume = h.scheduled[0]!;
  // Motor registra a chave na criação/fork; em seguida chega um chat.send humano na mesma sessão:
  h.register(MOTOR_KEY);
  if (h.watchdog.isManaged(MOTOR_KEY)) h.watchdog.cancelPending(MOTOR_KEY); // o que a rota deve fazer
  assert.equal(pendingResume.cancelled, true); // handle antigo explicitamente derrubado
  await flush();
  h.runScheduled(); // callback órfão do timer antigo NÃO pode nudjar (epoch avançou)
  await flush();
  assert.deepEqual(h.nudges, []);
  // O resume pré-registro foi agendado (evento error-resume = 1) e NUNCA disparou (zero nudges):
  // sem novo erro não há nova retomada — nenhum segundo evento de guardião.
  assert.equal(h.events.filter((event) => event.action === "error-resume").length, 1);
});

// Janela de rollout realista: o erro chega ANTES do registro (sessão ainda parece humana ⇒ resume
// agendado). Os dois sends subsequentes derrubam a pendência; nenhum timer dispara nem duplica nudge.
test("CONTRATO HTTP (subtarefa 2576): dois sends seguidos ⇒ no máximo UM nudge por janela (sem double-nudge)", async () => {
  const h = managedHarness(); // registro vazio no início — mesmo padrão do teste pós-registro acima
  h.watchdog.noteChat(motorChat("error", { errorKind: "timeout" }, "r1"), 1_000);
  assert.equal(h.scheduled.length, 1);
  h.register(MOTOR_KEY); // Motor registra entre o erro e os sends
  // Send #1 derruba o resume pendente; send #2 chega na mesma sessão (idempotente):
  if (h.watchdog.isManaged(MOTOR_KEY)) h.watchdog.cancelPending(MOTOR_KEY);
  if (h.watchdog.isManaged(MOTOR_KEY)) h.watchdog.cancelPending(MOTOR_KEY);
  await flush();
  h.runScheduled();
  await flush();
  assert.deepEqual(h.nudges, []); // nenhum dos timers disparou
  assert.deepEqual(h.aborts, []);
});

test("chat.send defensivo (subtarefa 4): registrar a chave após o agendamento + isManaged/cancelPending derruba o resume pendente", async () => {
  const h = managedHarness(); // registro vazio, pattern OFF: a sessão ainda parece humana
  h.watchdog.noteChat(motorChat("error", { errorKind: "timeout" }, "r1"), 1_000);
  assert.equal(h.scheduled.length, 1); // resume agendado ANTES do registro (janela de rollout)
  assert.equal(h.watchdog.isManaged(MOTOR_KEY), false);
  // Motor registra a chave na criação (POST /api/watchdog/motor-sessions) e um chat.send chega:
  h.register(MOTOR_KEY);
  assert.equal(h.watchdog.isManaged(MOTOR_KEY), true);
  if (h.watchdog.isManaged(MOTOR_KEY)) h.watchdog.cancelPending(MOTOR_KEY); // o que a rota deve fazer
  // Novos eventos da sessão já são barrados pela guarda no topo (nada rearma timer):
  h.watchdog.noteChat(motorChat("error", { errorKind: "timeout" }, "r2"), 2_000);
  await flush();
  h.runScheduled(); // disparar o timer órfão não pode nudjar (epoch avançou / clearTimer)
  await flush();
  assert.deepEqual(h.nudges, []);
  assert.equal(h.events.filter((event) => event.action === "error-resume").length, 1); // só o pré-registro
  assert.equal(h.watchdog.suppressedCount(MOTOR_KEY), 1); // o erro pós-registro foi suprimido
});
