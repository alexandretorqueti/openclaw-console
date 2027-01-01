import {
  OpenClawConfigResponseSchema,
  UpdateOpenClawConfigRequestSchema,
  WatchdogConfigSchema,
  WatchdogStateSchema,
  type OpenClawConfigResponse,
  type UpdateOpenClawConfigRequest,
  type WatchdogConfig,
  type WatchdogState,
} from './schema';

// (Fantasmas E — Desvio 1b, subtarefa 5) Normalização defensiva do corpo de GET/PUT /api/watchdog:
// garante `managed:boolean` em toda entrada de recent antes do parse. O campo é obrigatório no
// schema compartilhado; a camada HTTP sempre preenche e payloads legados sem o campo não chegam aqui.
function normalizeWatchdogBody(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;

  const record = body as Record<string, unknown>;
  const recentValue = record['recent'];
  if (!Array.isArray(recentValue)) return body;

  return {
    ...record,
    recent: recentValue.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const eventRecord = item as Record<string, unknown>;
      return { ...eventRecord, managed: eventRecord['managed'] === true };
    }),
  };
}

async function readError(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text.trim()) return `HTTP ${res.status}`;
    try {
      const json = JSON.parse(text) as {
        error?: string | { message?: string };
        message?: string;
      };
      if (typeof json.error === 'string' && json.error) return json.error;
      if (
        json.error &&
        typeof json.error === 'object' &&
        typeof json.error.message === 'string'
      ) {
        return json.error.message;
      }
      if (typeof json.message === 'string' && json.message) return json.message;
    } catch {
      // texto puro
    }
    return `HTTP ${res.status}: ${text.slice(0, 160)}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

export async function fetchOpenClawConfig(
  signal?: AbortSignal,
): Promise<OpenClawConfigResponse> {
  const res = await fetch('/api/openclaw-config', { signal });
  if (!res.ok) throw new Error(await readError(res));
  return OpenClawConfigResponseSchema.parse(await res.json());
}

export async function saveOpenClawConfig(
  input: UpdateOpenClawConfigRequest,
): Promise<OpenClawConfigResponse> {
  const body = UpdateOpenClawConfigRequestSchema.parse(input);
  const res = await fetch('/api/openclaw-config', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await readError(res));
  return OpenClawConfigResponseSchema.parse(await res.json());
}

export async function fetchWatchdogState(
  signal?: AbortSignal,
): Promise<WatchdogState> {
  const res = await fetch('/api/watchdog', { signal });
  if (!res.ok) throw new Error(await readError(res));
  return WatchdogStateSchema.parse(normalizeWatchdogBody(await res.json()));
}

export async function saveWatchdogConfig(
  config: WatchdogConfig,
): Promise<WatchdogState> {
  const body = WatchdogConfigSchema.parse(config);
  const res = await fetch('/api/watchdog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await readError(res));
  // PUT é respondida pelo upstream sem o enriquecimento `managed` (o painel só escreve
  // `config`, nunca `recent`); normalizar mantém o contrato da fatia sem esperar nada do Motor.
  return WatchdogStateSchema.parse(normalizeWatchdogBody(await res.json()));
}
