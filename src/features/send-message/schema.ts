import { z } from 'zod';

export const ModelItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  alias: z.string().optional(),
  available: z.boolean().optional(),
  contextWindow: z.number().optional(),
  sizeBytes: z.number().optional(),
  reasoning: z.boolean().optional(),
});

export const ModelsResponseSchema = z.object({
  models: z.array(ModelItemSchema),
});

export const ChatSendAttachmentSchema = z.object({
  name: z.string().min(1),
  mimeType: z.string().min(1),
  content: z.string().min(1),
});

export const ChatSendRequestSchema = z.object({
  sessionKey: z.string().min(1),
  agentId: z.string().optional(),
  message: z.string().min(1),
  modelRef: z.string().optional(),
  idempotencyKey: z.string().optional(),
  attachments: z.array(ChatSendAttachmentSchema).optional(),
});

export const ScreenshotResponseSchema = z.object({
  name: z.string().optional(),
  base64: z.string().min(1),
});

export const ChatSendResponseSchema = z.object({
  runId: z.string(),
  status: z.string().optional(),
});

export const ChatAbortRequestSchema = z.object({
  sessionKey: z.string().min(1),
  agentId: z.string().optional(),
  runId: z.string().optional(),
});

export const ChatAbortResponseSchema = z.object({
  ok: z.boolean().optional(),
  aborted: z.boolean().optional(),
  runIds: z.array(z.string()).optional(),
  status: z.string().optional(),
});

export const ChatStreamEventSchema = z.object({
  runId: z.string().optional(),
  sessionKey: z.string().optional(),
  agentId: z.string().optional(),
  seq: z.number().optional(),
  state: z.enum(['started', 'thinking', 'delta', 'final', 'aborted', 'error']),
  deltaText: z.string().optional(),
  deltaThinking: z.string().optional(),
  thinking: z.string().optional(),
  message: z
    .object({
      id: z.string().optional(),
      role: z.string().optional(),
      content: z.string().optional(),
      thinking: z.string().optional(),
    })
    .optional(),
  replace: z.boolean().optional(),
  errorMessage: z.string().optional(),
  errorKind: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Fila de mensagens (envio enquanto o agente está ocupado)
// ---------------------------------------------------------------------------

export const QueueFlushStateSchema = z.enum(['IDLE', 'SENDING', 'WAITING_RUN']);

export const QueueItemSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  sentAt: z.number().finite().nonnegative(),
  attachments: z.array(ChatSendAttachmentSchema).optional(),
});

export const SessionQueueSchema = z.object({
  sessionKey: z.string().min(1),
  items: z.array(QueueItemSchema),
  flush: QueueFlushStateSchema,
  inflightItem: QueueItemSchema.optional(),
  updatedAt: z.number().finite().nonnegative(),
});

export const PersistedQueueSchema = z.record(z.string(), SessionQueueSchema);

export const QueueEnqueueRequestSchema = z.object({
  sessionKey: z.string().min(1),
  id: z.string().min(1),
  text: z.string().min(1),
  sentAt: z.number().finite().nonnegative().optional(),
  attachments: z.array(ChatSendAttachmentSchema).optional(),
});

export type ModelItem = z.infer<typeof ModelItemSchema>;
export type ChatSendAttachment = z.infer<typeof ChatSendAttachmentSchema>;
export type ChatSendRequest = z.infer<typeof ChatSendRequestSchema>;
export type ChatSendResponse = z.infer<typeof ChatSendResponseSchema>;
export type ChatAbortRequest = z.infer<typeof ChatAbortRequestSchema>;
export type ChatAbortResponse = z.infer<typeof ChatAbortResponseSchema>;
export type ChatStreamEvent = z.infer<typeof ChatStreamEventSchema>;
export type QueueFlushState = z.infer<typeof QueueFlushStateSchema>;
export type QueueItem = z.infer<typeof QueueItemSchema>;
export type SessionQueue = z.infer<typeof SessionQueueSchema>;
export type PersistedQueue = z.infer<typeof PersistedQueueSchema>;
export type QueueEnqueueRequest = z.infer<typeof QueueEnqueueRequestSchema>;
