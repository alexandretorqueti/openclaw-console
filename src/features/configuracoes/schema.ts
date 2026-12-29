import { z } from 'zod';

export const OpenClawProviderTimeoutSchema = z.object({
  id: z.string().min(1),
  api: z.string().optional(),
  baseUrl: z.string().optional(),
  timeoutSeconds: z.number().int().positive().nullable(),
  modelCount: z.number().int().nonnegative(),
});
export type OpenClawProviderTimeout = z.infer<
  typeof OpenClawProviderTimeoutSchema
>;

export const OpenClawModelOptionSchema = z.object({
  ref: z.string().min(1),
  alias: z.string().optional(),
});
export type OpenClawModelOption = z.infer<typeof OpenClawModelOptionSchema>;

export const OpenClawCompactionConfigSchema = z.object({
  model: z.string(),
  timeoutSeconds: z.number().int().min(30).max(7200),
  reserveTokensFloor: z.number().int().min(1000).max(500_000),
  maxActiveTranscriptBytes: z.string().trim().min(1).max(32),
  midTurnPrecheckEnabled: z.boolean(),
  notifyUser: z.boolean(),
  truncateAfterCompaction: z.boolean(),
});
export type OpenClawCompactionConfig = z.infer<
  typeof OpenClawCompactionConfigSchema
>;

export const OpenClawConfigResponseSchema = z.object({
  maxConcurrent: z.number().int().min(1).max(32),
  timeoutSeconds: z.number().int().min(30).max(86_400),
  primaryModel: z.string(),
  fallbackModels: z.array(z.string()),
  imageModel: z.string(),
  toolResultMaxChars: z.number().int().min(1000).max(2_000_000),
  userTimezone: z.string(),
  compaction: OpenClawCompactionConfigSchema,
  providers: z.array(OpenClawProviderTimeoutSchema),
  models: z.array(OpenClawModelOptionSchema),
});
export type OpenClawConfigResponse = z.infer<
  typeof OpenClawConfigResponseSchema
>;

export const UpdateOpenClawConfigRequestSchema = z.object({
  maxConcurrent: z.number().int().min(1).max(32),
  timeoutSeconds: z.number().int().min(30).max(86_400),
  primaryModel: z.string().trim().min(1),
  fallbackModels: z.array(z.string().trim().min(1)),
  imageModel: z.string().trim(),
  toolResultMaxChars: z.number().int().min(1000).max(2_000_000),
  userTimezone: z.string().trim().min(1),
  compaction: OpenClawCompactionConfigSchema,
  providerTimeouts: z.record(
    z.string().min(1),
    z.number().int().min(10).max(86_400).nullable(),
  ),
});
export type UpdateOpenClawConfigRequest = z.infer<
  typeof UpdateOpenClawConfigRequestSchema
>;

export const WatchdogConfigSchema = z.object({
  loopControlEnabled: z.boolean(),
  loopRepeats: z.number().int().min(2).max(12),
  errorResumeEnabled: z.boolean(),
  contextGuardEnabled: z.boolean(),
  contextMaxResultChars: z.number().int().min(5_000).max(500_000),
});
export type WatchdogConfig = z.infer<typeof WatchdogConfigSchema>;

export const WatchdogEventSchema = z.object({
  sessionKey: z.string(),
  agentId: z.string().optional(),
  runId: z.string().optional(),
  action: z.enum([
    'loop-abort',
    'loop-detected',
    'error-resume',
    'error-resume-skipped',
    'context-warning',
  ]),
  reason: z.string(),
  at: z.number(),
});
export type WatchdogEvent = z.infer<typeof WatchdogEventSchema>;

export const WatchdogStateSchema = z.object({
  config: WatchdogConfigSchema,
  recent: z.array(WatchdogEventSchema),
});
export type WatchdogState = z.infer<typeof WatchdogStateSchema>;

export interface ConfigBatchOp {
  path: string;
  value: unknown;
}

