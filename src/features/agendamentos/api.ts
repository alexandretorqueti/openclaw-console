import {
  CronAgentsResponseSchema,
  CronJobCreateRequestSchema,
  CronJobPatchRequestSchema,
  CronListResponseSchema,
  parseCronRow,
  type CronAgentOption,
  type CronJobCreateRequest,
  type CronJobPatchRequest,
  type CronRow,
} from './schema';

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
      // texto simples
    }
    return `HTTP ${res.status}: ${text.slice(0, 160)}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

export async function fetchCronJobs(signal?: AbortSignal): Promise<CronRow[]> {
  const res = await fetch('/api/cron/jobs', { signal });
  if (!res.ok) throw new Error(await readError(res));
  const data = CronListResponseSchema.parse(await res.json());
  return data.jobs
    .map(parseCronRow)
    .filter((row): row is CronRow => row !== null);
}

export async function fetchCronAgents(
  signal?: AbortSignal,
): Promise<CronAgentOption[]> {
  const res = await fetch('/api/agentes', { signal });
  if (!res.ok) return [];
  const parsed = CronAgentsResponseSchema.safeParse(await res.json());
  return parsed.success ? parsed.data.agents : [];
}

export async function createCronJob(
  input: CronJobCreateRequest,
): Promise<void> {
  const body = CronJobCreateRequestSchema.parse(input);
  const res = await fetch('/api/cron/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await readError(res));
}

export async function updateCronJob(
  id: string,
  patch: CronJobPatchRequest['patch'],
): Promise<void> {
  const body = CronJobPatchRequestSchema.parse({ patch });
  const res = await fetch(`/api/cron/jobs/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await readError(res));
}

export async function deleteCronJob(id: string): Promise<void> {
  const res = await fetch(`/api/cron/jobs/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error(await readError(res));
}

export async function runCronJobNow(id: string): Promise<void> {
  const res = await fetch(`/api/cron/jobs/${encodeURIComponent(id)}/run`, {
    method: 'POST',
  });
  if (!res.ok) throw new Error(await readError(res));
}
