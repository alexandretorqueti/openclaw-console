/**
 * Rotas /api/channels e /api/openclaw-config — ÚNICA fonte de verdade no painel-bff.
 *
 * Foram portadas 1:1 do antigo middleware de dev do Vite (~425 linhas em
 * vite.config.ts), que foi REMOVIDO na subtarefa 1 da task-p19-1406:
 * mesma lógica, mesmos códigos/mensagens de erro. O dev server (Vite 5173)
 * agora apenas faz proxy de /api/* para este BFF (porta dev padrão 3015).
 */
import type { Router } from 'express';
import {
  execFileAsync,
  readOpenClawConfig,
  readRequestBody,
  readChannelsOverview,
  readOpenClawRawJson,
  sendJson,
  syncChannelConfigToProviderEnv,
  syncOpenClawConfigToProviderEnv,
} from './openclaw-config-api.ts';
import { UpdateOpenClawConfigRequestSchema, buildOpenClawBatchUpdates } from '../features/configuracoes/schema.ts';
import { ChannelIdSchema, UpdateChannelRequestSchema, buildChannelBatchUpdates } from '../features/gerenciar-conexoes/schema.ts';

const containerName = process.env.OPENCLAW_CONTAINER_NAME?.trim() || 'openclaw';

export function installOpenClawRoutes(app: Router): void {
  // --- /api/channels -----------------------------------------------------------
  app.get('/api/channels', (_req, res) => {
    void readChannelsOverview(containerName)
      .then((overview) => sendJson(res, 200, overview))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 502, { error: `Falha ao ler conexões do OpenClaw: ${msg}` });
      });
  });

  app.patch('/api/channels/:channelId', (req, res) => {
    const parsedId = ChannelIdSchema.safeParse(req.params.channelId);
    if (!parsedId.success) {
      sendJson(res, 400, { error: 'channelId inválido' });
      return;
    }
    const channelId = parsedId.data;

    void (async () => {
      const rawText = await readRequestBody(req as never);
      const parsedBody = UpdateChannelRequestSchema.safeParse(JSON.parse(rawText));
      if (!parsedBody.success) {
        sendJson(res, 400, {
          error: parsedBody.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        });
        return;
      }

      const rawConfig = await readOpenClawRawJson(containerName);
      const { updates, unsetPaths } = buildChannelBatchUpdates(rawConfig, channelId, parsedBody.data);

      if (updates.length > 0) {
        await execFileAsync(
          'docker',
          ['exec', containerName, 'openclaw', 'config', 'set', '--batch-json', JSON.stringify(updates)],
          { timeout: 30_000 },
        );
      }
      for (const unsetPath of unsetPaths) {
        await execFileAsync('docker', ['exec', containerName, 'openclaw', 'config', 'unset', unsetPath], { timeout: 15_000 });
      }
      await syncChannelConfigToProviderEnv(containerName, channelId, parsedBody.data);

      const overview = await readChannelsOverview(containerName);
      const channel = overview.channels.find((c) => c.id === channelId);
      sendJson(res, 200, {
        ok: true,
        ...(channel ? { channel } : {}),
        channels: overview.channels,
      });
    })().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Falha ao salvar configuração do canal ${channelId}: ${msg}` });
    });
  });

  // --- /api/openclaw-config ----------------------------------------------------
  app.get('/api/openclaw-config', (_req, res) => {
    void readOpenClawConfig(containerName)
      .then((config) => sendJson(res, 200, config))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 502, { error: `Falha ao ler configuração do OpenClaw: ${msg}` });
      });
  });

  app.patch('/api/openclaw-config', (req, res) => {
    void (async () => {
      const rawText = await readRequestBody(req as never);
      const parsed = UpdateOpenClawConfigRequestSchema.safeParse(JSON.parse(rawText));
      if (!parsed.success) {
        sendJson(res, 400, {
          error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        });
        return;
      }

      const current = await readOpenClawConfig(containerName);
      const { updates, unsetPaths } = buildOpenClawBatchUpdates(current, parsed.data);

      if (updates.length > 0) {
        await execFileAsync(
          'docker',
          ['exec', containerName, 'openclaw', 'config', 'set', '--batch-json', JSON.stringify(updates)],
          { timeout: 30_000 },
        );
      }
      for (const unsetPath of unsetPaths) {
        await execFileAsync('docker', ['exec', containerName, 'openclaw', 'config', 'unset', unsetPath], { timeout: 15_000 });
      }
      await syncOpenClawConfigToProviderEnv(containerName, parsed.data);

      const updated = await readOpenClawConfig(containerName);
      sendJson(res, 200, updated);
    })().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Falha ao salvar configuração do OpenClaw: ${msg}` });
    });
  });
}
