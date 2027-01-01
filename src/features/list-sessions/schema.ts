import { z } from 'zod';

export const SessionItemSchema = z.object({
  key: z.string(),
  agentId: z.string(),
  title: z.string(),
  sessionId: z.string().optional(),
  label: z.string().optional(),
  category: z.string().optional(),
  state: z.enum(['archived', 'active', 'idle']),
  updatedAt: z.number().optional(),
  createdAt: z.number().optional(),
  archived: z.boolean(),
  pinned: z.boolean(),
  unread: z.boolean(),
  lastReadAt: z.number().optional(),
  lastActivityAt: z.number().optional(),
  hasActiveRun: z.boolean(),
  status: z.string().optional(),
  endedAt: z.number().optional(),
  parentSessionKey: z.string().optional(),
  spawnedBy: z.string().optional(),
  model: z.string().optional(),
  modelProvider: z.string().optional(),
  contextTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  contextPercent: z.number(),
  lastMessagePreview: z.string().optional(),
});

export const ListSessionsResponseSchema = z.object({
  sessions: z.array(SessionItemSchema),
  count: z.number(),
  totalCount: z.number().optional(),
  hasMore: z.boolean().optional(),
  nextOffset: z.number().optional(),
});

export type SessionItem = z.infer<typeof SessionItemSchema>;
export type ListSessionsResponse = z.infer<typeof ListSessionsResponseSchema>;