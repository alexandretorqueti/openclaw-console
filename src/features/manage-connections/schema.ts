import { z } from 'zod';

export const ChannelIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_-]{1,40}$/, 'Identificador de canal inválido');

export const DmPolicySchema = z.enum([
  'open',
  'pairing',
  'allowlist',
  'disabled',
]);

export const GroupPolicySchema = z.enum(['open', 'allowlist', 'disabled']);

export const ChannelAccountSummarySchema = z.object({
  accountId: z.string(),
  enabled: z.boolean().optional(),
  configured: z.boolean().optional(),
  running: z.boolean().optional(),
  connected: z.boolean().optional(),
  healthState: z.string().optional(),
  phone: z.string().optional(),
  agentId: z.string().optional(),
  lastConnectedAt: z.number().nullable().optional(),
  lastInboundAt: z.number().nullable().optional(),
  lastOutboundAt: z.number().nullable().optional(),
  lastError: z.string().nullable().optional(),
});

export const ChannelBindingSummarySchema = z.object({
  agentId: z.string(),
  accountId: z.string().optional(),
  teamId: z.string().optional(),
});

export const ChannelSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  configured: z.boolean(),
  running: z.boolean(),
  connected: z.boolean(),
  healthState: z.string().optional(),
  mode: z.string().optional(),
  lastStartAt: z.number().nullable().optional(),
  lastConnectedAt: z.number().nullable().optional(),
  lastEventAt: z.number().nullable().optional(),
  lastInboundAt: z.number().nullable().optional(),
  lastOutboundAt: z.number().nullable().optional(),
  lastError: z.string().nullable().optional(),
  dmPolicy: z.string().optional(),
  groupPolicy: z.string().optional(),
  requireMention: z.boolean().optional(),
  allowFrom: z.array(z.string()).default([]),
  groupAllowFrom: z.array(z.string()).default([]),
  defaultTo: z.string().optional(),
  debounceMs: z.number().int().optional(),
  mediaMaxMb: z.number().int().optional(),
  hasBotToken: z.boolean().default(false),
  hasAppToken: z.boolean().default(false),
  tokenSource: z.string().optional(),
  accounts: z.array(ChannelAccountSummarySchema).default([]),
  bindings: z.array(ChannelBindingSummarySchema).default([]),
});

export const ChannelsOverviewResponseSchema = z.object({
  channels: z.array(ChannelSummarySchema),
});

export const UpdateChannelRequestSchema = z
  .object({
    enabled: z.boolean().optional(),
    dmPolicy: DmPolicySchema.optional(),
    groupPolicy: GroupPolicySchema.optional(),
    requireMention: z.boolean().optional(),
    allowFrom: z.array(z.string().max(120)).max(200).optional(),
    groupAllowFrom: z.array(z.string().max(120)).max(200).optional(),
    defaultTo: z.string().max(120).nullable().optional(),
    debounceMs: z.number().int().min(0).max(30_000).optional(),
    mediaMaxMb: z.number().int().min(1).max(500).optional(),
    mode: z.string().trim().min(1).max(40).optional(),
    botToken: z.string().max(500).optional(),
    appToken: z.string().max(500).optional(),
    agentId: z.string().max(200).nullable().optional(),
  })
  .strict();

export const UpdateChannelResponseSchema = z.object({
  ok: z.literal(true),
  channel: ChannelSummarySchema.optional(),
  channels: z.array(ChannelSummarySchema),
});

export const ChannelAgentOptionSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
});

export const ChannelAgentsListSchema = z.object({
  agents: z.array(ChannelAgentOptionSchema),
});

export const WhatsappLoginStartResponseSchema = z.object({
  qr: z.string(),
  expiresAt: z.number(),
});

export const WhatsappLoginWaitResponseSchema = z.object({
  status: z.enum(['pending', 'paired', 'expired', 'failed']),
  phone: z.string().optional(),
  qr: z.string().optional(),
});

export type ChannelSummary = z.infer<typeof ChannelSummarySchema>;
export type ChannelAccountSummary = z.infer<typeof ChannelAccountSummarySchema>;
export type ChannelBindingSummary = z.infer<typeof ChannelBindingSummarySchema>;
export type ChannelsOverviewResponse = z.infer<
  typeof ChannelsOverviewResponseSchema
>;
export type UpdateChannelRequest = z.infer<typeof UpdateChannelRequestSchema>;
export type UpdateChannelResponse = z.infer<typeof UpdateChannelResponseSchema>;
export type ChannelAgentOption = z.infer<typeof ChannelAgentOptionSchema>;
export type WhatsappLoginStartResponse = z.infer<
  typeof WhatsappLoginStartResponseSchema
