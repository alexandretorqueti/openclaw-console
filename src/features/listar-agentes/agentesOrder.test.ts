import { describe, it, expect } from 'vitest';
import { sortAgentsByRecent } from './order';
import {
  AgentSessionSummariesResponseSchema,
  type AgenteItem,
} from './schema';

const makeAgent = (id: string, name: string, isDefault = false): AgenteItem => ({
  id,
  name,
  status: isDefault ? 'online' : 'unknown',
  isDefault,
});

describe('ordenação da combo de agentes', () => {
  it('ordena agentes por última atividade mais recente primeiro e preserva ordem original em empates', () => {
    const agents = [
      makeAgent('main', 'Motor', true),
      makeAgent('jarbas', 'Jarbas'),
      makeAgent('bia', 'Bia'),
      makeAgent('kaua', 'Kauã'),
    ];

    const ordered = sortAgentsByRecent(agents, {
      bia: 3000,
      main: 1000,
    });

    expect(ordered.map((a) => a.id)).toEqual(['bia', 'main', 'jarbas', 'kaua']);
  });

  it('valida resposta de /api/sessions/summary', () => {
    const sample = {
      summaries: [
        { agentId: 'main', latestActivityAt: 1735240000000, chats: 4 },
        { agentId: 'jarbas', chats: 0 },
      ],
    };

    expect(AgentSessionSummariesResponseSchema.safeParse(sample).success).toBe(
      true,
    );
  });
});
