import { z } from 'zod';

export const MessageAttachmentSchema = z.object({
  kind: z.literal('image'),
  url: z.string(),
  source: z.string(),
  mimeType: z.string().optional(),
});

export const MessageCanvasSchema = z.object({
  url: z.string(),
  title: z.string().optional(),
  viewId: z.string().optional(),
});

export const ChatMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant', 'system', 'tool', 'unknown']),
  content: z.string(),
  thinking: z.string().optional(),
  author: z.string().optional(),
  createdAt: z.number().optional(),
  runId: z.string().optional(),
  status: z.string().optional(),
  stopReason: z.string().optional(),
  toolName: z.string().optional(),
  attachments: z.array(MessageAttachmentSchema).optional(),
  canvas: MessageCanvasSchema.optional(),
});

export const ChatHistoryResponseSchema = z.object({
  sessionKey: z.string(),
  sessionId: z.string().optional(),
  messages: z.array(ChatMessageSchema),
  hasMore: z.boolean().optional(),
  nextOffset: z.number().optional(),
});

export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type ChatHistoryResponse = z.infer<typeof ChatHistoryResponseSchema>;
