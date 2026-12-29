import { describe, it, expect } from 'vitest';
import { ListarAgentesResponseSchema } from './schema';

describe('contrato listar-agentes', () => {
  it('valida uma lista de agentes do OpenClaw', () => {
    const sample = {
      agentes: [
        { id: 'main', name: 'Motor', emoji: '🤖', isDefault: true },
        { id: 'jarbas', name: 'Jarbas' },
      ],
    };
    expect(ListarAgentesResponseSchema.safeParse(sample).success).toBe(true);
  });

  it('rejeita agente sem id', () => {
    const sample = { agentes: [{ name: 'Sem ID' }] };
    expect(ListarAgentesResponseSchema.safeParse(sample).success).toBe(false);
  });
});
