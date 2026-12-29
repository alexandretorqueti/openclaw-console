import { describe, it, expect } from 'vitest';
import {
  CreateAgentRequestSchema,
  UpdateAgentRequestSchema,
  applyContextDiscipline,
  hasContextDiscipline,
  suggestAgentWorkspace,
} from './schema';

describe('manutencao-agentes', () => {
  it('sugere caminho de workspace normalizado a partir do nome', () => {
    expect(suggestAgentWorkspace('Agente Finanças 2', '/data/.openclaw/')).toBe(
      '/data/.openclaw/workspace-agente-financas-2',
    );
  });

  it('aplica disciplina de contexto de forma idempotente', () => {
    const initial = '# Regras\n\nTexto base.';
    const once = applyContextDiscipline(initial);
    expect(hasContextDiscipline(once)).toBe(true);
    expect(once).toContain('Texto base.');

    const twice = applyContextDiscipline(once);
    expect(twice).toBe(once);
  });

  it('valida contratos de criação e atualização de agente', () => {
    expect(
      CreateAgentRequestSchema.safeParse({
        name: 'Jarbas',
        workspace: '/data/.openclaw/workspace-jarbas',
        emoji: '🤖',
      }).success,
    ).toBe(true);

    expect(
      UpdateAgentRequestSchema.safeParse({
        agentId: 'jarbas',
        model: 'vllm/gpt-oss-20b',
      }).success,
    ).toBe(true);
  });
});
