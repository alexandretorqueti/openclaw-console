import { z } from 'zod';

export const CronScheduleInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('cron'),
    expr: z.string().trim().min(1).max(80),
    tz: z.string().trim().min(1).max(80).optional(),
  }),
  z.object({
    kind: z.literal('every'),
    everyMs: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('at'),
    at: z.string().trim().min(1),
  }),
]);
export type CronScheduleInput = z.infer<typeof CronScheduleInputSchema>;

export const CronJobCreateRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).nullable().optional(),
    enabled: z.boolean().default(true),
    agentId: z.string().trim().min(1).nullable().optional(),
    sessionKey: z.string().trim().min(1).nullable().optional(),
    schedule: CronScheduleInputSchema,
    payloadKind: z.enum(['systemEvent', 'agentTurn']),
    text: z.string().min(1).max(50_000).optional(),
    message: z.string().min(1).max(50_000).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.payloadKind === 'systemEvent' && !value.text?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: 'Texto obrigatório para evento de sistema.',
      });
    }
    if (value.payloadKind === 'agentTurn' && !value.message?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['message'],
        message: 'Mensagem obrigatória para turno de agente.',
      });
    }
  });
export type CronJobCreateRequest = z.infer<typeof CronJobCreateRequestSchema>;

export const CronJobPatchRequestSchema = z.object({
  patch: z.object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
    deleteAfterRun: z.boolean().nullable().optional(),
    schedule: CronScheduleInputSchema.optional(),
    text: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
  }),
});
export type CronJobPatchRequest = z.infer<typeof CronJobPatchRequestSchema>;

export const CronListResponseSchema = z.object({
  jobs: z.array(z.unknown()).default([]),
  total: z.number().optional(),
});

export const CronAgentOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  emoji: z.string().optional(),
});
export type CronAgentOption = z.infer<typeof CronAgentOptionSchema>;

export const CronAgentsResponseSchema = z.object({
  agents: z.array(CronAgentOptionSchema),
});

export interface CronRow {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  scheduleKind: string;
  expr: string;
  tz: string;
  everyMs: number | null;
  atMs: number | null;
  payloadKind: string;
  text: string;
  message: string;
  sessionTarget: string;
  agentId: string;
  nextRunAtMs: number | null;
  lastRunAtMs: number | null;
  lastRunStatus: string;
  lastRunError: string;
}

