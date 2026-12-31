import { describe, it, expect } from 'vitest';
import { ChatSendRequestSchema, ChatStreamEventSchema, ModelsResponseSchema } from './schema';

describe('contrato enviar-mensagem', () => {
  it('valida payload de envio para /api/chat/send', () => {
    const req = {
      sessionKey: 'agent:main:dashboard:123',
      agentId: 'main',
      message: 'Olá!',
      modelRef: 'vllm/gpt-oss-20b',
      idempotencyKey: 'uuid-1',
    };
    expect(ChatSendRequestSchema.safeParse(req).success).toBe(true);
  });

  it('valida resposta de /api/models', () => {
    const res = {
      models: [{ id: 'gpt-oss-20b', name: 'GPT OSS 20B', provider: 'vllm' }],
    };
    expect(ModelsResponseSchema.safeParse(res).success).toBe(true);
  });

  it('valida evento SSE de delta', () => {
    const ev = {
      runId: 'run-1',
      sessionKey: 'agent:main:dashboard:123',
      state: 'delta',
      deltaText: 'Olá, ',
      replace: false,
    };
    expect(ChatStreamEventSchema.safeParse(ev).success).toBe(true);
  });
});
