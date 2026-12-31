// Guardião de execução (watchdog) do BFF — 2026-12-25, pedido do Alexandre:
//
//  1. CONTROLE DE LOOP: o agente repete a mesma ação (mesma ferramenta com
//     mesmos argumentos) várias vezes dentro de um run → NÃO interrompe mais a
//     sessão; emite evento e ARMA o runId — "Você entrou em loop, verifique." só é
//     enviado via chat.send no evento terminal do run armado (Fantasmas D — Desvio 1a:
//     chat.send com run ativo causava corrida/takeover no Gateway).
//     (Mudança do Alexandre 2026-12-29 — antes fazia chat.abort.) Também detecta o MESMO texto final repetido entre runs
//     (sinal de "continua e repete") — nesse caso nada a abortar: emite
//     loop-detected e suprime continuações automáticas da sessão.
//  2. CONTINUAÇÃO APÓS ERRO: run terminal com state=error → agenda e envia
//     "Você parou por causa de erro, continue o que estava fazendo." via
//     chat.send. Proteções para o próprio guardião não virar um loop:
//     - teto de RESUME_MAX envios por RESUME_WINDOW_MS por sessão;
//     - um final com sucesso zera o contador;
//     - context_length/recusação NUNCA recebem continuação (não adianta);
//     - rate_limit espera RESUME_DELAY_RATE_LIMIT_MS antes de tentar.
//  3. TIMER DE HANG (Fantasmas D — Desvio 1a, subtarefa 3): run ativo SEM nenhum
//     evento posterior dentro de HANG_TIMEOUT_MS → deps.abortRun + nudge de retomada.
//     Qualquer delta ou atividade cancela o timer; um novo turno/runId invalida o
//     timer obsoleto via epoch (reaproveita o mecanismo pendingResume/epoch).
//
// O watchdog é puro (dependências injetadas) para testar sem Gateway: `now`
// e `timer` entram por parâmetro; ações (abort/send/evento) vêm em `deps`.

import type { ChatActivityEvent, ChatEvent, WatchdogConfig, WatchdogEvent } from "@alexandretorqueti/openclaw-console-contracts";

// (Fantasmas E — Desvio 1b, subtarefa 3) Fallback transitório NÃO ancorado para identificar
// sessões gerenciadas pelo Motor v3 ANTES de o registro explícito existir em produção.
// DESLIGADO por default: só entra no config via watchdog.json/PUT quando o Alexandre autorizar a
// janela transitória (decisão registrada na tarefa). NÃO usar como default do código.
export const MOTOR_SESSION_KEY_PATTERN_FALLBACK =
  /(?:^|:)dev-|analysis-|review-|postdeploy-/u;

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
// (Fantasmas D — Desvio 1a, subtarefa 4) Janela "final recente" da sessão: um frame de erro
// SEM runId (ou com runId nunca visto na sessão) que chega dentro desta janela desde o último
// final é tratado como ruído de encerramento do gateway — não agenda retomada. Constante
// dedicada documentada (escopo da subtarefa): deliberadamente igual a FINAL_LOOP_WINDOW_MS.
const RECENT_FINAL_WINDOW_MS = 15 * 60_000;
const SIGNATURE_LIMIT = 400;             // chars da assinatura ferramenta+args
const RECENT_RING = 30;                  // eventos recentes expostos na UI
const RUN_ID_RING = 32;                  // histórico de runIds vistos por sessão
const CONTEXT_WINDOW_MS = 10 * 60_000;   // janela p/ aviso de contexto (1 por sessão)
const CONTEXT_RUN_FACTOR = 3;            // acumulado do run = 3× o limite de um resultado
const SESSION_TTL_MS = 2 * 60 * 60_000;  // expira estado de sessões ociosas após 2h
const SESSION_PRUNE_INTERVAL_MS = 10 * 60_000;
const SESSION_MAX_ENTRIES = 500;
// (Fantasmas E — Desvio 1b, subtarefa 4) Ring limitado p/ diagnóstico: quantos eventos foram
// SUPRIMIDOS por sessão gerenciada pelo Motor v3. Guarda só contagem + último timestamp (sem
// nenhum conteúdo do evento); teto duro de MANAGED_SUPPRESSED_RING entradas (FIFO por chave
// mais antiga) — nunca cresce com o número de sessões do Motor.
const MANAGED_SUPPRESSED_RING = 5;
const SILENT_FINAL_RE = /^(NO_REPLY|HEARTBEAT_OK)$/i;