>;
export type WhatsappLoginWaitResponse = z.infer<
  typeof WhatsappLoginWaitResponseSchema
>;

export const KNOWN_CHANNEL_LABELS: Record<string, string> = {
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  slack: 'Slack',
  discord: 'Discord',
  signal: 'Signal',
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0);
}

function hasSecretValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return Boolean(asText(obj.source) || asText(obj.id) || asText(obj.provider));
  }
  return false;
}

function secretSourceOf(value: unknown, fallback?: string): string | undefined {
  if (typeof value === 'string' && value.trim()) return fallback ?? 'config';
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return asText(obj.source) ?? fallback ?? 'config';
  }
  return fallback;
}

function extractPhone(value: unknown): string | undefined {
  if (typeof value === 'string' && /\+\d{8,15}/.test(value)) return value;
  const obj = asRecord(value);
  return asText(obj.e164) ?? asText(obj.phone) ?? asText(obj.jid);
}

export function buildChannelsOverviewFromRaw(
  statusPayload: unknown,
  configPayload: unknown,
): ChannelsOverviewResponse {
  const statusRoot = asRecord(statusPayload);
  const statusChannels = asRecord(statusRoot.channels);
  const statusAccounts = asRecord(statusRoot.channelAccounts);
  const channelLabels = asRecord(statusRoot.channelLabels);

  const configRoot = asRecord(configPayload);
  const configChannels = asRecord(configRoot.channels);
  const rawBindings = Array.isArray(configRoot.bindings)
    ? configRoot.bindings
    : [];

  const bindingsByChannel = new Map<string, ChannelBindingSummary[]>();
  for (const item of rawBindings) {
    const entry = asRecord(item);
    const match = asRecord(entry.match);
    const ch = asText(match.channel)?.toLowerCase();
    const agentId = asText(entry.agentId);
    if (!ch || !agentId) continue;
    const list = bindingsByChannel.get(ch) ?? [];
    list.push({
      agentId,
      ...(asText(match.accountId) ? { accountId: asText(match.accountId) } : {}),
      ...(asText(match.teamId) ? { teamId: asText(match.teamId) } : {}),
    });
    bindingsByChannel.set(ch, list);
  }

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const pushId = (raw: string) => {
    const id = raw.trim().toLowerCase();
    if (!id || seen.has(id)) return;
    seen.add(id);
    orderedIds.push(id);
  };

  if (Array.isArray(statusRoot.channelOrder)) {
    for (const id of statusRoot.channelOrder) {
      if (typeof id === 'string') pushId(id);
    }
  }
  for (const id of Object.keys(configChannels)) pushId(id);
  for (const id of Object.keys(statusChannels)) pushId(id);
  for (const id of Object.keys(statusAccounts)) pushId(id);
  for (const id of ['telegram', 'whatsapp', 'slack']) pushId(id);

  const channels: ChannelSummary[] = orderedIds.map((id) => {
    const cfg = asRecord(configChannels[id]);
    const st = asRecord(statusChannels[id]);
    const rawAccountRows = Array.isArray(statusAccounts[id])
      ? (statusAccounts[id] as unknown[])
      : [];
    const bindings = bindingsByChannel.get(id) ?? [];

    const accounts: ChannelAccountSummary[] = rawAccountRows.flatMap(
      (rowValue) => {
        const row = asRecord(rowValue);
        const accountId = asText(row.accountId);
        if (!accountId) return [];
        const matchingBinding =
          bindings.find((b) => b.accountId === accountId) ??
          bindings.find((b) => b.accountId === '*' || !b.accountId);
        const phone =
          asText(row.phone) ??
          extractPhone(row.self) ??
          extractPhone(row.selfId) ??
          asText(row.jid);
        return [
          {
            accountId,
            ...(asBool(row.enabled) !== undefined
              ? { enabled: asBool(row.enabled) }
              : {}),
            ...(asBool(row.configured) !== undefined
              ? { configured: asBool(row.configured) }
              : {}),
            ...(asBool(row.running) !== undefined
              ? { running: asBool(row.running) }
              : {}),
            ...(asBool(row.connected) !== undefined
              ? { connected: asBool(row.connected) }
              : {}),
            ...(asText(row.healthState)
              ? { healthState: asText(row.healthState) }
              : {}),
            ...(phone ? { phone } : {}),
            ...(matchingBinding?.agentId
              ? { agentId: matchingBinding.agentId }
              : {}),
            ...(asNum(row.lastConnectedAt) !== undefined
              ? { lastConnectedAt: asNum(row.lastConnectedAt) }
              : row.lastConnectedAt === null
                ? { lastConnectedAt: null }
                : {}),
            ...(asNum(row.lastInboundAt) !== undefined
              ? { lastInboundAt: asNum(row.lastInboundAt) }
              : row.lastInboundAt === null
                ? { lastInboundAt: null }
                : {}),
            ...(asNum(row.lastOutboundAt) !== undefined
              ? { lastOutboundAt: asNum(row.lastOutboundAt) }
              : row.lastOutboundAt === null
                ? { lastOutboundAt: null }
                : {}),
            ...(asText(row.lastError)
              ? { lastError: asText(row.lastError) }
              : row.lastError === null
                ? { lastError: null }
                : {}),
          },
        ];
      },
    );

    const configuredAccounts = asRecord(cfg.accounts);
    for (const [accId, accVal] of Object.entries(configuredAccounts)) {
      if (accounts.some((a) => a.accountId === accId)) continue;
      const accObj = asRecord(accVal);
      const matchingBinding = bindings.find((b) => b.accountId === accId);
      accounts.push({
        accountId: accId,
        enabled: asBool(accObj.enabled) ?? true,
        configured: true,
        running: false,
        connected: false,
        ...(matchingBinding?.agentId
          ? { agentId: matchingBinding.agentId }
          : {}),
      });
    }

    const anyAccountConnected = accounts.some((a) => a.connected === true);
    const anyAccountRunning = accounts.some((a) => a.running === true);
    const firstAccount = accounts[0];
    const enabled = asBool(cfg.enabled) ?? asBool(st.running) === true;
    const running = asBool(st.running) ?? anyAccountRunning;
    const connected = anyAccountConnected || (running && !asText(st.lastError));
    const configured =
      asBool(st.configured) ??
      (Object.keys(cfg).length > 0 || accounts.length > 0);

    const hasBotToken =
      hasSecretValue(cfg.botToken) ||
      asText(st.botTokenSource) !== undefined ||
      asText(st.tokenSource) !== undefined;
    const hasAppToken =
      hasSecretValue(cfg.appToken) || asText(st.appTokenSource) !== undefined;
    const tokenSource =
      asText(st.botTokenSource) ??
      asText(st.tokenSource) ??
      secretSourceOf(cfg.botToken) ??
      undefined;

    const label =
      asText(channelLabels[id]) ??
      KNOWN_CHANNEL_LABELS[id] ??
      id.charAt(0).toUpperCase() + id.slice(1);

    const lastConnectedAt =
      asNum(st.lastConnectedAt) ??
      accounts
        .map((a) => a.lastConnectedAt)
        .find((v): v is number => typeof v === 'number') ??
      null;
    const lastInboundAt =
      accounts
        .map((a) => a.lastInboundAt)
        .find((v): v is number => typeof v === 'number') ?? null;
    const lastOutboundAt =
      accounts
        .map((a) => a.lastOutboundAt)
        .find((v): v is number => typeof v === 'number') ?? null;
    const lastError =
      asText(st.lastError) ??
      accounts
        .map((a) => a.lastError)
        .find((v): v is string => typeof v === 'string' && v.length > 0) ??
      null;

    return {
      id,
      label,
      enabled,
      configured,
      running,
      connected,
      ...(firstAccount?.healthState
        ? { healthState: firstAccount.healthState }
        : {}),
      ...(asText(cfg.mode) ?? asText(st.mode)
        ? { mode: asText(cfg.mode) ?? asText(st.mode) }
        : {}),
      lastStartAt: asNum(st.lastStartAt) ?? null,
      lastConnectedAt,
      lastEventAt: asNum(st.lastEventAt) ?? null,
      lastInboundAt,
      lastOutboundAt,
      lastError,
      ...(asText(cfg.dmPolicy) ? { dmPolicy: asText(cfg.dmPolicy) } : {}),
      ...(asText(cfg.groupPolicy)
        ? { groupPolicy: asText(cfg.groupPolicy) }
        : {}),
      ...(asBool(cfg.requireMention) !== undefined
        ? { requireMention: asBool(cfg.requireMention) }
        : {}),
      allowFrom: asStringList(cfg.allowFrom),
      groupAllowFrom: asStringList(cfg.groupAllowFrom),
      ...(asText(cfg.defaultTo) ? { defaultTo: asText(cfg.defaultTo) } : {}),
      ...(asNum(cfg.debounceMs) !== undefined
        ? { debounceMs: Math.round(asNum(cfg.debounceMs)!) }
        : {}),
      ...(asNum(cfg.mediaMaxMb) !== undefined
        ? { mediaMaxMb: Math.round(asNum(cfg.mediaMaxMb)!) }
        : {}),
      hasBotToken,
      hasAppToken,
      ...(tokenSource ? { tokenSource } : {}),
      accounts,
      bindings,
    };
  });

  return ChannelsOverviewResponseSchema.parse({ channels });
}

