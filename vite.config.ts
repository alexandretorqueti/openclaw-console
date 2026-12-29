import { execFile } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import {
  OpenClawConfigResponseSchema,
  UpdateOpenClawConfigRequestSchema,
  buildOpenClawBatchUpdates,
  type OpenClawConfigResponse,
  type OpenClawModelOption,
  type OpenClawProviderTimeout,
} from './src/features/configuracoes/schema.ts';
import {
  ChannelIdSchema,
  UpdateChannelRequestSchema,
  buildChannelBatchUpdates,
  buildChannelsOverviewFromRaw,
  type ChannelsOverviewResponse,
} from './src/features/gerenciar-conexoes/schema.ts';

const execFileAsync = promisify(execFile);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function readOpenClawConfig(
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

async function readRequestBody(req: IncomingMessage): Promise<string> {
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

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

async function readOpenClawRawJson(
  containerName: string,
): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(
    'docker',
    ['exec', containerName, 'cat', '/data/.openclaw/openclaw.json'],
    { maxBuffer: 8 * 1024 * 1024, timeout: 15_000 },
  );
  return asRecord(JSON.parse(stdout));
}

async function readChannelsOverview(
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

function openClawConfigPlugin(containerName: string): Plugin {
  return {
    name: 'painel-openclaw-config-api',
    configureServer(server) {
      server.middlewares.use('/api/channels', (req, res, next) => {
        const cleanUrl = (req.url ?? '/').split('?')[0] || '/';
        // Apenas GET /api/channels e PATCH /api/channels/:channelId ficam aqui;
        // sub-rotas como /api/channels/whatsapp/accounts/:id/login/start seguem para o proxy BFF.
        if (req.method === 'GET' && cleanUrl === '/') {
          void readChannelsOverview(containerName)
            .then((overview) => sendJson(res, 200, overview))
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              sendJson(res, 502, {
                error: `Falha ao ler conexões do OpenClaw: ${msg}`,
              });
            });
          return;
        }

        const singleSegment = /^\/([^/]+)$/.exec(cleanUrl);
        if (req.method === 'PATCH' && singleSegment) {
          const rawChannelId = decodeURIComponent(singleSegment[1]);
          const parsedId = ChannelIdSchema.safeParse(rawChannelId);
          if (!parsedId.success) {
            sendJson(res, 400, { error: 'channelId inválido' });
            return;
          }
          const channelId = parsedId.data;

          void (async () => {
            const rawText = await readRequestBody(req);
            const parsedBody = UpdateChannelRequestSchema.safeParse(
              JSON.parse(rawText),
            );
            if (!parsedBody.success) {
              sendJson(res, 400, {
                error: parsedBody.error.issues
                  .map((i) => `${i.path.join('.')}: ${i.message}`)
                  .join('; '),
              });
              return;
            }

            const rawConfig = await readOpenClawRawJson(containerName);
            const { updates, unsetPaths } = buildChannelBatchUpdates(
              rawConfig,
              channelId,
              parsedBody.data,
            );

            if (updates.length > 0) {
              await execFileAsync(
                'docker',
                [
                  'exec',
                  containerName,
                  'openclaw',
                  'config',
                  'set',
                  '--batch-json',
                  JSON.stringify(updates),
                ],
                { timeout: 30_000 },
              );
            }

            for (const unsetPath of unsetPaths) {
              await execFileAsync(
                'docker',
                ['exec', containerName, 'openclaw', 'config', 'unset', unsetPath],
                { timeout: 15_000 },
              );
            }

            const overview = await readChannelsOverview(containerName);
            const channel = overview.channels.find((c) => c.id === channelId);
            sendJson(res, 200, {
              ok: true,
              ...(channel ? { channel } : {}),
              channels: overview.channels,
            });
          })().catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            sendJson(res, 500, {
              error: `Falha ao salvar configuração do canal ${channelId}: ${msg}`,
            });
          });
          return;
        }

        next();
      });

      server.middlewares.use('/api/openclaw-config', (req, res, next) => {
        if (req.url && req.url !== '/' && !req.url.startsWith('/?')) {
          next();
          return;
        }

        if (req.method === 'GET') {
          void readOpenClawConfig(containerName)
            .then((config) => sendJson(res, 200, config))
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              sendJson(res, 502, {
                error: `Falha ao ler configuração do OpenClaw: ${msg}`,
              });
            });
          return;
        }

        if (req.method === 'PATCH') {
          void (async () => {
            const rawText = await readRequestBody(req);
            const parsed = UpdateOpenClawConfigRequestSchema.safeParse(
              JSON.parse(rawText),
            );
            if (!parsed.success) {
              sendJson(res, 400, {
                error: parsed.error.issues
                  .map((i) => `${i.path.join('.')}: ${i.message}`)
                  .join('; '),
              });
              return;
            }

            const current = await readOpenClawConfig(containerName);
            const { updates, unsetPaths } = buildOpenClawBatchUpdates(
              current,
              parsed.data,
            );

            if (updates.length > 0) {
              await execFileAsync(
                'docker',
                [
                  'exec',
                  containerName,
                  'openclaw',
                  'config',
                  'set',
                  '--batch-json',
                  JSON.stringify(updates),
                ],
                { timeout: 30_000 },
              );
            }

            for (const unsetPath of unsetPaths) {
              await execFileAsync(
                'docker',
                ['exec', containerName, 'openclaw', 'config', 'unset', unsetPath],
                { timeout: 15_000 },
              );
            }

            const updated = await readOpenClawConfig(containerName);
            sendJson(res, 200, updated);
          })().catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            sendJson(res, 500, {
              error: `Falha ao salvar configuração do OpenClaw: ${msg}`,
            });
          });
          return;
        }

        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const consoleToken = env.OPENCLAW_CONSOLE_TOKEN?.trim();
  const openClawContainer = env.OPENCLAW_CONTAINER_NAME?.trim() || 'openclaw';

  return {
    plugins: [react(), openClawConfigPlugin(openClawContainer)],
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: 'https://openclaw-api.webconnect.com.br',
          changeOrigin: true,
          secure: true,
          rewrite: (path) =>
            path
              .replace(/^\/api\/agentes/, '/api/agents')
              .replace(/^\/api\/sessoes/, '/api/sessions'),
          headers: consoleToken
            ? { Authorization: `Bearer ${consoleToken}` }
            : {},
        },
      },
    },
  };
});