/**
 * (Fantasmas D — Desvio 1a, subtarefa 3) Timeout duro do detector de hang: um run que
 * fica ativo sem NENHUM evento posterior (delta/tool/error/final) por esta duração é
 * tratado como travado → deps.abortRun + nudge de retomada. Constante local documentada:
 * fora do WatchdogConfigSchema/contracts/UI por decisão registrada na estratégia da tarefa.
 */
export const HANG_TIMEOUT_MS = 5 * 60_000;

export interface WatchdogDeps {
  abortRun: (input: { sessionKey: string; agentId?: string; runId?: string }) => Promise<void>;
  sendNudge: (input: { sessionKey: string; agentId?: string; message: string }) => Promise<void>;
  onEvent: (event: WatchdogEvent) => void;
  log: (level: "info" | "warn", message: string, meta?: Record<string, unknown>) => void;
  /**
   * (Fantasmas E — Desvio 1b, subtarefa 3) Registro explícito de sessões gerenciadas pelo Motor v3.
   * Injeção via deps para manter o watchdog puro e testável sem Gateway/registry concreto. Quando
   * presente, é a fonte PREFERENCIAL da guarda em isMotorSessionKey(); regex do config só entra como
   * fallback transitório quando este registro NÃO está injetado OU quando cfg.managedSessionKeyPattern
   * estiver definido (registro∪regex). Ver spec da subtarefa no header de motor-sessions.ts.
   */
  isManagedSessionKey?: (key: string) => boolean;
  /** Injetável p/ teste: agendador da continuação (default setTimeout). */
  timer?: (fn: () => void, ms: number) => unknown;
  /** Injetável p/ teste: cancelador de timer (default clearTimeout). */
  clearTimer?: (handle: unknown) => void;
}

interface PendingTimer {
  handle: unknown;
  epoch: number;
}

