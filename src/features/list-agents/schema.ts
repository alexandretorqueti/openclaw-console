import { z } from 'zod';

export const AgentItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string().optional(),
  emoji: z.string().optional(),
  avatar: z.string().optional(),
  model: z.string().optional(),
  workspace: z.string().optional(),
  status: z.enum(['online', 'unknown']),
  isDefault: z.boolean(),
});

export const ListAgentsResponseSchema = z.object({
  agents: z.array(AgentItemSchema),
  defaultAgentId: z.string().optional(),
  mainSessionKey: z.string().optional(),
});

export const AgentSessionSummarySchema = z.object({
  agentId: z.string(),
  latestActivityAt: z.number().optional(),
});

export const AgentSessionSummariesResponseSchema = z.object({
  summaries: z.array(AgentSessionSummarySchema),
});

export type AgentItem = z.infer<typeof AgentItemSchema>;
export type ListAgentsResponse = z.infer<typeof ListAgentsResponseSchema>;
export type AgentSessionSummary = z.infer<typeof AgentSessionSummarySchema>;
export type AgentSessionSummariesResponse = z.infer<
  typeof AgentSessionSummariesResponseSchema
>;