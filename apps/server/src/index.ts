import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { realpath } from "node:fs/promises";
import * as fs from "node:fs";
import { createReadStream } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { RouteHandlerMethod } from "fastify";
import fastifyStatic from "@fastify/static";
import { z, ZodError, type ZodType } from "zod";
import {
  AgentContextFileNameSchema, AgentContextFilesResponseSchema,
  ChatAbortRequestSchema, ChatHistoryQuerySchema, ChatMessageGetQuerySchema, ChatMessageGetResponseSchema, ChatSendRequestSchema, CreateSessionRequestSchema,
  CreateAgentRequestSchema, DeleteAgentRequestSchema, DeleteSessionRequestSchema, ForkSessionRequestSchema, GatewayStatusSchema, PatchSessionRequestSchema,
  ModelsResponseSchema,
  CronJobCreateRequestSchema, CronJobPatchRequestSchema,
  ProviderContainerActionRequestSchema, ProvidersResponseSchema, UpdateModelParamsRequestSchema,
  SessionSummarySchema, SessionSummariesResponseSchema,
  NotificationItemSchema, NotificationsResponseSchema,
  SessionChangedEventSchema, SessionsDescribeQuerySchema, SessionsQuerySchema,
  UpdateAgentContextFilesRequestSchema, UpdateAgentContextFilesResponseSchema, UpdateAgentRequestSchema,
  WatchdogConfigSchema, WatchdogStateSchema, WatchdogUpdateRequestSchema,
  type GatewayStatus,
  type SessionsResponse,
} from "@alexandretorqueti/openclaw-console-contracts";
import { GatewayClient, type GatewayConnectionStatus, type GatewayEventFrame } from "@alexandretorqueti/openclaw-gateway-client";
import { normalizeAgentEvent, normalizeAgents, normalizeChatEvent, normalizeHistory, normalizeMessage, normalizeSessions, record } from "./normalizers.js";
import { recoverOversizedMedia } from "./oversized-media.js";
import { applyStaleRunGuard, DEFAULT_STALE_RUN_MS } from "./stale-runs.js";
import {
  buildDeletePatch,
  buildProvisionPatch,
  extractWhatsappAccounts,
  mapLoginStartResult,
  mapLoginWaitResult,
  sanitizeAccountId,
  validateProvisionInput,
  type WhatsappProvisionInput,
} from "./whatsapp-channel.js";
import {
  buildChannelConfigPatch,
  buildChannelsOverview,
  sanitizeChannelId,
} from "./channels.js";
import { buildVramPatch, ollamaModelRef, readNumGpu, shouldApplyVramPatch } from "./vram.js";
import { providerIdOf, RunActivity } from "./activity.js";
import { RunWatchdog } from "./watchdog.js";
import {
  buildModelParamsPatch, classifyProvider, contextFromLaunchArgs, dockerContainerAction, dockerContainerCmd, dockerListContainers, dockerLogsStream,
  formatCmd, lmsLoadedModels, locationFromLaunchArgs, matchContainer, normalizeLmStudioModels, normalizeOpenAiModels, originOf,
  parsePrometheusMetrics, probeBaseUrl, slotsBusy, vllmMetrics,
  readProviderConfig, type DockerContainerInfo, type VllmMetrics,
} from "./providers.js";
import { loadOrCreateDeviceIdentity } from "./device-identity.js";
import { ensureProjectsLink } from "./workspace-project-link.js";
import { lookup as dnsLookup } from "node:dns/promises";
import { completionsUrl, createVoiceQueue, splitForSpeech, TTS_CHUNK_GAP_MS, createVoiceWarmer, isLocalHostUrl, isPhononModel, modelSizeBillion, pickSummaryModel, rewriteDockerHost, sanitizeSpeechText, summaryCandidates, usableApiKey, type LocalModelInfo } from "./voice.js";
import { buildPolishMessages, guardPolish, parsePolishOutput } from "./polish.js";
import { createLocalModelManager } from "./local-model.js";
import { captureScreenshot, captureWebcam } from "./screenshot.js";
import { createSttTranscriber } from "./stt.js";
import { createFaceClient } from "./face.js";
import { registerLmstudioProxy } from "./lmstudio-proxy.js";

const port = Number.parseInt(process.env.PORT ?? "47831", 10);
const gatewayUrl = process.env.OPENCLAW_GATEWAY_URL ?? "ws://openclaw:18789";
// Server local (LM Studio) — resumo por voz: API OpenAI-compatível
// (/v1/chat/completions) + estado dos modelos (/api/v0/models).
const lmstudioUrl = (process.env.OPENCLAW_LMSTUDIO_URL?.trim() || "http://127.0.0.1:12360").replace(/\/$/, "");
const lmstudioApiKey = process.env.OPENCLAW_LMSTUDIO_API_KEY?.trim() || "";
// TTS (fala) backend: container phonon-tts (gradium ptts-openai-server, porta
// 8880) — POST /v1/audio/speech, WAV 16-bit mono 24 kHz nativo do Phonon,
// vozes pt do catálogo oficial (Débora, Flávia, Manuela-Lu, Davi, Igor, Kauã...).
// Para outro backend, aponte OPENCLAW_TTS_URL/MODEL/VOICE/KEY. Não herda
// OPENCLAW_OLLAMA_URL: o Ollama foi descontinuado como backend de fala — o env
// dele segue servindo só a consulta de tamanho dos modelos ollama/* (/api/tags).
const ttsUrl = (process.env.OPENCLAW_TTS_URL?.trim() || "http://127.0.0.1:8880").replace(/\/$/, "");
const ollamaUrl = (process.env.OPENCLAW_OLLAMA_URL?.trim() || "http://127.0.0.1:11434").replace(/\/$/, "");
const ttsApiKey = process.env.OPENCLAW_TTS_API_KEY?.trim() || "";
const speechSummaryModel = process.env.OPENCLAW_SPEECH_SUMMARY_MODEL?.trim() || "qwen3.5-4b";
const ttsModel = process.env.OPENCLAW_TTS_MODEL?.trim() || process.env.OPENCLAW_PHONON_MODEL?.trim() || "models";
const ttsVoice = process.env.OPENCLAW_TTS_VOICE?.trim() || "Débora";
// Dois backends de voz coexistem no host: Phonon (8880, catálogo pt-BR, model
// "models") e Chatterbox (8004, vozes ".wav" + seed/language). O env OPENCLAW_TTS_URL
// continua sendo o backend padrão para os caminhos internos (reaquecimento etc.);
// a engine escolhida na tela de configurações roteia por porta, com override explícito.
const ttsChatterboxUrl = (process.env.OPENCLAW_TTS_CHATTERBOX_URL?.trim()
  || (ttsUrl.includes(":8004") ? ttsUrl : "http://127.0.0.1:8004")).replace(/\/$/, "");
const ttsPhononUrl = (process.env.OPENCLAW_TTS_PHONON_URL?.trim()
  || (ttsUrl.includes(":8880") ? ttsUrl : "http://127.0.0.1:8880")).replace(/\/$/, "");
const ttsPhononModel = process.env.OPENCLAW_TTS_PHONON_MODEL?.trim() || "models";
const ttsBaseFor = (engine?: "phonon" | "chatterbox") => (engine === "phonon" ? ttsPhononUrl : ttsChatterboxUrl);

// Fila única de voz (resumo + aquecimento) e fila própria de TTS: nunca dois
// pedidos de voz disputam o Ollama ao mesmo tempo.
const voiceQueue = createVoiceQueue();
const ttsQueue = createVoiceQueue();

// Runs de chat ativos vistos nos eventos do Gateway (runId → último delta).
// Usado para esperar a GPU livre antes de CARREGAR o modelo pequeno de resumo
// (carregamento com geração ativa disputa VRAM e causa evicção/ping-pong).
const activeRuns = new Map<string, number>();
function trackChatRun(event: { runId?: string; state: string }): void {
  if (!event.runId) return;
  if (event.state === "delta") activeRuns.set(event.runId, Date.now());
  else activeRuns.delete(event.runId);
}
setInterval(() => {
  const cutoff = Date.now() - 15 * 60_000;
  for (const [runId, seenAt] of activeRuns) if (seenAt < cutoff) activeRuns.delete(runId);
}, 60_000).unref?.();

async function waitForNoActiveRuns(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (activeRuns.size > 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 1_500));
  return activeRuns.size === 0;
}

// Modelos do server local (LM Studio) com estado (loaded/not-loaded), tipo e
// quantização — base para escolher o modelo do resumo (/api/v0/models).
async function localModels(): Promise<LocalModelInfo[]> {
  try {
    const response = await fetch(`${lmstudioUrl}/api/v0/models`, {
      headers: lmstudioApiKey ? { Authorization: `Bearer ${lmstudioApiKey}` } : {},
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return [];
    const payload = record(await response.json());
    const models = Array.isArray(payload.data) ? payload.data : [];
    return models.flatMap((value) => {
      const model = record(value);
      const id = typeof model.id === "string" && model.id.trim() ? model.id.trim() : undefined;
      if (!id) return [];
      return [{
        id,
        state: typeof model.state === "string" ? model.state : undefined,
        type: typeof model.type === "string" ? model.type : undefined,
        quantization: typeof model.quantization === "string" ? model.quantization : model.quantization === null ? null : undefined,
      }];
    });
  } catch { return []; }
}
const token = process.env.OPENCLAW_GATEWAY_TOKEN?.trim();
if (!token) throw new Error("OPENCLAW_GATEWAY_TOKEN is required");
const defaultAgentWorkspaceRoot = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT?.trim() || "/data/.openclaw";
const gatewayAgentWorkspaceRoot = process.env.OPENCLAW_GATEWAY_AGENT_WORKSPACE_ROOT?.trim() || "/data/workspace/projects/agentes";
const sharedProjectsPath = process.env.OPENCLAW_SHARED_PROJECTS_PATH?.trim() || "/data/workspace/projects";
const sessionWorkspaceRoot = process.env.OPENCLAW_SESSION_WORKSPACE_ROOT?.trim() || "/data/workspace/projects/agentes";

const deviceIdentity = loadOrCreateDeviceIdentity(process.env.OPENCLAW_DEVICE_IDENTITY_PATH ?? "/data/state/device.json");
const startedAt = Date.now();
const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    redact: ["req.headers.authorization"],
    serializers: {
      req(req) {
        return {
          method: req.method,
          url: typeof req.url === "string" ? req.url.replace(/([?&]token=)[^&\s]+/g, "$1***") : req.url,
          hostname: req.hostname,
        };
      },
    },
  },
});
// Ditado por voz: o front POSTa o blob cru do MediaRecorder (audio/webm opus,
// audio/mp4...). Sem parser próprio o Fastify rejeitaria esses content-types.
app.addContentTypeParser(
  ["audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/flac", "application/octet-stream"],
  { parseAs: "buffer" },
  (_request, body, done) => done(null, body),
);
const allowedCorsOrigin = (origin: string | undefined): boolean => {
  if (!origin) return false;
  if (origin === "https://ia.globaltecnologia.net") return true;
  if (origin === "https://openclaw-console.pages.dev") return true;
  if (origin.endsWith(".openclaw-console.pages.dev")) return true;
  if (origin === "https://openclaw-api.webconnect.com.br") return true;
  return false;
};
const buildCorsHeaders = (origin: string | undefined): Record<string, string> => {
  if (!allowedCorsOrigin(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin as string,
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
  };
};
app.addHook("onRequest", async (request, reply) => {
  const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
  for (const [key, value] of Object.entries(buildCorsHeaders(origin))) reply.header(key, value);
  if (request.method === "OPTIONS") { reply.code(204).send(); return; }
});
const consoleToken = process.env.OPENCLAW_CONSOLE_TOKEN?.trim();
if (!consoleToken) app.log.warn("OPENCLAW_CONSOLE_TOKEN is not set; /api endpoints are UNPROTECTED");
const extractConsoleToken = (request: FastifyRequest): string | undefined => {
  const auth = request.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const query = request.query as Record<string, unknown>;
  if (typeof query.token === "string") return query.token.trim();
  return undefined;
};
app.addHook("onRequest", async (request, reply) => {
  const path = request.url.split("?")[0];
  if (!path.startsWith("/api/")) return;
  if (!consoleToken) return;
  if (extractConsoleToken(request) !== consoleToken) {
    reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid or missing access token" } });
    return;
  }
});
const gateway = new GatewayClient({
  url: gatewayUrl,
  token,
  clientVersion: "0.1.0",
  locale: "pt-BR",
  userAgent: "@alexandretorqueti/openclaw-console-server/0.1.0",
  reconnect: true,
  deviceIdentity,
  scopes: ["operator.read", "operator.write", "operator.admin"],
});
let gatewayError: string | undefined;
const sseClients = new Set<NodeJS.WritableStream>();

function gatewayReady() {
  const scopes = gateway.serverHello?.auth.scopes ?? [];
  return gateway.connected && (scopes.includes("operator.read") || scopes.includes("operator.write") || scopes.includes("operator.admin"));
}
function status(): GatewayStatus {
  const hello = gateway.serverHello;
  const state = gateway.connectionState;
  const normalizedState = state === "connected" ? "connected" : state === "connecting" ? "connecting" : state === "reconnecting" ? "reconnecting" : state === "stopped" ? "disconnected" : "disconnected";
  return GatewayStatusSchema.parse({
    connected: gatewayReady(),
    state: gatewayReady() ? "connected" : gateway.connected ? "error" : gatewayError ? "error" : normalizedState,
    gatewayUrl: redactGatewayUrl(gatewayUrl),
    version: hello?.server.version,
    protocol: hello?.protocol,
    connectionId: hello?.server.connId,
    canAdmin: hello?.auth.scopes.includes("operator.admin") ?? false,
    defaultAgentWorkspaceRoot,
    uptimeMs: Date.now() - startedAt,
    checkedAt: Date.now(),
    ...(!gatewayReady() ? { error: gatewayError ?? (gateway.connected ? "Gateway connected without required operator scopes; device approval is pending" : "Gateway disconnected") } : {}),
  });
}
function redactGatewayUrl(value: string) {
  try { const url = new URL(value); url.username = ""; url.password = ""; for (const key of [...url.searchParams.keys()]) if (/token|password|secret|key/i.test(key)) url.searchParams.set(key, "***"); return url.toString(); }
  catch { return "gateway"; }
}
function sse(event: "chat" | "activity" | "status" | "sessions" | "model" | "watchdog", data: unknown) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) { try { client.write(frame); } catch { sseClients.delete(client); } }
}

// Preparação de modelos locais (LM Studio) antes do chat.send: carrega o modelo
// pedido e, se a carga falhar por falta de recursos, descarrega modelos ociosos
// (idle no `lms ps`) e tenta de novo — o LM Studio não evacua residentes em
// falha de carga. Progresso vai ao front via SSE `model`. Sem o binário `lms`
// no ambiente (dev fora do container), a preparação é pulada e o comportamento
// antigo (carga JIT do Gateway) permanece.
const localModelManager = createLocalModelManager({
  lmstudioUrl,
  apiKey: lmstudioApiKey,
  ...(process.env.OPENCLAW_LMS_PATH?.trim() ? { lmsPath: process.env.OPENCLAW_LMS_PATH.trim() } : {}),
  ...(process.env.OPENCLAW_LMS_HOME?.trim() ? { lmsHome: process.env.OPENCLAW_LMS_HOME.trim() } : {}),
  ...(process.env.OPENCLAW_LMS_TTL_SECONDS !== undefined && process.env.OPENCLAW_LMS_TTL_SECONDS.trim() !== "" ? { ttlSeconds: Number.parseInt(process.env.OPENCLAW_LMS_TTL_SECONDS, 10) || 0 } : {}),
  ...(process.env.OPENCLAW_LMS_LOAD_TIMEOUT_MS?.trim() ? { loadTimeoutMs: Number.parseInt(process.env.OPENCLAW_LMS_LOAD_TIMEOUT_MS, 10) || undefined } : {}),
  ...(process.env.OPENCLAW_LMS_MIN_IDLE_MS?.trim() && Number.isFinite(Number.parseInt(process.env.OPENCLAW_LMS_MIN_IDLE_MS, 10)) ? { minIdleMs: Number.parseInt(process.env.OPENCLAW_LMS_MIN_IDLE_MS, 10) } : {}),
  ...(process.env.OPENCLAW_LMS_RECENT_USE_WINDOW_MS?.trim() && Number.isFinite(Number.parseInt(process.env.OPENCLAW_LMS_RECENT_USE_WINDOW_MS, 10)) ? { recentUseWindowMs: Number.parseInt(process.env.OPENCLAW_LMS_RECENT_USE_WINDOW_MS, 10) } : {}),
  ...(process.env.OPENCLAW_LMS_PROTECTED_MODELS !== undefined ? { protectedModels: process.env.OPENCLAW_LMS_PROTECTED_MODELS.split(",").map((value) => value.trim()).filter(Boolean) } : {}),
  log: app.log,
  onProgress: (event) => sse("model", event),
});