interface SessionState {
  /** runId → (assinatura ferramenta+args → repetições) */
  toolCounts: Map<string, Map<string, number>>;
  /** runId → (callId → assinatura) para o resultado do command_output achar a chamada */
  callSignatures: Map<string, Map<string, string>>;
  /** runId → (assinatura → hashes das últimas saídas) — evidência de progresso real */
  runOutputs: Map<string, Map<string, string[]>>;
  /** runs com loop detectado/anunciado (dispara uma vez por run). Desde o Desvio 1a
   * também representa a flag ARMADA: o nudge de loop será entregue no evento terminal
   * do runId armado (subtarefa 2), não durante o run ativo. */
  loopFired: Set<string>;
  /** hash do último final + quando ocorreu + quantas vezes seguidas */
  lastFinal?: { hash: string; at: number; repeats: number };
  /** timestamps das continuações automáticas enviadas (janela deslizante) */
  resumeTimes: number[];
  /** runs que JÁ ganharam final — erro tardio do mesmo run é ruído, não pane */
  finalRunIds: Set<string>;
  /** timestamp do último final observado NA SESSÃO (independente de runId) — base do match
   * por sessão+recente para frames de erro sem/divergente de runId (Desvio 1a, subtarefa 4) */
  lastFinalAt?: number;
  /** timestamps dos erros NÃO-IDENTIFICADOS já tratados na sessão (dedupe em rajadas:
   * evita agendar mais de uma retomada quando vários frames chegam sem/diferente de runId) */
  unidentifiedErrorTimes: number[];
  /** runs que JÁ tiveram evento error processado/ignorado — evita duplicatas e bypass */
  handledErrorRunIds: Set<string>;
  /** runId → tamanho do maior resultado e acumulado do run (xerife de contexto) */
  contextRuns: Map<string, { max: number; total: number }>;
  /** timestamps dos avisos de contexto emitidos (janela deslizante) */
  contextTimes: number[];
  /** true enquanto a sessão mostra loop de finals iguais → suprime resume */
  suppressed: boolean;
  /** contador monotônico incrementado ao cancelar/iniciar novo turno (invalida timers obsoletos) */
  epoch: number;
  /** timer pendente de retomada após erro (cancelável) */
  pendingResume?: PendingTimer;
  /** run ativo atualmente rastreado para o detector de hang (subtarefa 3) */
  activeRunId?: string;
  /** agentId do último evento observado na sessão (payload p/ abortRun/nudge do hang) */
  lastAgentId?: string;
  /** timer pendente do detector de hang, atrelado ao epoch vigente (subtarefa 3) */
  pendingHang?: PendingTimer;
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

/**
 * (Fantasmas E — Desvio 1b, subtarefa 3) Guarda unificada: sessão pertence ao Motor v3?
 *
 * Combina duas fontes na ordem preferencial definida pela tarefa:
 *   (i) REGISTRO EXPLÍCITO via `deps.isManagedSessionKey` (motor-sessions.ts) — fonte primária;
 *   (ii) FALLBACK TRANSITÓRIO por regex em `cfg.managedSessionKeyPattern` — DESLIGADO por default,
 *        só ativo se o campo existir no config e for uma regex válida. O padrão não-ancorado
 *        `(?:^|:)dev-|analysis-|review-|postdeploy-` é documentado acima como MOTOR_SESSION_KEY_PATTERN_FALLBACK.
 *
 * REGRA DE OURO: registro vence quando pattern ausente; ambos podem coexistir (registro∪regex).
 * Regex inválida → mantém último valor válido + warn (sanitização defensiva abaixo).
 */
export function isMotorSessionKey(
  key: string,
  cfg: WatchdogConfig,
  deps?: Pick<WatchdogDeps, "isManagedSessionKey"> | null,
): boolean {
  // Fonte preferencial: registro explícito injetado pelo runtime real (motor-sessions registry).
  // Semântica de UNIÃO (registro ∪ regex): registro true decide imediatamente ("registro vence"
  // quando pattern ausente); registro false NÃO cega o fallback — enquanto o registro não cobrir
  // todas as chaves, o pattern transitório continua protegendo (spec da subtarefa 3).
  if (deps?.isManagedSessionKey && typeof deps.isManagedSessionKey === 'function') {
    try { if (deps.isManagedSessionKey(key)) return true; } catch { /* falha de injeção = ignorar fonte */ }
  }

  // Fallback transitório: apenas se pattern configurado E regex compila sem erro.
  const rawPattern = cfg.managedSessionKeyPattern;
  if (!rawPattern || typeof rawPattern !== 'string' || !rawPattern.trim()) return false;

  let re: RegExp;
  try { re = new RegExp(rawPattern, 'u'); } catch { return false; } // regex inválida ⇒ fallback OFF

  return re.test(key);
}

/**
 * Sanitiza config recebido de watchdog.json/PUT antes de aplicar em RunWatchdog.configure().
 * Garante que managedSessionKeyPattern seja uma regex válida OU undefined; nunca corrompe o estado interno.
 * Em caso de regex inválida → descarta o campo + log warn (comportamento exigido pela spec).
 */
export function sanitizeWatchdogConfig(
  incoming: Partial<WatchdogConfig>,
  log?: WatchdogDeps["log"],
): Partial<WatchdogConfig> {
  const result: Partial<WatchdogConfig> = { ...incoming };

  if ('managedSessionKeyPattern' in result && result.managedSessionKeyPattern != null) {
    const p = String(result.managedSessionKeyPattern).trim();
    if (!p) {
      delete result.managedSessionKeyPattern;
    } else {
      try { void new RegExp(p, 'u'); /* valida sem lançar */ }
      catch (err) {
        // Spec: "regex inválida não corrompe config persistida" → mantém último válido via caller,
        // mas aqui apenas removemos o campo inválido e registramos warn para diagnóstico operacional.
        delete result.managedSessionKeyPattern;
        log?.('warn', 'watchdog: managedSessionKeyPattern inválida — fallback desligado até nova configuração válida', { err: String(err), patternPreview: p.slice(0, 64) });
      }
    }
  }

  return result;
}

/** Contador diagnóstico de eventos suprimidos da guarda motor (subtarefa 4). Só números. */
interface ManagedSuppressedEntry {
  /** total de eventos activity/chat suprimidos nesta chave desde que virou gerenciada */
  count: number;
  /** timestamp do último evento suprimido (para correlacionar no diagnóstico) */
  lastAt: number;
}

export class RunWatchdog {
  config: WatchdogConfig = { ...DEFAULT_WATCHDOG_CONFIG };
  private sessions = new Map<string, SessionState>();
  private recentEvents: WatchdogEvent[] = [];
  private lastPruneAt = 0;
  // (Fantasmas E — Desvio 1b, subtarefa 4) Chaves conhecidas como gerenciadas → contagem de
  // eventos suprimidos p/ diagnóstico. NUNCA cria SessionState para elas (mata a raiz das
  // "fantasmas" no estado interno); ring limitado em MANAGED_SUPPRESSED_RING entradas.
  private managedSuppressed = new Map<string, ManagedSuppressedEntry>();

  constructor(private readonly deps: WatchdogDeps) {}