export interface CronFormState {
  mode: 'create' | 'edit';
  id: string;
  name: string;
  description: string;
  kind: 'cron' | 'every' | 'at' | 'on-exit';
  expr: string;
  tz: string;
  everyValue: string;
  everyUnit: 'minutes' | 'hours' | 'days';
  atLocal: string;
  payloadKind: 'systemEvent' | 'agentTurn' | 'outro';
  text: string;
  message: string;
  agentId: string;
  enabled: boolean;
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function bool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function parseCronRow(raw: unknown): CronRow | null {
  const job = rec(raw);
  const id = str(job.id);
  if (!id) return null;
  const schedule = rec(job.schedule);
  const payload = rec(job.payload);
  const atParsed =
    typeof schedule.at === 'string' ? Date.parse(schedule.at) : Number.NaN;

  return {
    id,
    name: str(job.name) || id,
    description: str(job.description),
    enabled: bool(job.enabled, true),
    scheduleKind: str(schedule.kind),
    expr: str(schedule.expr),
    tz: str(schedule.tz),
    everyMs: num(schedule.everyMs),
    atMs: Number.isFinite(atParsed) ? atParsed : null,
    payloadKind: str(payload.kind),
    text: str(payload.text),
    message: str(payload.message),
    sessionTarget: str(job.sessionTarget),
    agentId: str(job.agentId),
    nextRunAtMs: num(job.nextRunAtMs),
    lastRunAtMs: num(job.lastRunAtMs),
    lastRunStatus: str(job.lastRunStatus),
    lastRunError: str(job.lastRunError),
  };
}

export function formatEvery(ms: number | null): string {
  if (!ms || ms <= 0) return 'a cada —';
  if (ms % 86_400_000 === 0) return `a cada ${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `a cada ${ms / 3_600_000}h`;
  return `a cada ${Math.max(1, Math.round(ms / 60_000))}min`;
}

export function formatScheduleLabel(row: CronRow): string {
  if (row.scheduleKind === 'every') return formatEvery(row.everyMs);
  if (row.scheduleKind === 'cron') {
    return row.expr
      ? `${row.expr}${row.tz ? ` · ${row.tz}` : ''}`
      : 'cron —';
  }
  if (row.scheduleKind === 'at') {
    return row.atMs
      ? `às ${new Date(row.atMs).toLocaleString('pt-BR', {
          day: '2-digit',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        })}`
      : 'data única';
  }
  return row.scheduleKind || '—';
}

export function formatTargetLabel(row: CronRow): string {
  if (row.sessionTarget === 'main') return 'sessão principal';
  if (row.sessionTarget === 'isolated') return 'isolada';
  if (row.sessionTarget === 'current') return 'sessão atual';
  if (row.sessionTarget.startsWith('session:')) {
    return row.sessionTarget.slice(0, 26);
  }
  return row.sessionTarget || '—';
}

export function formatFuture(ms: number | null, now = Date.now()): string {
  if (ms === null) return '—';
  const delta = ms - now;
  if (delta < 0) return 'atrasado';
  const min = Math.round(delta / 60_000);
  if (min < 60) return `em ${min}min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `em ${h}h`;
  return `em ${Math.round(h / 24)}d`;
}

export function formatAgo(ms: number | null, now = Date.now()): string {
  if (ms === null) return '';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return 'agora';
  if (s < 60) return `${s}s atrás`;
  if (s < 3600) return `${Math.round(s / 60)}min atrás`;
  if (s < 86_400) return `${Math.round(s / 3600)}h atrás`;
  return `${Math.round(s / 86_400)}d atrás`;
}

export function toLocalDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours(),
  )}:${pad(d.getMinutes())}`;
}

export function createEmptyCronForm(): CronFormState {
  return {
    mode: 'create',
    id: '',
    name: '',
    description: '',
    kind: 'cron',
    expr: '',
    tz: 'America/Sao_Paulo',
    everyValue: '60',
    everyUnit: 'minutes',
    atLocal: '',
    payloadKind: 'systemEvent',
    text: '',
    message: '',
    agentId: '',
    enabled: true,
  };
}

export function cronFormFromRow(row: CronRow): CronFormState {
  const everyMs = row.everyMs ?? 0;
  const unit: CronFormState['everyUnit'] =
    everyMs > 0 && everyMs % 86_400_000 === 0
      ? 'days'
      : everyMs > 0 && everyMs % 3_600_000 === 0
        ? 'hours'
        : 'minutes';
  const divisor =
    unit === 'days' ? 86_400_000 : unit === 'hours' ? 3_600_000 : 60_000;

  return {
    mode: 'edit',
    id: row.id,
    name: row.name,
    description: row.description,
    kind:
      row.scheduleKind === 'every' ||
      row.scheduleKind === 'at' ||
      row.scheduleKind === 'on-exit'
        ? row.scheduleKind
        : 'cron',
    expr: row.expr,
    tz: row.tz,
    everyValue: everyMs ? String(Math.max(1, Math.round(everyMs / divisor))) : '60',
    everyUnit: unit,
    atLocal: row.atMs ? toLocalDateTimeInput(row.atMs) : '',
    payloadKind:
      row.payloadKind === 'agentTurn'
        ? 'agentTurn'
        : row.payloadKind === 'systemEvent'
          ? 'systemEvent'
          : 'outro',
    text: row.text,
    message: row.message,
    agentId: row.agentId,
    enabled: row.enabled,
  };
}

export function buildCronSchedule(
  form: CronFormState,
  now = Date.now(),
): { schedule?: CronScheduleInput; error?: string } {
  if (form.kind === 'cron') {
    const expr = form.expr.trim();
    if (!expr) {
      return {
        error: 'Informe a expressão cron (5 campos, ex.: 0 8 * * 1-5).',
      };
    }
    return {
      schedule: {
        kind: 'cron',
        expr,
        ...(form.tz.trim() ? { tz: form.tz.trim() } : {}),
      },
    };
  }
  if (form.kind === 'every') {
    const value = Number(form.everyValue);
    if (!Number.isFinite(value) || value <= 0) {
      return { error: 'Informe um intervalo maior que zero.' };
    }
    const mult =
      form.everyUnit === 'minutes'
        ? 60_000
        : form.everyUnit === 'hours'
          ? 3_600_000
          : 86_400_000;
    return {
      schedule: { kind: 'every', everyMs: Math.round(value * mult) },
    };
  }
  if (form.kind === 'at') {
    const atMs = form.atLocal ? Date.parse(form.atLocal) : Number.NaN;
    if (!Number.isFinite(atMs)) {
      return { error: 'Escolha data e hora válidas.' };
    }
    if (form.mode === 'create' && atMs < now - 60_000) {
      return { error: 'A data precisa estar no futuro.' };
    }
    return { schedule: { kind: 'at', at: new Date(atMs).toISOString() } };
  }
  return {};
}
