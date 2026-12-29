import {
  AgentContextFilesResponseSchema,
  AgentsListResponseSchema,
  CreateAgentRequestSchema,
  DeleteAgentRequestSchema,
  GatewayAdminStatusSchema,
  ModelsListResponseSchema,
  UpdateAgentContextFilesRequestSchema,
  UpdateAgentRequestSchema,
  type AgentContextFileName,
  type AgentContextFilesResponse,
  type AgentRecord,
  type CreateAgentRequest,
  type GatewayAdminStatus,
  type ModelChoice,
  type UpdateAgentRequest,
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
      // texto puro
    }
    return `HTTP ${res.status}: ${text.slice(0, 160)}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

export async function fetchAgentsWorkspaceData(signal?: AbortSignal): Promise<{
  agents: AgentRecord[];
  models: ModelChoice[];
  status: GatewayAdminStatus;
}> {
  const [agentsRes, modelsRes, statusRes] = await Promise.all([
    fetch('/api/agentes', { signal }),
    fetch('/api/models', { signal }),
    fetch('/api/status', { signal }),
  ]);

  if (!agentsRes.ok) throw new Error(await readError(agentsRes));
  const agents = AgentsListResponseSchema.parse(await agentsRes.json()).agents;

  let models: ModelChoice[] = [];
  if (modelsRes.ok) {
    const parsedModels = ModelsListResponseSchema.safeParse(
      await modelsRes.json(),
    );
    if (parsedModels.success) models = parsedModels.data.models;
  }

  let status: GatewayAdminStatus = { canAdmin: true };
  if (statusRes.ok) {
    const parsedStatus = GatewayAdminStatusSchema.safeParse(
      await statusRes.json(),
    );
    if (parsedStatus.success) status = parsedStatus.data;
  }

  return { agents, models, status };
}

export async function createAgent(input: CreateAgentRequest): Promise<void> {
  const body = CreateAgentRequestSchema.parse(input);
  const res = await fetch('/api/agentes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await readError(res));
}

export async function updateAgent(input: UpdateAgentRequest): Promise<void> {
  const body = UpdateAgentRequestSchema.parse(input);
  const res = await fetch('/api/agentes', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await readError(res));
}

export async function deleteAgent(
  agentId: string,
  deleteFiles: boolean,
): Promise<void> {
  const body = DeleteAgentRequestSchema.parse({ agentId, deleteFiles });
  const res = await fetch('/api/agentes', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await readError(res));
}

export async function fetchAgentContextFiles(
  agentId: string,
  signal?: AbortSignal,
): Promise<AgentContextFilesResponse> {
  const res = await fetch(
    `/api/agentes/${encodeURIComponent(agentId)}/files`,
    { signal },
  );
  if (!res.ok) throw new Error(await readError(res));
  return AgentContextFilesResponseSchema.parse(await res.json());
}

export async function saveAgentContextFiles(
  agentId: string,
  files: Array<{ name: AgentContextFileName; content: string }>,
): Promise<void> {
  const body = UpdateAgentContextFilesRequestSchema.parse({ files });
  const res = await fetch(
    `/api/agentes/${encodeURIComponent(agentId)}/files`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) throw new Error(await readError(res));
}