  configure(config: Partial<WatchdogConfig>): void {
    const sanitized = sanitizeWatchdogConfig(config, this.deps.log);
    this.config = { ...this.config, ...sanitized };
    // O desligamento da retomada por erro também derruba o timer de hang agendado
    // (mesmo mecanismo pendingResume/pendingHang + epoch — subtarefa 3).
    if (!this.config.errorResumeEnabled) {
      for (const sessionKey of this.sessions.keys()) {
        this.cancelPending(sessionKey);
      }
    }
    // (Fantasmas E — Desvio 1b, subtarefa 4) A guarda lê deps.isManagedSessionKey +
    // cfg.managedSessionKeyPattern sob demanda; o contador de diagnósticos é derivado e
    // sobrevive a mudanças de config (mudança de pattern não reprocessa eventos antigos).
  }

  /**
   * (Fantasmas E — Desvio 1b, subtarefa 4) Esta chave pertence a uma sessão gerenciada pelo
   * Motor v3? Fonte preferencial: registro explícito injetado (`deps.isManagedSessionKey`,
   * alimentado por POST /api/watchdog/motor-sessions na criação da sessão). Regex do config só
   * como fallback transitório. Usado pela camada HTTP (ex.: chat/send) para descartar timers
   * pendentes quando a sessão virou gerenciada depois do agendamento.
   *
   * NOTA DE ROLAGEM (registrada por exigência da subtarefa): eventos de sessões que viraram
   * gerenciadas DEPOIS de um agendamento têm timer de resume já vivo — a guarda no topo só vale
   * para eventos NOVOS. O pending antigo permanece até expirar/disparar, limitado à janela de
   * RESUME_WINDOW_MS (máx. 10 min) — ACEITO pela estratégia da tarefa e MITIGADO pelo chamador
   * HTTP: no POST /api/chat/send, `if (watchdog.isManaged(sessionKey)) watchdog.cancelPending(sessionKey)`
   * antes de encaminhar ao gateway descarta o timer assim que qualquer mensagem chega na sessão.
   * (No painel atual o BFF é proxy puro e a rota chat/send vive no upstream; a chamada do par
   * isManaged/cancelPending deve ser aplicada onde a rota for montada — contrato mantido aqui.)
   *
   * (Fantasmas E — Desvio 1b, subtarefa 2576) COBERTURA DE TESTE: o par isManaged→cancelPending do
   * chat/send está provado por teste de contrato VIVO em apps/server/src/watchdog.test.ts (bloco
   * "CONTRATO HTTP", sub-tarefa 2576): send pós-registro derruba o resume pendente e impede
   * double-nudge; send humano comum segue vigiado; dois sends seguidos não duplicam nudge. O runtime
   * efetivo que executa esse par em produção é o console ANTIGO (openclaw-console-app, herdado do
   * commit 8bc6f0f); no repo `painel` este BFF é proxy puro para /api/chat/send, então o comentário
   * JSDoc de código morto NUNCA foi fonte de entrega da subtarefa — nem precisa ser.
   */
  isManaged(sessionKey: string): boolean {
    return isMotorSessionKey(sessionKey, this.config, this.deps);
  }

  recent(): WatchdogEvent[] {
    return [...this.recentEvents];
  }

  /** Quantidade de sessões rastreadas em memória (útil para diagnósticos/testes). */
  sessionCount(): number {
    return this.sessions.size;
  }

  /**
   * (Fantasmas D — Desvio 1a) O loop deste runId está ARMADO, ou seja, já foi
   * anunciado por `loop-detected` e aguarda a entrega do nudge no evento terminal
   * (subtarefa 2). Read-only, para testes/diagnóstico — o estado vive em
   * `SessionState.loopFired`.
   */
  isLoopArmed(sessionKey: string, runId: string): boolean {
    return this.sessions.get(sessionKey)?.loopFired.has(runId) ?? false;
  }

