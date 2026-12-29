import {
  ChannelAgentsListSchema,
  ChannelsOverviewResponseSchema,
  UpdateChannelRequestSchema,
  UpdateChannelResponseSchema,
  WhatsappLoginStartResponseSchema,
  WhatsappLoginWaitResponseSchema,
  type ChannelAgentOption,
  type ChannelsOverviewResponse,
  type UpdateChannelRequest,
  type UpdateChannelResponse,
  type WhatsappLoginStartResponse,
  type WhatsappLoginWaitResponse,
} from './schema';

async function extractErrorMessage(
  res: Response,
  fallback: string,
): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string; message?: string };
    return body.error ?? body.message ?? `${fallback} (HTTP ${res.status})`;
  } catch {
    return `${fallback} (HTTP ${res.status})`;
  }
}

export async function fetchChannelsOverview(): Promise<ChannelsOverviewResponse> {
  const res = await fetch('/api/channels');
  if (!res.ok) {
    throw new Error(
      await extractErrorMessage(res, 'Falha ao carregar conexões'),
    );
  }
  return ChannelsOverviewResponseSchema.parse(await res.json());
}

export async function updateChannelConfig(
  channelId: string,
  payload: UpdateChannelRequest,
): Promise<UpdateChannelResponse> {
  const valid = UpdateChannelRequestSchema.parse(payload);
  const res = await fetch(`/api/channels/${encodeURIComponent(channelId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(valid),
  });
  if (!res.ok) {
    throw new Error(
      await extractErrorMessage(res, `Falha ao salvar canal ${channelId}`),
    );
  }
  return UpdateChannelResponseSchema.parse(await res.json());
}

export async function fetchAvailableAgents(): Promise<ChannelAgentOption[]> {
  const res = await fetch('/api/agentes');
  if (!res.ok) return [];
  const parsed = ChannelAgentsListSchema.safeParse(await res.json());
  return parsed.success ? parsed.data.agents : [];
}

export async function startWhatsappQrLogin(
  accountId = 'default',
): Promise<WhatsappLoginStartResponse> {
  const res = await fetch(
    `/api/channels/whatsapp/accounts/${encodeURIComponent(accountId)}/login/start`,
    { method: 'POST' },
  );
  if (!res.ok) {
    throw new Error(
      await extractErrorMessage(res, 'Falha ao gerar QR do WhatsApp'),
    );
  }
  return WhatsappLoginStartResponseSchema.parse(await res.json());
}

export async function waitWhatsappQrLogin(
  accountId = 'default',
  signal?: AbortSignal,
): Promise<WhatsappLoginWaitResponse> {
  const res = await fetch(
    `/api/channels/whatsapp/accounts/${encodeURIComponent(accountId)}/login/wait`,
    { signal },
  );
  if (!res.ok) {
    throw new Error(
      await extractErrorMessage(res, 'Falha ao aguardar leitura do QR'),
    );
  }
  return WhatsappLoginWaitResponseSchema.parse(await res.json());
}