// Proxy canônico Gateway → LM Studio (ver lmstudio-proxy.ts): TODO o tráfego
// de inferência local (console, tarefas, cron, qualquer agente) passa pelo
// ensure() — carga com contexto cheio + evicção de ociosos + split multi-GPU
// do LM Studio. Fica ativo já; para o Gateway usá-lo, o baseUrl do provider
// lmstudio precisa apontar para http://host.docker.internal:6280/lmstudio/v1
// (mudança de config do OpenClaw — aprovação do Alexandre).
const lmstudioProxyTokens = [
  ...(process.env.OPENCLAW_LMSTUDIO_PROXY_TOKEN?.trim() ? [process.env.OPENCLAW_LMSTUDIO_PROXY_TOKEN.trim()] : []),
  lmstudioApiKey || "lm-studio",
];
void registerLmstudioProxy(app, {
  prefix: "/lmstudio",
  targetUrl: lmstudioUrl,
  tokens: lmstudioProxyTokens,
  ensure: (modelId) => localModelManager.ensure(modelId),
  touch: (modelId) => localModelManager.touch(modelId),
  hasModel: async (modelId) => {
    const lower = modelId.toLowerCase();
    return (await localModels()).some((item) => item.id.toLowerCase() === lower);
  },
  log: app.log,
});

gateway.on("status", (_connection: GatewayConnectionStatus) => sse("status", status()));
gateway.on("connected", () => { gatewayError = undefined; sse("status", status()); void gateway.request("sessions.subscribe", {}).catch((error: unknown) => { app.log.warn({ err: error }, "failed to subscribe to session changes"); }); });
gateway.on("error", (error: Error) => { gatewayError = error.message; sse("status", status()); });
gateway.on("event", (frame: GatewayEventFrame) => {
  const event = normalizeChatEvent(frame); if (event) { trackChatRun(event); runActivity.noteChat(event); watchdog.noteChat(event); sse("chat", event); }
  // Atividade ao vivo: ferramentas/pensamento chegam como eventos `agent` do
  // Gateway. Sem repassar, o front só os vê quando o histórico é rebuscado no
  // fim da execução (final/aborted/error) ou num F5.
  const activity = normalizeAgentEvent(frame); if (activity) { watchdog.noteActivity(activity); sse("activity", activity); }
  // Heartbeat por sessão: TODO frame que carregar sessionKey conta como sinal de
  // vida para o guarda stale-runs (ver sessionHeartbeats abaixo). chat/activity já
  // vieram normalizados acima; sessions.changed extrai a key logo abaixo e também
  // registra aqui — sem duplicar decisão em dois ramos.
  if (typeof event?.sessionKey === "string") sessionHeartbeats.set(event.sessionKey, Date.now());
  else if (typeof activity?.sessionKey === "string") sessionHeartbeats.set(activity.sessionKey, Date.now());
  if (frame.event === "sessions.changed") {
    const payload = record(frame.payload);
    const changedSessionKey = typeof payload.sessionKey === "string" ? payload.sessionKey : typeof payload.key === "string" ? payload.key : undefined;
    if (changedSessionKey !== undefined) sessionHeartbeats.set(changedSessionKey, Date.now());
    // O gateway aninha a sessão em payload.session (buildSessionEventSnapshot /
    // buildGatewaySessionSnapshot); campos como unread, lastReadAt, lastActivityAt,
    // lastMessagePreview e archived só existem dentro desse objeto aninhado.
    // Normalizar o objeto aninhado quando presente; senão, cair no envelope.
    const nestedSession = payload.session !== null && typeof payload.session === "object" && !Array.isArray(payload.session)
      ? (payload.session as Record<string, unknown>)
      : undefined;
    const sessionSource = nestedSession ?? payload;
    const hasSessionData = ["active", "hasActiveRun", "model", "modelProvider", "label", "displayName", "title", "sessionId", "updatedAt", "updatedAtMs", "contextTokens", "totalTokens", "unread", "lastReadAt", "lastActivityAt", "lastMessagePreview", "archived"].some((key) => key in sessionSource);
    const normalized = hasSessionData ? guardStaleRuns(normalizeSessions({ sessions: [sessionSource] })).sessions[0] : undefined;
    const changed = SessionChangedEventSchema.safeParse({ sessionKey: changedSessionKey, agentId: typeof payload.agentId === "string" ? payload.agentId : undefined, reason: typeof payload.reason === "string" ? payload.reason : "changed", ...(normalized ? { session: normalized } : {}) });
    if (changed.success) sse("sessions", changed.data);
  }
});

function parse<T>(schema: ZodType<T>, value: unknown): T { return schema.parse(value); }
function rpc<T>(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<T> { return gateway.request<T>(method, params, options); }

// ── Guarda de runs fantasmas (stale-runs.ts) ──────────────────────────────────
// O Gateway 2026.7.1 pode manter `hasActiveRun: true` para sempre quando o run
// encerra por erro sem o evento terminal esperado (ex.: "Context overflow" no
// mid-turn precheck): a entrada fica presa no Map `chatAbortControllers` e a
// sessão persistida já está como done/killed há horas. Aqui o BFF desmente o
// flag usando `status`/`endedAt`/`updatedAt` do próprio Gateway. Ver comentário
// completo em stale-runs.ts.
const staleRunMs = (() => {
  const raw = Number(process.env.OPENCLAW_CONSOLE_STALE_RUN_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : DEFAULT_STALE_RUN_MS;
})();

// ── Heartbeat last-seen por sessão (tarefa RAIZ postdeploy-6f5b8732, 2027-01-02) ──
// Último frame Gateway→BFF recebido POR SESSÃO. O guarda de runs fantasmas só
// enxergava atividade persistida; uma sessão viva que recebe frames mas cujo run
// ficou parado além da janela era falsa-positivo (#817/#822/#823). Chave =
// sessionKey cru, igual ao normalizado via row.key/row.sessionKey.
// Poda anti-vazamento: varredura a cada 60s remove entradas com idade > staleRunMs
// — invariante: entrada mais velha que a janela stale é NEUTRA para o Math.max da
// cascata (updatedAt/lastActivityAt já são mais antigos), logo a poda nunca muda a
// decisão do guarda. Sem persistência nova.
const sessionHeartbeats = new Map<string, number>();
setInterval(() => {
  const cutoff = Date.now() - staleRunMs;
  for (const [key, seenAt] of sessionHeartbeats) if (seenAt < cutoff) sessionHeartbeats.delete(key);
}, 60_000).unref?.();
function guardStaleRuns<T extends { sessions: SessionsResponse["sessions"] }>(response: T): T {
  const { sessions, rescued } = applyStaleRunGuard(response.sessions, { now: Date.now(), staleMs: staleRunMs, lastSeenOf: (key) => sessionHeartbeats.get(key) });
  for (const item of rescued) {
    app.log.warn({ ...item, idleMin: Math.round(item.idleMs / 60_000) }, "run fantasma: sessão marcada como ociosa (hasActiveRun sem atividade)");
  }
  return { ...response, sessions };
}
function mutation(raw: unknown, fallbackKey?: string) {
  const value = record(raw); const key = typeof value.key === "string" ? value.key : fallbackKey;
  if (!key) throw new Error("Gateway did not return a session key");
  return { ok: true as const, key, ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}), ...(typeof value.runStarted === "boolean" ? { runStarted: value.runStarted } : {}) };
}
function canonicalAgentId(sessionKey: string, fallback?: string) {
  if (!sessionKey.startsWith("agent:")) return fallback;
  return sessionKey.split(":")[1] || fallback;
}

// ── Guardião de execução (watchdog.ts) ────────────────────────────────────────
// (1) Interrompe o agente quando ele repete a mesma ação (ferramenta+args) por
// loopRepeats vezes num run, ou entrega o mesmo texto final repetidas vezes;
// (2) quando um run morre em state=error, manda "Você parou por causa de erro,
// continue o que estava fazendo." — com teto de tentativas por janela para o
// próprio guardião não realimentar o loop. Roda no BFF (não no browser): vale
// também para runs disparados por voz/CLI/vigia, e sobrevive ao F5.
// Config persistida em JSON no volume de estado da console (mesma pasta do device.json).
const watchdogConfigPath = process.env.OPENCLAW_WATCHDOG_CONFIG_PATH?.trim() || "/data/state/watchdog.json";
const watchdog = new RunWatchdog({
  abortRun: async ({ sessionKey, agentId, runId }) => {
    await rpc("chat.abort", { sessionKey, ...(runId ? { runId } : {}), agentId: canonicalAgentId(sessionKey, agentId) });
  },
  sendNudge: async ({ sessionKey, agentId, message }) => {
    // chat.send cru (sem vram/modelRef): usa o modelo atual da própria sessão.
    await rpc("chat.send", { sessionKey, message, agentId: canonicalAgentId(sessionKey, agentId), idempotencyKey: randomUUID() });
  },
  onEvent: (event) => {
    app.log.info({ watchdog: { sessionKey: event.sessionKey, action: event.action, runId: event.runId } }, "watchdog action");
    sse("watchdog", event);
  },
  log: (level, message, meta) => app.log[level](meta ?? {}, message),
});
try {
  const parsedWatchdogConfig = WatchdogConfigSchema.safeParse(JSON.parse(fs.readFileSync(watchdogConfigPath, "utf8")) as unknown);
  if (parsedWatchdogConfig.success) watchdog.configure(parsedWatchdogConfig.data);
} catch {
  // primeira execução: sem arquivo vale o padrão do módulo watchdog.ts
}
app.get("/api/watchdog", async () => WatchdogStateSchema.parse({ config: watchdog.config, recent: watchdog.recent() }));
app.put("/api/watchdog", async (request) => {
  const body = parse(WatchdogUpdateRequestSchema, request.body);
  watchdog.configure(body);
  try {
    await fs.promises.mkdir(dirname(watchdogConfigPath), { recursive: true });
    await fs.promises.writeFile(watchdogConfigPath, JSON.stringify(watchdog.config), "utf8");
  } catch (error) {
    app.log.warn({ err: error }, "falha ao persistir a config do guardião");
  }
  return WatchdogStateSchema.parse({ config: watchdog.config, recent: watchdog.recent() });
});

