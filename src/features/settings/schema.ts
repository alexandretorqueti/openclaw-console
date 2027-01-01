import { z } from 'zod';

export const OpenClawProviderModelLimitsSchema = z.object({
  index: z.number().int().nonnegative(),
  id: z.string().min(1),
  name: z.string().optional(),
  contextWindow: z.number().int().positive().nullable(),
  maxTokens: z.number().int().positive().nullable(),
});
export type OpenClawProviderModelLimits = z.infer<
  typeof OpenClawProviderModelLimitsSchema
>;

export const OpenClawProviderTimeoutSchema = z.object({
  id: z.string().min(1),
  api: z.string().optional(),
  baseUrl: z.string().optional(),
  timeoutSeconds: z.number().int().positive().nullable(),
  contextWindow: z.number().int().positive().nullable().optional(),
  maxTokens: z.number().int().positive().nullable().optional(),
  modelCount: z.number().int().nonnegative(),
  models: z.array(OpenClawProviderModelLimitsSchema).default([]),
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
  modelLimits: z
    .record(
      z.string().min(1),
      z.object({
        contextWindow: z.number().int().min(1024).max(4_000_000).nullable(),
        maxTokens: z.number().int().min(256).max(500_000).nullable(),
      }),
    )
    .optional(),
});
export type UpdateOpenClawConfigRequest = z.infer<
  typeof UpdateOpenClawConfigRequestSchema
>;

// (Fantasmas E — Desvio 1b, subtarefa 3) Fallback transitório de sessão gerenciada pelo Motor v3.
// DESLIGADO por default: só é ligado via PUT /api/watchdog ou watchdog.json quando o Alexandre
// autorizar a janela até o registro explícito (motor-sessions) existir em produção. O padrão do
// fallback NÃO É ancorado porque as chaves reais chegam como agent:<agentId>:<chave>; ancorar com ^
// nunca casaria. Armadilha documentada: `dev-` sem prefixo `:` casa substrings de chave humana
// (ex.: 'agent:x:code-review-ui' contém 'review-'). Regex inválida → config não corrompe:
// safeParse falha e o chamador mantém o último valor válido + warn (ver o RunWatchdog no console antigo, repo openclaw-console).
export const WatchdogConfigSchema = z.object({
  loopControlEnabled: z.boolean(),
  loopRepeats: z.number().int().min(2).max(12),
  errorResumeEnabled: z.boolean(),
  contextGuardEnabled: z.boolean(),
  contextMaxResultChars: z.number().int().min(5_000).max(500_000),
  managedSessionKeyPattern: z.string().optional(),
});
export type WatchdogConfig = z.infer<typeof WatchdogConfigSchema>;

// (Fantasmas E — Desvio 1b, subtarefa 5) Flag derivada do registro explícito de sessões do Motor v3
// (MotorSessionRegistry.has na camada HTTP). Campo OBRIGATÓRIO no contrato da fatia: a camada HTTP
// normaliza toda entrada de recent antes do parse (ver api.ts), então payloads legados sem o campo
// não chegam aqui; a UI exibe o badge somente quando managed === true.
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
  managed: z.boolean(),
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
    current.providers.map((p) => [p.id, p]),
  );
  for (const [providerId, nextTimeout] of Object.entries(
    next.providerTimeouts,
  )) {
    const provider = currentProviders.get(providerId);
    if (!provider) continue;
    const prevTimeout = provider.timeoutSeconds ?? null;
    if (nextTimeout === prevTimeout) continue;

    const path = `models.providers.${providerId}.timeoutSeconds`;
    if (nextTimeout === null) {
      unsetPaths.push(path);
    } else {
      updates.push({ path, value: nextTimeout });
    }
  }

  // Limites por modelo (contextWindow e maxTokens em models.providers.<id>.models.<idx>.*)
  if (next.modelLimits) {
    for (const provider of current.providers) {
      for (const model of provider.models) {
        const ref = `${provider.id}/${model.id}`;
        const nextLimit = next.modelLimits[ref];
        if (!nextLimit) continue;

        const prevCtx = model.contextWindow ?? null;
        if (nextLimit.contextWindow !== prevCtx) {
          const path = `models.providers.${provider.id}.models.${model.index}.contextWindow`;
          if (nextLimit.contextWindow === null) {
            unsetPaths.push(path);
          } else {
            updates.push({ path, value: nextLimit.contextWindow });
          }
          if (provider.models.length === 1 && provider.contextWindow != null) {
            const pPath = `models.providers.${provider.id}.contextWindow`;
            if (nextLimit.contextWindow === null) {
              unsetPaths.push(pPath);
            } else {
              updates.push({ path: pPath, value: nextLimit.contextWindow });
            }
          }
        }

        const prevMax = model.maxTokens ?? null;
        if (nextLimit.maxTokens !== prevMax) {
          const path = `models.providers.${provider.id}.models.${model.index}.maxTokens`;
          if (nextLimit.maxTokens === null) {
            unsetPaths.push(path);
          } else {
            updates.push({ path, value: nextLimit.maxTokens });
          }
          if (provider.models.length === 1 && provider.maxTokens != null) {
            const pPath = `models.providers.${provider.id}.maxTokens`;
            if (nextLimit.maxTokens === null) {
              unsetPaths.push(pPath);
            } else {
              updates.push({ path: pPath, value: nextLimit.maxTokens });
            }
          }
        }
      }
    }
  }

  return { updates, unsetPaths };
}

export function formatTokensHuman(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) {
    return 'padrão';
  }
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1024) {
    const k = Math.round(tokens / 1024);
    return `${k}k`;
  }
  return String(tokens);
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
