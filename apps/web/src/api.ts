import { OpenClawConsoleClient } from "@alexandretorqueti/openclaw-console-client";
import { API_BASE_URL, getStoredToken } from "./auth";
import type {
  Agent, AgentContextFile, ChatEvent as ContractChatEvent, ChatActivityEvent as ContractChatActivityEvent, ChatMessage, CronJobCreateRequest, CronJobPatchRequest, GatewayStatus as ContractGatewayStatus, ModelChoice, ModelPreparingEvent, NotificationItem, PatchSessionRequest, ProviderInfo, ProvidersResponse, Session, SessionChangedEvent, SessionSummary, WatchdogEvent, WatchdogState, WatchdogUpdateRequest,
} from "@alexandretorqueti/openclaw-console-contracts";

export type GatewayStatus = ContractGatewayStatus & { serverVersion?: string };
export type ApiAgent = Agent;
export type ApiSession = Session;
export type ApiAttachment = { name: string; mimeType: string; content: string };
export type ApiMessage = Omit<ChatMessage, "createdAt"> & { timestamp?: number };
export type ApiNotification = NotificationItem;
export type ApiModel = ModelChoice;
export type ApiAgentContextFile = AgentContextFile;
export type ApiSessionSummary = SessionSummary;
export type ChatEvent = ContractChatEvent;
export type ApiActivityEvent = ContractChatActivityEvent;
export type ApiModelPreparingEvent = ModelPreparingEvent;
export type ApiProvider = ProviderInfo;

async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const token = getStoredToken();
  return fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init?.headers ?? {}) },
  });
}
async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(path, init);
  if (!response.ok) {
    let detail = "";
    try { detail = ((await response.json()) as { error?: { message?: string } })?.error?.message ?? ""; } catch { /* não-JSON */ }
    throw new Error(detail || `Requisição indisponível (HTTP ${response.status})`);
  }
  return await response.json() as T;
}

let polishDisabled = false; // rota nova só existe após rebuild do BFF; 404 desliga as tentativas seguintes
let quickDisabled = false; // /api/voice-quick idem (container velho): 404 desliga a sessão
let faceDisabled = false; // idem p/ /api/face/* — 404 no BFF velho desliga a sessão
let faceUnavailableUntil = 0; // 503 (sentinel-face fora) → não martelar por 5min
const client = new OpenClawConsoleClient({ baseUrl: API_BASE_URL, authToken: getStoredToken() });
const messages = (rows: ChatMessage[]): ApiMessage[] => rows.map(({ createdAt, ...message }) => ({ ...message, timestamp: createdAt }));

