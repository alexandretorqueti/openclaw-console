// Gestão genérica de conexões/canais (Telegram, Slack, WhatsApp, etc.).
//
// Funções puras para combinar `channels.status` (estado ao vivo no Gateway) +
// `config.get` (`channels` e `bindings` persistidos em openclaw.json) e montar
// patches mínimos de `config.patch` sem nunca expor segredos/tokens.

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
}

function hasSecretValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return Boolean(text(obj.source) || text(obj.id) || text(obj.provider));
  }
  return false;
}

function secretSourceOf(value: unknown, fallback?: string): string | undefined {
  if (typeof value === "string" && value.trim()) return fallback ?? "config";
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return text(obj.source) ?? fallback ?? "config";
  }
  return fallback;
}

const CHANNEL_ID_PATTERN = /^[a-z0-9_-]{1,40}$/;

export const KNOWN_CHANNEL_LABELS: Record<string, string> = {
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  slack: "Slack",
  discord: "Discord",
  signal: "Signal",
};

export interface ChannelAccountSummary {
  accountId: string;
  enabled?: boolean;
  configured?: boolean;
  running?: boolean;
  connected?: boolean;
  healthState?: string;
  phone?: string;
  agentId?: string;
  lastConnectedAt?: number | null;
  lastInboundAt?: number | null;
  lastOutboundAt?: number | null;
  lastError?: string | null;
}

export interface ChannelBindingSummary {
  agentId: string;
  accountId?: string;
  teamId?: string;
}

export interface ChannelSummary {
  id: string;
  label: string;
  enabled: boolean;
  configured: boolean;
  running: boolean;
  connected: boolean;
  healthState?: string;
  mode?: string;
  lastStartAt?: number | null;
  lastConnectedAt?: number | null;
  lastEventAt?: number | null;
  lastInboundAt?: number | null;
  lastOutboundAt?: number | null;
  lastError?: string | null;
  dmPolicy?: string;
  groupPolicy?: string;
  requireMention?: boolean;
  allowFrom: string[];
  groupAllowFrom: string[];
  defaultTo?: string;
  debounceMs?: number;
  mediaMaxMb?: number;
  hasBotToken: boolean;
  hasAppToken: boolean;
  tokenSource?: string;
  accounts: ChannelAccountSummary[];
  bindings: ChannelBindingSummary[];
}

export interface ChannelPatchInput {
  enabled?: boolean;
  dmPolicy?: "open" | "pairing" | "allowlist" | "disabled";
  groupPolicy?: "open" | "allowlist" | "disabled";
  requireMention?: boolean;
  allowFrom?: string[];
  groupAllowFrom?: string[];
  defaultTo?: string | null;
  debounceMs?: number;
  mediaMaxMb?: number;
  mode?: string;
  botToken?: string;
  appToken?: string;
  agentId?: string | null;
}

export function sanitizeChannelId(raw: unknown): string | undefined {
  const value = text(raw)?.toLowerCase();
  return value && CHANNEL_ID_PATTERN.test(value) ? value : undefined;
}

