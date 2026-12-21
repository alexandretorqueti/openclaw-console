// Canal WhatsApp — mapeamentos e construtores de patch puros.
//
// O console expõe o mínimo de HTTP sobre os RPCs do gateway (web.login.start /
// web.login.wait / channels.status / config.patch) para o pareamento e a gestão
// de contas WhatsApp por tenant (consumo: Biblioteca API / isas-mt). Este
// módulo contém apenas funções puras e testáveis — nenhum I/O: o transporte
// (rpc, config.get, ...) fica no index.ts.
//
// Referências:
// - extensions/whatsapp/src/login-qr.ts — formato do resultado de
//   web.login.start / web.login.wait (qrDataUrl, connected, message).
// - docs/channels/whatsapp.md — contas em channels.whatsapp.accounts.<id> e
//   bindings[] top-level para roteamento de agente.
// - docs/gateway/config-agents.md — shape { agentId, match: { channel,
//   accountId } } das route bindings.

/** Janela padrão do QR do WhatsApp Web (meow-link); usada só quando o gateway não informa. */
export const WHATSAPP_QR_TTL_MS = 60_000;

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

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function timestamp(value: unknown): number | undefined {
  const numeric = number(value);
  if (numeric !== undefined) return Math.max(0, Math.trunc(numeric));
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export interface WhatsappLoginStart {
  qr: string;
  expiresAt: number;
}

export type WhatsappLoginStatus = "pending" | "paired" | "expired" | "failed";

export interface WhatsappLoginWait {
  status: WhatsappLoginStatus;
  phone?: string;
}

export interface WhatsappAccount {
  accountId: string;
  connected: boolean;
  phone?: string;
  agentId?: string;
}

export interface WhatsappProvisionInput {
  accountId: string;
  agentId: string;
  displayName: string;
}

const ACCOUNT_ID_PATTERN = /^[a-z0-9._-]+$/;

/** Sanitiza e valida o accountId (camada mínima: [a-z0-9._-]+). */
export function sanitizeAccountId(raw: unknown): string | undefined {
  const value = text(raw);
  return value && ACCOUNT_ID_PATTERN.test(value) ? value : undefined;
}

/** Valida os parâmetros do provisionamento; retorna erro legível ou null. */
export function validateProvisionInput(
  input: WhatsappProvisionInput,
  agentIds: readonly string[],
): string | undefined {
  if (sanitizeAccountId(input.accountId) === undefined) {
    return `accountId inválido: use apenas letras minúsculas, dígitos, ponto, hífen e underscore ([a-z0-9._-]+) — recebido "${String(input.accountId)}"`;
  }
  if (!agentIds.includes(input.agentId)) {
    return `agente inexistente: "${input.agentId}" não está na lista de agentes do gateway`;
  }
  const displayName = text(input.displayName);
  if (!displayName) return "displayName é obrigatório";
  if (displayName.length > 120) return "displayName deve ter no máximo 120 caracteres";
  return undefined;
}

/**
 * Converte o resultado de `web.login.start` (gateway → plugin WhatsApp) em
 * `{ qr, expiresAt }`. O gateway devolve `qrDataUrl` (data URL PNG) ou `qr`
 * (payload bruto); quando o gateway não informa expiração, deriva de agora +
 * `WHATSAPP_QR_TTL_MS`. `connected: true` (sessão recuperada sem QR) e falha
 * (sem QR) viram erro.
 */
export function mapLoginStartResult(payload: unknown, now: number): WhatsappLoginStart {
  const raw = record(payload);
  const qr = text(raw.qrDataUrl) ?? text(raw.qr);
  if (!qr) {
    const message = text(raw.message);
    throw new Error(
      message
        ? `QR de pareamento indisponível: ${message}`
        : "QR de pareamento indisponível: o gateway não devolveu qrDataUrl",
    );
  }
  const expiresAt =
    timestamp(raw.expiresAt) ??
    timestamp(raw.expiresAtMs) ??
    timestamp(raw.qrExpiresAt) ??
    (now + WHATSAPP_QR_TTL_MS);
  return { qr, expiresAt };
}

/**
 * Converte o resultado de `web.login.wait` em
 * `{ status: pending|paired|expired|failed, phone? }`.
 *
 * Regras:
 * - `connected: true` → `paired` (phone extraído de self/selfId/message).
 * - QR expirado (mensagem do gateway) → `expired`.
 * - `error`/falha sem conexão → `failed`.
 * - ainda aguardando o scan (timeout sem conexão) → `pending`.
 */
export function mapLoginWaitResult(payload: unknown): WhatsappLoginWait {
  const raw = record(payload);
  const message = text(raw.message);

  if (bool(raw.connected) === true) {
    const phone =
      extractPhone(raw.self) ??
      extractPhone(raw.selfId) ??
      extractPhone(raw) ??
      extractPhoneFromMessage(message);
    return { status: "paired", ...(phone ? { phone } : {}) };
  }

  const lower = (message ?? "").toLowerCase();
  if (/expired|expirado/.test(lower)) return { status: "expired" };
  if (typeof raw.error === "string" && raw.error.trim()) return { status: "failed" };
  if (bool(raw.error) === true) return { status: "failed" };
  if (/still waiting|waiting for/i.test(lower)) return { status: "pending" };
  if (/failed|falha|erro|logged ?out/.test(lower)) return { status: "failed" };
  return { status: "pending" };
}

function extractPhone(value: unknown): string | undefined {
  if (typeof value === "string" && /\+\d{8,15}/.test(value)) return value;
  const item = record(value);
  return text(item.e164) ?? text(item.phone) ?? (typeof item.jid === "string" && item.jid ? item.jid : undefined);
}

function extractPhoneFromMessage(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const match = /\+[0-9]{8,15}/.exec(message);
  return match ? match[0] : undefined;
}

/**
 * Extrai do payload de `channels.status` as contas WhatsApp
 * `{ accountId, connected, phone?, agentId? }` (agentId do binding de rota
 * `match: { channel: "whatsapp", accountId }`, quando houver).
 */
export function extractWhatsappAccounts(status: unknown, config: unknown): WhatsappAccount[] {
  const root = record(status);
  const accountsMap = record(root.channelAccounts);
  const rows = Array.isArray(accountsMap.whatsapp) ? accountsMap.whatsapp : [];

  const bindingAgent = (accountId: string): string | undefined => {
    const bindings = Array.isArray(record(config).bindings) ? (record(config).bindings as unknown[]) : [];
    for (const entry of bindings) {
      const binding = record(entry);
      const match = record(binding.match);
      if (
        text(binding.agentId) &&
        text(match.channel)?.toLowerCase() === "whatsapp" &&
        text(match.accountId) === accountId
      ) {
        return text(binding.agentId);
      }
    }
    return undefined;
  };

  return rows.flatMap((value) => {
    const row = record(value);
    const accountId = text(row.accountId);
    if (!accountId) return [];
    const connected =
      bool(row.connected) ??
      (bool(row.running) === true && (bool(row.linked) ?? bool(row.configured)) === true);
    const phone = text(row.phone) ?? extractPhone(row.self) ?? extractPhone(row.selfId) ?? (typeof row.jid === "string" && row.jid ? row.jid : undefined);
    const agentId = bindingAgent(accountId);
    return [
      {
        accountId,
        connected: connected ?? false,
        ...(phone ? { phone } : {}),
        ...(agentId ? { agentId } : {}),
      },
    ];
  });
}

function bindingMatchesAccount(binding: Record<string, unknown>, accountId: string): boolean {
  const match = record(binding.match);
  return (
    text(match.channel)?.toLowerCase() === "whatsapp" &&
    text(match.accountId) === accountId
  );
}

function existingAccountConfig(config: unknown, accountId: string): Record<string, unknown> | undefined {
  const accounts = record(record(record(config).channels).whatsapp).accounts;
  const entry = record(accounts)[accountId] as Record<string, unknown> | undefined;
  return entry ? entry : undefined;
}

/** Binding de rota mínimo para a conta (shape de docs/gateway/config-agents.md). */
export function buildRouteBinding(accountId: string, agentId: string): Record<string, unknown> {
  return { agentId, match: { channel: "whatsapp", accountId } };
}

/**
 * Patch de config.patch MÍNIMO para provisionar a conta WhatsApp:
 * cria `channels.whatsapp.accounts.<accountId>` (com `displayName` e
 * `enabled: true`) e acrescenta o binding de rota
 * `{ agentId, match: { channel: "whatsapp", accountId } }` no `bindings[]`
 * top-level (arrays são substituídos inteiros no merge patch — o array atual é
 * lido, o binding é anexado e o array é reescrito).
 *
 * IDEMPOTENTE: se a conta e o binding equivalente já existem, retorna `null`
 * (nada a aplicar).
 */
export function buildProvisionPatch(config: unknown, input: WhatsappProvisionInput): string | null {
  const accountId = sanitizeAccountId(input.accountId);
  if (!accountId) throw new Error("accountId inválido");

  const accounts = record(record(record(config).channels).whatsapp).accounts;
  const existing = existingAccountConfig(config, accountId);
  const currentBindings: Record<string, unknown>[] = Array.isArray(record(config).bindings)
    ? (record(config).bindings as unknown[]).map(record)
    : [];
  const hasBinding = currentBindings.some((binding) => bindingMatchesAccount(binding, accountId));

  if (existing && hasBinding) return null;

  const nextBindings = hasBinding
    ? currentBindings
    : [...currentBindings, buildRouteBinding(accountId, input.agentId)];

  const patch: Record<string, unknown> = {
    channels: {
      whatsapp: {
        accounts: {
          [accountId]: {
            displayName: text(input.displayName) ?? input.displayName,
            enabled: true,
          },
        },
      },
    },
  };
  if (!hasBinding) {
    patch.bindings = nextBindings;
  }
  return JSON.stringify(patch);
}

/**
 * Patch de config.patch para remover a conta WhatsApp e os bindings cujo
 * `match.accountId === accountId && match.channel === "whatsapp"`, preservando
 * todas as outras contas e bindings:
 * - conta ausente → `channels.whatsapp.accounts.<accountId>: null` (a chave
 *   `null` remove a conta no merge patch);
 * - `bindings` reescrito sem o(s) binding(s) da conta (apenas quando existe
 *   pelo menos um; array vazio vira `null`, que remove a lista inteira);
 * - se não há nada a remover, retorna `null`.
 */
export function buildDeletePatch(config: unknown, accountIdRaw: unknown): string | null {
  const accountId = sanitizeAccountId(accountIdRaw);
  if (!accountId) throw new Error("accountId inválido");

  const channels = record(record(config).channels).whatsapp;
  const accounts = record(channels).accounts;
  const hasAccount =
    typeof accounts === "object" &&
    accounts !== null &&
    Object.prototype.hasOwnProperty.call(accounts as object, accountId);

  const currentBindings: Record<string, unknown>[] = Array.isArray(record(config).bindings)
    ? (record(config).bindings as unknown[]).map(record)
    : [];
  const removedCount = currentBindings.filter((binding) =>
    bindingMatchesAccount(binding, accountId),
  ).length;
  const keptBindings = currentBindings.filter(
    (binding) => !bindingMatchesAccount(binding, accountId),
  );

  if (!hasAccount && removedCount === 0) return null;

  const patch: Record<string, unknown> = {};
  if (hasAccount) {
    patch.channels = {
      whatsapp: {
        accounts: { [accountId]: null },
      },
    };
  }
  if (removedCount > 0) {
    patch.bindings = keptBindings.length > 0 ? keptBindings : null;
  }
  return JSON.stringify(patch);
}