export function buildOpenClawBatchUpdates(
  current: OpenClawConfigResponse,
  next: UpdateOpenClawConfigRequest,
): { updates: ConfigBatchOp[]; unsetPaths: string[] } {
  const updates: ConfigBatchOp[] = [];
  const unsetPaths: string[] = [];

  if (next.maxConcurrent !== current.maxConcurrent) {
    updates.push({
      path: 'agents.defaults.maxConcurrent',
      value: next.maxConcurrent,
    });
  }
  if (next.timeoutSeconds !== current.timeoutSeconds) {
    updates.push({
      path: 'agents.defaults.timeoutSeconds',
      value: next.timeoutSeconds,
    });
  }
  if (next.primaryModel !== current.primaryModel) {
    updates.push({
      path: 'agents.defaults.model.primary',
      value: next.primaryModel,
    });
  }
  if (
    JSON.stringify(next.fallbackModels) !==
    JSON.stringify(current.fallbackModels)
  ) {
    updates.push({
      path: 'agents.defaults.model.fallbacks',
      value: next.fallbackModels,
    });
  }
  if (next.imageModel !== current.imageModel) {
    if (next.imageModel) {
      updates.push({
        path: 'agents.defaults.imageModel',
        value: next.imageModel,
      });
    } else {
      unsetPaths.push('agents.defaults.imageModel');
    }
  }
  if (next.toolResultMaxChars !== current.toolResultMaxChars) {
    updates.push({
      path: 'agents.defaults.contextLimits.toolResultMaxChars',
      value: next.toolResultMaxChars,
    });
  }
  if (next.userTimezone !== current.userTimezone) {
    updates.push({
      path: 'agents.defaults.userTimezone',
      value: next.userTimezone,
    });
  }

  // Compactação
  if (next.compaction.model !== current.compaction.model && next.compaction.model) {
    updates.push({
      path: 'agents.defaults.compaction.model',
      value: next.compaction.model,
    });
  }
  if (next.compaction.timeoutSeconds !== current.compaction.timeoutSeconds) {
    updates.push({
      path: 'agents.defaults.compaction.timeoutSeconds',
      value: next.compaction.timeoutSeconds,
    });
  }
  if (
    next.compaction.reserveTokensFloor !== current.compaction.reserveTokensFloor
  ) {
    updates.push({
      path: 'agents.defaults.compaction.reserveTokensFloor',
      value: next.compaction.reserveTokensFloor,
    });
  }
  if (
    next.compaction.maxActiveTranscriptBytes !==
    current.compaction.maxActiveTranscriptBytes
  ) {
    updates.push({
      path: 'agents.defaults.compaction.maxActiveTranscriptBytes',
      value: next.compaction.maxActiveTranscriptBytes,
    });
  }
  if (
    next.compaction.midTurnPrecheckEnabled !==
    current.compaction.midTurnPrecheckEnabled
  ) {
    updates.push({
      path: 'agents.defaults.compaction.midTurnPrecheck.enabled',
      value: next.compaction.midTurnPrecheckEnabled,
    });
  }
  if (next.compaction.notifyUser !== current.compaction.notifyUser) {
    updates.push({
      path: 'agents.defaults.compaction.notifyUser',
      value: next.compaction.notifyUser,
    });
  }
  if (
    next.compaction.truncateAfterCompaction !==
    current.compaction.truncateAfterCompaction
  ) {
    updates.push({
      path: 'agents.defaults.compaction.truncateAfterCompaction',
      value: next.compaction.truncateAfterCompaction,
    });
  }

  // Timeouts por provider (apenas providers existentes na config)
  const currentProviders = new Map(
    current.providers.map((p) => [p.id, p.timeoutSeconds]),
  );
  for (const [providerId, nextTimeout] of Object.entries(
    next.providerTimeouts,
  )) {
    if (!currentProviders.has(providerId)) continue;
    const prevTimeout = currentProviders.get(providerId) ?? null;
    if (nextTimeout === prevTimeout) continue;

    const path = `models.providers.${providerId}.timeoutSeconds`;
    if (nextTimeout === null) {
      unsetPaths.push(path);
    } else {
      updates.push({ path, value: nextTimeout });
    }
  }

  return { updates, unsetPaths };
}

export function formatSecondsHuman(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return 'padrão';
  }
  if (seconds < 60) return `${seconds}s`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds >= 3600) {
    const h = Math.floor(seconds / 3600);
    const m = Math.round((seconds % 3600) / 60);
    return m > 0 ? `${h}h ${m}min` : `${h}h`;
  }
  if (seconds % 60 === 0) return `${seconds / 60}min`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}min ${s}s`;
}
