import { describe, it, expect } from 'vitest';
import { ChatHistoryResponseSchema } from './schema';

describe('contrato exibir-historico', () => {
  it('valida uma resposta válida de /api/chat/history', () => {
    const sample = {
      sessionKey: 'agent:main:dashboard:123',
      sessionId: '123',
      messages: [
        {
          id: 'msg-1',
          role: 'user',
          content: 'Olá',
          createdAt: 1735240000000,
        },
        {
          id: 'msg-2',
          role: 'assistant',
          content: 'Olá! Como posso ajudar?',
          createdAt: 1735240005000,
        },
      ],
      hasMore: false,
    };

    expect(ChatHistoryResponseSchema.safeParse(sample).success).toBe(true);
  });

  it('rejeita role inválido', () => {
    const sample = {
      sessionKey: 'agent:main:dashboard:123',
      messages: [
        {
          id: 'msg-1',
          role: 'admin',
          content: 'Inválida',
        },
      ],
    };

    expect(ChatHistoryResponseSchema.safeParse(sample).success).toBe(false);
  });
});