export const api = {
  status: async (): Promise<GatewayStatus> => {
    const value = await client.getStatus();
    return { ...value, serverVersion: value.version };
  },
  agents: async () => (await client.listAgents()).agents,
  models: async () => (await client.listModels()).models,
  speechSummary: async (text: string, opts?: { modo?: "resumo" | "detalhado" | "curto" | "trecho"; alvo?: string; pedido?: string; resumoAnterior?: string }): Promise<string> => {
    const token = getStoredToken();
    const response = await fetch(`${API_BASE_URL}/speech-summary`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      // extras só viajam quando pedidos — container antigo (schema strict) daria
      // 400 no caminho padrão do botão/leitura automática.
      body: JSON.stringify({
        text,
        ...(opts?.modo && opts.modo !== "resumo" ? { modo: opts.modo } : {}),
        ...(opts?.alvo ? { alvo: opts.alvo.slice(0, 200) } : {}),
        ...(opts?.pedido ? { pedido: opts.pedido.slice(0, 300) } : {}),
        ...(opts?.resumoAnterior ? { resumoAnterior: opts.resumoAnterior.slice(0, 20_000) } : {}),
      }),
    });
    if (!response.ok) throw new Error(`Resumo por voz indisponível (HTTP ${response.status})`);
    const payload = await response.json() as { summary?: unknown };
    if (typeof payload.summary !== "string" || !payload.summary.trim()) throw new Error("Resumo por voz vazio");
    return payload.summary.trim();
  },
  // Ditado por voz: o blob cru do MediaRecorder vai ao BFF, que repassa ao
  // Whisper (sentinel-whisper). O Content-Type vem do próprio blob (audio/webm…).
  stt: async (audio: Blob): Promise<string> => {
    const token = getStoredToken();
    const response = await fetch(`${API_BASE_URL}/stt`, {
      method: "POST",
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: audio,
    });
    if (!response.ok) {
      let detail = "";
      try { detail = ((await response.json()) as { error?: { message?: string } })?.error?.message ?? ""; } catch { /* resposta não-JSON */ }
      throw new Error(detail || "Transcrição de voz indisponível (verifique o sentinel-whisper)");
    }
    const payload = await response.json() as { text?: unknown };
    return typeof payload.text === "string" ? payload.text.trim() : "";
  },
  // Camada 2 do ditado (2026-12-07): polimento com IA local no BFF. Retorna o
  // texto corrigido ou null (IA indisponível, container sem a rota, timeout) —
  // null significa "segue com o texto bruto", nunca trava o ditado.
  polishDictation: async (segment: string, draft: string): Promise<string | null> => {
    if (polishDisabled) return null;
    if (localStorage.getItem("openclaw-console.dictation-polish") === "0") return null;
    const token = getStoredToken();
    try {
      const response = await fetch(`${API_BASE_URL}/dictation/polish`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ segment, draft: draft.slice(-1500) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 404) { polishDisabled = true; return null; } // BFF antigo (container ainda não rebuildado)
      if (!response.ok) return null;
      const payload = await response.json() as { text?: unknown; changed?: unknown };
      if (payload.changed === true && typeof payload.text === "string" && payload.text.trim()) return payload.text.trim();
      return null;
    } catch { return null; }
  },
  // IA rápida de voz (2026-12-09): confirmação ao enviar ("ack"), comentário de
  // progresso a cada 5 min ("progress") e correção do rascunho na confirmação de
  // envio por voz ("edit"). "" = silencioso (rota ausente, modelo fora, timeout)
  // — nenhuma dessas falas trava nada.
  voiceQuick: async (modo: "ack" | "progress" | "edit", payload: { texto?: string; parcial?: string; ultima?: string; fala?: string }): Promise<string> => {
    if (quickDisabled) return "";
    const token = getStoredToken();
    try {
      const response = await fetch(`${API_BASE_URL}/voice-quick`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ modo, ...payload }),
        signal: AbortSignal.timeout(modo === "edit" ? 18_000 : 10_000),
      });
      if (response.status === 404) { quickDisabled = true; return ""; }
      if (!response.ok) return "";
      const payloadJson = await response.json() as { phrase?: unknown };
      return typeof payloadJson.phrase === "string" ? payloadJson.phrase.trim() : "";
    } catch { return ""; }
  },
  // Vigia facial: veredito do sentinel-face p/ um frame (base64). null = sem
  // informação (rota ausente, serviço fora, erro) — o loop segue como antes.
  identifyFace: async (imageBase64: string): Promise<{ face: boolean; matched: string | null; similarity: number | null; threshold: number } | null> => {
    if (faceDisabled || Date.now() < faceUnavailableUntil) return null;
    const token = getStoredToken();
    try {
      const response = await fetch(`${API_BASE_URL}/face/identify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ image: imageBase64 }),
        signal: AbortSignal.timeout(75_000), // retinaface+facenet em CPU dividida com a IA pode demorar
      });
      if (response.status === 404) { faceDisabled = true; return null; }
      if (response.status === 503) { faceUnavailableUntil = Date.now() + 300_000; return null; }
      if (!response.ok) return null;
      const payload = await response.json() as { face?: unknown; matched?: unknown; similarity?: unknown; threshold?: unknown };
      return {
        face: payload.face === true,
        matched: typeof payload.matched === "string" && payload.matched ? payload.matched : null,
        similarity: typeof payload.similarity === "number" ? payload.similarity : null,
        threshold: typeof payload.threshold === "number" ? payload.threshold : 0.5,
      };
    } catch { return null; }
  },
  enrollFace: async (subject: string, imageBase64: string): Promise<{ ok: boolean; error?: string }> => {
    const token = getStoredToken();
    try {
      const response = await fetch(`${API_BASE_URL}/face/enroll`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ subject, image: imageBase64 }),
        signal: AbortSignal.timeout(75_000),
      });
      if (response.status === 404) { faceDisabled = true; return { ok: false, error: "Rota de faces indisponível (BFF desatualizado)." }; }
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { error?: { message?: string } } | null;
        return { ok: false, error: payload?.error?.message || `HTTP ${response.status}` };
      }
      return { ok: true };
    } catch { return { ok: false, error: "Serviço de faces indisponível." }; }
  },
  listFaces: async (): Promise<string[] | null> => {
    const token = getStoredToken();
    try {
      const response = await fetch(`${API_BASE_URL}/face/identities`, {
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return null;
      const payload = await response.json() as { subjects?: unknown };
      return Array.isArray(payload.subjects) ? payload.subjects.filter((s): s is string => typeof s === "string") : [];
    } catch { return null; }
  },
  deleteFace: async (subject: string): Promise<boolean> => {
    const token = getStoredToken();
    try {
      const response = await fetch(`${API_BASE_URL}/face/identities/${encodeURIComponent(subject)}`, {
        method: "DELETE",
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(15_000),
      });
      return response.ok;
    } catch { return false; }
  },
  speechAudio: async (text: string, opts?: { engine?: string; voice?: string; seed?: number; language?: string }): Promise<Blob> => {
    const token = getStoredToken();
    const response = await fetch(`${API_BASE_URL}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ text, ...opts }),
    });
    if (!response.ok) {
      let detail = "";
      try { detail = ((await response.json()) as { error?: { message?: string } })?.error?.message ?? ""; } catch { /* resposta não-JSON */ }
      throw new Error(detail || `TTS local indisponível (HTTP ${response.status})`);
    }
    return await response.blob();
  },
  // Catálogo de vozes do motor (proxy BFF → /v1/audio/voices do backend).
  ttsVoices: async (engine: string): Promise<{ engine: string; voices: { id: string; label: string }[] }> =>
    apiJson(`/tts/voices?engine=${encodeURIComponent(engine)}`),
  // Mantém o Phonon residente no Ollama enquanto a voz está ligada (o BFF
  // reaquece sozinho a cada 4 min durante 30 min por chamada).
  warmVoice: async (): Promise<void> => {
    const token = getStoredToken();
    try {
      await fetch(`${API_BASE_URL}/warm-voice`, {
        method: "POST",
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      });
    } catch { /* melhor esforço: a fala funciona mesmo sem aquecimento */ }
  },
  // Estado do checkbox VRAM (config atual do Gateway para o modelo): true = VRAM,
  // false = num_gpu=0 pinado (RAM), null = modelo não-Ollama (esconde o checkbox).
  vramStatus: async (modelRef: string): Promise<boolean | null> => {
    const token = getStoredToken();
    const response = await fetch(`${API_BASE_URL}/vram?${new URLSearchParams({ modelRef })}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`Estado VRAM indisponível (HTTP ${response.status})`);
    const payload = await response.json() as { vram?: boolean | null };
    return typeof payload.vram === "boolean" ? payload.vram : null;
  },
  createAgent: (input: { name: string; workspace: string; model?: string; emoji?: string; avatar?: string }) => client.createAgent(input),
  // Tela Providers (2026-12-02)
  providers: async (): Promise<ProvidersResponse> => apiJson<ProvidersResponse>("/providers"),
  async providerContainerAction(input: { providerId: string; action: "start" | "stop"; timeoutSeconds?: number }): Promise<{ state: string }> {
    return apiJson<{ state: string }>("/providers/container", { method: "POST", body: JSON.stringify(input) });
  },
  updateModelParams: async (modelRef: string, params: Record<string, string | number | boolean | null>): Promise<{ ok: boolean }> => apiJson("/providers/model-params", { method: "PATCH", body: JSON.stringify({ modelRef, params }) }),
  // Log ao vivo do container de um provider (SSE via fetch — mesma auth REST).
  // Promise resolve quando o stream termina; encerra pelo signal (abort).
  providersLogs: async (
    providerId: string,
    handlers: {
      onMeta?: (meta: { container: string }) => void;
      onLine?: (line: { stream: "stdout" | "stderr"; ts?: number; text: string }) => void;
      onError?: (message: string) => void;
      onEnd?: () => void;
    },
    signal: AbortSignal,
  ): Promise<void> => {
    const response = await apiFetch(`/providers/logs?providerId=${encodeURIComponent(providerId)}`, { signal });
    if (!response.ok) {
      let detail = "";
      try { detail = ((await response.json()) as { error?: { message?: string } })?.error?.message ?? ""; } catch { /* não-JSON */ }
      throw new Error(detail || `Logs indisponíveis (HTTP ${response.status})`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Resposta sem stream de logs");
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          let event = "message";
          let data = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data += line.slice(5).trimStart();
          }
          if (!data) continue;
          try {
            if (event === "meta") handlers.onMeta?.(JSON.parse(data) as { container: string });
            else if (event === "log") handlers.onLine?.(JSON.parse(data) as { stream: "stdout" | "stderr"; ts?: number; text: string });
            else if (event === "error") handlers.onError?.((JSON.parse(data) as { message?: string }).message ?? "falha no stream de logs");
          } catch { /* frame malformado: ignora */ }
        }
      }
    } catch (error) {
      if (!signal.aborted) handlers.onError?.(error instanceof Error ? error.message : String(error));
      else return;
    }
    handlers.onEnd?.();
  },
  updateAgent: (input: { agentId: string; name?: string; workspace?: string; model?: string; emoji?: string; avatar?: string }) => client.updateAgent(input),
  deleteAgent: (input: { agentId: string; deleteFiles?: boolean }) => client.deleteAgent({ deleteFiles: false, ...input }),
  agentContextFiles: (agentId: string) => client.getAgentContextFiles(agentId),
  updateAgentContextFiles: (agentId: string, files: Array<{ name: AgentContextFile["name"]; content: string }>) => client.updateAgentContextFiles({ agentId, files }),
  sessions: (agentId: string, offset = 0, limit = 10, search?: string) => client.listSessions({ agentId, limit, offset, ...(search ? { search } : {}) }),
  sessionSummaries: (agentIds?: string[]) => client.listSessionSummaries(agentIds),
  notifications: async () => (await client.listNotifications()).notifications,
  history: async (sessionKey: string, agentId: string) => {
    const value = await client.getChatHistory({ sessionKey, agentId, limit: 300, offset: 0 });
    return { ...value, messages: messages(value.messages) };
  },
  send: (input: { sessionKey: string; agentId: string; sessionId?: string; message: string; vram?: boolean; modelRef?: string; attachments?: ApiAttachment[] }) => client.sendChat(input),
  abort: (input: { sessionKey: string; agentId: string; runId?: string }) => client.abortChat(input),
  createSession: (input: { agentId: string; label?: string; model?: string }) => client.createSession(input),
  forkSession: (input: { parentSessionKey: string; agentId: string; label?: string }) => client.forkSession(input),
  patchSession: (input: PatchSessionRequest) => client.patchSession(input),
  deleteSession: (input: { key: string; agentId: string }) => client.deleteSession(input),
  cronList: () => client.cronList(true),
  cronCreate: (input: CronJobCreateRequest) => client.cronCreate(input),
  cronUpdate: (id: string, patch: CronJobPatchRequest["patch"]) => client.cronUpdate(id, patch),
  cronRemove: (id: string) => client.cronRemove(id),
  cronRunNow: (id: string) => client.cronRunNow(id),
  watchdog: (): Promise<WatchdogState> => client.getWatchdog(),
  updateWatchdog: (input: WatchdogUpdateRequest): Promise<WatchdogState> => client.updateWatchdog(input),
  events(handlers: { onChat: (event: ChatEvent) => void; onActivity?: (event: ApiActivityEvent) => void; onModel?: (event: ApiModelPreparingEvent) => void; onStatus: (status: GatewayStatus) => void; onSessions: (event: SessionChangedEvent) => void; onWatchdog?: (event: WatchdogEvent) => void; onOpen?: () => void; onError?: (error: Event | Error) => void }) {
    return client.subscribeEvents({ onChat: handlers.onChat, onActivity: handlers.onActivity, onModel: handlers.onModel, onStatus: handlers.onStatus, onSessions: handlers.onSessions, onWatchdog: handlers.onWatchdog, onOpen: handlers.onOpen, onError: handlers.onError });
  },
};
