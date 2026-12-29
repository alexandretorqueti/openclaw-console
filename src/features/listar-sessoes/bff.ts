import { Router } from 'express';
import { rpc } from '../../shared/openclaw-client';
import { ListarSessoesResponseSchema, type SessaoTipo } from './schema';

export const listarSessoesRouter = Router();

function classificarTipo(key: string, titulo: string, parentSessionKey?: string): SessaoTipo {
  const lower = titulo.trim().toLowerCase();
  if (lower.startsWith('helpdesk')) return 'HELPDESK';
  if (parentSessionKey) return 'SUBAGENTES';
  if (key.includes(':group:')) return 'GRUPOS';
  if (/^(dev-|analysis-|\[TAREFA\])/i.test(titulo.trim())) return 'TAREFAS';
  return 'CHATS';
}

listarSessoesRouter.get('/', async (req, res) => {
  const agentId = typeof req.query.agentId === 'string' ? req.query.agentId.trim() : '';
  const busca = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

  try {
    const raw = (await rpc('sessions.list', {
      ...(agentId ? { agentId } : {}),
      limit: 200,
      offset: 0,
      configuredAgentsOnly: true,
      includeDerivedTitles: true,
      includeLastMessage: false,
    })) as { sessions?: unknown[] };

    const rows = Array.isArray(raw?.sessions) ? raw.sessions : [];

    const sessoes = rows.flatMap((item) => {
      const r = item as Record<string, unknown>;
      const key = typeof r.key === 'string' ? r.key : '';
      if (!key) return [];
      const titulo =
        typeof r.label === 'string' && r.label.trim()
          ? r.label
          : typeof r.title === 'string' && r.title.trim()
            ? r.title
            : key;

      if (busca && !titulo.toLowerCase().includes(busca)) return [];

      const parentSessionKey = typeof r.parentSessionKey === 'string' ? r.parentSessionKey : undefined;
      const updatedMs = typeof r.updatedAt === 'number' ? r.updatedAt : Date.now();
      const owner = typeof r.agentId === 'string' ? r.agentId : agentId || 'main';

      return [
        {
          id: key,
          titulo,
          tipo: classificarTipo(key, titulo, parentSessionKey),
          agente: owner,
          atualizadoEm: new Date(updatedMs < 10_000_000_000 ? updatedMs * 1000 : updatedMs).toISOString(),
          ...(r.unread === true ? { naoLida: true } : {}),
        },
      ];
    });

    const payload = ListarSessoesResponseSchema.parse({
      sessoes,
      total: sessoes.length,
    });
    res.json(payload);
  } catch (err) {
    console.error('[listar-sessoes] erro:', err);
    res.status(502).json({ error: 'Falha ao listar sessões no OpenClaw' });
  }
});