// Checkbox VRAM do chat (apps/server/src/vram.ts): desmarcado fixa num_gpu=0 no
// modelo Ollama atual do Gateway (hot-reload — o provedor injeta o valor no JSON
// da requisição /api/chat, e o Ollama carrega o modelo na RAM se ele ainda não
// estiver carregado); marcado remove o fixo e o carregamento volta ao padrão VRAM.
// O chat.send do Gateway tem schema fechado (não aceita num_gpu), por isso o
// ajuste é feito na config por modelo, antes de encaminhar a mensagem.
let vramWriteChain: Promise<unknown> = Promise.resolve();
function applyVramLoading(vram: boolean, modelRef: string | undefined): Promise<void> {
  const ref = ollamaModelRef(modelRef);
  if (!ref) return Promise.resolve();
  const run = async () => {
    const snapshot = record(await rpc("config.get", {}));
    const baseHash = typeof snapshot.hash === "string" ? snapshot.hash : undefined;
    const current = readNumGpu(snapshot.config ?? snapshot.parsed, ref);
    if (!shouldApplyVramPatch(current, vram)) return;
    const patchParams: Record<string, unknown> = { raw: buildVramPatch(ref, vram) };
    if (baseHash) patchParams.baseHash = baseHash;
    await rpc("config.patch", patchParams);
    app.log.info({ ref, vram }, vram ? "VRAM checkbox: num_gpu liberado no modelo (carregamento volta à VRAM)" : "VRAM checkbox: num_gpu=0 fixado no modelo (carrega na RAM quando não estiver carregado)");
  };
  const next = vramWriteChain.then(run, run);
  vramWriteChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next.catch((error: unknown) => {
    // RAM pedida e não aplicada = modelo subindo na VRAM contra a vontade do
    // usuário: melhor falhar a mensagem com erro claro do que mentir. No modo
    // VRAM (padrão) apenas limpar o fixo falhou — o chat pode seguir.
    if (vram) {
      app.log.warn({ err: error, ref }, "VRAM checkbox: falhou limpar num_gpu do modelo; seguindo com a config atual");
      return;
    }
    throw new Error(`Não foi possível configurar o carregamento em RAM de ${ref} (VRAM desmarcada): ${error instanceof Error ? error.message : String(error)}`);
  });
}
async function ollamaModelSizes() {
  const sizes = new Map<string, number>();
  try {
    const response = await fetch(`${ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(2_500) });
    if (!response.ok) return sizes;
    const payload = record(await response.json());
    const models = Array.isArray(payload.models) ? payload.models : [];
    for (const value of models) {
      const model = record(value); const name = typeof model.name === "string" ? model.name : typeof model.model === "string" ? model.model : undefined;
      if (name && typeof model.size === "number" && Number.isFinite(model.size) && model.size >= 0) sizes.set(name.toLowerCase(), model.size);
    }
  } catch { /* O tamanho é opcional; o catálogo do Gateway continua disponível. */ }
  return sizes;
}

app.setErrorHandler((error, _request, reply) => {
  if (error instanceof ZodError) return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message: "Invalid request", issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) } });
  const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "INTERNAL_ERROR";
  const http = code === "UNAVAILABLE" ? 503 : code === "TIMEOUT" ? 504 : code === "NOT_FOUND" ? 404 : code === "INVALID_REQUEST" ? 400 : 502;
  app.log.error({ err: error, code }, "request failed");
  return reply.code(http).send({ error: { code, message: error instanceof Error ? error.message : String(error) } });
});

app.get("/healthz", async (_request, reply) => reply.code(gatewayReady() ? 200 : 503).send({ ok: gatewayReady() }));
app.get("/api/status", async () => status());
app.get("/api/agents", async () => normalizeAgents(await rpc("agents.list", {})));
app.get("/api/models", async () => {
  const payloadRaw = await rpc("models.list", { view: "configured" });
  const payload = record(payloadRaw);
  const rows = Array.isArray(payload.models) ? payload.models : [];
  // Tamanhos só vêm do Ollama (o server local não expõe tamanho): consulta
  // apenas se houver modelo Ollama no catálogo, evitando chamada morta.
  const ollamaSizes = rows.some((value) => record(value).provider === "ollama") ? await ollamaModelSizes() : new Map<string, number>();
  const models = rows.flatMap((value) => {
    const row = record(value);
    if (typeof row.id !== "string" || typeof row.name !== "string" || typeof row.provider !== "string") return [];
    const sizeBytes = row.provider.toLowerCase() === "ollama" ? ollamaSizes.get(row.id.toLowerCase()) : undefined;
    return [{ id: row.id, name: row.name, provider: row.provider, ...(typeof row.alias === "string" ? { alias: row.alias } : {}), ...(typeof row.available === "boolean" ? { available: row.available } : {}), ...(typeof row.contextWindow === "number" ? { contextWindow: row.contextWindow } : {}), ...(sizeBytes !== undefined ? { sizeBytes } : {}), ...(typeof row.reasoning === "boolean" ? { reasoning: row.reasoning } : {}) }];
  });
  return ModelsResponseSchema.parse({ models });
});
const SpeechSummaryRequestSchema = z.object({
  text: z.string().trim().min(1).max(20_000),
  // 2026-12-09: comandos de voz sobre a leitura ("resumo mais detalhado", "leia
  // a parte dos testes"). "resumo" é o comportamento histórico do botão.
  modo: z.enum(["resumo", "detalhado", "curto", "trecho"]).default("resumo"),
  alvo: z.string().trim().max(200).optional(),
  // Pedido LIVRE ditado após o gatilho "repita" (com o texto original e o que
  // já foi lido junto): a IA atende qualquer instrução sobre a fala.
  pedido: z.string().trim().min(1).max(300).optional(),
  resumoAnterior: z.string().max(20_000).optional(),
}).strict();
// Modelo de COMPACTAÇÃO do OpenClaw (agents.defaults.compaction.model) —
// preferência 1 do resumo por voz (Alexandre, 2026-11-28). Resolvido contra a
// config do Gateway (baseUrl do provider; apiKey só se string simples —
// referências de segredo chegam redigidas do snapshot e provedores locais
// OpenAI-compatíveis normalmente não usam chave). A config muda pouco: cache 60s.
// O container roda em network_mode host: aliases da rede Docker (ex. "vllm")
// não resolvem aqui. Se o hostname não resolve, reescreve para 127.0.0.1 —
// os serviços de IA expõem as portas no host (ex. docker port vllm → 0.0.0.0:8000).
// Sem esse ajuste a preferência 1 da cascata de resumo falhava em silêncio
// desde 2026-11-28 e caía para o modelo local de fallback.
async function hostAliasToLoopback(baseUrl: string): Promise<string> {
  try {
    const url = new URL(baseUrl);
    if (url.hostname === "localhost" || /^[\d.]+$/.test(url.hostname) || url.hostname.startsWith("[")) return baseUrl;
    try {
      await dnsLookup(url.hostname);
      return baseUrl;
    } catch {
      url.hostname = "127.0.0.1";
      return url.toString();
    }
  } catch {
    return baseUrl;
  }
}
let compactionCache: { at: number; value: { baseUrl: string; apiKey?: string; model: string } | null } = { at: 0, value: null };
async function resolveCompactionEndpoint(): Promise<{ baseUrl: string; apiKey?: string; model: string } | null> {
  const now = Date.now();
  if (compactionCache.at !== 0 && now - compactionCache.at < 60_000) return compactionCache.value;
  let value: { baseUrl: string; apiKey?: string; model: string } | null = null;
  try {
    const snapshot = record(await rpc("config.get", {}));
    const config = record(snapshot.config ?? snapshot.parsed);
    const ref = record(record(record(config.agents).defaults).compaction).model;
    const trimmed = typeof ref === "string" ? ref.trim() : "";
    if (trimmed) {
      const slash = trimmed.indexOf("/");
      if (slash <= 0) {
        // Alias sem provider: tenta como id de modelo no server local.
        value = { baseUrl: lmstudioUrl, ...(lmstudioApiKey ? { apiKey: lmstudioApiKey } : {}), model: trimmed };
      } else {
        const providerId = trimmed.slice(0, slash);
        const modelId = trimmed.slice(slash + 1);
        const provider = record(record(record(config.models).providers)[providerId]);
        const api = typeof provider.api === "string" ? provider.api : "openai-completions";
        let baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
        // baseUrl no nível do modelo tem precedência sobre o do provider.
        if (Array.isArray(provider.models)) {
          for (const entry of provider.models) {
            const row = record(entry);
            if (row.id === modelId && typeof row.baseUrl === "string" && row.baseUrl.trim()) { baseUrl = row.baseUrl.trim(); break; }
          }
        }
        const apiKey = usableApiKey(provider.apiKey);
        if (baseUrl && api === "openai-completions") {
          const resolvedBaseUrl = await hostAliasToLoopback(baseUrl);
          if (!apiKey && !isLocalHostUrl(resolvedBaseUrl)) {
            // O snapshot do Gateway redige a apiKey do provider ("__OPENCLAW_REDACTED__")
            // — chamaria com chave de mentira e tomaria 401. Sem preferência utilizável,
            // a cascata local assume (resolveLocalSummaryProviders).
            app.log.warn({ provider: providerId, model: modelId }, "speech summary: compactação remota sem chave utilizável — ignorando a preferência");
          } else {
            value = { baseUrl: resolvedBaseUrl, ...(apiKey ? { apiKey } : {}), model: modelId };
          }
        } else {
          app.log.warn({ provider: providerId, api, hasBaseUrl: Boolean(baseUrl) }, "speech summary: provider de compactação não é OpenAI-compatível com baseUrl; ignorando");
        }
      }
    }
  } catch (error) {
    app.log.warn({ err: error }, "speech summary: falha ao ler config de compactação; seguindo para os candidatos locais");
  }
  compactionCache = { at: now, value };
  return value;
}

// Candidatos locais a partir dos providers da config do Gateway (2026-12-15):
// quando o modelo de compactação é remoto/inalcançável para o BFF (chave
// redigida) e o LM Studio está fora, a cascata de resumo ainda acha os
// servidores da própria máquina (vllm na GPU, llama-cpu...). Só entra quem
// RESPONDE /v1/models agora — nada de tentar carregar o que não está servindo.
let localProvidersCache: { at: number; value: { baseUrl: string; apiKey?: string; model: string; slow?: boolean }[] } = { at: 0, value: [] };
async function resolveLocalSummaryProviders(): Promise<{ baseUrl: string; apiKey?: string; model: string }[]> {
  const now = Date.now();
  if (localProvidersCache.at !== 0 && now - localProvidersCache.at < 60_000) return localProvidersCache.value;
  const out: { baseUrl: string; apiKey?: string; model: string; slow?: boolean }[] = [];
  try {
    const snapshot = record(await rpc("config.get", {}));
    const config = record(snapshot.config ?? snapshot.parsed);
    const providers = record(record(config.models).providers);
    const probes = new Map<string, Promise<string[]>>();
    for (const [providerId, entry] of Object.entries(providers)) {
      const provider = record(entry);
      const api = typeof provider.api === "string" ? provider.api : "openai-completions";
      if (api !== "openai-completions") continue;
      const rawBaseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
      if (!rawBaseUrl) continue;
      const baseUrl = await hostAliasToLoopback(rewriteDockerHost(rawBaseUrl));
      if (!isLocalHostUrl(baseUrl)) continue; // remoto depende de chave que o snapshot redige; fica fora
      const apiKey = usableApiKey(provider.apiKey);
      const configModelIds = Array.isArray(provider.models)
        ? provider.models.map((row) => record(row).id).filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
        : [];
      let served = probes.get(baseUrl);
      if (!served) {
        served = (async () => {
          try {
            const root = baseUrl.replace(/\/+$/, "").replace(/\/v\d+$/, "");
            const response = await fetch(`${root}/v1/models`, { signal: AbortSignal.timeout(1_500) });
            if (!response.ok) return [];
            const payload = record(await response.json());
            // OpenAI padrão: {data:[{id}]}. Alguns servers (llama.cpp antigo /
            // llama-swap) respondem {models:[{name|model}]} — aceita os dois.
            const rows = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : [];
            return rows
              .map((row) => { const r = record(row); return typeof r.id === "string" ? r.id : typeof r.name === "string" ? r.name : typeof r.model === "string" ? r.model : ""; })
              .filter((id) => Boolean(id));
          } catch { return []; }
        })();
        probes.set(baseUrl, served);
      }
      const servedIds = (await served).filter((id) => !/embed|rerank|whisper|tts|phonon|minilm/i.test(id));
      const usable = configModelIds.length
        ? configModelIds.filter((id) => servedIds.some((servedId) => servedId.toLowerCase() === id.trim().toLowerCase()))
        : servedIds;
      for (const model of usable) out.push({ baseUrl, ...(apiKey ? { apiKey } : {}), model, slow: /cpu|llama-cpu/i.test(`${providerId} ${model}`) });
    }
  } catch (error) {
    app.log.warn({ err: error }, "speech summary: falha ao listar providers locais; seguindo sem eles");
  }
  // GPU primeiro (resumo em segundos), maior modelo primeiro; servidores CPU
  // só em último caso — 125B em CPU levaria minutos para um resumo.
  out.sort((a, b) => Number(a.slow) - Number(b.slow)
    || modelSizeBillion(b.model) - modelSizeBillion(a.model)
    || a.model.localeCompare(b.model));
  localProvidersCache = { at: now, value: out };
  return out;
}
app.post("/api/speech-summary", async (request, reply) => {
  const body = parse(SpeechSummaryRequestSchema, request.body);
  return voiceQueue.enqueue(async () => {
  // Cascata de resumo (Alexandre, 2026-11-28): (1) modelo configurado no
  // OpenClaw para compactação; (2) lógica normal — maior modelo JÁ RESIDENTE
  // no server local (zero carga, zero evicção); (3) nada carregado → modelo
  // pequeno de fallback, que só é carregado esperando a GPU liberar se houver
  // geração ativa (evita o ping-pong histórico).
  const loaded = await localModels();
  const loadedIds = new Set(loaded.filter((item) => (item.state ?? "loaded") === "loaded").map((item) => item.id.toLowerCase()));
  const candidates = summaryCandidates({
    compaction: await resolveCompactionEndpoint(),
    lmstudioUrl,
    ...(lmstudioApiKey ? { lmstudioApiKey } : {}),
    loadedPick: pickSummaryModel(loaded, speechSummaryModel),
    fallbackModel: speechSummaryModel,
    localProviders: await resolveLocalSummaryProviders(),
  });
  const summaryRulesByModo: Record<"resumo" | "detalhado" | "curto" | "trecho", string[]> = {
    resumo: [
      "Você reescreve respostas de assistente para serem LIDAS EM VOZ ALTA. Regra de ouro (2026-12-10): a leitura deve caber em ~UM TERÇO do tamanho da resposta original — resumir de verdade é o objetivo nº 1.",
      "Como comprimir: comece pela conclusão; uma ideia por frase curta; fatos correlatos fundidos na mesma frase; contexto histórico, justificativas e redundâncias entre parágrafos eliminados.",
      "ÚNICAS coisas que NUNCA podem ser cortadas (esta lista vence o teto): perguntas dirigidas ao usuário, números/valores/prazos que decidem algo, decisões tomadas e próximos passos.",
      "Corte apenas o que não serve para a voz: blocos de código, comandos, logs, caminhos de arquivo/URLs literais, tabelas, repetições, introduções e cortesias de rodapé.",
      "Escreva em português brasileiro falado, direto ao ponto.",
      "Responda SOMENTE com o texto final, sem markdown, sem listas com marcadores (frases corridas separadas por ponto), sem raciocínio nem preâmbulo.",
    ],
    detalhado: [
      "Você reescreve respostas de assistente para serem LIDAS EM VOZ ALTA, COM TODO o detalhe útil — o usuário pediu mais detalhes que um resumo comum.",
      "Não comprime: percorra a resposta inteira ponto a ponto, explicando cada item relevante com calma, preservando números, valores, nomes, prazos, perguntas ao usuário, decisões e próximos passos.",
      "Corte apenas código, comandos, logs, caminhos de arquivo/URLs literais, tabelas e cortesias.",
      "Escreva em português brasileiro falado, sem markdown e sem marcadores de lista (frases corridas separadas por ponto).",
      "Responda SOMENTE com o texto final para leitura, sem raciocínio nem preâmbulo.",
    ],
    curto: [
      "Você resume respostas de assistente para leitura em voz alta em NO MÁXIMO 2 frases curtas e diretas.",
      "Diga apenas a conclusão/resposta principal e, se houver, a pergunta pendente para o usuário.",
      "Ignore completamente código, comandos, logs, caminhos, URLs e detalhes secundários.",
      "Escreva em português brasileiro falado. Responda SOMENTE com as frases, sem markdown, sem preâmbulo.",
    ],
    trecho: [
      `Da resposta abaixo, trate APENAS da parte relacionada a: "${(body.alvo ?? "o assunto pedido").replace(/"/g, "'").slice(0, 200)}".`,
      "Reescreva só esse trecho em linguagem falada, preservando números, nomes, decisões e perguntas que estiverem nele.",
      "Se a resposta não trata desse assunto, responda apenas com a frase: A resposta não menciona esse ponto.",
      "Escreva em português brasileiro falado. Sem markdown, sem preâmbulo — somente o texto para leitura.",
    ],
  };
  const summaryMessages = body.pedido ? [
    {
      role: "system",
      content: [
        "Você ajusta o texto que um assistente de voz lê em voz alta para o usuário. O usuário ditou por voz um PEDIDO sobre o que quer ouvir agora; produza exatamente o texto a ser lido, usando apenas o que existe na resposta original.",
        "Interprete o pedido livremente (que parte falar, nível de detalhe, ordem, só as perguntas, só a conclusão, comparar pontos...). Se a resposta não contém a informação pedida, devolva uma frase curta em fala natural dizendo isso.",
        "Ao ajustar nível de detalhe, compare com a VERSÃO LIDA HÁ POUCO (incluída abaixo), não com a resposta inteira.",
        "Preserve números, valores, nomes, decisões e perguntas dirigidas ao usuário; corte código, comandos, logs, caminhos, URLs literais e markdown.",
        "Português brasileiro falado, frases corridas separadas por ponto, sem preâmbulo. Responda SOMENTE com o texto final a ser lido.",
      ].join("\n"),
    },
    {
      role: "user",
      content: `PEDIDO DO USUÁRIO (ditado por voz): "${body.pedido.replace(/"/g, "'")}"\n\nO QUE FOI LIDO EM VOZ ALTA HÁ POUCO:\n${body.resumoAnterior ?? "(não informado)"}\n\nRESPOSTA COMPLETA ORIGINAL:\n${body.text}`,
    },
  ] : [
    {
      role: "system",
      content: summaryRulesByModo[body.modo ?? "resumo"].join("\n"),
    },
    { role: "user", content: body.text },
  ];
  let failure: { kind: "network" | "upstream" | "empty"; status?: number; detail?: string } | null = null;
  let truncatedFallback = "";
  for (const candidate of candidates) {
    truncatedFallback = "";
    if (candidate.source === "fallback" && candidate.local && !loadedIds.has(candidate.model.toLowerCase()) && activeRuns.size > 0) {
      const idle = await waitForNoActiveRuns(60_000);
      app.log.info({ idle, activeRuns: activeRuns.size, model: candidate.model }, "speech summary waited for the local server to be free before loading the fallback model");
    }
    // Modelos de raciocínio podem gastar todo o budget no thinking e devolver
    // content vazio (observado com o qwen3.5-4b, ~metade das vezes em
    // produção): se o resumo vier vazio, tenta de novo com folga maior.
    // Budget proporcional à entrada (Alexandre, 2026-12-10): 1 token ≈ 3,5 chars
    // em pt-BR, então "um terço do texto" pede budget agressivo; floor 220 p/ não
    // truncar modos curtos. Se o 1º turno bater no teto (finish_reason=length), o
    // loop sube para 6144 — leitura truncada no meio da frase é pior que resumo
    // longo; se ainda assim truncar, devolve o truncado (com aviso no log).
    const tightBudget = !body.pedido && body.modo !== "detalhado";
    const summaryBudget = tightBudget
      ? Math.min(6144, Math.max(220, Math.round(body.text.length * 0.18)))
      : 2048;
    // Retry com régua mais dura (E2E 2026-12-10): dando só mais tokens, o 35B "voltava"
    // ao comprimento natural (1104→981 chars) ignorando o teto de 1/3. A 2ª tentativa
    // repete o pedido com instrução explícita de que a anterior estourou o teto.
    const strictRetryMessages = tightBudget
      ? [
          { role: "system", content: [...summaryRulesByModo[body.modo ?? "resumo"], "A TENTATIVA ANTERIOR IGNOROU O TETO e foi cortada no meio. Nesta refaça: cumpra risca o limite de ~um terço do original, fundindo fatos correlatos em uma única frase e eliminando redundâncias entre parágrafos. Perguntas ao usuário, números, decisões e próximos passos continuam obrigatórios."].join("\n") },
          { role: "user", content: body.text },
        ]
      : summaryMessages;
    const attempts: { maxTokens: number; messages: { role: string; content: string }[] }[] = [
      { maxTokens: summaryBudget, messages: summaryMessages },
      { maxTokens: 6144, messages: strictRetryMessages },
    ];
    for (const attempt of attempts) {
      const maxTokens = attempt.maxTokens;
      let upstream: Response;
      try {
        upstream = await fetch(completionsUrl(candidate.baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(candidate.apiKey ? { Authorization: `Bearer ${candidate.apiKey}` } : {}) },
          body: JSON.stringify({ model: candidate.model, temperature: 0.2, max_tokens: maxTokens, messages: attempt.messages }),
          signal: AbortSignal.timeout(120_000),
        });
      } catch (error: unknown) {
        app.log.warn({ err: error, model: candidate.model, source: candidate.source, baseUrl: candidate.baseUrl }, "resumo por voz: endpoint inacessível; tentando próximo candidato");
        failure = { kind: "network" };
        break;
      }
      if (!upstream.ok) {
        const detail = (await upstream.text()).slice(0, 300);
        app.log.warn({ status: upstream.status, detail, model: candidate.model, source: candidate.source }, "resumo por voz: upstream falhou; tentando próximo candidato");
        failure = { kind: "upstream", status: upstream.status, detail };
        break;
      }
      const payload = record(await upstream.json());
      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const choice = choices.length > 0 ? record(choices[0]) : {};
      const message = record(choice.message);
      const summary = typeof message.content === "string" ? message.content.trim() : "";
      const truncated = choice.finish_reason === "length";
      if (summary && !truncated) {
        app.log.info({ model: candidate.model, source: candidate.source }, "resumo por voz: modelo usado");
        return { summary, model: candidate.model, source: candidate.source };
      }
      if (summary && truncated) {
        // cortou no teto de tokens: guarda como último recurso e tenta com folga
        app.log.warn({ model: candidate.model, maxTokens, chars: summary.length }, "resumo por voz: truncado por max_tokens; tentando com budget maior");
        if (!truncatedFallback || summary.length > truncatedFallback.length) truncatedFallback = summary;
        failure = null;
        continue;
      }
      app.log.warn({ model: candidate.model, maxTokens }, "resumo vazio (thinking consumiu o budget); tentando com mais tokens");
      failure = { kind: "empty" };
    }
    if (truncatedFallback) {
      app.log.warn({ chars: truncatedFallback.length, model: candidate.model }, "resumo por voz: devolvendo truncado (acabaram os budgets)");
      return { summary: truncatedFallback, model: candidate.model, source: candidate.source };
    }
  }
  if (failure?.kind === "network") throw Object.assign(new Error("Nenhum servidor disponível para o resumo por voz"), { code: "UNAVAILABLE" });
  app.log.error({ failure }, "resumo por voz: todos os candidatos falharam");
  return reply.code(502).send({ error: { code: "UPSTREAM_ERROR", message: "Não foi possível gerar o resumo por voz" } });
  });
});
// Camada 2 do ditado (Alexandre, 2026-12-07): polimento com IA local. O
// Whisper erra por som ("envia a tarefa" → "te viajo"/"boa viagem"); as regras
// do front cobram o previsível, aqui a IA usa a CAIXA como contexto para
// desambiguar pontuação/homófonos e reconhecer meta-comandos garimbados.
// Cascata igual à do filler (rápida, sem fila): modelo de compactação residente
// → fallback local pequeno. Nunca falha o ditado: sem IA disponível ou guarda
// reprovando, devolve o texto bruto com changed=false.
const PolishRequestSchema = z.object({
  segment: z.string().trim().min(1).max(1200),
  draft: z.string().max(8000).default(""),
}).strict();
app.post("/api/dictation/polish", async (request, reply) => {
  const body = parse(PolishRequestSchema, request.body);
  const draft = typeof body.draft === "string" ? body.draft : "";
  const messages = buildPolishMessages(body.segment, draft);
  const candidates: { baseUrl: string; apiKey?: string; model: string }[] = [];
  const compaction = await resolveCompactionEndpoint();
  if (compaction) candidates.push(compaction);
  // Providers locais sondados (2026-12-15): com o compactador remoto sem-chave
  // e o LM Studio fora, a cascata morria — aqui entram os servers da máquina
  // que respondem /v1/models agora (GPU/maior primeiro).
  for (const provider of await resolveLocalSummaryProviders()) {
    if (!candidates.some((c) => c.baseUrl === provider.baseUrl && c.model.toLowerCase() === provider.model.toLowerCase())) candidates.push(provider);
  }
  candidates.push({ baseUrl: lmstudioUrl, ...(lmstudioApiKey ? { apiKey: lmstudioApiKey } : {}), model: speechSummaryModel });
  for (const candidate of candidates) {
    try {
      const upstream = await fetch(completionsUrl(candidate.baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(candidate.apiKey ? { Authorization: `Bearer ${candidate.apiKey}` } : {}) },
        body: JSON.stringify({ model: candidate.model, temperature: 0, max_tokens: 512, messages }),
        signal: AbortSignal.timeout(8000),
      });
      if (!upstream.ok) continue;
      const payload = record(await upstream.json());
      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const message = choices.length > 0 ? record(record(choices[0]).message) : {};
      const content = typeof message.content === "string" ? message.content.trim() : "";
      if (!content) continue;
      const parsed = parsePolishOutput(content);
      if (!parsed) { app.log.warn({ model: candidate.model, content: content.slice(0, 160) }, "polimento: resposta fora do contrato JSON"); continue; }
      const verdict = guardPolish({ segment: body.segment, draft, parsed });
      if (!verdict.ok && verdict.reason !== "noop") {
        app.log.info({ reason: verdict.reason, segment: body.segment.slice(0, 60) }, "polimento: guarda reprovou — mantendo o bruto");
        return { text: body.segment, changed: false };
      }
      if (verdict.ok) {
        app.log.info({ model: candidate.model, changed: verdict.changed }, "polimento: aplicado");
        return { text: verdict.text, changed: verdict.changed };
      }
      return { text: body.segment, changed: false };
    } catch (error: unknown) {
      app.log.warn({ err: error, model: candidate.model }, "polimento: candidato falhou");
    }
  }
  // IA indisponível nunca derruba o ditado — o front trata changed=false como "usar o bruto".
  return { text: body.segment, changed: false };
});
// Filler dinâmico (Alexandre, 2026-12-04; voz da configuração 2026-12-09): um
// modelo rápido gera UMA frase curta e humanizada sobre o momento e o TTS a
// sintetiza com a MESMA voz escolhida na tela de Voz (o front envia engine/voice/
// seed/language; antes saía pela voz fixa do env — queixa do Alexandre). Usado só
// no início da espera (uma vez por mensagem). FORA da voiceQueue de propósito.
const FillerRequestSchema = z.object({
  context: z.string().trim().max(800).optional(),
  engine: z.enum(["phonon", "chatterbox"]).default("chatterbox"),
  voice: z.string().trim().min(1).max(80).default(ttsVoice),
  model: z.string().trim().min(1).max(120).optional(),
  seed: z.number().int().min(0).max(4_294_967_295).optional(),
  language: z.string().trim().length(2).optional(),
}).strict();
app.post("/api/filler", async (request, reply) => {
  const body = parse(FillerRequestSchema, request.body);
  const fillerMessages = [
    {
      role: "system",
      content: [
        "Você é o assistente de voz do console, jovem e descontraído.",
        "Crie UMA única frase curta (no máximo 9 palavras) em português brasileiro, para ser FALADA em voz alta enquanto a resposta do sistema demora a chegar.",
        "Tom humanizado: calmo, com empatia ou humor leve (ex.: 'tá demorando um pouco, eu sei...', 'deixa eu dar uma olhada nisso aqui').",
        "O contexto pode ser o pedido do usuário OU o que o assistente está fazendo/pensando neste momento (raciocínio em andamento, ferramenta em uso). No segundo caso, resuma em linguagem simples e falada o que está rolando (ex.: 'tô analisando os logs aqui...', 'deixa eu ler esse arquivo...').",
        "Nunca cite detalhes técnicos, nomes de arquivo, caminhos ou comandos na frase.",
        "Responda SOMENTE com a frase — sem aspas, sem emoji, sem explicação.",
      ].join("\n"),
    },
    { role: "user", content: body.context ? `Pedido do usuário: ${body.context}` : "Gere uma frase de espera genérica e natural." },
  ];
  // Cascata rápida: (1) modelo de compactação quando utilizável; (2) providers
  // locais sondados (llama.cpp CUDA na 8000, llama-cpu...); (3) fallback local
  // pequeno. Sem fila, sem espera de GPU.
  const candidates: { baseUrl: string; apiKey?: string; model: string }[] = [];
  const compaction = await resolveCompactionEndpoint();
  if (compaction) candidates.push(compaction);
  for (const provider of await resolveLocalSummaryProviders()) {
    if (!candidates.some((c) => c.baseUrl === provider.baseUrl && c.model.toLowerCase() === provider.model.toLowerCase())) candidates.push(provider);
  }
  candidates.push({ baseUrl: lmstudioUrl, ...(lmstudioApiKey ? { apiKey: lmstudioApiKey } : {}), model: speechSummaryModel });
  let phrase = "";
  let usedModel = "";
  for (const candidate of candidates) {
    try {
      const upstream = await fetch(completionsUrl(candidate.baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(candidate.apiKey ? { Authorization: `Bearer ${candidate.apiKey}` } : {}) },
        body: JSON.stringify({ model: candidate.model, temperature: 1.0, max_tokens: 60, messages: fillerMessages }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!upstream.ok) continue;
      const payload = record(await upstream.json());
      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const message = choices.length > 0 ? record(record(choices[0]).message) : {};
      const content = typeof message.content === "string" ? message.content.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "") : "";
      if (content) { phrase = content.slice(0, 120); usedModel = candidate.model; break; }
    } catch { /* candidato inacessível/lento: tenta o próximo */ }
  }
  if (!phrase) return reply.code(502).send({ error: { code: "UPSTREAM_ERROR", message: "Não foi possível gerar a frase de espera" } });
  try {
    // Síntese na voz configurada pelo usuário (mesma lógica de engine/model do /api/tts).
    const fillerBase = ttsBaseFor(body.engine);
    const fillerModel = body.engine === "phonon" || !body.model ? ttsPhononModel : body.model;
    const audio = await fetch(`${fillerBase}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "audio/wav", ...(ttsApiKey ? { Authorization: `Bearer ${ttsApiKey}` } : {}) },
      body: JSON.stringify({
        model: fillerModel,
        input: phrase,
        voice: body.voice,
        response_format: "wav",
        ...(body.seed !== undefined ? { seed: body.seed } : {}),
        ...(body.language ? { language: body.language } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!audio.ok) return reply.code(502).send({ error: { code: "UPSTREAM_ERROR", message: `TTS do filler falhou (${audio.status})` } });
    app.log.info({ phrase, model: usedModel }, "filler dinâmico gerado");
    reply.header("Cache-Control", "no-store");
    reply.type("audio/wav");
    return reply.send(Buffer.from(await audio.arrayBuffer()));
  } catch (error: unknown) {
    app.log.warn({ err: error }, "filler dinâmico: TTS indisponível");
    return reply.code(502).send({ error: { code: "UPSTREAM_ERROR", message: "TTS do filler indisponível" } });
  }
});
// Assistente de voz com a IA rápida (Alexandre, 2026-12-09, 22:47): três usos,
// todos com frases de poucas palavras na voz configurada (a síntese é /api/tts,
// o front faz):
//  - "ack": enviado o pedido, a voz confirma IMEDIATAMENTE que vai fazer;
//  - "progress": run longo (>5 min) — resume em poucas palavras o que a saída
//    parcial já mostrou e diz que segue monitorando;
//  - "edit": confirmação de envio por voz — o dito depois de "enviar" vira
//    correção do rascunho (devolve a mensagem nova).
// Modelo: llama-cpu 4B local (thinking desligado — senão o CPU fica preso no
// raciocínio e estoura o tempo; medido 2026-12-09: ~0,6s por frase). Cascata:
// 4B → LM Studio pequeno → compactação (35B residente). Nunca segura a UI:
// timeout curto e 503 franco — o front trata como silêncio.
const quickUrl = (process.env.OPENCLAW_QUICK_URL?.trim() || "http://172.17.0.1:1237").replace(/\/$/, "");
const quickApiKey = process.env.OPENCLAW_QUICK_API_KEY?.trim() || "";
const quickModel = process.env.OPENCLAW_QUICK_MODEL?.trim() || "qwen3.5-4b";
const QuickRequestSchema = z.object({
  modo: z.enum(["ack", "progress", "edit"]),
  texto: z.string().max(4000).optional(),
  parcial: z.string().max(20000).optional(),
  ultima: z.string().max(300).optional(),
  fala: z.string().trim().max(1200).optional(),
}).strict();
app.post("/api/voice-quick", async (request, reply) => {
  const body = parse(QuickRequestSchema, request.body);
  const systemPrompt =
    body.modo === "ack"
      ? [
          "Você é a voz de um console que despacha agentes de IA.",
          "O usuário ACABOU de enviar um pedido; a resposta real ainda vai demorar.",
          "Confirme em UMA frase curta (no máximo 8 palavras) em português brasileiro, primeira pessoa, futuro, mostrando que entendeu O QUE ele pediu (ex.: 'vou revisar o contrato agora').",
          "Sem aspas, sem markdown, sem emoji, sem explicação — só a frase, que será falada.",
        ].join("\n")
      : body.modo === "progress"
        ? [
            "Você é a voz de um console que despacha agentes de IA. A tarefa ainda ESTÁ rodando.",
            "Das saídas parciais abaixo, diga em poucas palavras (máximo 10) o que já foi feito e termine dizendo que segue monitorando (ex.: 'rodei os testes, falta o deploy — sigo monitorando').",
            "Se as parciais não mostram nada concreto, diga só que continua acompanhando, em poucas palavras.",
            "Nunca repita o comentário anterior. Sem aspas, sem markdown, sem emoji — só a frase falada, em português brasileiro.",
          ].join("\n")
        : [
            "Você edita mensagens de WhatsApp/chat ditadas por voz, em português brasileiro.",
            "Você recebe o RASCUNHO de uma mensagem e uma INSTRUÇÃO falada de correção.",
            "Devolva SOMENTE a mensagem final completa, com a correção aplicada, mantendo o tom e o resto do rascunho. Sem aspas, sem explicações, sem markdown.",
            "Se a instrução não se aplicar ao rascunho, devolva o rascunho como veio.",
          ].join("\n");
  const userPrompt =
    body.modo === "ack"
      ? `Pedido: ${(body.texto ?? "").slice(0, 1200) || "(sem texto)"}`
      : body.modo === "progress"
        ? `Saídas parciais:\n${(body.parcial ?? "").slice(0, 6000) || "(nenhuma)"}${body.ultima ? `\nComentário anterior (não repetir): ${body.ultima}` : ""}`
        : `Rascunho:\n${(body.texto ?? "").slice(0, 3000)}\n\nInstrução de correção: ${(body.fala ?? "").slice(0, 1200)}`;
  const maxTokens = body.modo === "edit" ? 700 : 70;
  const candidates: { baseUrl: string; apiKey?: string; model: string; thinkingOff?: boolean }[] = [
    { baseUrl: quickUrl, ...(quickApiKey ? { apiKey: quickApiKey } : {}), model: quickModel, thinkingOff: true },
    { baseUrl: lmstudioUrl, ...(lmstudioApiKey ? { apiKey: lmstudioApiKey } : {}), model: speechSummaryModel, thinkingOff: true },
  ];
  const compaction = await resolveCompactionEndpoint();
  if (compaction) candidates.push(compaction);
  for (const candidate of candidates) {
    try {
      const upstream = await fetch(completionsUrl(candidate.baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(candidate.apiKey ? { Authorization: `Bearer ${candidate.apiKey}` } : {}) },
        body: JSON.stringify({
          model: candidate.model,
          temperature: body.modo === "edit" ? 0.2 : 0.7,
          max_tokens: maxTokens,
          messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
          ...(candidate.thinkingOff ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        }),
        signal: AbortSignal.timeout(body.modo === "edit" ? 15_000 : 8_000),
      });
      if (!upstream.ok) continue;
      const payload = record(await upstream.json());
      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const message = choices.length > 0 ? record(record(choices[0]).message) : {};
      const content = typeof message.content === "string"
        ? message.content.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim()
        : "";
      if (!content) continue; // modelo gastou os tokens em raciocínio — tenta o próximo
      app.log.info({ modo: body.modo, model: candidate.model }, "voz rápida: frase gerada");
      return { phrase: content.slice(0, body.modo === "edit" ? 3000 : 200) };
    } catch (error: unknown) {
      app.log.warn({ err: error, model: candidate.model, modo: body.modo }, "voz rápida: candidato falhou");
    }
  }
  return reply.code(503).send({ error: { code: "QUICK_UNAVAILABLE", message: "Nenhum modelo rápido disponível" } });
});
const TTS_MAX_INPUT = 4000; // folga de chunking por requisição (aceito pelo backend TTS; mantido conservador para qualquer backend)
const TTS_SAMPLE_RATE = 24000; // WAV 16-bit mono 24 kHz gerado pelo Phonon
const TtsRequestSchema = z.object({
  text: z.string().trim().min(1).max(20_000),
  voice: z.string().trim().min(1).default(ttsVoice),
  model: z.string().trim().min(1).default(ttsModel),
  engine: z.enum(["phonon", "chatterbox"]).default("phonon"),
  seed: z.number().int().min(0).max(4_294_967_295).optional(),
  language: z.string().trim().length(2).optional(),
  // velocidade da leitura é aplicada no player (playbackRate) — engine-agnóstica.
}).strict();


function extractWavPcm(buf: Buffer): Buffer {
  const dataAt = buf.indexOf("data");
  if (dataAt === -1 || dataAt + 8 > buf.length) throw Object.assign(new Error("Resposta de áudio inválida do backend TTS"), { code: "UPSTREAM_ERROR" });
  const declaredSize = buf.readUInt32LE(dataAt + 4);
  const size = Math.min(declaredSize === 0xffffffff ? buf.length - dataAt - 8 : declaredSize, buf.length - dataAt - 8);
  return buf.subarray(dataAt + 8, dataAt + 8 + size);
}

function buildWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(TTS_SAMPLE_RATE, 24);
  header.writeUInt32LE(TTS_SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// ---- Lease do vigia global: garante um único loop entre abas/navegadores ----
// O modo vigia persiste em localStorage — toda aba do console ligaria o loop e
// os ciclos se resetariam mutuamente. O loop dono renova a cada ~20s; TTL de 120s
// tolera o throttling de timers em abas ocultas (Chrome alinha timers a ~1/min)
// sem deixar o lease flutuar entre abas.
let vigiaLease: { clientId: string; expiresAt: number } = { clientId: "", expiresAt: 0 };
app.post("/api/vigia/lease", async (request) => {
  const body = (request.body ?? {}) as { clientId?: string; release?: boolean };
  const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
  if (!clientId) return { owner: false };
  const now = Date.now();
  if (body.release) {
    if (vigiaLease.clientId === clientId) vigiaLease = { clientId: "", expiresAt: 0 };
    return { owner: false };
  }
  if (vigiaLease.clientId === clientId || now >= vigiaLease.expiresAt) {
    vigiaLease = { clientId, expiresAt: now + 120_000 };
    return { owner: true };
  }
  return { owner: false };
});

// STT — ditado por voz: buffer do navegador → Whisper (sentinel-whisper no host).
const transcribeDictation = createSttTranscriber();
app.post("/api/stt", { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
  const audio = request.body;
  if (!Buffer.isBuffer(audio) || audio.byteLength === 0) {
    return reply.code(400).send({ error: { code: "BAD_BODY", message: "Envie o áudio como corpo binário (audio/webm etc.)" } });
  }
  try {
    const result = await transcribeDictation(audio, request.headers["content-type"]);
    return { text: result.text, ...(result.language ? { language: result.language } : {}), ...(typeof result.duration === "number" ? { duration: result.duration } : {}) };
  } catch (error) {
    const status = (error as { status?: number }).status;
    request.log.warn({ err: error }, "stt: transcrição falhou");
    return reply.code(status && status >= 400 && status < 600 ? status : 502).send({
      error: { code: status === 503 ? "STT_UNAVAILABLE" : "STT_ERROR", message: error instanceof Error ? error.message : "Whisper indisponível" },
    });
  }
});

// Reconhecimento facial (vigia) — proxy autenticado do sentinel-face (Facenet512
// + RetinaFace) no host. O front manda o frame em base64; o veredito {face,
// matched} decide cumprimentar (conhecida), entrevistar (desconhecida) ou seguir.
const faceClient = createFaceClient();
app.post("/api/face/identify", async (request, reply) => {
  const body = request.body as { image?: unknown } | null;
  const image = typeof body?.image === "string" ? body.image : "";
  if (!image) return reply.code(400).send({ error: { code: "BAD_BODY", message: "Envie {image} em base64." } });
  try {
    const verdict = await faceClient.identify(image);
    // Diagnóstico de presença (2026-10-18, pedido do Alexandre via Jarbas): o
    // sentinel-face não loga score/nome — sem isto é impossível saber por que
    // um frame cai abaixo do threshold. Loga só metadados (nunca a imagem).
    request.log.info(
      { matched: verdict.matched, similarity: verdict.similarity, threshold: verdict.threshold, candidates: verdict.candidates.slice(0, 3), face: verdict.face },
      "face: identify",
    );
    return verdict;
  } catch (error) {
    const status = (error as { status?: number }).status;
    request.log.warn({ err: error }, "face: identify falhou");
    return reply.code(status && status >= 400 && status < 600 ? status : 502).send({
      error: { code: status === 503 ? "FACE_UNAVAILABLE" : "FACE_ERROR", message: error instanceof Error ? error.message : "sentinel-face indisponível" },
    });
  }
});
app.post("/api/face/enroll", async (request, reply) => {
  const body = request.body as { subject?: unknown; image?: unknown } | null;
  const subject = typeof body?.subject === "string" ? body.subject : "";
  const image = typeof body?.image === "string" ? body.image : "";
  try {
    return await faceClient.enroll(subject, image);
  } catch (error) {
    const status = (error as { status?: number }).status;
    request.log.warn({ err: error }, "face: enroll falhou");
    return reply.code(status && status >= 400 && status < 600 ? status : 502).send({
      error: { code: status === 422 ? "NO_FACE" : status === 503 ? "FACE_UNAVAILABLE" : "FACE_ERROR", message: error instanceof Error ? error.message : "sentinel-face indisponível" },
    });
  }
});
app.get("/api/face/identities", async (request, reply) => {
  try {
    return { subjects: await faceClient.list() };
  } catch (error) {
    const status = (error as { status?: number }).status;
    request.log.warn({ err: error }, "face: list falhou");
    return reply.code(status === 503 ? 503 : 502).send({ error: { code: "FACE_UNAVAILABLE", message: error instanceof Error ? error.message : "sentinel-face indisponível" } });
  }
});
app.delete("/api/face/identities/:subject", async (request, reply) => {
  const { subject } = request.params as { subject?: string };
  if (!subject) return reply.code(400).send({ error: { code: "BAD_BODY", message: "sujeito ausente" } });
  try {
    return await faceClient.remove(subject);
  } catch (error) {
    const status = (error as { status?: number }).status;
    request.log.warn({ err: error }, "face: remove falhou");
    return reply.code(status && status >= 400 && status < 600 ? status : 502).send({ error: { code: "FACE_ERROR", message: error instanceof Error ? error.message : "sentinel-face indisponível" } });
  }
});

// Catálogo de vozes do motor escolhido (proxy do endpoint OpenAI-compatível).
// Nomes ".wav" do Chatterbox perdem a extensão; "default" do Phonon sai da lista.
app.get("/api/tts/voices", async (request, reply) => {
  const query = request.query as { engine?: string };
  const engine = query.engine === "chatterbox" ? "chatterbox" : "phonon";
  const base = ttsBaseFor(engine);
  try {
    const upstream = await fetch(`${base}/v1/audio/voices`, {
      headers: { Accept: "application/json", ...(ttsApiKey ? { Authorization: `Bearer ${ttsApiKey}` } : {}) },
      signal: AbortSignal.timeout(8_000),
    });
    if (!upstream.ok) return reply.code(502).send({ error: { code: "UPSTREAM_ERROR", message: `Vozes indisponíveis (HTTP ${upstream.status})` } });
    const payload = (await upstream.json()) as { voices?: unknown };
    // id = exatamente o que o backend aceita (Chatterbox rejeita "kaua": quer
    // "kaua.wav"); label = nome bonito sem extensão.
    const voices = Array.isArray(payload.voices)
      ? payload.voices
          .filter((name): name is string => typeof name === "string")
          .filter((name) => name && name.toLowerCase() !== "default")
          .map((name) => ({ id: name, label: name.replace(/\.wav$/i, "") }))
      : [];
    return { engine, voices };
  } catch (error: unknown) {
    app.log.error({ err: error, engine }, "TTS voices indisponíveis");
    return reply.code(502).send({ error: { code: "UPSTREAM_ERROR", message: "Backend de voz indisponível" } });
  }
});

app.post("/api/tts", async (request, reply) => {
  const body = parse(TtsRequestSchema, request.body);
  // Token de silêncio misturado na fala (vício de modelo local): sanear antes;
  // se sobrou só silêncio, devolver WAV mudo (~100ms) sem ocupar a fila/Phonon.
  const speakable = sanitizeSpeechText(body.text);
  if (!speakable) {
    reply.header("Content-Type", "audio/wav");
    reply.header("Cache-Control", "no-store");
    return reply.send(buildWav(Buffer.alloc(TTS_SAMPLE_RATE / 5 * 2, 0)));
  }
  return ttsQueue.enqueue(async () => {
  const chunks = splitForSpeech(speakable, TTS_MAX_INPUT);
  const pcmParts: Buffer[] = [];
  for (const chunk of chunks) {
    let upstream: Response;
    try {
      const base = ttsBaseFor(body.engine);
      // model do pedido vale para Chatterbox; Phonon usa o seu ("models") quando
      // o default do env é de outro engine (ex.: produção = chatterbox-multilingual).
      const model = body.engine === "phonon" || !body.model ? ttsPhononModel : body.model;
      upstream = await fetch(`${base}/v1/audio/speech`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "audio/wav", ...(ttsApiKey ? { Authorization: `Bearer ${ttsApiKey}` } : {}) },
        body: JSON.stringify({
          model,
          input: chunk,
          voice: body.voice,
          response_format: "wav",
          ...(body.seed !== undefined ? { seed: body.seed } : {}),
          ...(body.language ? { language: body.language } : {}),
        }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error: unknown) {
      app.log.error({ err: error }, "TTS backend indisponível (falha de rede)");
      throw Object.assign(new Error("Backend de TTS indisponível"), { code: "UNAVAILABLE" });
    }
    if (!upstream.ok) {
      const detail = (await upstream.text()).slice(0, 500);
      app.log.error({ status: upstream.status, detail, model: body.model, voice: body.voice }, "TTS upstream failed");
      return reply.code(502).send({ error: { code: "UPSTREAM_ERROR", message: `TTS upstream error ${upstream.status}` } });
    }
    // Respiro de 80ms entre chunks sintetizados: sem ele a junção soa como
    // palavra amassada na costura (fim de um chunk + início do outro colados).
    if (pcmParts.length) pcmParts.push(Buffer.alloc(Math.round((TTS_SAMPLE_RATE * TTS_CHUNK_GAP_MS) / 1000) * 2, 0));
    pcmParts.push(extractWavPcm(Buffer.from(await upstream.arrayBuffer())));
  }
  const audio = buildWav(Buffer.concat(pcmParts));
  reply.header("Content-Type", "audio/wav");
  reply.header("Cache-Control", "no-store");
  return reply.send(audio);
  });
});

// Aquecimento do backend de TTS: a primeira fala pode custar segundos de carga
// (quantização q8 em CPU); reaquecer mantém o caminho quente. O BFF reaquece a
// cada 4 min durante 30 min a cada chamada — o frontend repete enquanto a voz
// está ligada. O aquecimento é sempre enviado: se o backend já está quente, o
// custo é uma geração pequena insignificante (~1s).
const voiceWarmer = createVoiceWarmer({
  warm: async () => {
    const upstream = await fetch(`${ttsUrl}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "audio/wav", ...(ttsApiKey ? { Authorization: `Bearer ${ttsApiKey}` } : {}) },
      body: JSON.stringify({ model: ttsModel, input: "aquecimento", voice: ttsVoice, response_format: "wav" }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!upstream.ok) throw new Error(`Aquecimento do TTS falhou (HTTP ${upstream.status})`);
    await upstream.arrayBuffer();
  },
});
app.post("/api/warm-voice", async (_request, response) => {
  // Responde já; o aquecimento segue em background pela fila de voz.
  void voiceQueue.enqueue(() => voiceWarmer.start());
  return response.code(202).send({ ok: true });
});
app.get("/api/voice-status", async () => ({ loaded: await localModels(), activeRuns: activeRuns.size }));

