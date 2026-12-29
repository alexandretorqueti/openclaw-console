/**
 * openclaw-config-api.ts — helpers de config OpenClaw (canal/config).
 * COPIA FIEL do bloco de helpers de vite.config.ts (dev middleware).
 * Usado por src/server/index.ts (painel-bff). O vite.config.ts original segue intocado.
 */
import { execFile } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import {
  OpenClawConfigResponseSchema,
  UpdateOpenClawConfigRequestSchema,
  buildOpenClawBatchUpdates,
  type OpenClawConfigResponse,
  type OpenClawModelOption,
  type OpenClawProviderTimeout,
} from '../features/configuracoes/schema.ts';
import {
  ChannelIdSchema,
  UpdateChannelRequestSchema,
  buildChannelBatchUpdates,
  buildChannelsOverviewFromRaw,
  type ChannelsOverviewResponse,
} from '../features/gerenciar-conexoes/schema.ts';

export const execFileAsync = promisify(execFile);

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export async function readOpenClawConfig(
  containerName: string,
): Promise<OpenClawConfigResponse> {
  const { stdout } = await execFileAsync(
    'docker',
    ['exec', containerName, 'cat', '/data/.openclaw/openclaw.json'],
    { maxBuffer: 8 * 1024 * 1024, timeout: 15_000 },
  );

  const root = asRecord(JSON.parse(stdout));
  const agentsDefaults = asRecord(asRecord(root.agents).defaults);
  const modelCfg = asRecord(agentsDefaults.model);
  const compactionCfg = asRecord(agentsDefaults.compaction);
  const midTurnPrecheck = asRecord(compactionCfg.midTurnPrecheck);
  const contextLimits = asRecord(agentsDefaults.contextLimits);
  const rawProviders = asRecord(asRecord(root.models).providers);
  const rawModelsMap = asRecord(agentsDefaults.models);

  const positiveInt = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value > 0
      ? Math.round(value)
      : null;

  const providers: OpenClawProviderTimeout[] = Object.entries(rawProviders)
    .map(([id, entry]) => {
      const p = asRecord(entry);
      const modelsArr = Array.isArray(p.models) ? p.models : [];
      const providerModels = modelsArr.flatMap((rawModel, index) => {
        const m = asRecord(rawModel);
        if (typeof m.id !== 'string' || !m.id.trim()) return [];
        return [
          {
            index,
            id: m.id.trim(),
            ...(typeof m.name === 'string' && m.name.trim()
              ? { name: m.name.trim() }
              : {}),
            contextWindow: positiveInt(m.contextWindow),
            maxTokens: positiveInt(m.maxTokens),
          },
        ];
      });
      return {
        id,
        ...(typeof p.api === 'string' ? { api: p.api } : {}),
        ...(typeof p.baseUrl === 'string' ? { baseUrl: p.baseUrl } : {}),
        timeoutSeconds: positiveInt(p.timeoutSeconds),
        contextWindow: positiveInt(p.contextWindow),
        maxTokens: positiveInt(p.maxTokens),
        modelCount: modelsArr.length,
        models: providerModels,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  const models: OpenClawModelOption[] = Object.entries(rawModelsMap).map(
    ([ref, entry]) => {
      const m = asRecord(entry);
      return {
        ref,
        ...(typeof m.alias === 'string' && m.alias.trim()
          ? { alias: m.alias.trim() }
          : {}),
      };
    },
  );

  // Garante que modelos declarados em models.providers também apareçam nas opções
  const knownRefs = new Set(models.map((m) => m.ref));
  for (const [providerId, entry] of Object.entries(rawProviders)) {
    const p = asRecord(entry);
    const list = Array.isArray(p.models) ? p.models : [];
    for (const item of list) {
      const m = asRecord(item);
      if (typeof m.id !== 'string' || !m.id) continue;
      const ref = `${providerId}/${m.id}`;
      if (!knownRefs.has(ref)) {
        knownRefs.add(ref);
        models.push({
          ref,
          ...(typeof m.name === 'string' ? { alias: m.name } : {}),
        });
      }
    }
  }

  return OpenClawConfigResponseSchema.parse({
    maxConcurrent:
      typeof agentsDefaults.maxConcurrent === 'number'
        ? Math.round(agentsDefaults.maxConcurrent)
        : 3,
    timeoutSeconds:
      typeof agentsDefaults.timeoutSeconds === 'number'
        ? Math.round(agentsDefaults.timeoutSeconds)
        : 600,
    primaryModel:
      typeof modelCfg.primary === 'string' ? modelCfg.primary : '',
    fallbackModels: Array.isArray(modelCfg.fallbacks)
      ? modelCfg.fallbacks.filter((v): v is string => typeof v === 'string')
      : [],
    imageModel:
      typeof agentsDefaults.imageModel === 'string'
        ? agentsDefaults.imageModel
        : '',
    toolResultMaxChars:
      typeof contextLimits.toolResultMaxChars === 'number'
        ? Math.round(contextLimits.toolResultMaxChars)
        : 100_000,
    userTimezone:
      typeof agentsDefaults.userTimezone === 'string'
        ? agentsDefaults.userTimezone
        : 'America/Sao_Paulo',
    compaction: {
      model:
        typeof compactionCfg.model === 'string' ? compactionCfg.model : '',
      timeoutSeconds:
        typeof compactionCfg.timeoutSeconds === 'number'
          ? Math.round(compactionCfg.timeoutSeconds)
          : 900,
      reserveTokensFloor:
        typeof compactionCfg.reserveTokensFloor === 'number'
          ? Math.round(compactionCfg.reserveTokensFloor)
          : 45_000,
      maxActiveTranscriptBytes:
        typeof compactionCfg.maxActiveTranscriptBytes === 'string'
          ? compactionCfg.maxActiveTranscriptBytes
          : '12mb',
      midTurnPrecheckEnabled:
        typeof midTurnPrecheck.enabled === 'boolean'
          ? midTurnPrecheck.enabled
          : true,
      notifyUser:
        typeof compactionCfg.notifyUser === 'boolean'
          ? compactionCfg.notifyUser
          : true,
      truncateAfterCompaction:
        typeof compactionCfg.truncateAfterCompaction === 'boolean'
          ? compactionCfg.truncateAfterCompaction
          : true,
    },
    providers,
    models,
  });
}

export async function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error('Payload muito grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

export async function readOpenClawRawJson(
  containerName: string,
): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(
    'docker',
    ['exec', containerName, 'cat', '/data/.openclaw/openclaw.json'],
    { maxBuffer: 8 * 1024 * 1024, timeout: 15_000 },
  );
  return asRecord(JSON.parse(stdout));
}

export async function readChannelsOverview(
  containerName: string,
): Promise<ChannelsOverviewResponse> {
  const [statusRaw, configRaw] = await Promise.all([
    execFileAsync(
      'docker',
      ['exec', containerName, 'openclaw', 'channels', 'status', '--json'],
      { maxBuffer: 4 * 1024 * 1024, timeout: 15_000 },
    )
      .then(({ stdout }) => JSON.parse(stdout) as unknown)
      .catch(() => ({})),
    readOpenClawRawJson(containerName),
  ]);
  return buildChannelsOverviewFromRaw(statusRaw, configRaw);
}
