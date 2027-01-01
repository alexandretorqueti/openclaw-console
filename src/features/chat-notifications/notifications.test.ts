import { describe, it, expect } from 'vitest';
import {
  NotificationsResponseSchema,
  isSilentReply,
  shouldNotifyChatMessage,
} from './schema';

describe('chat-notifications', () => {
  it('não notifica quando a janela daquele chat já está aberta', () => {
    expect(
      shouldNotifyChatMessage({
        sessionKey: 'agent:main:chat-1',
        activeNav: 'sessions',
        activeSessionKey: 'agent:main:chat-1',
        hasActiveRun: false,
        archived: false,
        preview: 'Pronto, concluí a análise.',
      }),
    ).toBe(false);
  });

  it('notifica quando chegou mensagem em outro chat ou em outra aba do painel', () => {
    expect(
      shouldNotifyChatMessage({
        sessionKey: 'agent:main:chat-2',
        activeNav: 'sessions',
        activeSessionKey: 'agent:main:chat-1',
        hasActiveRun: false,
        archived: false,
        preview: 'Resposta nova!',
      }),
    ).toBe(true);

    expect(
      shouldNotifyChatMessage({
        sessionKey: 'agent:main:chat-1',
        activeNav: 'providers',
        activeSessionKey: 'agent:main:chat-1',
        hasActiveRun: false,
        archived: false,
        preview: 'Resposta enquanto você estava em Providers.',
      }),
    ).toBe(true);
  });

  it('ignora NO_REPLY, execuções ainda ativas e sessões arquivadas', () => {
    expect(isSilentReply('NO_REPLY')).toBe(true);
    expect(
      shouldNotifyChatMessage({
        sessionKey: 'agent:main:chat-2',
        activeNav: 'sessions',
        activeSessionKey: 'agent:main:chat-1',
        preview: 'NO_REPLY',
      }),
    ).toBe(false);

    expect(
      shouldNotifyChatMessage({
        sessionKey: 'agent:main:chat-2',
        activeNav: 'sessions',
        activeSessionKey: 'agent:main:chat-1',
        hasActiveRun: true,
        preview: 'Texto parcial',
      }),
    ).toBe(false);
  });

  it('valida resposta de /api/notifications', () => {
    expect(
      NotificationsResponseSchema.safeParse({
        notifications: [
          {
            session: {
              key: 'agent:jarbas:chat-01',
              agentId: 'jarbas',
              title: 'Chat 01',
              unread: true,
              hasActiveRun: false,
              lastMessagePreview: 'Terminei!',
            },
            agent: { id: 'jarbas', name: 'Jarbas', emoji: '🤖' },
          },
        ],
      }).success,
    ).toBe(true);
  });
});