export interface ChannelBatchUpdate {
  path: string;
  value: unknown;
}

export function buildChannelBatchUpdates(
  rawConfig: unknown,
  channelId: string,
  input: UpdateChannelRequest,
): { updates: ChannelBatchUpdate[]; unsetPaths: string[] } {
  const id = ChannelIdSchema.parse(channelId);
  const updates: ChannelBatchUpdate[] = [];
  const unsetPaths: string[] = [];

  if (input.enabled !== undefined) {
    updates.push({ path: `channels.${id}.enabled`, value: input.enabled });
  }
  if (input.dmPolicy !== undefined) {
    updates.push({ path: `channels.${id}.dmPolicy`, value: input.dmPolicy });
  }
  if (input.groupPolicy !== undefined) {
    updates.push({
      path: `channels.${id}.groupPolicy`,
      value: input.groupPolicy,
    });
  }
  if (input.requireMention !== undefined) {
    updates.push({
      path: `channels.${id}.requireMention`,
      value: input.requireMention,
    });
  }
  if (input.allowFrom !== undefined) {
    updates.push({
      path: `channels.${id}.allowFrom`,
      value: input.allowFrom.map((v) => v.trim()).filter(Boolean),
    });
  }
  if (input.groupAllowFrom !== undefined) {
    updates.push({
      path: `channels.${id}.groupAllowFrom`,
      value: input.groupAllowFrom.map((v) => v.trim()).filter(Boolean),
    });
  }
  if (input.defaultTo !== undefined) {
    const trimmed = input.defaultTo?.trim() ?? '';
    if (trimmed) {
      updates.push({ path: `channels.${id}.defaultTo`, value: trimmed });
    } else {
      unsetPaths.push(`channels.${id}.defaultTo`);
    }
  }
  if (input.debounceMs !== undefined) {
    updates.push({
      path: `channels.${id}.debounceMs`,
      value: Math.round(input.debounceMs),
    });
  }
  if (input.mediaMaxMb !== undefined) {
    updates.push({
      path: `channels.${id}.mediaMaxMb`,
      value: Math.round(input.mediaMaxMb),
    });
  }
  if (input.mode !== undefined && input.mode.trim()) {
    updates.push({ path: `channels.${id}.mode`, value: input.mode.trim() });
  }
  if (input.botToken !== undefined && input.botToken.trim()) {
    updates.push({
      path: `channels.${id}.botToken`,
      value: input.botToken.trim(),
    });
  }
  if (input.appToken !== undefined && input.appToken.trim()) {
    updates.push({
      path: `channels.${id}.appToken`,
      value: input.appToken.trim(),
    });
  }

  if (input.agentId !== undefined) {
    const root = asRecord(rawConfig);
    const currentBindings: Record<string, unknown>[] = Array.isArray(
      root.bindings,
    )
      ? (root.bindings as unknown[]).map(asRecord)
      : [];
    const targetAgent = input.agentId?.trim() ?? '';
    const isChannelWideBinding = (binding: Record<string, unknown>) => {
      const match = asRecord(binding.match);
      if (asText(match.channel)?.toLowerCase() !== id) return false;
      const acc = asText(match.accountId);
      return !acc || acc === '*';
    };

    const existingIdx = currentBindings.findIndex(isChannelWideBinding);
    let nextBindings: Record<string, unknown>[] | null = null;
    if (!targetAgent) {
      if (existingIdx >= 0) {
        nextBindings = currentBindings.filter((_, i) => i !== existingIdx);
      }
    } else if (existingIdx >= 0) {
      const existing = currentBindings[existingIdx];
      nextBindings = currentBindings.map((b, i) =>
        i === existingIdx ? { ...existing, agentId: targetAgent } : b,
      );
    } else {
      const defaultMatch: Record<string, unknown> =
        id === 'whatsapp' ? { channel: id, accountId: '*' } : { channel: id };
      nextBindings = [
        ...currentBindings,
        { agentId: targetAgent, match: defaultMatch },
      ];
    }

    if (nextBindings !== null) {
      updates.push({ path: 'bindings', value: nextBindings });
    }
  }

  return { updates, unsetPaths };
}

export function getPrimaryChannelAgent(channel: ChannelSummary): string {
  const wildcard = channel.bindings.find(
    (b) => !b.accountId || b.accountId === '*',
  );
  return wildcard?.agentId ?? channel.bindings[0]?.agentId ?? '';
}

export function formatRelativeTimestamp(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `há ${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `há ${diffMin} min`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `há ${diffHours}h`;
  return new Date(ts).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}
