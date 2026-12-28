import { z } from "zod";

const NonEmptyStringSchema = z.string().trim().min(1);
const NullableNonEmptyStringSchema = NonEmptyStringSchema.nullable();
const OptionalTimestampSchema = z.number().int().nonnegative().optional();

const integerQuery = (minimum: number, maximum?: number) =>
  z.preprocess(
    (value) => {
      if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
      return value;
    },
    maximum === undefined
      ? z.number().int().min(minimum)
      : z.number().int().min(minimum).max(maximum),
  );

export const AgentStatusSchema = z.enum(["online", "busy", "offline", "unknown"]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AgentSchema = z
  .object({
    id: NonEmptyStringSchema,
    name: NonEmptyStringSchema,
    role: z.string().optional(),
    emoji: z.string().optional(),
    avatar: z.string().optional(),
    model: z.string().optional(),
    workspace: z.string().optional(),
    status: AgentStatusSchema.default("unknown"),
    isDefault: z.boolean().default(false),
  })
  .strict();
export type Agent = z.infer<typeof AgentSchema>;

export const CreateAgentRequestSchema = z.object({
  name: NonEmptyStringSchema.max(120),
  workspace: NonEmptyStringSchema.max(1000),
  model: z.string().trim().min(1).max(300).optional(),
  emoji: z.string().max(32).optional(),
  avatar: z.string().max(500_000).optional(),
}).strict();
export type CreateAgentRequest = z.infer<typeof CreateAgentRequestSchema>;

export const UpdateAgentRequestSchema = z.object({
  agentId: NonEmptyStringSchema,
  name: z.string().trim().min(1).max(120).optional(),
  workspace: z.string().trim().min(1).max(1000).optional(),
  model: z.string().trim().min(1).max(300).optional(),
  emoji: z.string().max(32).optional(),
  avatar: z.string().max(500_000).optional(),
}).strict().refine((value) => Object.keys(value).some((key) => key !== "agentId"), "At least one mutable agent field is required");
export type UpdateAgentRequest = z.infer<typeof UpdateAgentRequestSchema>;

export const DeleteAgentRequestSchema = z.object({ agentId: NonEmptyStringSchema, deleteFiles: z.boolean().default(false) }).strict();
export type DeleteAgentRequest = z.infer<typeof DeleteAgentRequestSchema>;
export const AgentMutationResponseSchema = z.object({ ok: z.literal(true), agentId: NonEmptyStringSchema, removedBindings: z.number().int().nonnegative().optional() }).strict();
export type AgentMutationResponse = z.infer<typeof AgentMutationResponseSchema>;

export const AgentContextFileNameSchema = z.enum([
  "AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md", "USER.md", "HEARTBEAT.md", "BOOTSTRAP.md", "MEMORY.md",
]);
export type AgentContextFileName = z.infer<typeof AgentContextFileNameSchema>;
export const AgentContextFileSchema = z.object({
  name: AgentContextFileNameSchema,
  missing: z.boolean(),
  size: z.number().int().nonnegative().optional(),
  updatedAtMs: z.number().int().nonnegative().optional(),
  content: z.string().optional(),
}).strict();
export type AgentContextFile = z.infer<typeof AgentContextFileSchema>;
export const AgentContextFilesResponseSchema = z.object({
  agentId: NonEmptyStringSchema,
  workspace: NonEmptyStringSchema,
  files: z.array(AgentContextFileSchema),
}).strict();
export type AgentContextFilesResponse = z.infer<typeof AgentContextFilesResponseSchema>;
export const UpdateAgentContextFilesRequestSchema = z.object({
  agentId: NonEmptyStringSchema,
  files: z.array(z.object({ name: AgentContextFileNameSchema, content: z.string().max(1_000_000) }).strict()).min(1).max(8),
}).strict();
export type UpdateAgentContextFilesRequest = z.infer<typeof UpdateAgentContextFilesRequestSchema>;
export const UpdateAgentContextFilesResponseSchema = z.object({
  ok: z.literal(true),
  agentId: NonEmptyStringSchema,
  workspace: NonEmptyStringSchema,
  files: z.array(AgentContextFileSchema),
}).strict();
export type UpdateAgentContextFilesResponse = z.infer<typeof UpdateAgentContextFilesResponseSchema>;

export const ModelChoiceSchema = z.object({
  id: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  provider: NonEmptyStringSchema,
  alias: NonEmptyStringSchema.optional(),
  available: z.boolean().optional(),
  contextWindow: z.number().int().positive().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  reasoning: z.boolean().optional(),
}).strict();
export type ModelChoice = z.infer<typeof ModelChoiceSchema>;
export const ModelsResponseSchema = z.object({ models: z.array(ModelChoiceSchema) }).strict();
export type ModelsResponse = z.infer<typeof ModelsResponseSchema>;

export const SessionStateSchema = z.enum(["active", "idle", "archived", "unknown"]);
export type SessionState = z.infer<typeof SessionStateSchema>;

export const SessionSchema = z
  .object({
    key: NonEmptyStringSchema,
    sessionId: z.string().optional(),
    agentId: NonEmptyStringSchema,
    title: NonEmptyStringSchema,
    label: z.string().optional(),
    category: z.string().optional(),
    state: SessionStateSchema.default("unknown"),
    updatedAt: OptionalTimestampSchema,
    createdAt: OptionalTimestampSchema,
    archived: z.boolean().default(false),
    pinned: z.boolean().default(false),
    unread: z.boolean().default(false),
    lastReadAt: OptionalTimestampSchema,
    lastActivityAt: OptionalTimestampSchema,
    hasActiveRun: z.boolean().default(false),
    // Ciclo de vida informado pelo Gateway (running|done|failed|killed|timeout).
    // O console usa para não exibir como "em execução" sessão já encerrada cujo
    // registro de run ficou preso na memória do Gateway (bug 2026-12-28).
    status: z.string().optional(),
    endedAt: OptionalTimestampSchema,
    parentSessionKey: z.string().optional(),
    spawnedBy: z.string().optional(),
    model: z.string().optional(),
    modelProvider: z.string().optional(),
    contextTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
    contextPercent: z.number().min(0).max(100).optional(),
    lastMessagePreview: z.string().optional(),
  })
  .strict();
export type Session = z.infer<typeof SessionSchema>;

export const ChatRoleSchema = z.enum(["user", "assistant", "system", "tool", "unknown"]);
export type ChatRole = z.infer<typeof ChatRoleSchema>;

// Anexo de mídia exibido em bolhas de chat. O Gateway persiste imagens
// recebidas em `media://inbound/<id>` (arquivo em `~/.openclaw/media/inbound/`);
// o BFF resolve para `/api/media/inbound/<id>` (proxy autenticado) e o front
// renderiza como `<img>`. `source` é o id do arquivo no media store.
export const ChatMessageAttachmentSchema = z
  .object({
    kind: z.literal("image"),
    url: z.string().min(1),
    source: z.string().min(1),
    mimeType: z.string().min(1).optional(),
  })
  .strict();
export type ChatMessageAttachment = z.infer<typeof ChatMessageAttachmentSchema>;

// Canvas criado pelo agente (ferramenta `canvas`). O Gateway injeta um bloco
// `{type:"canvas", preview:{url, title}}` no histórico; o BFF o expõe aqui e
// o front renderiza como card com iframe apontando para `/__openclaw__/canvas/...`.
export const ChatMessageCanvasSchema = z
  .object({
    url: z.string().min(1),
    title: z.string().optional(),
    viewId: z.string().optional(),
  })
  .strict();
export type ChatMessageCanvas = z.infer<typeof ChatMessageCanvasSchema>;

export const ChatMessageSchema = z
  .object({
    id: NonEmptyStringSchema,
    role: ChatRoleSchema,
    content: z.string(),
    thinking: z.string().optional(),
    author: z.string().optional(),
    createdAt: OptionalTimestampSchema,
    runId: z.string().optional(),
    status: z.string().optional(),
    stopReason: z.string().optional(),
    toolName: z.string().optional(),
    attachments: z.array(ChatMessageAttachmentSchema).max(8).optional(),
    canvas: ChatMessageCanvasSchema.optional(),
  })
  .strict();
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const GatewayConnectionStateSchema = z.enum([
  "connecting",
  "connected",
  "disconnected",
  "reconnecting",
  "error",
]);
export type GatewayConnectionState = z.infer<typeof GatewayConnectionStateSchema>;

export const GatewayStatusSchema = z
  .object({
    connected: z.boolean(),
    state: GatewayConnectionStateSchema,
    gatewayUrl: z.string().optional(),
    version: z.string().optional(),
    protocol: z.number().int().positive().optional(),
    connectionId: z.string().optional(),
    canAdmin: z.boolean().default(false),
    defaultAgentWorkspaceRoot: z.string().optional(),
    uptimeMs: z.number().nonnegative().optional(),
    checkedAt: z.number().int().nonnegative(),
    error: z.string().optional(),
  })
  .strict();
export type GatewayStatus = z.infer<typeof GatewayStatusSchema>;

const ChatEventBaseSchema = z.object({
  runId: NonEmptyStringSchema,
  sessionKey: NonEmptyStringSchema,
  agentId: z.string().optional(),
  seq: z.number().int().nonnegative(),
  message: ChatMessageSchema.optional(),
});

export const ChatDeltaEventSchema = ChatEventBaseSchema.extend({
  state: z.literal("delta"),
  deltaText: z.string(),
  replace: z.boolean().optional(),
}).strict();

export const ChatFinalEventSchema = ChatEventBaseSchema.extend({
  state: z.literal("final"),
  stopReason: z.string().optional(),
}).strict();

export const ChatAbortedEventSchema = ChatEventBaseSchema.extend({
  state: z.literal("aborted"),
  errorMessage: z.string().optional(),
  stopReason: z.string().optional(),
}).strict();

export const ChatErrorEventSchema = ChatEventBaseSchema.extend({
  state: z.literal("error"),
  errorMessage: z.string().optional(),
  errorKind: z.enum(["refusal", "timeout", "rate_limit", "context_length", "unknown"]).optional(),
  stopReason: z.string().optional(),
}).strict();

export const ChatEventSchema = z.discriminatedUnion("state", [
  ChatDeltaEventSchema,
  ChatFinalEventSchema,
  ChatAbortedEventSchema,
  ChatErrorEventSchema,
]);
export type ChatEvent = z.infer<typeof ChatEventSchema>;

// Atividade ao vivo (ferramentas/pensamento) derivada dos eventos `agent` do
// Gateway, reempacada como ChatMessage para reaproveitar a renderização do
// histórico. O id é determinístico (live-*) para upsert no front; o histórico
// persistido assume a lista no fim da execução (evento terminal → loadHistory).
export const ChatActivityEventSchema = z
  .object({
    runId: NonEmptyStringSchema,
    sessionKey: NonEmptyStringSchema,
    agentId: z.string().optional(),
    seq: z.number().int().nonnegative(),
    message: ChatMessageSchema,
    // Tamanho REAL (chars) do resultado de ferramenta antes do truncamento de
    // exibição — usado pelo guardião p/ detectar "resultado imenso no contexto".
    resultChars: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ChatActivityEvent = z.infer<typeof ChatActivityEventSchema>;

// Progresso da preparação de modelo local (LM Studio) feita pelo BFF antes de
// encaminhar o chat.send: carrega o modelo pedido e, em falha por falta de
// recursos, descarrega modelos ociosos (idle) e tenta de novo. O front usa o
// evento para mostrar um banner de progresso; `failed` também chega ao front
// como erro HTTP 503 do /api/chat/send.
export const ModelPreparingEventSchema = z
  .object({
    sessionKey: z.string().trim().min(1).optional(),
    modelId: z.string().trim().min(1).max(200),
    stage: z.enum(["loading", "freeing", "ready", "failed"]),
    detail: z.string().trim().max(400).optional(),
  })
  .strict();
export type ModelPreparingEvent = z.infer<typeof ModelPreparingEventSchema>;

export const ApiErrorSchema = z
  .object({
    error: z
      .object({
        code: NonEmptyStringSchema,
        message: NonEmptyStringSchema,
        issues: z.array(z.object({ path: z.string(), message: z.string() }).strict()).optional(),
      })
      .strict(),
  })
  .strict();
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const HealthResponseSchema = z.object({ ok: z.literal(true) }).strict();
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const StatusResponseSchema = GatewayStatusSchema;
export type StatusResponse = GatewayStatus;

export const AgentsResponseSchema = z
  .object({
    agents: z.array(AgentSchema),
    defaultAgentId: z.string().optional(),
    mainSessionKey: z.string().optional(),
  })
  .strict();
export type AgentsResponse = z.infer<typeof AgentsResponseSchema>;

export const SessionsQuerySchema = z
  .object({
    agentId: z.string().trim().min(1).optional(),
    limit: integerQuery(1, 1000).default(200),
    offset: integerQuery(0).default(0),
    activeMinutes: integerQuery(1).optional(),
    search: z.string().trim().max(500).optional(),
    archived: z.preprocess(
      (value) => (value === "true" ? true : value === "false" ? false : value),
      z.boolean().optional(),
    ),
  })
  .strict();
export type SessionsQuery = z.infer<typeof SessionsQuerySchema>;

export const SessionsResponseSchema = z
  .object({
    sessions: z.array(SessionSchema),
    count: z.number().int().nonnegative(),
    totalCount: z.number().int().nonnegative().optional(),
    hasMore: z.boolean().optional(),
    nextOffset: z.number().int().nonnegative().optional(),
  })
  .strict();
export type SessionsResponse = z.infer<typeof SessionsResponseSchema>;

export const SessionSummarySchema = z.object({
  agentId: NonEmptyStringSchema,
  chats: z.number().int().nonnegative(),
  tasks: z.number().int().nonnegative(),
  groups: z.number().int().nonnegative(),
  subagents: z.number().int().nonnegative(),
  archived: z.number().int().nonnegative(),
  latestActivityAt: OptionalTimestampSchema,
  generatedAt: z.number().int().nonnegative(),
}).strict();
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const SessionSummariesResponseSchema = z.object({ summaries: z.array(SessionSummarySchema) }).strict();
export type SessionSummariesResponse = z.infer<typeof SessionSummariesResponseSchema>;

export const NotificationItemSchema = z
  .object({
    session: SessionSchema,
    agent: AgentSchema,
  })
  .strict();
export type NotificationItem = z.infer<typeof NotificationItemSchema>;

export const NotificationsResponseSchema = z
  .object({
    notifications: z.array(NotificationItemSchema),
  })
  .strict();
export type NotificationsResponse = z.infer<typeof NotificationsResponseSchema>;

export const ChatHistoryQuerySchema = z
  .object({
    sessionKey: NonEmptyStringSchema,
    agentId: z.string().trim().min(1).optional(),
    limit: integerQuery(1, 1000).default(200),
    offset: integerQuery(0).default(0),
  })
  .strict();
export type ChatHistoryQuery = z.infer<typeof ChatHistoryQuerySchema>;

export const ChatHistoryResponseSchema = z
  .object({
    sessionKey: NonEmptyStringSchema,
    sessionId: z.string().optional(),
    messages: z.array(ChatMessageSchema),
    hasMore: z.boolean().optional(),
    nextOffset: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ChatHistoryResponse = z.infer<typeof ChatHistoryResponseSchema>;

export const ChatMessageGetQuerySchema = z.object({
  sessionKey: NonEmptyStringSchema,
  agentId: z.string().trim().min(1).optional(),
  messageId: NonEmptyStringSchema,
  maxChars: integerQuery(1, 500_000).default(500_000),
}).strict();
export type ChatMessageGetQuery = z.infer<typeof ChatMessageGetQuerySchema>;

export const ChatMessageGetResponseSchema = z.object({
  ok: z.boolean(),
  message: ChatMessageSchema.optional(),
  unavailableReason: z.enum(["not_found", "oversized", "not_visible"]).optional(),
}).strict();
export type ChatMessageGetResponse = z.infer<typeof ChatMessageGetResponseSchema>;

export const ChatSendRequestSchema = z
  .object({
    sessionKey: NonEmptyStringSchema,
    agentId: z.string().trim().min(1).optional(),
    sessionId: z.string().trim().min(1).optional(),
    message: z.string().trim().min(1).max(500_000),
    thinking: z.string().trim().min(1).optional(),
    fastMode: z.union([z.boolean(), z.literal("auto")]).optional(),
    timeoutMs: z.number().int().min(0).max(3_600_000).optional(),
    // Anexos do console (upload/colagem no composer): base64 puro (sem prefixo
    // data:) — a mesma forma que o Gateway aceita em chat.send attachments.
    // Limite por arquivo do Gateway: 20MB (imagens grandes viram referência).
    attachments: z.array(
      z.object({
        name: z.string().trim().min(1).max(255),
        mimeType: z.string().trim().min(1).max(200),
        content: z.string().trim().min(1).max(40_000_000),
      }).strict()
    ).max(20).optional(),
    // Idempotency key supplied by the caller (the motor kernel generates its own UUID
    // for retries). Optional: when absent the BFF generates one server-side.
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
    // Checkbox "VRAM" do console: false fixa num_gpu=0 no modelo local (carrega na
    // RAM); true remove o fixo (volta ao padrão VRAM). modelRef é o modelo efetivo da
    // sessão (`provedor/id`) para o BFF aplicar o ajuste só naquele modelo. Provedores
    // que não são Ollama ignoram o pedido. Campos do BFF — não vão ao chat.send.
    vram: z.boolean().optional(),
    modelRef: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type ChatSendRequest = z.infer<typeof ChatSendRequestSchema>;

export const ChatSendResponseSchema = z
  .object({
    runId: NonEmptyStringSchema,
    status: z.string().optional(),
  })
  .strict();
export type ChatSendResponse = z.infer<typeof ChatSendResponseSchema>;

export const ChatAbortRequestSchema = z
  .object({
    sessionKey: NonEmptyStringSchema,
    agentId: z.string().trim().min(1).optional(),
    runId: z.string().trim().min(1).optional(),
  })
  .strict();
export type ChatAbortRequest = z.infer<typeof ChatAbortRequestSchema>;

export const ChatAbortResponseSchema = z
  .object({
    ok: z.boolean(),
    aborted: z.boolean(),
    runIds: z.array(z.string()).optional(),
  })
  .strict();
export type ChatAbortResponse = z.infer<typeof ChatAbortResponseSchema>;

export const CreateSessionRequestSchema = z
  .object({
    key: z.string().trim().min(1).optional(),
    agentId: z.string().trim().min(1).optional(),
    label: z.string().trim().min(1).max(200).optional(),
    model: z.string().trim().min(1).optional(),
    parentSessionKey: z.string().trim().min(1).optional(),
    task: z.string().max(500_000).optional(),
    message: z.string().max(500_000).optional(),
    worktree: z.boolean().optional(),
    workspacePath: z.string().max(4096).optional(),
  })
  .strict();
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const ForkSessionRequestSchema = z
  .object({
    parentSessionKey: NonEmptyStringSchema,
    key: z.string().trim().min(1).optional(),
    agentId: z.string().trim().min(1).optional(),
    label: z.string().trim().min(1).max(200).optional(),
    model: z.string().trim().min(1).optional(),
  })
  .strict();
export type ForkSessionRequest = z.infer<typeof ForkSessionRequestSchema>;

export const SessionMutationResponseSchema = z
  .object({
    ok: z.literal(true),
    key: NonEmptyStringSchema,
    sessionId: z.string().optional(),
    session: SessionSchema.optional(),
    runStarted: z.boolean().optional(),
  })
  .strict();
export type SessionMutationResponse = z.infer<typeof SessionMutationResponseSchema>;

export const PatchSessionRequestSchema = z
  .object({
    key: NonEmptyStringSchema,
    agentId: z.string().trim().min(1).optional(),
    label: NullableNonEmptyStringSchema.optional(),
    category: NullableNonEmptyStringSchema.optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
    unread: z.boolean().optional(),
    thinkingLevel: NullableNonEmptyStringSchema.optional(),
    fastMode: z.union([z.boolean(), z.literal("auto"), z.null()]).optional(),
    model: NullableNonEmptyStringSchema.optional(),
    spawnedCwd: NullableNonEmptyStringSchema.optional(),
  })
  .strict()
  .refine(
    (value) => Object.keys(value).some((key) => key !== "key" && key !== "agentId"),
    "At least one mutable session field is required",
  );
export type PatchSessionRequest = z.infer<typeof PatchSessionRequestSchema>;

export const DeleteSessionRequestSchema = z.object({
  key: NonEmptyStringSchema,
  agentId: z.string().trim().min(1).optional(),
}).strict();
export type DeleteSessionRequest = z.infer<typeof DeleteSessionRequestSchema>;

export const DeleteSessionResponseSchema = z.object({
  ok: z.literal(true),
  key: NonEmptyStringSchema,
  deleted: z.boolean(),
  archived: z.array(z.string()).optional(),
}).strict();
export type DeleteSessionResponse = z.infer<typeof DeleteSessionResponseSchema>;

export const SessionsDescribeQuerySchema = z
  .object({
    key: NonEmptyStringSchema,
    agentId: z.string().trim().min(1).optional(),
  })
  .strict();
export type SessionsDescribeQuery = z.infer<typeof SessionsDescribeQuerySchema>;

// Passthrough by design: the motor's runtime loader consumes `status` plus
// `startedAt`/`endedAt` (epoch ms) and relies on *absence* — never `null` — to
// detect activity. Extra gateway fields are preserved untouched.
export const SessionsDescribeResponseSchema = z
  .object({
    key: NonEmptyStringSchema,
    status: z.string().optional(),
    startedAt: z.number().optional(),
    endedAt: z.number().optional(),
  })
  .passthrough();
export type SessionsDescribeResponse = z.infer<typeof SessionsDescribeResponseSchema>;

// Canal WhatsApp — pareamento e gestão de contas por tenant. O console expõe
// o mínimo de HTTP sobre os RPCs do gateway (web.login.start / web.login.wait /
// channels.status / config.patch); o registro número↔tenant vive no core DB da
// Biblioteca API, nunca no console.
export const WhatsappLoginStartResponseSchema = z
  .object({
    qr: NonEmptyStringSchema,
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
export type WhatsappLoginStartResponse = z.infer<typeof WhatsappLoginStartResponseSchema>;

export const WhatsappLoginStatusSchema = z.enum(["pending", "paired", "expired", "failed"]);
export type WhatsappLoginStatus = z.infer<typeof WhatsappLoginStatusSchema>;

export const WhatsappLoginWaitResponseSchema = z
  .object({
    status: WhatsappLoginStatusSchema,
    phone: z.string().optional(),
  })
  .strict();
export type WhatsappLoginWaitResponse = z.infer<typeof WhatsappLoginWaitResponseSchema>;

export const WhatsappAccountSchema = z
  .object({
    accountId: NonEmptyStringSchema,
    connected: z.boolean(),
    phone: z.string().optional(),
    agentId: z.string().optional(),
  })
  .strict();
export type WhatsappAccount = z.infer<typeof WhatsappAccountSchema>;

export const WhatsappStatusResponseSchema = z
  .object({
    accounts: z.array(WhatsappAccountSchema),
  })
  .strict();
export type WhatsappStatusResponse = z.infer<typeof WhatsappStatusResponseSchema>;

export const WhatsappProvisionRequestSchema = z
  .object({
    agentId: NonEmptyStringSchema,
    displayName: NonEmptyStringSchema.max(120),
  })
  .strict();
export type WhatsappProvisionRequest = z.infer<typeof WhatsappProvisionRequestSchema>;

export const WhatsappProvisionResponseSchema = z
  .object({
    ok: z.literal(true),
    accountId: NonEmptyStringSchema,
    agentId: NonEmptyStringSchema,
    // `created` discrimina provisionamento novo de re-chamada idempotente
    // (re-chamada não duplica conta/binding).
    created: z.boolean(),
  })
  .strict();
export type WhatsappProvisionResponse = z.infer<typeof WhatsappProvisionResponseSchema>;

export const WhatsappDeleteResponseSchema = z
  .object({
    ok: z.literal(true),
    accountId: NonEmptyStringSchema,
  })
  .strict();
export type WhatsappDeleteResponse = z.infer<typeof WhatsappDeleteResponseSchema>;

export const SessionChangedEventSchema = z.object({
  sessionKey: NonEmptyStringSchema.optional(),
  agentId: z.string().optional(),
  reason: NonEmptyStringSchema,
  session: SessionSchema.optional(),
}).strict();
export type SessionChangedEvent = z.infer<typeof SessionChangedEventSchema>;

// ── Guardião de execução (watchdog, 2026-12-25) ──────────────────────────────
// Controle no BFF para dois problemas pedidos pelo Alexandre:
//  1) loop: o agente repete a MESMA ação (ferramenta + mesmos argumentos)
//     várias vezes num run, ou entrega o MESMO texto final várias vezes →
//     o guardião interrompe (chat.abort) e avisa.
//  2) erro: o run termina em state=error → o guardião manda uma mensagem de
//     continuação ("Você parou por causa de erro, continue o que estava
//     fazendo.") para o agente retomar sozinho, com teto de tentativas por
//     janela para o próprio guardião não virar um loop.
export const WatchdogConfigSchema = z
  .object({
    loopControlEnabled: z.boolean(),
    loopRepeats: z.number().int().min(2).max(12),
    errorResumeEnabled: z.boolean(),
    // "xerife do contexto": avisa o agente quando um run despeja resultados
    // imensos (arquivos inteiros/testes sem filtro) na conversa.
    contextGuardEnabled: z.boolean(),
    contextMaxResultChars: z.number().int().min(5_000).max(500_000),
  })
  .strict();
export type WatchdogConfig = z.infer<typeof WatchdogConfigSchema>;

export const WatchdogEventSchema = z
  .object({
    sessionKey: NonEmptyStringSchema,
    agentId: z.string().optional(),
    runId: z.string().optional(),
    // loop-abort: run interrompido por repetição de ferramenta.
    // loop-detected: mesmo final repetido (nada a abortar; sinaliza e suprime continuações).
    // error-resume: continuação automática enviada após erro.
    // error-resume-skipped: erro ocorreu, mas o guardião decidiu não continuar.
    action: z.enum(["loop-abort", "loop-detected", "error-resume", "error-resume-skipped", "context-warning"]),
    reason: NonEmptyStringSchema,
    at: z.number(),
  })
  .strict();
export type WatchdogEvent = z.infer<typeof WatchdogEventSchema>;

export const WatchdogStateSchema = z
  .object({
    config: WatchdogConfigSchema,
    recent: z.array(WatchdogEventSchema),
  })
  .strict();
export type WatchdogState = z.infer<typeof WatchdogStateSchema>;

export const WatchdogUpdateRequestSchema = WatchdogConfigSchema.partial();
export type WatchdogUpdateRequest = z.infer<typeof WatchdogUpdateRequestSchema>;

export const ConsoleEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("chat"), data: ChatEventSchema }).strict(),
  z.object({ type: z.literal("activity"), data: ChatActivityEventSchema }).strict(),
  z.object({ type: z.literal("status"), data: GatewayStatusSchema }).strict(),
  z.object({ type: z.literal("sessions"), data: SessionChangedEventSchema }).strict(),
  z.object({ type: z.literal("watchdog"), data: WatchdogEventSchema }).strict(),
]);
export type ConsoleEvent = z.infer<typeof ConsoleEventSchema>;

// Explicit BFF-prefixed aliases keep the package ergonomic for consumers that
// also import OpenClaw's own protocol contracts.
export const BffStatusResponseSchema = StatusResponseSchema;
export const BffAgentsResponseSchema = AgentsResponseSchema;
export const BffSessionsResponseSchema = SessionsResponseSchema;
export const BffNotificationsResponseSchema = NotificationsResponseSchema;
export const BffChatHistoryResponseSchema = ChatHistoryResponseSchema;
export const BffChatSendRequestSchema = ChatSendRequestSchema;
export const BffChatSendResponseSchema = ChatSendResponseSchema;
export const BffChatAbortRequestSchema = ChatAbortRequestSchema;
export const BffChatAbortResponseSchema = ChatAbortResponseSchema;
export const BffCreateSessionRequestSchema = CreateSessionRequestSchema;
export const BffForkSessionRequestSchema = ForkSessionRequestSchema;
export const BffPatchSessionRequestSchema = PatchSessionRequestSchema;
export const BffDeleteSessionRequestSchema = DeleteSessionRequestSchema;
export const BffDeleteSessionResponseSchema = DeleteSessionResponseSchema;
export const BffSessionMutationResponseSchema = SessionMutationResponseSchema;
export const BffSessionsDescribeQuerySchema = SessionsDescribeQuerySchema;
export const BffSessionsDescribeResponseSchema = SessionsDescribeResponseSchema;

// ── Providers (tela Providers, 2026-12-02) ───────────────────────────────────
// Snapshot dos provedores de modelo da config do Gateway (models.providers +
// agents.defaults.models), enriquecido com o estado do container que serve cada
// provider (Docker) e os modelos carregados em cada um.

export const ProviderKindSchema = z.enum(["container", "host-process", "cloud"]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ContainerStateSchema = z.enum([
  "running", "restarting", "paused", "exited", "dead", "created", "removing", "absent", "unknown",
]);
export type ContainerState = z.infer<typeof ContainerStateSchema>;

/** Onde o modelo residente está alocado (melhor esforço por provider). */
export const ModelLocationSchema = z.enum(["vram", "ram", "mixed", "cloud", "unknown"]);
export type ModelLocation = z.infer<typeof ModelLocationSchema>;

/** Parâmetro de carga editável: string/número/booleano; null = remover a chave. */
export const ModelParamValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type ModelParamValue = z.infer<typeof ModelParamValueSchema>;

export const ProviderModelSchema = z
  .object({
    id: NonEmptyStringSchema,
    alias: z.string().trim().min(1).optional(),
    /** true = residente no backend; false = conhecido mas descarregado; null = backend não informa. */
    loaded: z.boolean().nullable(),
    location: ModelLocationSchema,
    sizeBytes: z.number().int().nonnegative().optional(),
    contextWindow: z.number().int().positive().optional(),
    /** Params de runtime do Gateway (agents.defaults.models[ref].params). */
    params: z.record(z.string(), ModelParamValueSchema).optional(),
    /** Commando de carga nativo do backend (ex.: Cmd do container vllm/llama-server). */
    launchArgs: z.array(z.string()).optional(),
    /** true = gerando agora (run ativo visto pelo BFF, lms ps, /slots ou metrics). */
    busy: z.boolean().optional(),
  })
  .strict();
export type ProviderModel = z.infer<typeof ProviderModelSchema>;

/** Uma chamada de modelo observada pelo console (run do Gateway no provider). */
export const ProviderRunSchema = z
  .object({
    sessionKey: NonEmptyStringSchema,
    agentId: z.string().trim().min(1).optional(),
    modelRef: z.string().trim().min(1).optional(),
    state: z.enum(["running", "finished"]),
    startedAt: z.number().nullable().optional(),
    lastActivityAt: z.number().nullable().optional(),
    endedAt: z.number().nullable().optional(),
    /** tok/s estimado (chars do stream) — null quando o canal não passa pelo BFF. */
    approxTokPerSec: z.number().nullable().optional(),
    usedTokens: z.number().nullable().optional(),
    windowTokens: z.number().nullable().optional(),
  })
  .strict();
export type ProviderRun = z.infer<typeof ProviderRunSchema>;

/** Atividade ao vivo de um provider (runs do Gateway via sessions.list + tracker do BFF). */
export const ProviderActivitySchema = z
  .object({
    /** Sessões com run ativo usando modelos deste provider. */
    activeRuns: z.number().int().nonnegative(),
    /** Sessões (com ou sem run) cujo modelo aponta para este provider. */
    sessionsUsing: z.number().int().nonnegative(),
    /** Tokens de contexto ocupados (soma) nas sessões do provider. */
    usedTokens: z.number().nonnegative(),
    /** Janela de contexto total (soma) dessas sessões. */
    windowTokens: z.number().nonnegative(),
    /** Estimativa (ou métrica real do vLLM) de tokens/s dos runs ativos. */
    approxTokPerSec: z.number().nullable().optional(),
    /** % de KV-cache (vLLM) quando o backend expõe /metrics. */
    kvPct: z.number().nullable().optional(),
    /** Timestamp ms da última atividade observada (run ou fim de run recente). */
    lastUsedAt: z.number().nullable().optional(),
  })
  .strict();
export type ProviderActivity = z.infer<typeof ProviderActivitySchema>;

export const ProviderContainerSchema = z
  .object({
    name: NonEmptyStringSchema,
    image: z.string().trim().min(1).optional(),
    state: ContainerStateSchema,
    /** Texto do Docker (ex.: "Up 9 minutes", "Exited (0) 6 minutes ago"). */
    status: z.string().trim().min(1).optional(),
    health: z.enum(["healthy", "unhealthy", "starting", "none"]).optional(),
  })
  .strict();
export type ProviderContainer = z.infer<typeof ProviderContainerSchema>;

export const ProviderInfoSchema = z
  .object({
    id: NonEmptyStringSchema,
    api: z.string().trim().min(1).optional(),
    baseUrl: z.string().trim().min(1).optional(),
    kind: ProviderKindSchema,
    /** true quando o snapshot conseguiu falar com o backend (HTTP saudável). */
    reachable: z.boolean(),
    container: ProviderContainerSchema.optional(),
    activity: ProviderActivitySchema.optional(),
    /** Chamadas individuais (runs) neste provider, ativos primeiro. */
    runs: z.array(ProviderRunSchema).optional(),
    models: z.array(ProviderModelSchema),
    error: z.string().trim().min(1).optional(),
  })
  .strict();
export type ProviderInfo = z.infer<typeof ProviderInfoSchema>;

export const ProvidersResponseSchema = z
  .object({
    providers: z.array(ProviderInfoSchema),
    docker: z.object({ available: z.boolean(), error: z.string().trim().min(1).optional() }).strict(),
    checkedAt: z.number().int().nonnegative(),
  })
  .strict();
export type ProvidersResponse = z.infer<typeof ProvidersResponseSchema>;

export const ProviderContainerActionRequestSchema = z
  .object({
    providerId: NonEmptyStringSchema,
    action: z.enum(["start", "stop"]),
    /** Graça do Docker no stop (default do daemon: 10s). */
    timeoutSeconds: z.number().int().min(0).max(300).optional(),
  })
  .strict()
  .refine((value) => value.action === "start" || value.timeoutSeconds === undefined, {
    message: "timeoutSeconds só se aplica a stop",
    path: ["timeoutSeconds"],
  });
export type ProviderContainerActionRequest = z.infer<typeof ProviderContainerActionRequestSchema>;

export const ProviderContainerActionResponseSchema = z
  .object({
    ok: z.literal(true),
    providerId: NonEmptyStringSchema,
    container: NonEmptyStringSchema,
    action: z.enum(["start", "stop"]),
    state: ContainerStateSchema,
  })
  .strict();
export type ProviderContainerActionResponse = z.infer<typeof ProviderContainerActionResponseSchema>;

export const UpdateModelParamsRequestSchema = z
  .object({
    modelRef: NonEmptyStringSchema.regex(/^[^/]+\/\S+$/, "formato esperado: <provider>/<modelo>"),
    /** Chave → valor; null remove a chave. Objeto vazio = não alterar (nunca apaga params existentes). */
    params: z.record(z.string().regex(/^[A-Za-z0-9_.-]+$/, "chave inválida"), ModelParamValueSchema),
  })
  .strict();
export type UpdateModelParamsRequest = z.infer<typeof UpdateModelParamsRequestSchema>;
export const BffWhatsappLoginStartResponseSchema = WhatsappLoginStartResponseSchema;
export const BffWhatsappLoginWaitResponseSchema = WhatsappLoginWaitResponseSchema;
export const BffWhatsappStatusResponseSchema = WhatsappStatusResponseSchema;
export const BffWhatsappProvisionRequestSchema = WhatsappProvisionRequestSchema;
export const BffWhatsappProvisionResponseSchema = WhatsappProvisionResponseSchema;
export const BffWhatsappDeleteResponseSchema = WhatsappDeleteResponseSchema;



// ── Cron (agendamentos do Gateway) — pedido Alexandre 2026-12-22 ──────────────
// O BFF faz proxy dos RPCs `cron.*` do protocolo ws do Gateway. Saída de list é
// loose por decisão deliberada: o contrato da tela muda junto com a spec viva e
// validar campo-a-campo aqui só quebraria o console quando o OpenClaw evoluir; as
// ENTRADAS (criar/editar) são estritas para barrar payload malformado cedo.

export const CronScheduleInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("at"), at: NonEmptyStringSchema }),
  z.object({ kind: z.literal("every"), everyMs: z.number().int().positive(), anchorMs: z.number().optional() }),
  z.object({ kind: z.literal("cron"), expr: NonEmptyStringSchema.max(80), tz: NullableNonEmptyStringSchema.optional() }),
]);
export type CronScheduleInput = z.infer<typeof CronScheduleInputSchema>;

/** Criação aceita pelo editor da tela. Payload suporta os dois modos comuns do cron. */
export const CronJobCreateRequestSchema = z.object({
  name: NonEmptyStringSchema.max(120),
  description: NullableNonEmptyStringSchema.optional(),
  enabled: z.boolean().default(true),
  agentId: NullableNonEmptyStringSchema.optional(),
  sessionKey: NullableNonEmptyStringSchema.optional(),
  schedule: CronScheduleInputSchema,
  /** systemEvent = texto injetado na sessão principal; agentTurn = mensagem entregue a um agente isolado/corrente. */
  payloadKind: z.enum(["systemEvent", "agentTurn"]),
  text: z.string().max(50_000).min(1).optional(),      // obrigatório p/ systemEvent (refinado abaixo)
  message: z.string().max(50_000).min(1).optional(),   // obrigatório p/ agentTurn (refinado abaixo)
}).strict().superRefine((value, ctx) => {
  // O Gateway exige o campo do kind escolhido; barrar cedo com mensagem clara (400 VALIDATION_ERROR).
  if (value.payloadKind === "systemEvent" && !value.text?.trim()) ctx.addIssue({ code: "custom", path: ["text"], message: "texto obrigatório para eventos de sistema" });
  if (value.payloadKind === "agentTurn" && !value.message?.trim()) ctx.addIssue({ code: "custom", path: ["message"], message: "mensagem obrigatória para turnos de agente" });
});
export type CronJobCreateRequest = z.infer<typeof CronJobCreateRequestSchema>;

/** Patch parcial aceito pelo editor da tela (só campos que a UI edita). */
export const CronJobPatchRequestSchema = z.object({
  patch: z.object({
    name: NonEmptyStringSchema.max(120).optional(),
    description: NullableNonEmptyStringSchema.optional(),
    enabled: z.boolean().optional(),
    deleteAfterRun: z.boolean().nullable().optional(),
    schedule: CronScheduleInputSchema.optional(),
    text: NullableNonEmptyStringSchema.optional(),     // → payload.kind=systemEvent.text quando aplicável
    message: NullableNonEmptyStringSchema.optional(),  // → payload.kind=agentTurn.message quando aplicável
  }).strict(),
}).strict();
export type CronJobPatchRequest = z.infer<typeof CronJobPatchRequestSchema>;

/** Saída loose de /api/cron/jobs — rows validados na borda pelo próprio Gateway. */
export const CronJobsLooseSchema = z.object({ jobs: z.array(z.unknown()), total: z.number().int().nonnegative().optional() });

/** Ack padrão das mutações do console ({ ok:true }). */
export const OkResultSchema = z.object({ ok: z.literal(true) });
export type OkResult = z.infer<typeof OkResultSchema>;

/** Resposta de cron.run pode variar (ok/ran/reason/runId…) — aceita qualquer objeto. */
export const CronRunAckSchema = z.record(z.string(), z.unknown());
export type OkLooseResponse = Record<string, unknown>;

export interface CronJobsListResponse { jobs: unknown[]; total?: number }
