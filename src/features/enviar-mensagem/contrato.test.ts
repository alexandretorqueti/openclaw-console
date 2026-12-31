import { describe, it, expect } from 'vitest';
import {
  ChatSendRequestSchema,
  ChatStreamEventSchema,
  ModelsResponseSchema,
  PersistedQueueSchema,
  QueueEnqueueRequestSchema,
  QueueFlushStateSchema,
  QueueItemSchema,
  SessionQueueSchema,
} from './schema';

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

  it('valida item da fila de mensagens (QueueItemSchema)', () => {
    const item = {
      id: 'q1',
      text: 'Mensagem enquanto ocupado',
      sentAt: 1_700_000_000_000,
      attachments: [{ name: 'a.txt', mimeType: 'text/plain', content: 'YWJj' }],
    };
    expect(QueueItemSchema.safeParse(item).success).toBe(true);
    expect(QueueItemSchema.safeParse({ ...item, text: '' }).success).toBe(false);
    expect(QueueItemSchema.safeParse({ ...item, sentAt: 'não-número' }).success).toBe(false);
  });

  it('valida estados do flush (QueueFlushStateSchema)', () => {
    expect(QueueFlushStateSchema.safeParse('IDLE').success).toBe(true);
    expect(QueueFlushStateSchema.safeParse('SENDING').success).toBe(true);
    expect(QueueFlushStateSchema.safeParse('WAITING_RUN').success).toBe(true);
    expect(QueueFlushStateSchema.safeParse('RUNNING').success).toBe(false);
  });

  it('valida fila de sessão e snapshot persistido (SessionQueue/PersistedQueue)', () => {
    const queue = {
      sessionKey: 'agent:main:dashboard:123',
      items: [{ id: 'q1', text: 'oi', sentAt: 1_700_000_000_000 }],
      flush: 'IDLE',
      updatedAt: 1_700_000_000_000,
    };
    expect(SessionQueueSchema.safeParse(queue).success).toBe(true);
    expect(SessionQueueSchema.safeParse({ ...queue, flush: 'BOGUS' }).success).toBe(false);
    expect(PersistedQueueSchema.safeParse({ 'agent:main:dashboard:123': queue }).success).toBe(true);
    expect(PersistedQueueSchema.safeParse({ s1: { ...queue, items: 'x' } }).success).toBe(false);
  });

  it('valida entrada de enqueue (QueueEnqueueRequestSchema)', () => {
    expect(
      QueueEnqueueRequestSchema.safeParse({
        sessionKey: 's1',
        id: 'q1',
        text: 'olá',
        sentAt: 1_700_000_000_000,
      }).success,
    ).toBe(true);
    expect(QueueEnqueueRequestSchema.safeParse({ sessionKey: 's1', id: '', text: 'olá' }).success).toBe(false);
    expect(QueueEnqueueRequestSchema.safeParse({ sessionKey: 's1', id: 'q1', text: '' }).success).toBe(false);
  });
});