// Print da tela do host para o chat: o botão da barra do composer captura a
// Print da tela do servidor para o botão do chat: o BFF consulta o helper
// console-shot no host (portal Wayland, tools/console-shot/) e devolve o JPEG
// de baixa resolução em base64. Auth: mesmo token do console (hook global).
app.post("/api/screenshot", async (request, reply) => {
  try {
    // persist=true vem do plugin globalshot (captura pedida ao agente): grava a
    // cópia em media/inbound para o `MEDIA: <nome>` citado na resposta resolver.
    const shot = await captureScreenshot(record(request.body ?? {}).persist === true);
    return reply.send(shot);
  } catch (error: unknown) {
    const code = error instanceof Error && "code" in error ? String((error as { code?: string }).code) : "SCREENSHOT_FAILED";
    app.log.error({ err: error }, "Falha ao capturar a tela");
    return reply.code(500).send({ error: { code, message: error instanceof Error ? error.message : "Falha ao capturar a tela." } });
  }
});

// Frame da webcam do host para o modo vigia "webcam": mesmo fluxo do
// /api/screenshot, mas o helper devolve o frame do /dev/video0 (rota /cam).
app.post("/api/webcam", async (request, reply) => {
  try {
    const shot = await captureWebcam(record(request.body ?? {}).persist === true);
    return reply.send(shot);
  } catch (error: unknown) {
    const code = error instanceof Error && "code" in error ? String((error as { code?: string }).code) : "WEBCAM_FAILED";
    app.log.error({ err: error }, "Falha ao capturar a webcam");
    return reply.code(500).send({ error: { code, message: error instanceof Error ? error.message : "Falha ao capturar a webcam." } });
  }
});

