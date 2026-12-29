import { describe, it, expect } from 'vitest';
import { ListarSessoesResponseSchema } from './schema';

describe('contrato listar-sessoes', () => {
  it('valida uma resposta válida do BFF', () => {
    const sample = {
      sessoes: [
        {
          id: 'agent:main:chat-1',
          titulo: 'Motor',
          tipo: 'CHATS',
          agente: 'main',
          atualizadoEm: '2026-12-28T20:20:00Z',
        },
      ],
      total: 1,
    };

    const parsed = ListarSessoesResponseSchema.safeParse(sample);
    expect(parsed.success).toBe(true);
  });

  it('rejeita tipo de sessão inválido', () => {
    const sample = {
      sessoes: [
        {
          id: 'x-1',
          titulo: 'Inválida',
          tipo: 'OUTRO_TIPO',
          agente: 'main',
          atualizadoEm: '2026-12-28T20:20:00Z',
        },
      ],
      total: 1,
    };

    const parsed = ListarSessoesResponseSchema.safeParse(sample);
    expect(parsed.success).toBe(false);
  });
});