function labelForChannel(id: string, channelLabels: Record<string, unknown>): string {
  const fromGateway = text(channelLabels[id]);
  if (fromGateway) return fromGateway;
  if (KNOWN_CHANNEL_LABELS[id]) return KNOWN_CHANNEL_LABELS[id];
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function extractPhone(value: unknown): string | undefined {
  if (typeof value === "string" && /\+\d{8,15}/.test(value)) return value;
  const item = record(value);
  return text(item.e164) ?? text(item.phone) ?? text(item.jid);
}

/** Combina status ao vivo (`channels.status`) com config persistida (`openclaw.json`). */
export function buildChannelsOverview(statusPayload: unknown, configPayload: unknown): ChannelSummary[] {
  const statusRoot = record(statusPayload);
  const statusChannels = record(statusRoot.channels);
  const statusAccounts = record(statusRoot.channelAccounts);
  const channelLabels = record(statusRoot.channelLabels);

  const configRoot = record(configPayload);
  const configChannels = record(configRoot.channels);
  const rawBindings = Array.isArray(configRoot.bindings) ? configRoot.bindings : [];

  const bindingsByChannel = new Map<string, ChannelBindingSummary[]>();
  for (const item of rawBindings) {
    const entry = record(item);
    const match = record(entry.match);
    const ch = text(match.channel)?.toLowerCase();
    const agentId = text(entry.agentId);
    if (!ch || !agentId) continue;
    const list = bindingsByChannel.get(ch) ?? [];
    list.push({
      agentId,
      ...(text(match.accountId) ? { accountId: text(match.accountId) } : {}),
      ...(text(match.teamId) ? { teamId: text(match.teamId) } : {}),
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
      if (typeof id === "string") pushId(id);
    }
  }
  for (const id of Object.keys(configChannels)) pushId(id);
  for (const id of Object.keys(statusChannels)) pushId(id);
  for (const id of Object.keys(statusAccounts)) pushId(id);
  for (const id of ["telegram", "whatsapp", "slack"]) pushId(id);

  return orderedIds.map((id) => {
    const cfg = record(configChannels[id]);
    const st = record(statusChannels[id]);
    const rawAccountRows = Array.isArray(statusAccounts[id]) ? (statusAccounts[id] as unknown[]) : [];
    const bindings = bindingsByChannel.get(id) ?? [];

    const accounts: ChannelAccountSummary[] = rawAccountRows.flatMap((rowValue) => {
      const row = record(rowValue);
      const accountId = text(row.accountId);
      if (!accountId) return [];
      const matchingBinding =
        bindings.find((b) => b.accountId === accountId) ??
        bindings.find((b) => b.accountId === "*" || !b.accountId);
      const phone = text(row.phone) ?? extractPhone(row.self) ?? extractPhone(row.selfId) ?? text(row.jid);
      return [{
        accountId,
        ...(bool(row.enabled) !== undefined ? { enabled: bool(row.enabled) } : {}),
        ...(bool(row.configured) !== undefined ? { configured: bool(row.configured) } : {}),
        ...(bool(row.running) !== undefined ? { running: bool(row.running) } : {}),
        ...(bool(row.connected) !== undefined ? { connected: bool(row.connected) } : {}),
        ...(text(row.healthState) ? { healthState: text(row.healthState) } : {}),
        ...(phone ? { phone } : {}),
        ...(matchingBinding?.agentId ? { agentId: matchingBinding.agentId } : {}),
        ...(num(row.lastConnectedAt) !== undefined ? { lastConnectedAt: num(row.lastConnectedAt) } : row.lastConnectedAt === null ? { lastConnectedAt: null } : {}),
        ...(num(row.lastInboundAt) !== undefined ? { lastInboundAt: num(row.lastInboundAt) } : row.lastInboundAt === null ? { lastInboundAt: null } : {}),
        ...(num(row.lastOutboundAt) !== undefined ? { lastOutboundAt: num(row.lastOutboundAt) } : row.lastOutboundAt === null ? { lastOutboundAt: null } : {}),
        ...(text(row.lastError) ? { lastError: text(row.lastError) } : row.lastError === null ? { lastError: null } : {}),
      }];
    });

    const configuredAccounts = record(cfg.accounts);
    for (const [accId, accVal] of Object.entries(configuredAccounts)) {
      if (accounts.some((a) => a.accountId === accId)) continue;
      const accObj = record(accVal);
      const matchingBinding = bindings.find((b) => b.accountId === accId);
      accounts.push({
        accountId: accId,
        enabled: bool(accObj.enabled) ?? true,
        configured: true,
        running: false,
        connected: false,
        ...(matchingBinding?.agentId ? { agentId: matchingBinding.agentId } : {}),
      });
    }

    const anyAccountConnected = accounts.some((a) => a.connected === true);
    const anyAccountRunning = accounts.some((a) => a.running === true);
    const firstAccount = accounts[0];
    const enabled = bool(cfg.enabled) ?? (bool(st.running) === true);
    const running = bool(st.running) ?? anyAccountRunning;
    const connected = anyAccountConnected || (running && !text(st.lastError));
    const configured =
      bool(st.configured) ??
      (Object.keys(cfg).length > 0 || accounts.length > 0);

    const hasBotToken =
      hasSecretValue(cfg.botToken) ||
      text(st.botTokenSource) !== undefined ||
      text(st.tokenSource) !== undefined;
    const hasAppToken =
      hasSecretValue(cfg.appToken) ||
      text(st.appTokenSource) !== undefined;

    const tokenSource =
      text(st.botTokenSource) ??
      text(st.tokenSource) ??
      secretSourceOf(cfg.botToken) ??
      undefined;

    const lastConnectedAt =
      num(st.lastConnectedAt) ??
      accounts.map((a) => a.lastConnectedAt).find((v): v is number => typeof v === "number") ??
      null;
    const lastInboundAt =
      accounts.map((a) => a.lastInboundAt).find((v): v is number => typeof v === "number") ??
      null;
    const lastOutboundAt =
      accounts.map((a) => a.lastOutboundAt).find((v): v is number => typeof v === "number") ??
      null;
    const lastError =
      text(st.lastError) ??
      accounts.map((a) => a.lastError).find((v): v is string => typeof v === "string" && v.length > 0) ??
      null;

    return {
      id,
      label: labelForChannel(id, channelLabels),
      enabled,
      configured,
      running,
      connected,
      ...(firstAccount?.healthState ? { healthState: firstAccount.healthState } : {}),
      ...(text(cfg.mode) ?? text(st.mode) ? { mode: text(cfg.mode) ?? text(st.mode) } : {}),
      lastStartAt: num(st.lastStartAt) ?? null,
      lastConnectedAt,
      lastEventAt: num(st.lastEventAt) ?? null,
      lastInboundAt,
      lastOutboundAt,
      lastError,
      ...(text(cfg.dmPolicy) ? { dmPolicy: text(cfg.dmPolicy) } : {}),
      ...(text(cfg.groupPolicy) ? { groupPolicy: text(cfg.groupPolicy) } : {}),
      ...(bool(cfg.requireMention) !== undefined ? { requireMention: bool(cfg.requireMention) } : {}),
      allowFrom: stringList(cfg.allowFrom),
      groupAllowFrom: stringList(cfg.groupAllowFrom),
      ...(text(cfg.defaultTo) ? { defaultTo: text(cfg.defaultTo) } : {}),
      ...(num(cfg.debounceMs) !== undefined ? { debounceMs: Math.round(num(cfg.debounceMs)!) } : {}),
      ...(num(cfg.mediaMaxMb) !== undefined ? { mediaMaxMb: Math.round(num(cfg.mediaMaxMb)!) } : {}),
      hasBotToken,
      hasAppToken,
      ...(tokenSource ? { tokenSource } : {}),
      accounts,
      bindings,
    };
  });
}

/**
 * Monta o JSON de `config.patch` mínimo para atualizar `channels.<channelId>`
 * e (quando informado) o binding de agente top-level em `bindings[]`.
 * Retorna `null` se não houver nenhuma alteração efetiva.
 */
export function buildChannelConfigPatch(
  configPayload: unknown,
  channelId: string,
  input: ChannelPatchInput,
): string | null {
  const id = sanitizeChannelId(channelId);
  if (!id) throw new Error("channelId inválido");

  const channelPatch: Record<string, unknown> = {};
  if (input.enabled !== undefined) channelPatch.enabled = input.enabled;
  if (input.dmPolicy !== undefined) channelPatch.dmPolicy = input.dmPolicy;
  if (input.groupPolicy !== undefined) channelPatch.groupPolicy = input.groupPolicy;
  if (input.requireMention !== undefined) channelPatch.requireMention = input.requireMention;
  if (input.allowFrom !== undefined) channelPatch.allowFrom = input.allowFrom.map((v) => v.trim()).filter(Boolean);
  if (input.groupAllowFrom !== undefined) channelPatch.groupAllowFrom = input.groupAllowFrom.map((v) => v.trim()).filter(Boolean);
  if (input.defaultTo !== undefined) {
    const trimmed = input.defaultTo?.trim() ?? "";
    channelPatch.defaultTo = trimmed ? trimmed : null;
  }
  if (input.debounceMs !== undefined) channelPatch.debounceMs = Math.round(input.debounceMs);
  if (input.mediaMaxMb !== undefined) channelPatch.mediaMaxMb = Math.round(input.mediaMaxMb);
  if (input.mode !== undefined && input.mode.trim()) channelPatch.mode = input.mode.trim();
  if (input.botToken !== undefined && input.botToken.trim()) channelPatch.botToken = input.botToken.trim();
  if (input.appToken !== undefined && input.appToken.trim()) channelPatch.appToken = input.appToken.trim();

  const patchRoot: Record<string, unknown> = {};
  if (Object.keys(channelPatch).length > 0) {
    patchRoot.channels = { [id]: channelPatch };
  }

  if (input.agentId !== undefined) {
    const configRoot = record(configPayload);
    const currentBindings: Record<string, unknown>[] = Array.isArray(configRoot.bindings)
      ? (configRoot.bindings as unknown[]).map(record)
      : [];

    const targetAgent = input.agentId?.trim() ?? "";
    const isChannelWideBinding = (binding: Record<string, unknown>) => {
      const match = record(binding.match);
      if (text(match.channel)?.toLowerCase() !== id) return false;
      const acc = text(match.accountId);
      // Preserva bindings dedicados por conta (ex.: tenant específico do WhatsApp),
      // atualizando o binding padrão do canal (sem accountId ou accountId === "*").
      return !acc || acc === "*";
    };

    const existingIdx = currentBindings.findIndex(isChannelWideBinding);
    if (!targetAgent) {
      if (existingIdx >= 0) {
        const nextBindings = currentBindings.filter((_, i) => i !== existingIdx);
        patchRoot.bindings = nextBindings;
      }
    } else if (existingIdx >= 0) {
      const existing = currentBindings[existingIdx]!;
      const nextBindings = currentBindings.map((b, i) =>
        i === existingIdx ? { ...existing, agentId: targetAgent } : b,
      );
      patchRoot.bindings = nextBindings;
    } else {
      const defaultMatch: Record<string, unknown> =
        id === "whatsapp" ? { channel: id, accountId: "*" } : { channel: id };
      patchRoot.bindings = [...currentBindings, { agentId: targetAgent, match: defaultMatch }];
    }
  }

  if (Object.keys(patchRoot).length === 0) return null;
  return JSON.stringify(patchRoot);
}