// Limpa o contexto de uma sessão sem trocar de conversa (equivalente ao /reset
// do chat) — usado pelo modo vigia para cada ciclo começar com contexto limpo.
app.post("/api/session/reset", async (request, reply) => {
  const body = parse(z.object({ key: z.string().min(3) }), request.body);
  try {
    await rpc("sessions.reset", { key: body.key });
    return reply.send({ ok: true });
  } catch (error: unknown) {
    app.log.error({ err: error }, "Falha ao resetar a sessao");
    return reply.code(502).send({ error: { code: "SESSION_RESET_FAILED", message: error instanceof Error ? error.message : "Falha ao limpar o contexto da sessao." } });
  }
});

// Estado do checkbox VRAM para o chat: reflete a config ATUAL do Gateway para o
// modelo informado (desmarcado = num_gpu 0 pinado). Provedores que não são
// Ollama retornam vram=null (a UI esconde o checkbox).
app.get("/api/vram", async (request) => {
  const query = record(request.query);
  const ref = ollamaModelRef(typeof query.modelRef === "string" ? query.modelRef : undefined);
  if (!ref) return { vram: null as boolean | null };
  const snapshot = record(await rpc("config.get", {}));
  const current = readNumGpu(snapshot.config ?? snapshot.parsed, ref);
  return { vram: current !== 0 };
});

// ── Tela Providers (2026-12-02) ────────────────────────────────────────────────
// Snapshot: config do Gateway (providers + params por modelo) + Docker (estado
// do container, args de carga) + HTTP do backend (modelos residentes). Start/
// stop restritos a containers mapeados por um provider da config (whitelist).
// Sem socket do Docker montado → docker.available:false e a UI desabilita os
// botões de container (o resto da tela segue funcionando).
const dockerSocketPath = process.env.OPENCLAW_DOCKER_SOCKET?.trim() || "/var/run/docker.sock";
const providersLmsPath = process.env.OPENCLAW_LMS_PATH?.trim() || `${homedir()}/.lmstudio/bin/lms`;
const providersLmsHome = process.env.OPENCLAW_LMS_HOME?.trim() || homedir();
const providerProbeTimeoutMs = Number.parseInt(process.env.OPENCLAW_PROVIDERS_PROBE_TIMEOUT_MS ?? "", 10) || 2_500;

// Atividade ao vivo (tela Providers): runs vistos pelo BFF + contadores vLLM.
const runActivity = new RunActivity();
const vllmTokenSamples = new Map<string, { at: number; generated: number }>();
setInterval(() => runActivity.sweep(), 60_000).unref();

async function fetchText(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(providerProbeTimeoutMs) });
    if (!response.ok) return undefined;
    return await response.text();
  } catch { return undefined; }
}

async function fetchJson(url: string, headers?: Record<string, string>): Promise<unknown | undefined> {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(providerProbeTimeoutMs) });
    if (!response.ok) return undefined;
    return await response.json();
  } catch { return undefined; }
}

interface ProvidersSnapshotSession {
  key: string;
  model?: string;
  modelProvider?: string;
  hasActiveRun?: boolean;
  contextTokens?: number;
  totalTokens?: number;
  updatedAt?: number;
}

interface ProvidersSnapshotDeps {
  config: unknown;
  containers: Map<string, DockerContainerInfo> | undefined;
  dockerError?: string;
  sessions?: ProvidersSnapshotSession[];
}