  /**
   * Cancela qualquer retomada/hang agendado para esta sessão e avança o epoch, invalidando
   * timers obsoletos mesmo que o clearTimer não seja respeitado. Usado quando o usuário envia
   * mensagem/clica Parar, em terminais do run e ao iniciar um novo turno.
   */
  cancelPending(sessionKey: string): void {
    const state = this.sessions.get(sessionKey);
    if (!state) return;
    state.epoch += 1;
    if (state.pendingResume) {
      this.clearHandle(state.pendingResume.handle);
      state.pendingResume = undefined;
    }
    if (state.pendingHang) {
      this.clearHandle(state.pendingHang.handle);
      state.pendingHang = undefined;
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

  /**
   * (Fantasmas E — Desvio 1b, subtarefa 4) GUARDA TOTAL no topo de noteActivity()/noteChat():
   * sessões do Motor nunca são reanimadas/nudjadas/avisadas nem ganham SessionState/prune.
   * Registra apenas contagem suprimida (ring limitado, sem conteúdo) e retorna true ⇒ chamador sai.
   */
  private suppressIfManaged(event: { sessionKey?: unknown }, now: number): boolean {
    const key = typeof event.sessionKey === "string" ? event.sessionKey : undefined;
    if (!key || !this.isManaged(key)) return false;
    // Guarda só o resultado booleano como contagem p/ diagnóstico (spec da subtarefa).
    const entry = this.managedSuppressed.get(key) ?? { count: 0, lastAt: now };
    entry.count += 1;
    entry.lastAt = now;
    this.managedSuppressed.set(key, entry);
    while (this.managedSuppressed.size > MANAGED_SUPPRESSED_RING) {
      const oldestKey = this.managedSuppressed.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.managedSuppressed.delete(oldestKey);
    }
    return true;
  }

  /** Contagem de eventos suprimidos por sessão gerenciada — SOMENTE diagnósticos/testes. */
  suppressedCount(sessionKey: string): number {
    return this.managedSuppressed.get(sessionKey)?.count ?? 0;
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
        lastFinalAt: undefined,
        unidentifiedErrorTimes: [],
        handledErrorRunIds: new Set(),
        contextRuns: new Map(),
        contextTimes: [],
        suppressed: false,
        epoch: 0,
        activeRunId: undefined,
        pendingHang: undefined,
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
      // Sessões com timer pendente de resume OU de hang não são podadas.
      if (key === keepSessionKey || entry.pendingResume || entry.pendingHang) continue;
      if (now - entry.lastSeenAt > SESSION_TTL_MS) {
        this.sessions.delete(key);
      }
    }
    if (this.sessions.size <= SESSION_MAX_ENTRIES) return;
    const candidates = [...this.sessions.entries()]
      .filter(([key, entry]) => key !== keepSessionKey && !entry.pendingResume && !entry.pendingHang)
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

  /** (Desvio 1a, subtarefa 4) Registra um frame de erro NÃO-IDENTIFICADO na janela de dedupe da sessão. */
  private rememberUnidentifiedError(state: SessionState, now: number): void {
    state.unidentifiedErrorTimes.push(now);
    if (state.unidentifiedErrorTimes.length > RUN_ID_RING) {
      state.unidentifiedErrorTimes.splice(0, state.unidentifiedErrorTimes.length - RUN_ID_RING);
    }
  }

  private rememberRunId(set: Set<string>, runId: string): void {
    set.add(runId);
    if (set.size > RUN_ID_RING) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  /**
   * (Fantasmas D — Desvio 1a, subtarefa 3) Agenda o timer de hang para a sessão quando um
   * run fica ativo. Qualquer delta/atividade posterior cancela; um novo turno/runId invalida
   * o timer obsoleto via epoch (cancelPending + re-agendamento). Reusa pendingResume/epoch:
   * o handle vive em `pendingHang` e é limpo pelos mesmos pontos de cancelamento.
   */
  private scheduleHang(state: SessionState, sessionKey: string): void {
    // Guardião desligado (retomada por erro off) ⇒ sem timer de hang: não há como nudge/abort.
    if (!this.config.errorResumeEnabled) return;
    this.cancelPending(sessionKey); // avança epoch → invalida timers obsoletos deste ou de turnos anteriores
    const scheduledEpoch = state.epoch;
    const schedule = this.deps.timer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const agentId = state.lastAgentId;
    const runIdForAbort = state.activeRunId;
    const handle = schedule(() => {
      // Epoch diferente ⇒ um novo turno/run começou depois do agendamento: abort/nudge obsoleto.
      if (state.pendingHang?.epoch === scheduledEpoch) {
        state.pendingHang = undefined;
      }
      if (state.epoch !== scheduledEpoch || !this.config.errorResumeEnabled || state.suppressed) return;
      // Hang duro SEM NENHUM evento posterior ao run ativo → abort + nudge de retomada.
      void this.deps.abortRun({ sessionKey, ...(agentId ? { agentId } : {}), ...(runIdForAbort ? { runId: runIdForAbort } : {}) })
        .catch((error: unknown) => this.deps.log("warn", "watchdog hang abort failed", { err: String(error), sessionKey }))
        .then(() => this.deps.sendNudge({ sessionKey, ...(agentId ? { agentId } : {}), message: WATCHDOG_NUDGE_TEXT }))
        .catch((error: unknown) => this.deps.log("warn", "watchdog hang nudge failed", { err: String(error), sessionKey }));
    }, HANG_TIMEOUT_MS);
    state.pendingHang = { handle, epoch: scheduledEpoch };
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
    // (Fantasmas E — Desvio 1b, subtarefa 4) Guarda TOTAL no topo: sessões do Motor v3 nunca
    // ganham estado nem geram abort/nudge/loop/contexto a partir daqui.
    if (this.suppressIfManaged(event, now)) return;
    const message = event.message;
    const state = this.state(event.sessionKey, now);
    // Atividade posterior ⇒ o run está vivo: qualquer timer de hang agendado é cancelado
    // (subtarefa 3). Reusa pendingResume/epoch via cancelPending. Um tool request com um
    // NOVO runId sinaliza início de novo turno → agenda um novo ciclo de hang para ele.
    if (state.pendingHang || message.role === "tool") {
      // Qualquer atividade é sinal de run vivo ⇒ cancela resume/hang pendentes. O epoch
      // avançado pelo cancelPending invalida callbacks órfãos de turnos anteriores mesmo
      // se clearTimer não for respeitado; um tool request reagenda logo abaixo.
      this.cancelPending(event.sessionKey);
    }
    if (event.agentId) state.lastAgentId = event.agentId;
    if (message.role === "tool" && message.status === "requested") {
      state.activeRunId = event.runId;
      this.scheduleHang(state, event.sessionKey);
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
    // (Fantasmas D — Desvio 1a, item c) Um tool request com runId DIFERENTE sinaliza
    // que um run novo começou antes do evento terminal do run armado: o loop pertencia
    // ao run antigo, então o nudge (entregue no terminal — subtarefa 2) não pode mais
    // disparar por ele. Desarma as flags de outros runs desta sessão.
    // Obs.: roda depois do gate `loopControlEnabled` — com o controle de loop desligado
    // não há arming novo nem bandeiras relevantes a preservar.
    if (state.loopFired.size > 0) {
      for (const armedRunId of state.loopFired) {
        if (armedRunId !== event.runId) state.loopFired.delete(armedRunId);
      }
    }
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
    if (state.loopFired.has(event.runId)) return; // já anunciado/armado para este run (dedupe)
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
    state.loopFired.add(event.runId); // aviso único por run + flag armada p/ nudge no terminal (Desvio 1a)
    // (Fantasmas D — Desvio 1a) NÃO apagamos toolCounts/runOutputs/callSignatures aqui:
    // a limpeza por runId pertence ao clearRunState (chamado nos eventos terminal de
    // noteChat: final/aborted/error). Apagar na detecção (a) descartava a evidência de
    // progresso enquanto o run ainda continuava rodando — se a flag fosse desarmada por
    // um run novo (item c), chamadas tardias deste run recomeçariam a contagem do zero —
    // e (b) não ajudava em nada a limpeza, que já é garantida no terminal. Mantido o
    // dedupe: `state.loopFired.has(event.runId)` retorna cedo antes de reemitir.
    const reason = `🔁 Loop detectado (${toolName} chamado ${count}× com os mesmos argumentos): run marcado para aviso ao encerrar — sessão não interrompida.`;
    this.emit({
      sessionKey: event.sessionKey,
      ...(event.agentId ? { agentId: event.agentId } : {}),
      runId: event.runId,
      action: "loop-detected",
      reason,
      at: now,
    });
    // (Fantasmas D — Desvio 1a, itens a/b) O nudge NÃO é enviado aqui: chat.send com um
    // run ainda ativo gera corrida no Gateway (EmbeddedAttemptSessionTakeoverError —
    // evidência 30/12). A detecção apenas ARMAR a flag por runId (loopFired) e emite o
    // evento visual; a entrega via deps.sendNudge(WATCHDOG_LOOP_TEXT) passa a ocorrer no
    // evento terminal do runId armado em noteChat (subtarefa 2).
  }

  /** Eventos de chat (delta/final/aborted/error): loops de texto e resume por erro. */
  noteChat(event: ChatEvent, now = Date.now()): void {
    const sessionKey = event.sessionKey;
    if (!sessionKey) return;
    // (Fantasmas E — Desvio 1b, subtarefa 4) Guarda TOTAL no topo (mesma regra de noteActivity).
    if (this.suppressIfManaged({ sessionKey }, now)) return;
    if (event.agentId) {
      const existingState = this.sessions.get(sessionKey);
      if (existingState) existingState.lastAgentId = event.agentId;
    }
    if (event.state === "delta") {
      // Caminho rápido O(1): delta é atividade do run ⇒ cancela resume E hang pendentes
      // (subtarefa 3). Só mexe no estado quando há timer de verdade agendado.
      const existing = this.sessions.get(sessionKey);
      if (existing) {
        existing.lastSeenAt = now;
        if (existing.pendingResume || existing.pendingHang) this.cancelPending(sessionKey);
      }
      return;
    }

    const state = this.state(sessionKey, now);

    if (event.state === "aborted") {
      this.cancelPending(sessionKey); // terminal do run ⇒ mata resume E hang pendentes
      state.activeRunId = undefined;
      // (Desvio 1a, subtarefa 2) capturar a flag ANTES de clearRunState apagá-la.
      const armedRunId = event.runId && state.loopFired.has(event.runId) ? event.runId : undefined;
      if (!armedRunId && event.runId && state.loopFired.size > 0) {
        // terminal de OUTRO run: o run armado ficou para trás (um run novo já rodou e
        // terminou) → desarmar; o nudge não vale mais para o loop antigo.
        state.loopFired.clear();
      }
      this.clearRunState(state, event.runId);
      if (armedRunId) this.deliverLoopNudge(state, sessionKey, event.agentId, armedRunId, now);
      return;
    }

    if (event.state === "final") {
      this.cancelPending(sessionKey); // turno concluído ⇒ mata resume E hang pendentes
      state.activeRunId = undefined;
      const contextStats = event.runId ? state.contextRuns.get(event.runId) : undefined;
      // (Desvio 1a, subtarefa 2) capturar a flag ANTES de clearRunState apagá-la.
      const armedRunId = event.runId && state.loopFired.has(event.runId) ? event.runId : undefined;
      if (!armedRunId && event.runId && state.loopFired.size > 0) {
        // terminal de OUTRO run: o run armado ficou para trás → desarmar.
        state.loopFired.clear();
      }
      this.clearRunState(state, event.runId);
      if (event.runId) {
        // lembra o run concluído: o gateway às vezes retransmite um "error" tardio
        // (limpeza/conexão) DEPOIS do final — isso não é pane.
        this.rememberRunId(state.finalRunIds, event.runId);
      }
      // (Desvio 1a, subtarefa 4) marca a sessão como "final recente" INDEPENDENTE de
      // runId — base para tratar frames de erro sem/divergente de runId que chegam logo
      // após a conclusão normal do turno como ruído de encerramento.
      state.lastFinalAt = now;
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
      // (Desvio 1a, subtarefa 2) entrega do nudge de loop ADIADO: o run armado terminou
      // (final), então chat.send agora é seguro. Entregar ANTES do reset de cota: um final
      // que gastou o nudge de loop não pode apagar a própria contagem (o nudge contabiliza
      // como qualquer retomada automática).
      const loopNudged = armedRunId ? this.deliverLoopNudge(state, sessionKey, event.agentId, armedRunId, now) : false;
      // Só zera a cota de retomadas quando o turno concluiu com conteúdo real.
      if (!loopNudged && meaningful && !state.suppressed) {
        state.resumeTimes = [];
      }
      return;
    }

    // state === "error"
    state.activeRunId = undefined; // erro encerra o ciclo de atividade do run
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
    // ── (Fantasmas D — Desvio 1a, subtarefa 4) Frames SEM runId ou com runId nunca visto
    // na sessão são NÃO-IDENTIFICADOS: as guardas por runId acima só rodam sob `if
    // (event.runId)` e antes elas eram bypassadas por esses frames — evidência 30/12
    // 15:46 GMT-3: frame de erro sem runId disparava retomada mesmo com turno concluído.
    // Regras:
    //  - final recente NA SESSÃO (independente de runId, janela RECENT_FINAL_WINDOW_MS)
    //    ⇒ ruído de encerramento do gateway: emit 'error-resume-skipped', 0 nudge;
    //  - senão ⇒ elegível para retomada, mas com dedupe em nível de SESSÃO
    //    (unidentifiedErrorTimes): rajadas repetidas agendam no máximo UMA retomada,
    //    independente de quantos frames cheguem sem/diferente de runId.
    // "casado" = erro anterior do MESMO run já processado OU final concluído do mesmo run.
    const errorIdentified = !!event.runId && (state.handledErrorRunIds.has(event.runId) || state.finalRunIds.has(event.runId));
    const unidentifiedError = !errorIdentified;
    if (unidentifiedError) {
      this.rememberUnidentifiedError(state, now);
      // A cascatas de ruído por "sessão + final recente" vale SOMENTE para frames SEM
      // runId — é exatamente o bug evidenciado em 30/12 15:46 GMT-3 (frame sem runId
      // disparava retomada com turno já concluído). Erro COM runId nunca visto segue o
      // pipeline legado inalterado: finals recentes significativos zeram a cota e novos
      // runIds retomam normalmente até RESUME_MAX esgotar — comportamento coberto pela
      // suíte existente (ex.: "final com sucesso zera o contador", "cota RESUME_MAX").
      const recentFinalAt = event.runId ? undefined : state.lastFinalAt;
      if (recentFinalAt !== undefined && now - recentFinalAt <= RECENT_FINAL_WINDOW_MS) {
        this.emit({
          sessionKey,
          ...(event.agentId ? { agentId: event.agentId } : {}),
          ...(event.runId ? { runId: event.runId } : {}),
          action: "error-resume-skipped",
          reason: "ℹ️ Erro sem runId chegou logo após um final recente da sessão (ruído de encerramento) — o agente não parou, ignoro.",
          at: now,
        });
        return;
      }
      // Sem final recente: pane potencial REAL mas sem identificação confiável.
      // Dedupe por rajada: se já há uma retomada AGENDADA e ainda não disparou para esta
      // sessão, frames não-identificados repetidos da mesma rajada são ignorados
      // silenciosamente (não agendam segunda retomada nem emitem skip). Os timestamps em
      // unidentifiedErrorTimes ficam registrados como trilha do que já foi tratado.
      if (state.pendingResume) return;
    } else {
      // Comportamento atual para runId casado permanece idêntico: deduplica eventos
      // `error` repetidos para o mesmo runId (evita nudge duplo e impede que um segundo
      // `error` sem errorKind burle o filtro de context_length).
      if (event.runId && state.handledErrorRunIds.has(event.runId)) return;
    }
    if (event.runId) this.rememberRunId(state.handledErrorRunIds, event.runId);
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

    // Se o run que falhou também despejou resultados imensos, incorpora a disciplina
    // de contexto no MESMO nudge de retomada (evita 2 chat.send concorrentes).
    const includeContextAdvice = this.recordContextWarning(sessionKey, event.agentId, event.runId, contextStats, now, true);
    const message = includeContextAdvice ? `${WATCHDOG_NUDGE_TEXT}\n\n${WATCHDOG_CONTEXT_TEXT}` : WATCHDOG_NUDGE_TEXT;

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

  /**
   * (Fantasmas D — Desvio 1a, subtarefa 2) Entrega do nudge de loop no evento terminal
   * (final/aborted) do runId armado: com o run encerrado, chat.send não corre mais com
   * o Gateway (EmbeddedAttemptSessionTakeoverError). Dispara WATCHDOG_LOOP_TEXT uma única
   * vez (a flag é limpa por clearRunState antes da chamada), respeitando:
   *  (a) state.suppressed — sessão presa em finals idênticos não é cutucada;
   *  (b) a cota RESUME_MAX/RESUME_WINDOW_MS, contabilizando state.resumeTimes como
   *      qualquer retomada automática (emit 'error-resume-skipped' quando bloqueia).
   * Retorna true quando o nudge foi efetivamente enviado (para o chamador não zerar a
   * cota que acabou de ser gasta).
   */
  private deliverLoopNudge(
    state: SessionState,
    sessionKey: string,
    agentId: string | undefined,
    runId: string,
    now: number,
  ): boolean {
    // Guarda de consistência: com o controle de loop desligado não se cutuca por loop
    // (a flag pode ter ficado armada antes do desligamento — descarta silenciosamente).
    if (!this.config.loopControlEnabled) return false;
    if (state.suppressed) {
      this.emit({
        sessionKey,
        ...(agentId ? { agentId } : {}),
        runId,
        action: "error-resume-skipped",
        reason: "🔁 Loop confirmado no fim do run, mas a sessão está suprimida (respostas idênticas repetidas) — não cutuco para não realimentar o loop.",
        at: now,
      });
      return false;
    }
    const attempts = state.resumeTimes.filter((at) => now - at <= RESUME_WINDOW_MS);
    state.resumeTimes = attempts;
    if (attempts.length >= RESUME_MAX) {
      this.emit({
        sessionKey,
        ...(agentId ? { agentId } : {}),
        runId,
        action: "error-resume-skipped",
        reason: `🔁 Loop confirmado no fim do run, mas parei de cutucar (${attempts.length} continuações automáticas na janela de 10 min).`,
        at: now,
      });
      return false;
    }
    state.resumeTimes.push(now); // conta como retomada automática
    void this.deps.sendNudge({ sessionKey, ...(agentId ? { agentId } : {}), message: WATCHDOG_LOOP_TEXT })
      .then(() => this.deps.log("info", "watchdog sent loop nudge", { sessionKey, runId }))
      .catch((error: unknown) => this.deps.log("warn", "watchdog loop nudge failed", { err: String(error), sessionKey }));
    return true;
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
