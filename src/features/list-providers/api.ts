import {
  ProviderContainerActionRequestSchema,
  ProvidersResponseSchema,
  UpdateModelParamsRequestSchema,
  type ModelParamValue,
  type ProvidersResponse,
} from './schema';

export interface ProviderLogLine {
  stream: 'stdout' | 'stderr';
  ts?: number;
  text: string;
}

async function readErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text.trim()) return `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as {
        error?: string | { message?: string };
        message?: string;
      };
      if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
      if (
        parsed.error &&
        typeof parsed.error === 'object' &&
        typeof parsed.error.message === 'string'
      ) {
        return parsed.error.message;
      }
      if (typeof parsed.message === 'string' && parsed.message) {
        return parsed.message;
      }
    } catch {
      // texto simples
    }
    return `HTTP ${res.status}: ${text.slice(0, 140)}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

export async function fetchProviders(
  signal?: AbortSignal,
): Promise<ProvidersResponse> {
  const res = await fetch('/api/providers', { signal });
  if (!res.ok) {
    throw new Error(await readErrorDetail(res));
  }
  return ProvidersResponseSchema.parse(await res.json());
}

export async function runProviderContainerAction(
  providerId: string,
  action: 'start' | 'stop',
): Promise<void> {
  const body = ProviderContainerActionRequestSchema.parse({ providerId, action });
  const res = await fetch('/api/providers/container', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(await readErrorDetail(res));
  }
}

export async function saveProviderModelParams(
  modelRef: string,
  params: Record<string, ModelParamValue>,
): Promise<void> {
  const body = UpdateModelParamsRequestSchema.parse({ modelRef, params });
  const res = await fetch('/api/providers/model-params', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(await readErrorDetail(res));
  }
}

export async function streamProviderLogs(
  providerId: string,
  handlers: {
    onMeta?: (meta: { container?: string }) => void;
    onLine?: (line: ProviderLogLine) => void;
    onError?: (message: string) => void;
    onEnd?: () => void;
  },
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(
    `/api/providers/logs?providerId=${encodeURIComponent(providerId)}`,
    { signal },
  );
  if (!res.ok) {
    throw new Error(await readErrorDetail(res));
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new Error('Resposta sem stream de logs.');
  }

  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');

        let event = 'message';
        let data = '';
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trimStart();
        }
        if (!data) continue;

        try {
          if (event === 'meta') {
            handlers.onMeta?.(JSON.parse(data) as { container?: string });
          } else if (event === 'log') {
            handlers.onLine?.(JSON.parse(data) as ProviderLogLine);
          } else if (event === 'error') {
            const payload = JSON.parse(data) as { message?: string };
            handlers.onError?.(payload.message ?? 'Falha no stream de logs.');
          }
        } catch {
          // Ignora frame malformado
        }
      }
    }
  } catch (err) {
    if (signal.aborted) return;
    handlers.onError?.(err instanceof Error ? err.message : String(err));
    return;
  }

  handlers.onEnd?.();
}
