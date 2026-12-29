import { describe, it, expect } from 'vitest';
import {
  extractThinkingFromActivity,
  loadPersistedRuns,
  mergeThinkingChunk,
  normalizeToolActivity,
  reconcilePendingWithHistory,
  savePersistedRuns,
  upsertLiveActivity,
  type LiveActivityLike,
  type PendingUserMessage,
} from './pendingMessages';
import { formatAttachmentSize } from './attachments';
import {
  ChatAbortRequestSchema,
  ChatAbortResponseSchema,
  ChatSendRequestSchema,
  ChatStreamEventSchema,
} from './schema';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('pendingMessages', () => {
  it('persiste e restaura mensagens pendentes válidas e descarta expiradas', () => {
    const storage = createMemoryStorage();
    const now = 1_700_000_000_000;

    savePersistedRuns(
      {
        'sessao-ativa': {
          pendingMessages: [
            {
              id: 'p1',
              text: 'Oi, ainda está aí?',
              sentAt: now - 5_000,
              lastHistoryMessageId: 'msg-1',
            },
          ],
          processing: true,
          startedAt: now - 5_000,
          updatedAt: now - 5_000,
        },
        'sessao-expirada': {
          pendingMessages: [
            {
              id: 'p2',
              text: 'Mensagem antiga',
              sentAt: now - 40 * 60 * 1000,
            },
          ],
          processing: true,
          startedAt: now - 40 * 60 * 1000,
          updatedAt: now - 40 * 60 * 1000,
        },
      },
      storage,
    );

    const restored = loadPersistedRuns(storage, now);
    expect(Object.keys(restored)).toEqual(['sessao-ativa']);
    expect(restored['sessao-ativa'].pendingMessages[0].text).toBe(
      'Oi, ainda está aí?',
    );
    expect(restored['sessao-ativa'].processing).toBe(true);
  });

  it('mantém mensagem otimista visível quando ainda não foi persistida no histórico', () => {
    const pending: PendingUserMessage[] = [
      {
        id: 'p1',
        text: 'Pode verificar os logs?',
        sentAt: 1000,
        lastHistoryMessageId: 'm2',
      },
    ];
    const history = [
      { id: 'm1', role: 'user', content: 'Oi' },
      { id: 'm2', role: 'assistant', content: 'Olá!' },
    ];

    const res = reconcilePendingWithHistory(pending, history);
    expect(res.unpersistedPending).toHaveLength(1);
    expect(res.unansweredPending).toHaveLength(1);
    expect(res.allAnswered).toBe(false);
  });

  it('evita duplicação quando a mensagem já apareceu no histórico, mas mantém como sem resposta', () => {
    const pending: PendingUserMessage[] = [
      {
        id: 'p1',
        text: 'Pode verificar os logs?',
        sentAt: 1000,
        lastHistoryMessageId: 'm2',
      },
    ];
    const history = [
      { id: 'm1', role: 'user', content: 'Oi' },
      { id: 'm2', role: 'assistant', content: 'Olá!' },
      { id: 'm3', role: 'user', content: 'Pode verificar os logs?' },
    ];

    const res = reconcilePendingWithHistory(pending, history);
    expect(res.unpersistedPending).toHaveLength(0);
    expect(res.unansweredPending).toHaveLength(1);
    expect(res.allAnswered).toBe(false);
  });

  it('marca como respondida quando chega resposta do assistente (inclusive NO_REPLY)', () => {
    const pending: PendingUserMessage[] = [
      {
        id: 'p1',
        text: 'Pode verificar os logs?',
        sentAt: 1000,
        lastHistoryMessageId: 'm2',
      },
    ];
    const history = [
      { id: 'm1', role: 'user', content: 'Oi' },
      { id: 'm2', role: 'assistant', content: 'Olá!' },
      { id: 'm3', role: 'user', content: 'Pode verificar os logs?' },
      { id: 'm4', role: 'assistant', content: 'NO_REPLY' },
    ];

    const res = reconcilePendingWithHistory(pending, history);
    expect(res.unpersistedPending).toHaveLength(0);
    expect(res.unansweredPending).toHaveLength(0);
    expect(res.allAnswered).toBe(true);
  });

  it('funciona em sessão nova vazia (lastHistoryMessageId = null)', () => {
    const pending: PendingUserMessage[] = [
      {
        id: 'p1',
        text: 'Primeira mensagem',
        sentAt: 1000,
        lastHistoryMessageId: null,
      },
    ];

    const emptyRes = reconcilePendingWithHistory(pending, []);
    expect(emptyRes.unpersistedPending).toHaveLength(1);
    expect(emptyRes.allAnswered).toBe(false);

    const answeredRes = reconcilePendingWithHistory(pending, [
      { id: 'm1', role: 'user', content: 'Primeira mensagem' },
      { id: 'm2', role: 'assistant', content: 'Oi!' },
    ]);
    expect(answeredRes.allAnswered).toBe(true);
  });

  it('mescla thinking incremental e cumulativo sem duplicar texto', () => {
    expect(mergeThinkingChunk('Analisando', ' logs', true)).toBe(
      'Analisando logs',
    );
    expect(
      mergeThinkingChunk('Analisando', 'Analisando os logs agora', false),
    ).toBe('Analisando os logs agora');
    expect(mergeThinkingChunk('Analisando', 'Analisando', false)).toBe(
      'Analisando',
    );
  });

  it('aceita estados started e thinking no ChatStreamEventSchema', () => {
    expect(
      ChatStreamEventSchema.safeParse({
        sessionKey: 'agent:main:dashboard:1',
        state: 'thinking',
        deltaThinking: 'avaliando opções',
      }).success,
    ).toBe(true);
    expect(
      ChatStreamEventSchema.safeParse({
        sessionKey: 'agent:main:dashboard:1',
        state: 'started',
      }).success,
    ).toBe(true);
  });

  it('valida contratos de abort de sessão (/api/chat/abort)', () => {
    expect(
      ChatAbortRequestSchema.safeParse({
        sessionKey: 'agent:main:dashboard:1',
        agentId: 'main',
        runId: 'run-42',
      }).success,
    ).toBe(true);

    expect(
      ChatAbortRequestSchema.safeParse({
        sessionKey: '',
      }).success,
    ).toBe(false);

    expect(
      ChatAbortResponseSchema.safeParse({
        ok: true,
        aborted: true,
        runIds: ['run-42'],
      }).success,
    ).toBe(true);
  });

  it('extrai pensamento em tempo real do formato activity do OpenClaw (message.thinking)', () => {
    const ev = {
      runId: 'run-1',
      sessionKey: 'agent:main:dashboard:1',
      message: {
        id: 'live-thinking-run-1',
        role: 'assistant',
        content: '',
        thinking: 'Analisando a arquitetura do projeto...',
      },
    };

    const extracted = extractThinkingFromActivity(ev);
    expect(extracted.chunk).toBe('Analisando a arquitetura do projeto...');
    expect(extracted.replace).toBe(true);
    // Não deve gerar item de ferramenta para evento puro de pensamento
    expect(normalizeToolActivity(ev)).toBeNull();
  });

  it('faz upsert de atividade de ferramenta preservando toolName quando command_output chega sem nome', () => {
    const startItem = normalizeToolActivity({
      runId: 'run-1',
      message: {
        id: 'live-tool-call-1',
        role: 'tool',
        toolName: 'exec',
        status: 'requested',
        content: 'exec\ndocker ps',
        createdAt: 1000,
      },
    });
    expect(startItem).not.toBeNull();

    const endItem = normalizeToolActivity({
      runId: 'run-1',
      message: {
        id: 'live-tool-call-1',
        role: 'tool',
        status: 'completed',
        content: 'CONTAINER ID   IMAGE',
        createdAt: 2000,
      },
    });
    expect(endItem).not.toBeNull();

    let list: LiveActivityLike[] = [];
    list = upsertLiveActivity(list, startItem!);
    list = upsertLiveActivity(list, endItem!);

    expect(list).toHaveLength(1);
    expect(list[0].toolName).toBe('exec');
    expect(list[0].status).toBe('completed');
    expect(list[0].content).toBe('CONTAINER ID   IMAGE');
  });

  it('valida envio com anexos e formata tamanhos de arquivo', () => {
    expect(
      ChatSendRequestSchema.safeParse({
        sessionKey: 'agent:main:dashboard:1',
        message: '(anexo)',
        attachments: [
          {
            name: 'print-tela.jpg',
            mimeType: 'image/jpeg',
            content: 'dGVzdA==',
          },
        ],
      }).success,
    ).toBe(true);

    expect(formatAttachmentSize(512)).toBe('512 B');
    expect(formatAttachmentSize(2048)).toBe('2 KB');
    expect(formatAttachmentSize(2.5 * 1024 * 1024)).toBe('2.5 MB');
  });
});
