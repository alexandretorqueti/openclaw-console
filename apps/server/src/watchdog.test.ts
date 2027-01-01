// Testes do guardião de execução (loop + continuação após erro).
// Cobertura porta d6dd9e9^ do repo painel (versão 881 linhas) ampliada para os três
// defeitos corrigidos em produção: hang → abortRun+nudge; nudge no aborted com cota
// RESUME_MAX compartilhada e verificada/atualizada também no ramo final; guarda anti-ruído
// pós-final mantendo o dedupe por handledErrorRunIds/finalRunIds.
import assert from "node:assert/strict";
import test from "node:test";
import type { ChatActivityEvent, ChatEvent, WatchdogEvent } from "@alexandretorqueti/openclaw-console-contracts";
import { HANG_TIMEOUT_MS, isMotorManagedSession, RunWatchdog, WATCHDOG_LOOP_TEXT, WATCHDOG_NUDGE_TEXT, type WatchdogDeps } from "./watchdog.js";

const KEY = "***";

interface Harness {
  watchdog: RunWatchdog;
  aborts: { sessionKey: string; runId?: string }[];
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
    abortRun: async (input) => { aborts.push({ sessionKey: input.sessionKey, ...(input.runId ? { runId: input.runId } : {}) }); },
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

/** Aguarda microtasks pendentes — sendNudge do hang roda no .then() do abortRun. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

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

test("sem evidência de saída: barra maior (2×N), adia aviso para o fim do run e NUNCA injeta durante run ativo", () => {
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
  // Emite evento visual imediatamente, mas NÃO envia chat.send enquanto o run está ativo (evita takeover).
  assert.deepEqual(h.aborts, []);
  assert.deepEqual(h.nudges, []);
  assert.equal(h.events[0]?.action, "loop-detected");
  // sétima repetição não reavisa o mesmo run (loopFired continua valendo)
  h.watchdog.noteActivity(toolEvent("r1", "exec", "rm -rf /tmp/x", 7));
  assert.equal(h.events.filter((event) => event.action === "loop-detected").length, 1);
  // Quando o run conclui (final), aí sim o aviso é entregue com segurança
  h.watchdog.noteChat(chatEvent("final", finalWith("Terminei."), "r1"));
  assert.deepEqual(h.nudges, [WATCHDOG_LOOP_TEXT]);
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

test("repetição com SAÍDAS IDÊNTICAS detecta na terceira e só envia aviso após o fim do run (sem takeover)", () => {
  const h = harness();
  const args = 'cd /data/workspace/projects/codigofonte/biblioteca-global/projects/gerenteagentes/motor-v3/src; grep -n "X" a.ts';
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c1"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c1", "mesma saida"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c2"));
  h.watchdog.noteActivity(doneWithId("r1", "exec", "c2", "mesma saida"));
  h.watchdog.noteActivity(reqWithId("r1", "exec", args, "c3"));
  // Durante o run ativo: nenhum abort e nenhum chat.send (apenas evento visual).
  assert.deepEqual(h.aborts, []);
  assert.deepEqual(h.nudges, []);
  assert.equal(h.events[0]?.action, "loop-detected");
  // Encerrado o run, o aviso é enviado.
  h.watchdog.noteChat(chatEvent("final", finalWith("Concluído."), "r1"));
  assert.deepEqual(h.nudges, [WATCHDOG_LOOP_TEXT]);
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

// ── Isolamento do Motor v3, loop adiado em error/aborted/cancel e erro sem runId (2026-12-31) ──

test("isMotorManagedSession identifica chaves do Motor v3 (canônicas e curtas) sem falso positivo em agentId com hífen", () => {
  for (const key of [
    "dev-qwen4-task-p2-1410-s2515",
    "agent:programador-senior:dev-qwen4-task-p2-1410-s2515",
    "agent:analista:analysis-qwen4-35b-a3b-cpu-task-p2-1428",
    "agent:analista:analysis-baseline-fix-123",
    "agent:analista:analysis-monitor-5441",
    "agent:analista:review-qwen4-2515-r1",
    "agent:monitor:postdeploy-batch-1",
    "agent:monitor:monitor-block-5441",
    "agent:programador-senior:baseline-fix-sub-9",
    "motor-v3:task-123",
    "agent:dev:motor-v3:task-123",
  ]) {
    assert.equal(isMotorManagedSession(key), true, `deveria reconhecer como sessão do Motor: ${key}`);
  }
  for (const key of [
    "agent:jarbas:main",
    "agent:devops:main",
    "agent:monitor:main",
    "agent:monitor-geral:chat-1",
    "agent:programador-pleno:chat-interativo",
    "***",
  ]) {
    assert.equal(isMotorManagedSession(key), false, `não deveria marcar sessão interativa como Motor: ${key}`);
  }
});

test("sessões gerenciadas pelo Motor v3 são ignoradas pelo watchdog (nem loop-nudge nem error-resume)", () => {
  const h = harness();
  const motorKey = "agent:programador-senior:dev-qwen4-task-p2-1410-s2515";
  const analysisKey = "agent:analista:analysis-qwen4-35b-a3b-cpu-task-p2-1428";
  for (let i = 1; i <= 7; i += 1) {
    h.watchdog.noteActivity({ ...toolEvent("r1", "exec", "npm test", i), sessionKey: motorKey });
  }
  h.watchdog.noteChat({ runId: "r1", sessionKey: motorKey, seq: 1, state: "final", ...finalWith("ok") } as ChatEvent);
  h.watchdog.noteChat({ runId: "r2", sessionKey: analysisKey, seq: 1, state: "error", errorKind: "unknown" } as ChatEvent);
  h.runScheduled();
  assert.equal(h.events.length, 0);
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.nudges.length, 0);
  assert.equal(h.aborts.length, 0);
  assert.equal(h.watchdog.sessionCount(), 0);
});

test("loop adiado em run que termina em error é mesclado ao nudge de retomada; aborted entrega o aviso na hora; cancelPending descarta", () => {
  // 1) loop + error → 1 único nudge mesclando retomada + aviso de loop
  const h1 = harness();
  h1.watchdog.noteActivity(reqWithId("r1", "exec", "ls", "c1"));
  h1.watchdog.noteActivity(doneWithId("r1", "exec", "c1", "out"));
  h1.watchdog.noteActivity(reqWithId("r1", "exec", "ls", "c2"));
  h1.watchdog.noteActivity(doneWithId("r1", "exec", "c2", "out"));
  h1.watchdog.noteActivity(reqWithId("r1", "exec", "ls", "c3"));
  assert.equal(h1.nudges.length, 0);
  h1.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "r1"));
  // O timer de hang armado na primeira tool-request é CANCELADO quando o turno termina em erro —
  // o que importa é restar exatamente UM timer ATIVO (a retomada mesclada), sem chat.send duplicado.
  assert.equal(h1.scheduled.filter((entry) => !entry.cancelled).length, 1);
  h1.runScheduled();
  assert.equal(h1.nudges.length, 1);
  assert.match(h1.nudges[0] ?? "", new RegExp(WATCHDOG_NUDGE_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(h1.nudges[0] ?? "", new RegExp(WATCHDOG_LOOP_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  // 2) loop + aborted (critério 2): turno encerrado pelo abort ⇒ aviso ADIADO é entregue na hora,
  //    com a cota RESUME_MAX compartilhada; o final subsequente NÃO entrega duplicado.
  const h2 = harness();
  h2.watchdog.noteActivity(reqWithId("r2", "exec", "ls", "c1"));
  h2.watchdog.noteActivity(doneWithId("r2", "exec", "c1", "out"));
  h2.watchdog.noteActivity(reqWithId("r2", "exec", "ls", "c2"));
  h2.watchdog.noteActivity(doneWithId("r2", "exec", "c2", "out"));
  h2.watchdog.noteActivity(reqWithId("r2", "exec", "ls", "c3"));
  h2.watchdog.noteChat(chatEvent("aborted", {}, "r2"));
  assert.deepEqual(h2.nudges, [WATCHDOG_LOOP_TEXT]);
  h2.watchdog.noteChat(chatEvent("final", finalWith("ok"), "r2"));
  assert.equal(h2.nudges.length, 1); // pendência já consumida no aborted — sem segundo chat.send

  // 3) loop + cancelPending (usuário enviou mensagem) → descarta o aviso adiado
  const h3 = harness();
  h3.watchdog.noteActivity(reqWithId("r3", "exec", "ls", "c1"));
  h3.watchdog.noteActivity(doneWithId("r3", "exec", "c1", "out"));
  h3.watchdog.noteActivity(reqWithId("r3", "exec", "ls", "c2"));
  h3.watchdog.noteActivity(doneWithId("r3", "exec", "c2", "out"));
  h3.watchdog.noteActivity(reqWithId("r3", "exec", "ls", "c3"));
  h3.watchdog.cancelPending(KEY);
  h3.watchdog.noteChat(chatEvent("final", finalWith("ok"), "r3"));
  assert.equal(h3.nudges.length, 0);
});

test("frame error SEM runId após final sem novo run é ignorado (ruído tardio); com novo run ativo continua cutucando", () => {
  const h = harness();
  const t0 = 100_000;
  h.watchdog.noteChat(chatEvent("final", finalWith("Resposta entregue."), "r1"), t0);
  // 1 minuto depois, sem novo delta/atividade: erro tardio sem runId → ignora
  h.watchdog.noteChat({ sessionKey: KEY, seq: 2, state: "error", errorKind: "unknown" } as ChatEvent, t0 + 60_000);
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.events.filter((event) => event.action === "error-resume-skipped").length, 1);

  // Novo run inicia (delta) e falha sem runId → cutuca normalmente
  h.watchdog.noteChat({ runId: "r2", sessionKey: KEY, seq: 3, state: "delta" } as ChatEvent, t0 + 70_000);
  h.watchdog.noteChat({ sessionKey: KEY, seq: 4, state: "error", errorKind: "timeout" } as ChatEvent, t0 + 75_000);
  assert.equal(h.scheduled.length, 1);
  // Erro duplicado sem runId 2s depois → deduplicado (não agenda segundo timer nem bypassa context_length)
  h.watchdog.noteChat({ sessionKey: KEY, seq: 5, state: "error" } as ChatEvent, t0 + 77_000);
  assert.equal(h.scheduled.length, 1);
});

test("context_length SEM runId seguido de segundo error SEM runId não burla o skip", () => {
  const h = harness();
  const t0 = 200_000;
  h.watchdog.noteChat({ sessionKey: KEY, seq: 1, state: "error", errorKind: "context_length" } as ChatEvent, t0);
  h.watchdog.noteChat({ sessionKey: KEY, seq: 2, state: "error" } as ChatEvent, t0 + 2_000);
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.events.filter((event) => event.action === "error-resume").length, 0);
  assert.equal(h.events.filter((event) => event.action === "error-resume-skipped").length, 1);
});
// ── Timer de hang duro (porta d18542f do painel): run ativo sem término por HANG_TIMEOUT_MS → abort + nudge ──

// ── Critérios 2 e 4 (porta d18542f do painel): nudge no aborted com cota + guarda de runId divergente ──

test("aborted entrega o aviso adiado respeitando a cota RESUME_MAX compartilhada", () => {
  // O detector exige repetição da MESMA assinatura ferramenta+args COM evidência de saída
  // idêntica (sem saídas diferentes o agente está trabalhando — ver suíte existente).
  const armLoop = (h: Harness, runId: string): void => {
    const args = "grep -rn 'TODO' src";
    h.watchdog.noteActivity(reqWithId(runId, "exec", args, `${runId}-c0`));
    h.watchdog.noteActivity(doneWithId(runId, "exec", `${runId}-c0`, "saida-igual"));
    h.watchdog.noteActivity(reqWithId(runId, "exec", args, `${runId}-c1`));
    h.watchdog.noteActivity(doneWithId(runId, "exec", `${runId}-c1`, "saida-igual"));
    h.watchdog.noteActivity(reqWithId(runId, "exec", args, `${runId}-c2`));
  };

  // Cota esgotada por retomadas automáticas anteriores ⇒ abort NÃO envia o aviso e sinaliza o teto.
  const hQuota = harness();
  hQuota.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "rx"), 1_000);
  hQuota.runScheduled(); // tentativa 1 da janela (RESUME_DELAY_MS=5s não importa: tempo fake)
  assert.equal(hQuota.nudges.length, 1); // NUDGE de retomada
  hQuota.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "ry"), 2_000);
  hQuota.runScheduled(); // tentativa 2 — cota RESUME_MAX=2 agora cheia
  assert.equal(hQuota.nudges.length, 2);
  armLoop(hQuota, "rz"); // novo loop armado com a cota já no teto
  assert.ok(hQuota.events.some((event) => event.action === "loop-detected"));
  hQuota.watchdog.noteChat(chatEvent("aborted", {}, "rz"), 3_000);
  assert.equal(hQuota.nudges.length, 2); // abort NÃO envia — teto de continuações compartilhado
  assert.equal(
    hQuota.events.filter((event) => event.action === "error-resume-skipped").some((event) => (event.reason ?? "").includes("Teto de continuações automáticas")),
    true,
    "deve sinalizar o teto ao descartar o aviso adiado no aborted",
  );

  // Cota livre ⇒ abort entrega exatamente um WATCHDOG_LOOP_TEXT.
  const hOk = harness();
  armLoop(hOk, "r-ok");
  assert.ok(hOk.events.some((event) => event.action === "loop-detected"));
  hOk.watchdog.noteChat(chatEvent("aborted", {}, "r-ok"), 1_000);
  assert.deepEqual(hOk.nudges, [WATCHDOG_LOOP_TEXT]);
});

// ── Cota RESUME_MAX no ramo FINAL (porta painel d6dd9e9^): o nudge de loop é verificado contra a
// janela compartilhada; retomadas por erro consomem slots da MESMA cota e o teto suprime com evento.

// Armar o detector exige repetição da MESMA assinatura ferramenta+args COM evidência de saída
// idêntica (sem saídas diferentes o agente está trabalhando — ver suíte existente).
const armFinalLoop = (h: Harness, runId: string): void => {
  const args = "grep -rn 'TODO' src";
  h.watchdog.noteActivity(reqWithId(runId, "exec", args, `${runId}-c0`));
  h.watchdog.noteActivity(doneWithId(runId, "exec", `${runId}-c0`, "saida-igual"));
  h.watchdog.noteActivity(reqWithId(runId, "exec", args, `${runId}-c1`));
  h.watchdog.noteActivity(doneWithId(runId, "exec", `${runId}-c1`, "saida-igual"));
  h.watchdog.noteActivity(reqWithId(runId, "exec", args, `${runId}-c2`));
};

test("retomadas por erro esgotam a janela compartilhada; final do loop armado é suprimido com evento explicativo", () => {
  // Cota livre ⇒ final do run armado entrega exatamente 1 WATCHDOG_LOOP_TEXT.
  const hFree = harness();
  armFinalLoop(hFree, "rA");
  assert.ok(hFree.events.some((event) => event.action === "loop-detected"));
  hFree.watchdog.noteChat(chatEvent("final", finalWith("Terminei."), "rA"), 3_000);
  assert.deepEqual(
    hFree.nudges.filter((message) => message === WATCHDOG_LOOP_TEXT),
    [WATCHDOG_LOOP_TEXT],
    "com cota livre o ramo final deve entregar o aviso adiado uma única vez",
  );

  // Cota esgotada por retomadas anteriores (RESUME_MAX=2 na janela de RESUME_WINDOW_MS)
  // ⇒ final do run armado NÃO nudga e sinaliza o bloqueio como skip.
  const hQuota = harness();
  hQuota.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "rx"), 1_000);
  hQuota.runScheduled(); // tentativa 1 da janela
  hQuota.watchdog.noteChat(chatEvent("error", { errorKind: "timeout" }, "ry"), 2_000);
  hQuota.runScheduled(); // tentativa 2 — teto cheio a partir de agora
  assert.equal(hQuota.nudges.length, 2);
  armFinalLoop(hQuota, "rz");
  assert.ok(hQuota.events.some((event) => event.action === "loop-detected"));
  hQuota.watchdog.noteChat(chatEvent("final", finalWith("Outro resultado."), "rz"), 3_000);
  assert.equal(
    hQuota.nudges.filter((message) => message === WATCHDOG_LOOP_TEXT).length,
    0,
    "cota cheia no ramo final não pode enviar loop-nudge",
  );
});

// ── Critério 4: frames de erro COM/Sem runId divergente após turno concluído ──
// Decisão canônica da porta adee9b8 do painel: a cascata de ruído por "sessão + final recente"
// vale SOMENTE para frames SEM runId. Erros COM runId nunca visto seguem o pipeline legado
// (dedupe handledErrorRunIds/finalRunIds + cota RESUME_MAX) — um erro real de run que ainda não
// entregou final NÃO pode ser silenciado só porque outro run terminou antes.

test("erro COM runId DIFERENTE do último final não é silenciado pela cascata pós-final; dedupe por runId segue valendo", () => {
  const t0 = 700_000;

  // Erro com runId nunca visto chega logo após final de OUTRO run ⇒ pane potencial REAL:
  // agendamento normal (não suprimido pela janela temporal).
  const h = harness();
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto."), "ra"), t0);
  h.watchdog.noteChat({ sessionKey: KEY, seq: 2, state: "error", errorKind: "timeout", errorMessage: "boom", runId: "rb-divergente" } as ChatEvent, t0 + 60_000);
  assert.equal(h.scheduled.length, 1); // retomada AGENDADA — erro com runId não foi silenciado
  h.runScheduled();
  assert.deepEqual(h.nudges, [WATCHDOG_NUDGE_TEXT]);
});

test("hang de 5min dispara abortRun + nudge uma única vez (e reinvocar o callback não repete)", async () => {
  const h = harness();
  h.watchdog.noteActivity(toolEvent("r1", "exec", "ls -la /tmp", 1));
  assert.equal(h.scheduled.length, 1); // armou o timer de hang na primeira tool request do ciclo
  const rawCallback = h.scheduled[0]!.fn;
  rawCallback();
  rawCallback(); // reinvocação manual NÃO pode repetir abort/nudge (disparo único)
  await new Promise((resolve) => setTimeout(resolve, 20)); // flush: sendNudge roda no .then() do abortRun
  assert.deepEqual(h.aborts.map((entry) => entry.sessionKey), [KEY]);
  assert.equal(h.nudges.filter((message) => message === WATCHDOG_NUDGE_TEXT).length, 1);
});

test("turno encerrado antes do prazo mata o hang; NOVO runId invalida o timer obsoleto e reagenda", () => {
  // final chega antes dos 5 min ⇒ hang cancelado, nada dispara depois.
  const h = harness();
  h.watchdog.noteActivity(toolEvent("r1", "exec", "ls -la /tmp", 1));
  h.watchdog.noteChat(chatEvent("final", finalWith("Pronto."), "r1"));
  h.runScheduled();
  assert.equal(h.aborts.length, 0);
  assert.equal(h.nudges.length, 0);

  // novo runId no meio do ciclo: timer antigo vira obsoleto (epoch avança) e um novo é agendado.
  const h2 = harness();
  h2.watchdog.noteActivity(toolEvent("ra", "exec", "sleep 999", 1));
  h2.watchdog.noteActivity(toolEvent("rb", "exec", "sleep 888", 2));
  const activeHangs = h2.scheduled.filter((entry) => !entry.cancelled);
  assert.equal(activeHangs.length, 1); // só o timer do rb está vivo
  for (const entry of h2.scheduled) if (!entry.cancelled) entry.fn();
  assert.deepEqual(h2.aborts.map((entry) => entry.runId), ["rb"]); // abort referencia o run CORRENTE, não o obsoleto ra
});

// ── Ampliação porta painel d6dd9e9^: payload/timing exatos do hang + cancelamentos por atividade/terminal ──

test("hang dispara exatamente HANG_TIMEOUT_MS depois com payload {sessionKey,runId} + nudge único", async () => {
  const h = harness();
  h.watchdog.noteActivity(toolEvent("rH", "exec", "cmd-rH", 1));
  assert.equal(h.scheduled.length, 1);
  assert.equal(
    h.scheduled[0]!.ms,
    HANG_TIMEOUT_MS,
    "o timer de hang deve usar a constante exportada HANG_TIMEOUT_MS (5 min)",
  );
  h.runScheduled(); // dispara o callback do hang (abort é fire-and-forget)
  await flush();
  // tool request não carrega agentId (contrato ChatActivityEvent) ⇒ payload mínimo correto:
  assert.deepEqual(h.aborts, [{ sessionKey: KEY, runId: "rH" }]);
  assert.deepEqual(h.nudges.filter((message) => message === WATCHDOG_NUDGE_TEXT), [WATCHDOG_NUDGE_TEXT]);
});

test("delta ou resultado de ferramenta antes do timeout cancela o hang; zero abort e zero nudge", () => {
  // delta chegando ⇒ run vivo ⇒ timer morto
  const hDelta = harness();
  hDelta.watchdog.noteActivity(toolEvent("rD", "exec", "sleep 999", 1));
  hDelta.watchdog.noteChat(chatEvent("delta", {}, "rD"));
  assert.equal(hDelta.scheduled[0]?.cancelled, true);
  hDelta.runScheduled();
  assert.equal(hDelta.aborts.length, 0);
  assert.equal(hDelta.nudges.length, 0);

  // resultado de ferramenta (atividade posterior) também mata o ciclo pendente.
  const hTool = harness();
  hTool.watchdog.noteActivity(toolEvent("rT", "exec", "sleep 999", 1));
  hTool.watchdog.noteActivity(resultEvent("rT", 5_000));
  assert.equal(
    hTool.scheduled.filter((item) => !item.cancelled).length,
    0,
    "atividade tool deve cancelar o hang sem reagendar um novo ciclo",
  );
});

test("callback órfão do timer antigo não dispara abort/nudge obsoleto após novo runId agendado", async () => {
  const h = harness();
  h.watchdog.noteActivity(toolEvent("rOld", "exec", "cmd-old", 1));
  const oldTimer = h.scheduled[0]!;
  // tool request de outro runId ⇒ epoch avança e agenda novo ciclo; handle antigo é cancelado.
  h.watchdog.noteActivity(toolEvent("rNew", "exec", "cmd-new", 2));
  assert.equal(oldTimer.cancelled, true);

  // Callback ORFÃO do timer antigo (mesmo se clearTimer não fosse respeitado): epoch divergente ⇒ nada dispara.
  oldTimer.fn();
  await flush();
  assert.deepEqual(h.aborts, []);
  assert.deepEqual(h.nudges, []);

  // Só o timer vigente (do rNew) pode disparar — com sessionKey/runId corretos.
  for (const entry of h.scheduled) if (!entry.cancelled) entry.fn();
  await flush();
  assert.deepEqual(h.aborts, [{ sessionKey: KEY, runId: "rNew" }]);
});
