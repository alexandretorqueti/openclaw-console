import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import {
  UpdateOpenClawConfigRequestSchema,
  buildOpenClawBatchUpdates,
} from './src/features/configuracoes/schema.ts';
import {
  ChannelIdSchema,
  UpdateChannelRequestSchema,
  buildChannelBatchUpdates,
} from './src/features/gerenciar-conexoes/schema.ts';
import {
  execFileAsync,
  readChannelsOverview,
  readOpenClawConfig,
  readOpenClawRawJson,
  readRequestBody,
  sendJson,
  syncChannelConfigToProviderEnv,
  syncOpenClawConfigToProviderEnv,
} from './src/server/openclaw-config-api.ts';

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

            await syncChannelConfigToProviderEnv(
              containerName,
              channelId,
              parsedBody.data,
            );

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

            await syncOpenClawConfigToProviderEnv(containerName, parsed.data);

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
