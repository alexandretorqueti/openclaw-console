import { z } from 'zod';

export const ProviderKindSchema = z.enum(['container', 'host-process', 'cloud']);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ContainerStateSchema = z.enum([
  'running',
  'restarting',
  'paused',
  'exited',
  'dead',
  'created',
  'removing',
  'absent',
  'unknown',
]);
export type ContainerState = z.infer<typeof ContainerStateSchema>;

export const ModelLocationSchema = z.enum([
  'vram',
  'ram',
  'mixed',
  'cloud',
  'unknown',
]);
export type ModelLocation = z.infer<typeof ModelLocationSchema>;

export const ModelParamValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type ModelParamValue = z.infer<typeof ModelParamValueSchema>;

export const ProviderModelSchema = z.object({
  id: z.string().min(1),
  alias: z.string().optional(),
  loaded: z.boolean().nullable(),
  location: ModelLocationSchema,
  sizeBytes: z.number().nonnegative().optional(),
  contextWindow: z.number().positive().optional(),
  params: z.record(z.string(), ModelParamValueSchema).optional(),
  launchArgs: z.array(z.string()).optional(),
  busy: z.boolean().optional(),
});
export type ProviderModel = z.infer<typeof ProviderModelSchema>;

export const ProviderRunSchema = z.object({
  sessionKey: z.string().min(1),
  agentId: z.string().optional(),
  modelRef: z.string().optional(),
  state: z.enum(['running', 'finished']),
  startedAt: z.number().nullable().optional(),
  lastActivityAt: z.number().nullable().optional(),
  endedAt: z.number().nullable().optional(),
  approxTokPerSec: z.number().nullable().optional(),
  usedTokens: z.number().nullable().optional(),
  windowTokens: z.number().nullable().optional(),
});
export type ProviderRun = z.infer<typeof ProviderRunSchema>;

export const ProviderActivitySchema = z.object({
  activeRuns: z.number().nonnegative(),
  sessionsUsing: z.number().nonnegative(),
  usedTokens: z.number().nonnegative(),
  windowTokens: z.number().nonnegative(),
  approxTokPerSec: z.number().nullable().optional(),
  kvPct: z.number().nullable().optional(),
  lastUsedAt: z.number().nullable().optional(),
});
export type ProviderActivity = z.infer<typeof ProviderActivitySchema>;

export const ProviderContainerSchema = z.object({
  name: z.string().min(1),
  image: z.string().optional(),
  state: ContainerStateSchema,
  status: z.string().optional(),
  health: z.enum(['healthy', 'unhealthy', 'starting', 'none']).optional(),
});
export type ProviderContainer = z.infer<typeof ProviderContainerSchema>;

export const ProviderInfoSchema = z.object({
  id: z.string().min(1),
  api: z.string().optional(),
  baseUrl: z.string().optional(),
  kind: ProviderKindSchema,
  reachable: z.boolean(),
  container: ProviderContainerSchema.optional(),
  activity: ProviderActivitySchema.optional(),
  runs: z.array(ProviderRunSchema).optional(),
  models: z.array(ProviderModelSchema),
  error: z.string().optional(),
});
export type ProviderInfo = z.infer<typeof ProviderInfoSchema>;

export const ProvidersResponseSchema = z.object({
  providers: z.array(ProviderInfoSchema),
  docker: z.object({
    available: z.boolean(),
    error: z.string().optional(),
  }),
  checkedAt: z.number().nonnegative(),
});
export type ProvidersResponse = z.infer<typeof ProvidersResponseSchema>;

export const ProviderContainerActionRequestSchema = z.object({
  providerId: z.string().min(1),
  action: z.enum(['start', 'stop']),
  timeoutSeconds: z.number().int().positive().optional(),
});
export type ProviderContainerActionRequest = z.infer<
  typeof ProviderContainerActionRequestSchema
>;

export const UpdateModelParamsRequestSchema = z.object({
  modelRef: z.string().min(1),
  params: z.record(z.string(), ModelParamValueSchema),
});
export type UpdateModelParamsRequest = z.infer<
  typeof UpdateModelParamsRequestSchema
