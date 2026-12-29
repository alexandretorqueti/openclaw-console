import { Router } from 'express';
import { rpc } from '../../shared/openclaw-client';
import { ListarAgentesResponseSchema } from './schema';

export const listarAgentesRouter = Router();

listarAgentesRouter.get('/', async (_req, res) => {
  try {
    const raw = (await rpc('agents.list', {})) as { agents?: unknown[] };
    const rows = Array.isArray(raw?.agents) ? raw.agents : [];

    const agentes = rows.flatMap((item) => {
      const r = item as Record<string, unknown>;
      if (typeof r.id !== 'string') return [];
      return [
        {
          id: r.id,
          name: typeof r.name === 'string' ? r.name : r.id,
          ...(typeof r.emoji === 'string' ? { emoji: r.emoji } : {}),
          ...(r.isDefault === true ? { isDefault: true } : {}),
        },
      ];
    });

    const payload = ListarAgentesResponseSchema.parse({ agentes });
    res.json(payload);
  } catch (err) {
    console.error('[listar-agentes] erro:', err);
    res.status(502).json({ error: 'Falha ao listar agentes no OpenClaw' });
  }
});