async function buildProvidersSnapshot({ config, containers, dockerError, sessions = [] }: ProvidersSnapshotDeps): Promise<unknown> {
  const { providers: rawProviders, defaults } = readProviderConfig(config);
  const defaultsByRef = new Map(defaults.map((entry) => [entry.ref, entry]));
  const lowerRefs = new Map<string, string>();
  for (const entry of defaults) lowerRefs.set(entry.ref.toLowerCase(), entry.ref);

  // Atividade: sessões do Gateway (cobre runs de qualquer canal) + tracker do
  // BFF (tok/s ao vivo e runs iniciados aqui que ainda não aparecem na lista).
  const now = Date.now();
  const trackerRate = runActivity.tokPerSecByProvider(now);
  const trackerLast = runActivity.lastUsedByProvider(now);
  const trackerActive: { providerId: string; ref?: string; sessionKey: string }[] = [];
  const trackerRunBySession = new Map<string, { startedAt: number; lastDeltaAt: number; chars: number }>();
  for (const run of runActivity.active()) {
    trackerRunBySession.set(run.sessionKey, { startedAt: run.startedAt, lastDeltaAt: run.lastDeltaAt, chars: run.chars });
    const hint = runActivity.modelHint(run.sessionKey);
    if (hint) trackerActive.push({ providerId: providerIdOf(hint).toLowerCase(), ref: hint.toLowerCase(), sessionKey: run.sessionKey });
  }
  const sessionRates = runActivity.rateBySession(now);
  const finishedRecent = runActivity.recentlyFinished(15 * 60_000, now);
  const sessionsByProvider = new Map<string, ProvidersSnapshotSession[]>();
  for (const session of sessions) {
    const model = (session.model ?? "").trim();
    let providerId: string | undefined;
    if (model.includes("/")) providerId = providerIdOf(model);
    else if (session.modelProvider) providerId = session.modelProvider;
    if (!providerId) continue;
    const key = providerId.toLowerCase();
    const list = sessionsByProvider.get(key) ?? [];
    list.push(session);
    sessionsByProvider.set(key, list);
  }

  const rows = await Promise.all(rawProviders.map(async (provider) => {
    const kind = classifyProvider(provider.baseUrl);
    const containerName = containers ? matchContainer(provider, containers, { allowPortMatch: kind !== "cloud" }) : undefined;
    const container = containerName ? containers?.get(containerName) : undefined;
    const probe = probeBaseUrl(provider.baseUrl, container);
    const origin = originOf(probe);
    let cmd: string[] = [];
    if (container && containers) {
      cmd = await dockerContainerCmd(dockerSocketPath, container.name).catch(() => []);
    }
    const nativeLocation = kind === "container" || kind === "host-process" ? locationFromLaunchArgsSafe(cmd) : undefined;
    const nativeContext = contextFromLaunchArgs(cmd);
    const launchArgs = cmd.length > 0 ? [formatCmd(cmd)] : undefined;

    // Residentes por backend (sonda HTTP; nuvem não tem "carregado").
    let resident: Set<string> | undefined;
    let reachable = false;
    const generating = new Set<string>();
    let vllm: VllmMetrics | undefined;
    let slotsGenerating: boolean | undefined;
    if (kind === "cloud") {
      reachable = true;
    } else if (provider.id === "lmstudio" && origin) {
      const [v0, lms] = await Promise.all([
        fetchJson(`${origin}/api/v0/models`, lmstudioApiKey ? { Authorization: `Bearer ${lmstudioApiKey}` } : undefined),
        lmsLoadedModels(providersLmsPath, providersLmsHome, app.log),
      ]);
      reachable = v0 !== undefined || lms.length > 0;
      if (v0 !== undefined || lms.length > 0) {
        resident = new Set<string>();
        for (const model of normalizeLmStudioModels(v0 ?? {})) if (model.state === "loaded") resident.add(model.id.toLowerCase());
        for (const loaded of lms) {
          resident.add(loaded.identifier.toLowerCase());
          resident.add(loaded.modelKey.toLowerCase());
          if (loaded.status.includes("generating")) generating.add(loaded.identifier.toLowerCase());
        }
      }
    } else if (origin) {
      const openAi = await fetchJson(`${origin}/v1/models`);
      if (openAi !== undefined) {
        reachable = true;
        resident = new Set(normalizeOpenAiModels(openAi).map((model) => model.id.toLowerCase()));
      }
      // Métricas nativas: vLLM expõe /metrics (Prometheus); llama-server,
      // /slots (estado por slot). Um dos dois sinaliza "gerando agora".
      const metricsText = await fetchText(`${origin}/metrics`);
      if (metricsText && metricsText.includes("vllm:")) {
        vllm = vllmMetrics(vllmTokenSamples, provider.id, parsePrometheusMetrics(metricsText), now);
      } else {
        slotsGenerating = slotsBusy(await fetchJson(`${origin}/slots`));
      }
    }

    const configuredIds = new Set(provider.modelIds.map((id) => id.toLowerCase()));
    const ids = [...new Set([...provider.modelIds, ...(resident ? [...resident].filter((id) => !configuredIds.has(id)) : [])])];
    const providerKey = provider.id.toLowerCase();
    const using = sessionsByProvider.get(providerKey) ?? [];
    const activeSessions = using.filter((session) => session.hasActiveRun);
    const activeSessionKeys = new Set(activeSessions.map((session) => session.key));
    const activeRefs = new Set<string>();
    for (const session of activeSessions) {
      const model = (session.model ?? "").trim();
      if (model.includes("/")) activeRefs.add(model.toLowerCase());
      else if (session.modelProvider && model) activeRefs.add(`${session.modelProvider}/${model}`.toLowerCase());
    }
    const trackerExtra = trackerActive.filter((run) => run.providerId === providerKey && !activeSessionKeys.has(run.sessionKey));
    for (const run of trackerExtra) if (run.ref) activeRefs.add(run.ref);
    const serverBusy = (vllm !== undefined && (vllm.running ?? 0) > 0) || slotsGenerating === true;
    const models = ids.map((modelId) => {
      const ref = `${provider.id}/${modelId}`;
      const entry = defaultsByRef.get(ref) ?? (defaultsByRef.has(modelId) ? defaultsByRef.get(modelId) : undefined) ?? (lowerRefs.has(ref.toLowerCase()) ? defaultsByRef.get(lowerRefs.get(ref.toLowerCase())!) : undefined);
      const isResident = resident ? resident.has(modelId.toLowerCase()) || resident.has(ref.toLowerCase()) : null;
      const busy = activeRefs.has(ref.toLowerCase()) || generating.has(modelId.toLowerCase()) || (serverBusy && (kind === "container" || kind === "host-process"));
      return {
        id: modelId,
        ...(entry?.alias ? { alias: entry.alias } : {}),
        loaded: kind === "cloud" ? null : resident ? isResident : null,
        location: kind === "cloud" ? "cloud" : isResident ? nativeLocation ?? "unknown" : resident ? "unknown" : "unknown",
        ...(busy ? { busy: true } : {}),
        ...(entry?.params ? { params: entry.params } : {}),
        ...(nativeContext ? { contextWindow: nativeContext } : {}),
        ...(launchArgs ? { launchArgs } : {}),
      };
    });

    // Contexto: sessões em run ou em uso na última hora — somar centenas de
    // sessões dormentes (heartbeats de dias) daria um número sem leitura.
    const recentWindowMs = 60 * 60 * 1000;
    const forContext = using.filter((session) => session.hasActiveRun || (session.updatedAt ?? 0) > now - recentWindowMs);
    const usedTokens = forContext.reduce((total, session) => total + (session.totalTokens ?? 0), 0);
    const windowTokens = forContext.reduce((total, session) => total + (session.contextTokens ?? 0), 0);
    const lastCandidates = [trackerLast.get(providerKey) ?? 0, ...using.map((session) => session.updatedAt ?? 0)];
    const lastUsedAt = Math.max(...lastCandidates);
    const activeRunsCount = activeSessions.length + trackerExtra.length;
    const rawRate = vllm?.genTokPerSec ?? (activeRunsCount > 0 ? trackerRate.get(providerKey) : undefined);
    const approxRate = activeRunsCount > 0 || (rawRate ?? 0) > 0 ? rawRate : undefined;
    const activity = {
      activeRuns: activeRunsCount,
      sessionsUsing: using.length,
      usedTokens,
      windowTokens,
      approxTokPerSec: approxRate !== undefined ? Math.round(approxRate * 10) / 10 : null,
      kvPct: vllm?.kvPct ?? null,
      lastUsedAt: lastUsedAt > 0 ? lastUsedAt : null,
    };

    // Chamadas individuais (runs): ativas de qualquer canal (sessions.list) +
    // as que passaram pelo BFF (tem startedAt e rate) + encerradas ha pouco.
    const runViews: {
      sessionKey: string; agentId?: string; modelRef?: string; state: "running" | "finished";
      startedAt: number | null; lastActivityAt: number | null; endedAt?: number;
      approxTokPerSec: number | null; usedTokens: number | null; windowTokens: number | null;
    }[] = [];
    const seenRuns = new Set<string>();
    const agentOf = (key: string): string | undefined => (key.startsWith("agent:") ? key.split(":")[1] || undefined : undefined);
    const roundRate = (value: number | undefined) => (value != null ? Math.round(value * 10) / 10 : null);
    for (const session of activeSessions) {
      const tracked = trackerRunBySession.get(session.key);
      const model = (session.model ?? "").trim();
      const ref = model.includes("/") ? model : session.modelProvider && model ? `${session.modelProvider}/${model}` : undefined;
      const last = Math.max(session.updatedAt ?? 0, tracked?.lastDeltaAt ?? 0);
      runViews.push({
        sessionKey: session.key,
        agentId: agentOf(session.key),
        ...(ref ? { modelRef: ref } : {}),
        state: "running",
        startedAt: tracked?.startedAt ?? null,
        lastActivityAt: last || null,
        approxTokPerSec: roundRate(sessionRates.get(session.key)),
        usedTokens: session.totalTokens ?? null,
        windowTokens: session.contextTokens ?? null,
      });
      seenRuns.add(session.key);
    }
    for (const run of trackerExtra) {
      if (seenRuns.has(run.sessionKey)) continue;
      const tracked = trackerRunBySession.get(run.sessionKey);
      if (!tracked) continue;
      runViews.push({
        sessionKey: run.sessionKey,
        agentId: agentOf(run.sessionKey),
        ...(run.ref ? { modelRef: run.ref } : {}),
        state: "running",
        startedAt: tracked.startedAt,
        lastActivityAt: tracked.lastDeltaAt,
        approxTokPerSec: roundRate(sessionRates.get(run.sessionKey)),
        usedTokens: Math.round(tracked.chars / 4),
        windowTokens: null,
      });
      seenRuns.add(run.sessionKey);
    }
    for (const fin of finishedRecent) {
      if (seenRuns.has(fin.sessionKey)) continue;
      if (!fin.modelRef || providerIdOf(fin.modelRef).toLowerCase() !== providerKey) continue;
      const seconds = Math.max(0.5, (fin.endedAt - fin.startedAt) / 1000);
      runViews.push({
        sessionKey: fin.sessionKey,
        agentId: agentOf(fin.sessionKey),
        modelRef: fin.modelRef,
        state: "finished",
        startedAt: fin.startedAt,
        lastActivityAt: fin.endedAt,
        endedAt: fin.endedAt,
        approxTokPerSec: roundRate(fin.chars / 4 / seconds),
        usedTokens: Math.round(fin.chars / 4),
        windowTokens: null,
      });
      seenRuns.add(fin.sessionKey);
    }
    runViews.sort((a, b) => (a.state === b.state ? (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) : a.state === "running" ? -1 : 1));
    const runs = runViews.slice(0, 12);

    return {
      id: provider.id,
      ...(provider.api ? { api: provider.api } : {}),
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      kind,
      reachable,
      ...(container ? {
        container: {
          name: container.name,
          ...(container.image ? { image: container.image } : {}),
          state: container.state,
          ...(container.status ? { status: container.status } : {}),
          health: container.health ?? "none",
        },
      } : {}),
      activity,
      ...(runs.length > 0 ? { runs } : {}),
      models,
    };
  }));

  return ProvidersResponseSchema.parse({
    providers: rows,
    docker: containers ? { available: true } : { available: false, ...(dockerError ? { error: dockerError } : {}) },
    checkedAt: Date.now(),
  });
}

function locationFromLaunchArgsSafe(cmd: string[]): ReturnType<typeof locationFromLaunchArgs> {
  try { return locationFromLaunchArgs(cmd); } catch { return undefined; }
}

app.get("/api/providers", async () => {
  const snapshot = record(await rpc("config.get", {}));
  let containers: Map<string, DockerContainerInfo> | undefined;
  let dockerError: string | undefined;
  try {
    containers = await dockerListContainers(dockerSocketPath);
  } catch (error) {
    dockerError = error instanceof Error ? error.message : String(error);
    app.log.warn({ err: error }, "providers: Docker indisponível (start/stop desabilitado)");
  }
  // Sessões do Gateway alimentam o bloco de atividade (runs, contexto, tok/s).
  // Falha aqui não derruba a tela — atividade fica zerada.
  let sessions: ProvidersSnapshotSession[] = [];
  try {
    sessions = guardStaleRuns(normalizeSessions(await rpc("sessions.list", { limit: 1000, offset: 0, configuredAgentsOnly: true, includeDerivedTitles: false, includeLastMessage: false }))).sessions;
  } catch (error) {
    app.log.warn({ err: error }, "providers: sessions.list indisponível (atividade limitada)");
  }
  return buildProvidersSnapshot({ config: snapshot.config ?? snapshot.parsed, containers, dockerError, sessions });
});

// Log ao vivo do container de um provider (SSE). Mesma whitelist do start/stop:
// só container mapeado a provider da config. Frames: event meta/log/error/end.
app.get("/api/providers/logs", async (request: FastifyRequest, reply: FastifyReply) => {
  const query = record(request.query);
  const providerId = typeof query.providerId === "string" ? query.providerId.trim() : "";
  if (!providerId) throw Object.assign(new Error("providerId é obrigatório"), { code: "INVALID_REQUEST" });
  const snapshot = record(await rpc("config.get", {}));
  const { providers } = readProviderConfig(snapshot.config ?? snapshot.parsed);
  const provider = providers.find((entry) => entry.id === providerId);
  if (!provider) throw Object.assign(new Error(`Provider "${providerId}" não existe na config do Gateway`), { code: "NOT_FOUND" });
  let containers: Map<string, DockerContainerInfo>;
  try {
    containers = await dockerListContainers(dockerSocketPath);
  } catch (error) {
    throw Object.assign(new Error(`Docker indisponível: ${error instanceof Error ? error.message : String(error)}`), { code: "UNAVAILABLE" });
  }
  const name = matchContainer(provider, containers, { allowPortMatch: classifyProvider(provider.baseUrl) !== "cloud" });
  if (!name) throw Object.assign(new Error(`Provider "${providerId}" não está mapeado a um container com logs`), { code: "INVALID_REQUEST" });

  reply.hijack();
  const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
  reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no", ...buildCorsHeaders(origin) });
  reply.raw.write(`event: meta\ndata: ${JSON.stringify({ container: name, providerId })}\n\n`);
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    stream.close();
    try { reply.raw.end(); } catch { /* já encerrado */ }
  };
  const heartbeat = setInterval(() => { try { reply.raw.write(": keepalive\n\n"); } catch { cleanup(); } }, 15_000);
  const stream = dockerLogsStream({
    socketPath: dockerSocketPath,
    container: name,
    tail: Number.parseInt(typeof query.tail === "string" ? query.tail : "", 10) || 300,
    onLine: (line) => { try { reply.raw.write(`event: log\ndata: ${JSON.stringify(line)}\n\n`); } catch { cleanup(); } },
    onError: (error) => {
      if (closed) return;
      app.log.warn({ err: error, provider: providerId, container: name }, "providers: stream de logs interrompido");
      try { reply.raw.write(`event: error\ndata: ${JSON.stringify({ message: error.message })}\n\n`); } catch { /* conexão caindo */ }
      cleanup();
    },
    onEnd: () => {
      try { reply.raw.write("event: end\ndata: {}\n\n"); } catch { /* conexão caindo */ }
      cleanup();
    },
  });
  request.raw.on("close", cleanup);
});

app.post("/api/providers/container", async (request) => {
  const body = ProviderContainerActionRequestSchema.parse(request.body);
  const snapshot = record(await rpc("config.get", {}));
  const { providers } = readProviderConfig(snapshot.config ?? snapshot.parsed);
  const provider = providers.find((entry) => entry.id === body.providerId);
  if (!provider) throw Object.assign(new Error(`Provider "${body.providerId}" não existe na config do Gateway`), { code: "NOT_FOUND" });
  let containers: Map<string, DockerContainerInfo>;
  try {
    containers = await dockerListContainers(dockerSocketPath);
  } catch (error) {
    throw Object.assign(new Error(`Docker indisponível: ${error instanceof Error ? error.message : String(error)}`), { code: "UNAVAILABLE" });
  }
  const name = matchContainer(provider, containers, { allowPortMatch: classifyProvider(provider.baseUrl) !== "cloud" });
  if (!name) throw Object.assign(new Error(`Provider "${body.providerId}" não está mapeado a um container (baseUrl ${provider.baseUrl ?? "—"})`), { code: "INVALID_REQUEST" });
  const state = await dockerContainerAction(dockerSocketPath, name, body.action, body.action === "stop" ? body.timeoutSeconds : undefined);
  app.log.info({ provider: body.providerId, container: name, action: body.action, state }, "providers: ação de container executada");
  return { ok: true as const, providerId: body.providerId, container: name, action: body.action, state };
});

// Editor de params por modelo (agents.defaults.models[ref].params): merge com
// null-removal, serializado (mesma disciplina do checkbox VRAM) e validado
// contra providers existentes para não poluir a config com refs órfãs.
let paramsWriteChain: Promise<unknown> = Promise.resolve();
app.patch("/api/providers/model-params", async (request) => {
  const body = UpdateModelParamsRequestSchema.parse(request.body);
  const run = async () => {
    const snapshot = record(await rpc("config.get", {}));
    const baseHash = typeof snapshot.hash === "string" ? snapshot.hash : undefined;
    const { providers } = readProviderConfig(snapshot.config ?? snapshot.parsed);
    const providerId = body.modelRef.slice(0, body.modelRef.indexOf("/"));
    if (!providers.some((entry) => entry.id === providerId)) {
      throw Object.assign(new Error(`Provider "${providerId}" não existe na config; corrija a referência do modelo`), { code: "INVALID_REQUEST" });
    }
    const patchParams: Record<string, unknown> = { raw: buildModelParamsPatch(body.modelRef, body.params) };
    if (baseHash) patchParams.baseHash = baseHash;
    await rpc("config.patch", patchParams);
    app.log.info({ ref: body.modelRef, keys: Object.keys(body.params) }, "providers: params de modelo atualizados");
    return { ok: true as const, modelRef: body.modelRef };
  };
  const next = paramsWriteChain.then(run, run);
  paramsWriteChain = next.then(() => undefined, () => undefined);
  return next;
});

async function assertValidSessionWorkspacePath(workspacePath: string): Promise<void> {
  if (!isAbsolute(workspacePath)) {
    throw Object.assign(new Error("workspacePath must be an absolute path"), { code: "INVALID_WORKSPACE_PATH" });
  }
  if (workspacePath.includes("\0")) {
    throw Object.assign(new Error("workspacePath must not contain null bytes"), { code: "INVALID_WORKSPACE_PATH" });
  }
  const resolved = resolve(workspacePath);
  const rootResolved = resolve(sessionWorkspaceRoot);
  const pathFromRoot = relative(rootResolved, resolved);
  if (!pathFromRoot || pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw Object.assign(new Error(`workspacePath must be a descendant of ${rootResolved}`), { code: "INVALID_WORKSPACE_PATH" });
  }
  // Resolve realpath to prevent symlink escape
  try {
    const realPath = await realpath(resolved);
    const realRoot = await realpath(rootResolved);
    const realRelative = relative(realRoot, realPath);
    if (!realRelative || realRelative === ".." || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative)) {
      throw Object.assign(new Error(`workspacePath resolves outside ${realRoot} via symlink`), { code: "INVALID_WORKSPACE_PATH" });
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "INVALID_WORKSPACE_PATH") throw error;
    // Path doesn't exist yet — that's OK, we already validated the logical path
  }
}