>;

export function isProviderActive(provider: ProviderInfo): boolean {
  return Boolean(provider.reachable) || provider.container?.state === 'running';
}

export function sortProviders(providers: ProviderInfo[]): ProviderInfo[] {
  return [...providers].sort((a, b) => {
    const aRunning = (a.runs ?? []).filter((r) => r.state === 'running').length;
    const bRunning = (b.runs ?? []).filter((r) => r.state === 'running').length;
    if (aRunning !== bRunning) return bRunning - aRunning;
    const activeDiff = Number(isProviderActive(b)) - Number(isProviderActive(a));
    if (activeDiff !== 0) return activeDiff;
    return a.id.localeCompare(b.id);
  });
}

export function parseRunSession(sessionKey: string, explicitAgentId?: string): {
  agent?: string;
  label: string;
} {
  if (sessionKey.startsWith('agent:')) {
    const parts = sessionKey.split(':');
    return {
      agent: explicitAgentId ?? parts[1],
      label: parts.slice(2).join(':') || sessionKey,
    };
  }
  return { agent: explicitAgentId, label: sessionKey };
}

export interface RunTokPerSecDisplay {
  value: number | null;
  estimated: boolean;
  label: string;
  title: string;
}

function formatRateNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function resolveRunTokPerSec(
  run: ProviderRun,
  provider: ProviderInfo,
): RunTokPerSecDisplay {
  if (
    run.approxTokPerSec != null &&
    Number.isFinite(run.approxTokPerSec) &&
    run.approxTokPerSec > 0
  ) {
    const formatted = formatRateNumber(run.approxTokPerSec);
    return {
      value: Math.round(run.approxTokPerSec * 10) / 10,
      estimated: false,
      label: `${formatted} t/s`,
      title: `Velocidade medida nesta sessão (${formatted} tokens/s)`,
    };
  }

  const providerRate = provider.activity?.approxTokPerSec;
  if (
    run.state === 'running' &&
    providerRate != null &&
    Number.isFinite(providerRate) &&
    providerRate > 0
  ) {
    const runningCount = Math.max(
      1,
      (provider.runs ?? []).filter((item) => item.state === 'running').length,
    );
    const share = providerRate / runningCount;
    const formatted = formatRateNumber(share);
    return {
      value: Math.round(share * 10) / 10,
      estimated: true,
      label: `≈${formatted} t/s`,
      title:
        runningCount > 1
          ? `Estimativa por sessão (${formatRateNumber(providerRate)} t/s do provider ÷ ${runningCount} sessões ativas)`
          : `Throughput ao vivo do provider (${formatRateNumber(providerRate)} t/s)`,
    };
  }

  return {
    value: null,
    estimated: false,
    label: '— t/s',
    title:
      run.state === 'running'
        ? 'Aguardando tokens em streaming (prefill ou execução de ferramenta)'
        : 'Sem medição de tokens/s registrada',
  };
}

export function parseParamValue(raw: string): ModelParamValue {
  const trimmed = raw.trim();
  if (trimmed === 'null') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (
    trimmed !== '' &&
    !Number.isNaN(Number(trimmed)) &&
    /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)
  ) {
    return Number(trimmed);
  }
  return raw;
}

export function formatBytes(value?: number): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return '—';
  const gb = value / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(value / 1024 ** 2)} MB`;
}

export function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1024) return `${Math.round(value / 1024)}k`;
  return String(Math.round(value));
}

export function formatDuration(startMs: number, endMs: number): string {
  const s = Math.max(1, Math.round((endMs - startMs) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) {
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    return rem > 0 ? `${mins}m ${String(rem).padStart(2, '0')}s` : `${mins}m`;
  }
  return `${(s / 3600).toFixed(1)}h`;
}

export function formatAgo(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 5) return 'agora';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}min`;
  return `${Math.round(s / 3600)}h`;
}