app.post("/api/agents", async (request) => {
  const body = parse(CreateAgentRequestSchema, request.body);
  const localRelative = relative(resolve(defaultAgentWorkspaceRoot), resolve(body.workspace));
  const gatewayRelative = relative(resolve(gatewayAgentWorkspaceRoot), resolve(body.workspace));
  if (localRelative !== "" && !localRelative.startsWith("..") && !isAbsolute(localRelative)) {
    await ensureProjectsLink({ workspace: body.workspace, workspaceRoot: defaultAgentWorkspaceRoot, projectsPath: sharedProjectsPath });
  } else if (gatewayRelative === "" || gatewayRelative.startsWith("..") || isAbsolute(gatewayRelative)) {
    throw Object.assign(new Error(`Agent workspace must be a descendant of ${gatewayAgentWorkspaceRoot}`), { code: "INVALID_WORKSPACE_PATH" });
  }
  const payload = record(await rpc("agents.create", body));
  return { ok: true as const, agentId: typeof payload.agentId === "string" ? payload.agentId : body.name };
});
app.patch("/api/agents", async (request) => { const body = parse(UpdateAgentRequestSchema, request.body); await rpc("agents.update", body); return { ok: true as const, agentId: body.agentId }; });
app.delete("/api/agents", async (request) => { const body = parse(DeleteAgentRequestSchema, request.body); if (body.agentId === "main") throw Object.assign(new Error('O agente "main" não pode ser excluído'), { code: "INVALID_REQUEST" }); const payload = record(await rpc("agents.delete", body)); return { ok: true as const, agentId: body.agentId, ...(typeof payload.removedBindings === "number" ? { removedBindings: payload.removedBindings } : {}) }; });
const AgentIdParamsSchema = z.object({ agentId: z.string().trim().min(1) }).strict();
app.get("/api/agents/:agentId/files", async (request) => {
  const { agentId } = parse(AgentIdParamsSchema, request.params);
  const listing = record(await rpc("agents.files.list", { agentId }));
  const workspace = typeof listing.workspace === "string" ? listing.workspace : undefined;
  const rows = Array.isArray(listing.files) ? listing.files : [];
  const files = await Promise.all(rows.map(async (value) => {
    const meta = record(value); const parsedName = AgentContextFileNameSchema.safeParse(meta.name);
    if (!parsedName.success) return undefined;
    if (meta.missing === true) return { name: parsedName.data, missing: true as const };
    const detail = record(await rpc("agents.files.get", { agentId, name: parsedName.data }));
    const file = record(detail.file);
    return { name: parsedName.data, missing: file.missing === true, ...(typeof file.size === "number" ? { size: file.size } : {}), ...(typeof file.updatedAtMs === "number" ? { updatedAtMs: file.updatedAtMs } : {}), ...(typeof file.content === "string" ? { content: file.content } : {}) };
  }));
  return AgentContextFilesResponseSchema.parse({ agentId, workspace, files: files.filter((file) => file !== undefined) });
});
app.put("/api/agents/:agentId/files", async (request) => {
  const { agentId } = parse(AgentIdParamsSchema, request.params);
  const body = parse(UpdateAgentContextFilesRequestSchema, { ...record(request.body), agentId });
  const written = [];
  let workspace = "";
  for (const file of body.files) {
    const result = record(await rpc("agents.files.set", { agentId, name: file.name, content: file.content }));
    workspace = typeof result.workspace === "string" ? result.workspace : workspace;
    const saved = record(result.file);
    written.push({ name: file.name, missing: false, ...(typeof saved.size === "number" ? { size: saved.size } : {}), ...(typeof saved.updatedAtMs === "number" ? { updatedAtMs: saved.updatedAtMs } : {}), content: file.content });
  }
  return UpdateAgentContextFilesResponseSchema.parse({ ok: true, agentId, workspace, files: written });
});
app.get("/api/sessions", async (request) => {
  const query = parse(SessionsQuerySchema, request.query);
  return guardStaleRuns(normalizeSessions(await rpc("sessions.list", { ...query, configuredAgentsOnly: true, includeDerivedTitles: true, includeLastMessage: true })));
});
app.get("/api/sessions/summary", async (request) => {
  const raw = record(request.query);
  const requested = typeof raw.agentId === "string" ? raw.agentId.split(",").map((id) => id.trim()).filter(Boolean) : [];
  const agents = requested.length ? requested : normalizeAgents(await rpc("agents.list", {})).agents.map((agent) => agent.id);
  const pages = await Promise.all(agents.map(async (agentId) => {
    const payload = await rpc("sessions.list", { agentId, limit: 1000, offset: 0, configuredAgentsOnly: true, includeDerivedTitles: true, includeLastMessage: false });
    return { agentId, sessions: guardStaleRuns(normalizeSessions(payload)).sessions };
  }));
  const summaries = pages.map(({ agentId, sessions }) => {
    const counts = { chats: 0, tasks: 0, groups: 0, subagents: 0, archived: 0 };
    for (const session of sessions) {
      if (session.archived) { counts.archived += 1; continue; }
      if (session.parentSessionKey) counts.subagents += 1;
      else if (session.key.includes(":group:")) counts.groups += 1;
      else if (/^(dev-|analysis-|\[TAREFA\])/i.test(session.label ?? session.title ?? session.key)) counts.tasks += 1;
      else counts.chats += 1;
    }
    const latestActivityAt = sessions.reduce((latest, session) => Math.max(latest, session.lastActivityAt ?? session.updatedAt ?? 0), 0) || undefined;
    return SessionSummarySchema.parse({ agentId, ...counts, ...(latestActivityAt === undefined ? {} : { latestActivityAt }), generatedAt: Date.now() });
  });
  return SessionSummariesResponseSchema.parse({ summaries });
});
app.get("/api/notifications", async () => {
  const agents = normalizeAgents(await rpc("agents.list", {})).agents;
  const pages = await Promise.allSettled(agents.map((agent) => rpc("sessions.list", { agentId: agent.id, limit: 200, offset: 0, configuredAgentsOnly: true, includeDerivedTitles: true, includeLastMessage: true })));
  const notifications = [];
  for (let index = 0; index < agents.length; index += 1) {
    const agent = agents[index];
    const result = pages[index];
    if (!agent || result.status !== "fulfilled") continue;
    const normalized = guardStaleRuns(normalizeSessions(result.value));
    for (const session of normalized.sessions) {
      if (session.archived) continue;
      const unread = session.unread === true || (session.lastReadAt === undefined && session.lastActivityAt !== undefined);
      if (!unread) continue;
      notifications.push(NotificationItemSchema.parse({ session, agent }));
    }
  }
  notifications.sort((a, b) => (b.session.lastActivityAt ?? b.session.updatedAt ?? 0) - (a.session.lastActivityAt ?? a.session.updatedAt ?? 0));
  return NotificationsResponseSchema.parse({ notifications });
});
app.get("/api/chat/history", async (request) => {
  const query = parse(ChatHistoryQuerySchema, request.query);
  const agentId = canonicalAgentId(query.sessionKey, query.agentId);
  const payload = await rpc("chat.history", { sessionKey: query.sessionKey, ...(agentId ? { agentId } : {}), limit: query.limit, offset: query.offset });
  const history = normalizeHistory(payload, query.sessionKey);
  // Mensagens >256 KB chegam como placeholder (ex.: conclusão de image_generate
  // com base64). Recupera os anexos de mídia direto do transcript montado.
  if (history.sessionId && agentId && /^[A-Za-z0-9-]+$/.test(history.sessionId) && /^[A-Za-z0-9_-]+$/.test(agentId)) {
    const transcriptPath = resolve(defaultAgentWorkspaceRoot, "agents", agentId, "sessions", `${history.sessionId}.jsonl`);
    await recoverOversizedMedia(history.messages, transcriptPath);
  }
  return history;
});

// Proxy de mídia recebida: o Gateway persiste imagens enviadas pelo console em
// `<state>/media/inbound/<id>` (o id é o slug, ex.: `teste---<uuid>.png`) e o
// histórico referencia via `media://inbound/<id>` / `MEDIA:`. Este endpoint
// serve o arquivo com token (o hook de auth já cobre `/api/*`). O front usa a
// URL relativa `/api/media/inbound/<id>` em `<img>`.
const MIME_BY_EXT = new Map<string, string>([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"], [".svg", "image/svg+xml"],
  [".bmp", "image/bmp"], [".avif", "image/avif"], [".pdf", "application/pdf"],
]);
app.get("/api/media/inbound/:id", async (request, reply) => {
  const { id } = request.params as { id: string };
  const safeId = id.trim().replace(/[^A-Za-z0-9._-]/g, "");
  if (!safeId || safeId === "." || safeId === ".." || safeId.includes("/")) return reply.code(400).send({ error: { code: "BAD_ID", message: "id inválido" } });
  const dir = resolve(defaultAgentWorkspaceRoot, "media", "inbound");
  const file = resolve(dir, safeId);
  if (!file.startsWith(dir + "/") && file !== dir) return reply.code(400).send({ error: { code: "BAD_ID", message: "id inválido" } });
  let info;
  try { info = await realpath(file); } catch { return reply.code(404).send({ error: { code: "NOT_FOUND", message: "mídia não encontrada" } }); }
  const realDir = await realpath(dir).catch(() => dir);
  if (!info.startsWith(realDir + "/") && info !== realDir) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "acesso negado" } });
  const stat = await fs.promises.stat(info).catch(() => null);
  if (!stat || !stat.isFile()) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "mídia não encontrada" } });
  const ext = extname(info).toLowerCase();
  const mime = MIME_BY_EXT.get(ext) ?? "application/octet-stream";
  reply.header("Content-Type", mime);
  reply.header("Content-Length", stat.size);
  reply.header("Cache-Control", "private, max-age=3600");
  const stream = fs.createReadStream(info);
  return reply.send(stream);
});
// Proxy de mídia GERADA por ferramentas (ex.: `image_generate`): o Gateway grava o
// arquivo em `<state>/media/<subpasta>/<arquivo>` e referencia no texto da mensagem
// via `MEDIA:` com o caminho absoluto. O normalizador converte para
// `/api/media/file/<subpasta>/<arquivo>`; aqui servimos somente imagens dentro do
// media store, com validação de segmento + realpath (mesma política do inbound).
const IMAGE_MIME_BY_EXT = new Map([...MIME_BY_EXT].filter(([, mime]) => mime.startsWith("image/")));
app.get("/api/media/file/:dir/:name", async (request, reply) => {
  const { dir: dirParam, name } = request.params as { dir: string; name: string };
  const safeSegment = (value: string) => value !== "." && value !== ".." && /^[A-Za-z0-9._-]+$/.test(value);
  if (!safeSegment(dirParam) || !safeSegment(name)) return reply.code(400).send({ error: { code: "BAD_PATH", message: "caminho inválido" } });
  const mime = IMAGE_MIME_BY_EXT.get(extname(name).toLowerCase());
  if (!mime) return reply.code(415).send({ error: { code: "UNSUPPORTED_MEDIA", message: "somente imagens do media store" } });
  const mediaDir = resolve(defaultAgentWorkspaceRoot, "media");
  const file = resolve(mediaDir, dirParam, name);
  let info;
  try { info = await realpath(file); } catch { return reply.code(404).send({ error: { code: "NOT_FOUND", message: "mídia não encontrada" } }); }
  const realDir = await realpath(mediaDir).catch(() => mediaDir);
  if (!info.startsWith(realDir + "/")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "acesso negado" } });
  const stat = await fs.promises.stat(info).catch(() => null);
  if (!stat || !stat.isFile()) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "mídia não encontrada" } });
  reply.header("Content-Type", mime);
  reply.header("Content-Length", stat.size);
  reply.header("Cache-Control", "private, max-age=3600");
  const stream = fs.createReadStream(info);
  return reply.send(stream);
});
app.get("/api/chat/message", async (request) => {
  const query = parse(ChatMessageGetQuerySchema, request.query);
  const agentId = canonicalAgentId(query.sessionKey, query.agentId);
  const payload = record(await rpc("chat.message.get", {
    sessionKey: query.sessionKey,
    ...(agentId ? { agentId } : {}),
    messageId: query.messageId,
    maxChars: query.maxChars,
  }));
  const message = payload.message === undefined ? undefined : normalizeMessage(payload.message);
  return ChatMessageGetResponseSchema.parse({
    ok: payload.ok === true,
    ...(message ? { message } : {}),
    ...(typeof payload.unavailableReason === "string" ? { unavailableReason: payload.unavailableReason } : {}),
  });
});
app.post("/api/chat/send", async (request) => {
  const body = parse(ChatSendRequestSchema, request.body);
  // vram/modelRef são do console (checkbox VRAM) — o chat.send do Gateway tem
  // schema fechado e rejeitaria campos extras, então são removidos do payload.
  const { vram, modelRef, ...chatParams } = body;
  watchdog.cancelPending(body.sessionKey);
  if (modelRef) runActivity.noteSend(body.sessionKey, modelRef);
  if (vram !== undefined) await applyVramLoading(vram, modelRef);
  // Anexos do console: o BFF traduz para a forma do Gateway ({type, mimeType,
  // fileName, content: base64}) — o schema do Gateway é permissivo, mas a
  // forma canônica garante a normalização certa. A validação de tamanho
  // (20MB/arquivo) e rejeição de payload inválido acontece no próprio Gateway.
  const attachments = body.attachments?.map((attachment) => ({ type: "file", mimeType: attachment.mimeType, fileName: attachment.name, content: attachment.content }));
  // Provider local (lmstudio/*): garante o modelo carregado ANTES de acionar o
  // Gateway — se a carga falhar, despeja ociosos e tenta de novo; falha final
  // vira 503 claro em vez de run travado em OOM no agente.
  const localModelId = localModelManager.idFromRef(modelRef);
  if (localModelId) await localModelManager.ensure(localModelId, body.sessionKey);
  const payload = record(await rpc("chat.send", { ...chatParams, ...(attachments ? { attachments } : {}), agentId: canonicalAgentId(body.sessionKey, body.agentId), idempotencyKey: body.idempotencyKey ?? randomUUID() }));
  const runId = typeof payload.runId === "string" ? payload.runId : undefined;
  if (!runId) throw new Error("Gateway did not return a runId");
  return { runId, ...(typeof payload.status === "string" ? { status: payload.status } : {}) };
});
app.post("/api/chat/abort", async (request) => {
  const body = parse(ChatAbortRequestSchema, request.body);
  watchdog.cancelPending(body.sessionKey);
  const payload = record(await rpc("chat.abort", { ...body, agentId: canonicalAgentId(body.sessionKey, body.agentId) }));
  const runIds = Array.isArray(payload.runIds) ? payload.runIds.filter((value): value is string => typeof value === "string") : undefined;
  return { ok: typeof payload.ok === "boolean" ? payload.ok : true, aborted: typeof payload.aborted === "boolean" ? payload.aborted : (runIds?.length ?? 0) > 0, ...(runIds ? { runIds } : {}) };
});
app.post("/api/sessions", async (request) => {
  const body = parse(CreateSessionRequestSchema, request.body);
  const { workspacePath, ...createBody } = body;
  if (workspacePath !== undefined) {
    await assertValidSessionWorkspacePath(workspacePath);
  }
  const result = await rpc("sessions.create", createBody);
  const response = mutation(result, body.key);
  if (workspacePath !== undefined && typeof response.key === "string") {
    await rpc("sessions.patch", {
      key: response.key,
      ...(body.agentId ? { agentId: body.agentId } : {}),
      spawnedCwd: workspacePath,
    });
  }
  return response;
});
// ---------------------------------------------------------------------------
// Gestão genérica de conexões/canais (Telegram, Slack, WhatsApp, Discord, etc.)
// ---------------------------------------------------------------------------
const ChannelPatchBodySchema = z.object({
  enabled: z.boolean().optional(),
  dmPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).optional(),
  groupPolicy: z.enum(["open", "allowlist", "disabled"]).optional(),
  requireMention: z.boolean().optional(),
  allowFrom: z.array(z.string().max(120)).max(200).optional(),
  groupAllowFrom: z.array(z.string().max(120)).max(200).optional(),
  defaultTo: z.string().max(120).nullable().optional(),
  debounceMs: z.number().int().min(0).max(30_000).optional(),
  mediaMaxMb: z.number().int().min(1).max(500).optional(),
  mode: z.string().trim().min(1).max(40).optional(),
  botToken: z.string().max(500).optional(),
  appToken: z.string().max(500).optional(),
  agentId: z.string().max(200).nullable().optional(),
}).strict();

async function fetchChannelsOverview() {
  const [statusPayload, snapshotRaw] = await Promise.all([
    rpc("channels.status", {}).catch(() => ({})),
    rpc("config.get", {}),
  ]);
  const snapshot = record(snapshotRaw);
  const config = record(snapshot.config ?? snapshot.parsed);
  return { channels: buildChannelsOverview(statusPayload, config) };
}

app.get("/api/channels", async () => fetchChannelsOverview());

app.patch("/api/channels/:channelId", async (request) => {
  const params = record(request.params);
  const channelId = sanitizeChannelId(params.channelId);
  if (!channelId) {
    throw Object.assign(new Error("channelId inválido: use apenas [a-z0-9_-]"), { code: "INVALID_REQUEST" });
  }
  const body = parse(ChannelPatchBodySchema, request.body);
  if (body.agentId) {
    const agents = normalizeAgents(await rpc("agents.list", {})).agents;
    if (!agents.some((agent) => agent.id === body.agentId)) {
      throw Object.assign(new Error(`Agente inexistente: "${body.agentId}"`), { code: "INVALID_REQUEST" });
    }
  }
  await whatsappConfigWrite(async () => {
    const snapshot = record(await rpc("config.get", {}));
    const config = record(snapshot.config ?? snapshot.parsed);
    const baseHash = typeof snapshot.hash === "string" ? snapshot.hash : undefined;
    const patch = buildChannelConfigPatch(config, channelId, body);
    if (patch === null) return;
    await rpc("config.patch", { raw: patch, ...(baseHash ? { baseHash } : {}) });
    app.log.info({ channelId }, "channel config updated");
  });
  const overview = await fetchChannelsOverview();
  const channel = overview.channels.find((item) => item.id === channelId);
  return { ok: true as const, ...(channel ? { channel } : {}), channels: overview.channels };
});

// ---------------------------------------------------------------------------
// Canal WhatsApp por tenant (Biblioteca API / isas-mt): HTTP mínimo sobre os
// RPCs do gateway (web.login.* / channels.status / config.patch). Sem estado
// de negócio no console — o registro número↔tenant vive no core DB da
// Biblioteca API. Protegidas pelo hook de Bearer (OPENCLAW_CONSOLE_TOKEN).
// ---------------------------------------------------------------------------
const whatsappAccountId = (params: unknown): string => {
  const value = sanitizeAccountId(typeof record(params).accountId === "string" ? (record(params) as Record<string, string>).accountId : undefined);
  if (!value) throw Object.assign(new Error(`accountId inválido: use apenas [a-z0-9._-]+`), { code: "INVALID_REQUEST" });
  return value;
};
const WhatsappProvisionBodySchema = z.object({
  agentId: z.string().trim().min(1).max(200),
  displayName: z.string().trim().min(1).max(120),
}).strict();

// Cadeia única de escrita de config do canal WhatsApp (mesmo padrão do
// vramWriteChain): config.get + config.patch serializados para evitar corrida
// entre provision/delete concorrentes (baseHash lido do snapshot da vez).
let whatsappWriteChain: Promise<unknown> = Promise.resolve();
function whatsappConfigWrite(run: () => Promise<void>): Promise<void> {
  const next = whatsappWriteChain.then(run, run);
  whatsappWriteChain = next.then(() => undefined, () => undefined);
  return next;
}

// Handlers nomeados reutilizados pelas rotas canônicas E pelo alias /api/whatsapp/*.
// Adapter: handlers nomeados aceitam params crus (Fastify entrega generic
// RouteGeneric nos shorthand methods — aqui chamamos direto ou via alias).
type AccountParams = { params: Record<string, string | undefined>; body?: unknown };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const accountRoute = <T>(run: (args: AccountParams) => Promise<T>) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async (request: any): Promise<T> => run({ params: (request.params ?? {}) as Record<string, string | undefined>, body: request.body });
const handleWhatsappLoginStart = async ({ params }: AccountParams) => {
  const accountId = whatsappAccountId(params);
  const payload = await rpc("web.login.start", { accountId });
  return mapLoginStartResult(payload, Date.now());
};

const handleWhatsappLoginWait = async ({ params }: AccountParams) => {
  const accountId = whatsappAccountId(params);
  // O wait interno (default do gateway: 120s) precisa caber no tempo de
  // resposta HTTP; um pedido ainda não concluído vira { status: "pending" }
  // — a Biblioteca API pode consultar de novo.
  const payload = await rpc("web.login.wait", { accountId, timeoutMs: 50_000 }, { timeoutMs: 55_000 });
  const wait = mapLoginWaitResult(payload);
  const refreshed = typeof (payload as Record<string, unknown>).qrDataUrl === "string" ? ((payload as Record<string, unknown>).qrDataUrl as string) : undefined;
  return { ...wait, ...(wait.status === "pending" && refreshed ? { qr: refreshed } : {}) };
};

app.post("/api/channels/whatsapp/accounts/:accountId/login/start", accountRoute(handleWhatsappLoginStart));
app.get("/api/channels/whatsapp/accounts/:accountId/login/wait", accountRoute(handleWhatsappLoginWait));

const handleWhatsappStatus = async () => {
  const statusPayload = await rpc("channels.status", {});
  const snapshot = record(await rpc("config.get", {}));
  const config = record(snapshot.config ?? snapshot.parsed);
  return { accounts: extractWhatsappAccounts(statusPayload, config) };
};
app.get("/api/channels/whatsapp/status", handleWhatsappStatus);

const handleWhatsappProvision = async ({ params, body }: AccountParams) => {
  const accountId = whatsappAccountId(params);
  const parsedBody = parse(WhatsappProvisionBodySchema, body);
  const input: WhatsappProvisionInput = { accountId, agentId: parsedBody.agentId, displayName: parsedBody.displayName };
  const agents = normalizeAgents(await rpc("agents.list", {})).agents;
  const validationError = validateProvisionInput(input, agents.map((agent) => agent.id));
  if (validationError) throw Object.assign(new Error(validationError), { code: "INVALID_REQUEST" });
  await whatsappConfigWrite(async () => {
    const snapshot = record(await rpc("config.get", {}));
    const config = record(snapshot.config ?? snapshot.parsed);
    const baseHash = typeof snapshot.hash === "string" ? snapshot.hash : undefined;
    const patch = buildProvisionPatch(config, input);
    if (patch === null) return; // idempotente: conta + binding já existem
    await rpc("config.patch", { raw: patch, ...(baseHash ? { baseHash } : {}) });
    app.log.info({ accountId, agentId: parsedBody.agentId }, "WhatsApp account provisioned (account + route binding)");
  });
  return { ok: true as const, accountId, agentId: parsedBody.agentId };
};
app.put("/api/channels/whatsapp/accounts/:accountId/provision", accountRoute(handleWhatsappProvision));

const handleWhatsappDelete = async ({ params }: AccountParams) => {
  const accountId = whatsappAccountId(params);
  let removed = false;
  await whatsappConfigWrite(async () => {
    const snapshot = record(await rpc("config.get", {}));
    const config = record(snapshot.config ?? snapshot.parsed);
    const baseHash = typeof snapshot.hash === "string" ? snapshot.hash : undefined;
    const patch = buildDeletePatch(config, accountId);
    if (patch === null) return; // nada a remover: conta/binding já inexistem
    removed = true;
    await rpc("config.patch", { raw: patch, ...(baseHash ? { baseHash } : {}) });
    app.log.info({ accountId }, "WhatsApp account removed (account + route binding)");
  });
  return { ok: true as const, accountId, removed };
};
app.delete("/api/channels/whatsapp/accounts/:accountId", accountRoute(handleWhatsappDelete));

// ---------------------------------------------------------------------------
// Alias /api/whatsapp/* — contrato consumido pela ponte da Vitrine IA
// (Biblioteca API já validou envs/pass-through contra este prefixo). Chama os
// MESMOS handlers nomeados das rotas canônicas /api/channels/whatsapp/*:
// lógica única, sem duplicação; as canônicas seguem sendo o contrato oficial
// documentado em docs/api/whatsapp-channels.md. accountId pode vir no caminho,
// na query ou no corpo; sem ele cai-se na única conta configurada do canal
// (caso de uso típico: um único WhatsApp por agente).
// Adapter fino p/ o genérico RouteGeneric do Fastify (params tipados como unknown no generic default).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AliasRun = (args: { params?: Record<string, string | undefined>; body?: unknown }) => Promise<any>;
const resolveAliasAccountId = async (candidate: string | undefined): Promise<string> => {
  if (candidate) return candidate;
  // Fallback: única conta configurada no canal.
  const statusPayload = record(await rpc("channels.status", {}));
  const snapshot = record(await rpc("config.get", {}));
  const config = record(snapshot.config ?? snapshot.parsed);
  const accounts = extractWhatsappAccounts(statusPayload, config).map((account) => account.accountId);
  if (accounts.length !== 1) throw Object.assign(new Error(accounts.length === 0 ? "Nenhuma conta WhatsApp configurada — informe ?accountId=" : "Múltiplas contas WhatsApp configuradas — informe ?accountId="), { code: "INVALID_REQUEST" });
  return accounts[0];
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const aliasHandler = (run: AliasRun, needsAccount = true) => async function whatsappAlias(request: any) {
  if (!needsAccount) return await run({ params: {}, body: request.body });
  const pathParams = (request.params ?? {}) as Record<string, string | undefined>;
  const query = (request.query ?? {}) as Record<string, string | undefined>;
  const bodyRecord = record(request.body);
  const accountId = pathParams.accountId
    ?? (typeof query.accountId === "string" ? query.accountId : undefined)
    ?? (typeof bodyRecord.accountId === "string" ? bodyRecord.accountId : undefined);
  const resolved = await resolveAliasAccountId(accountId);
  return await run({ params: { accountId: resolved }, body: request.body });
};
interface AliasRoute {
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  run: AliasRun;
  needsAccount?: boolean;
}
const aliasRoutes: AliasRoute[] = [
  { method: "POST", url: "/api/whatsapp/accounts/:accountId/login/start", run: accountRoute(handleWhatsappLoginStart) },
  { method: "GET", url: "/api/whatsapp/accounts/:accountId/login/wait", run: accountRoute(handleWhatsappLoginWait) },
  { method: "PUT", url: "/api/whatsapp/accounts/:accountId/provision", run: accountRoute(handleWhatsappProvision) },
  { method: "DELETE", url: "/api/whatsapp/accounts/:accountId", run: accountRoute(handleWhatsappDelete) },
  { method: "GET", url: "/api/whatsapp/status", run: handleWhatsappStatus, needsAccount: false },
  // Formas curtas sem segmento de conta (a ponte da Vitrine chama /api/whatsapp/login/start):
  { method: "POST", url: "/api/whatsapp/login/start", run: accountRoute(handleWhatsappLoginStart) },
  { method: "GET", url: "/api/whatsapp/login/wait", run: accountRoute(handleWhatsappLoginWait) },
];
for (const { method, url, run, needsAccount = true } of aliasRoutes) {
  app.route({ method, url, handler: aliasHandler(run, needsAccount) });
}

app.post("/api/sessions/fork", async (request) => { const body = parse(ForkSessionRequestSchema, request.body); return mutation(await rpc("sessions.create", { ...body, agentId: canonicalAgentId(body.parentSessionKey, body.agentId), fork: true }), body.key); });
app.patch("/api/sessions", async (request) => { const body = parse(PatchSessionRequestSchema, request.body); return mutation(await rpc("sessions.patch", { ...body, agentId: canonicalAgentId(body.key, body.agentId) }), body.key); });
app.get("/api/sessions/describe", async (request) => {
  const query = parse(SessionsDescribeQuerySchema, request.query);
  // Nota: o gateway rejeita `agentId` em sessions.describe ("unexpected property");
  // a chave já codifica o agente. `agentId` fica no contrato p/ compatibilidade,
  // mas não é repassado ao RPC.
  const payload = record(await rpc("sessions.describe", { key: query.key }));
  let session = payload.session !== null && payload.session !== undefined && typeof payload.session === "object" && !Array.isArray(payload.session)
    ? record(payload.session)
    : undefined;
  // Fallback: o gateway pode devolver session:null no describe (resolução de store
  // por agente) enquanto o sessions.list (store combinado) enxerga a sessão.
  // A linha do list contém os mesmos campos (status/startedAt/endedAt/hasActiveRun).
  // Nota: usar configuredAgentsOnly — sem ele a listagem degradada não contém a sessão.
  if (!session) {
    const list = record(await rpc("sessions.list", { limit: 200, offset: 0, configuredAgentsOnly: true, includeDerivedTitles: true, includeLastMessage: true }));
    const rows = Array.isArray(list.sessions) ? list.sessions : [];
    const match = rows.find((row) => record(row).key === query.key);
    if (match !== undefined) session = record(match);
  }
  if (!session) {
    throw Object.assign(new Error(`Session not found: ${query.key}`), { code: "NOT_FOUND" });
  }
  // Passthrough: campos achatados no topo, null/undefined normalizados para
  // ausente. O loader do motor lê startedAt/endedAt numéricos e trata ausência
  // como "sem valor" — um null quebraria a detecção de atividade.
  const body: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(session)) if (value !== null && value !== undefined) body[field] = value;
  if (typeof body.key !== "string" || body.key.length === 0) body.key = query.key;
  // Mesma verdade do list: hasActiveRun vindo do Map do Gateway pode ser fantasma.
  if (body.hasActiveRun === true) {
    const [guarded] = guardStaleRuns(normalizeSessions({ sessions: [body] })).sessions;
    if (guarded && !guarded.hasActiveRun) body.hasActiveRun = false;
  }
  return body;
});
app.delete("/api/sessions", async (request) => {
  const body = parse(DeleteSessionRequestSchema, request.body);
  const agentId = canonicalAgentId(body.key, body.agentId);
  await rpc("sessions.patch", { key: body.key, ...(agentId ? { agentId } : {}), archived: true });
  const payload = record(await rpc("sessions.delete", { key: body.key, ...(agentId ? { agentId } : {}), archivedOnly: true, deleteTranscript: true }));
  return { ok: true as const, key: typeof payload.key === "string" ? payload.key : body.key, deleted: payload.deleted === true, ...(Array.isArray(payload.archived) ? { archived: payload.archived.filter((value): value is string => typeof value === "string") } : {}) };
});
// ── Agendamentos (cron) — proxy dos RPCs cron.* do Gateway — pedido Alexandre 2026-12-22 ──
// A saída do list é repassada "loose" de propósito: o contrato do cron vive no OpenClaw
// e evolui com ele; validar campo a campo aqui quebraria o console a cada upgrade do
// Gateway. As ENTRADAS passam pelos schemas dos contracts (payload malformado barrado cedo).
app.get("/api/cron/jobs", async () => {
  const page = record(await rpc("cron.list", { includeDisabled: true, limit: 200, sortDir: "asc" }));
  const jobs = Array.isArray(page.jobs) ? page.jobs : [];
  return { jobs, total: typeof page.total === "number" ? page.total : jobs.length };
});

app.post("/api/cron/jobs", async (request) => {
  const body = parse(CronJobCreateRequestSchema, request.body);
  const isSystemEvent = body.payloadKind === "systemEvent";
  const sessionKey = body.sessionKey?.trim();
  const params: Record<string, unknown> = {
    name: body.name.trim(),
    enabled: body.enabled,
    schedule: body.schedule,
    // systemEvent só roda na sessão principal; agentTurn isola por padrão (ou mira uma sessão nomeada).
    sessionTarget: isSystemEvent ? "main" : sessionKey ? `session:${sessionKey}` : "isolated",
    wakeMode: "now",
    payload: isSystemEvent ? { kind: "systemEvent", text: (body.text ?? "").trim() } : { kind: "agentTurn", message: (body.message ?? "").trim() },
  };
  if (body.description?.trim()) params.description = body.description.trim();
  if (body.agentId?.trim()) params.agentId = body.agentId.trim();
  await rpc("cron.add", params);
  return { ok: true as const };
});

app.patch("/api/cron/jobs/:id", async (request) => {
  const id = decodeURIComponent((request.params as { id?: string }).id ?? "").trim();
  const body = parse(CronJobPatchRequestSchema, request.body);
  const patch: Record<string, unknown> = {};
  if (body.patch.name !== undefined) patch.name = body.patch.name.trim();
  if (body.patch.description !== undefined) patch.description = (body.patch.description ?? "").trim(); // null → "" limpa sem violar o schema do Gateway
  if (body.patch.enabled !== undefined) patch.enabled = body.patch.enabled;
  if (typeof body.patch.deleteAfterRun === "boolean") patch.deleteAfterRun = body.patch.deleteAfterRun;
  if (body.patch.schedule) {
    const schedule = body.patch.schedule;
    // tz=null violaria additionalProperties:false do Gateway — só vai quando existir.
    patch.schedule = schedule.kind === "cron" ? { kind: "cron", expr: schedule.expr, ...(schedule.tz ? { tz: schedule.tz } : {}) } : schedule;
  }
  if (body.patch.text) patch.payload = { kind: "systemEvent", text: body.patch.text };
  else if (body.patch.message) patch.payload = { kind: "agentTurn", message: body.patch.message };
  if (id && Object.keys(patch).length) await rpc("cron.update", { id, patch });
  return { ok: true as const };
});

app.delete("/api/cron/jobs/:id", async (request) => {
  const id = decodeURIComponent((request.params as { id?: string }).id ?? "").trim();
  await rpc("cron.remove", { id });
  return { ok: true as const };
});

app.post("/api/cron/jobs/:id/run", async (request) => {
  const id = decodeURIComponent((request.params as { id?: string }).id ?? "").trim();
  const result = await rpc<unknown>("cron.run", { id, mode: "force" });
  return { ok: true as const, ...(result && typeof result === "object" ? record(result) : {}) };
});

app.get("/api/events", async (request: FastifyRequest, reply: FastifyReply) => {
  reply.hijack();
  const sseOrigin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
  reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no", ...buildCorsHeaders(sseOrigin) });
  sseClients.add(reply.raw); reply.raw.write(`event: status\ndata: ${JSON.stringify(status())}\n\n`);
  const heartbeat = setInterval(() => { try { reply.raw.write(": keepalive\n\n"); } catch { clearInterval(heartbeat); } }, 15_000);
  request.raw.on("close", () => { clearInterval(heartbeat); sseClients.delete(reply.raw); });
});

const webRoot = process.env.CONSOLE_WEB_DIST ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
await app.register(fastifyStatic, { root: webRoot, prefix: "/" });
app.setNotFoundHandler((request, reply) => request.url.startsWith("/api/") ? reply.code(404).send({ error: { code: "NOT_FOUND", message: "Route not found" } }) : reply.sendFile("index.html"));

await app.listen({ host: "0.0.0.0", port });
void gateway.start().catch((error: unknown) => { gatewayError = error instanceof Error ? error.message : String(error); app.log.error({ err: error }, "initial Gateway connection failed; reconnect remains enabled"); });

async function shutdown(signal: string) { app.log.info({ signal }, "shutting down"); gateway.stop(); for (const client of sseClients) try { client.end(); } catch { /* noop */ } await app.close(); process.exit(0); }
process.on("SIGTERM", () => void shutdown("SIGTERM")); process.on("SIGINT", () => void shutdown("SIGINT"));
