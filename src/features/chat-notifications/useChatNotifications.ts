import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  NotificationsResponseSchema,
  NotificationSessionSchema,
  isSilentReply,
  shouldNotifyChatMessage,
  type ChatNotificationItem,
  type NotificationAgent,
  type NotificationSession,
} from './schema';
import { playNotificationSound, warmNotificationAudio } from './sound';

const AgentsCatalogSchema = z.object({
  agents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      emoji: z.string().optional(),
    }),
  ),
});

const SessionsVerifySchema = z.object({
  sessions: z.array(NotificationSessionSchema),
});

interface UseChatNotificationsOptions {
  activeNav: string;
  activeSessionKey: string | null;
  /**
   * Callback de composição (composition root): invocado pelo composition root
   * para espelhar no cache local as sessões marcadas como lidas via PATCH exitoso.
   * A fatia notificacoes-chat nao conhece o cache local (regra de ouro VSA).
   */
  onSessoesMarcadasLidas?: (
    items: Array<{ key: string; agentId: string }>,
  ) => void;
}

export function useChatNotifications({
  activeNav,
  activeSessionKey,
  onSessoesMarcadasLidas,
}: UseChatNotificationsOptions) {
  const [notifications, setNotifications] = useState<ChatNotificationItem[]>([]);
  const [toast, setToast] = useState<ChatNotificationItem | null>(null);

  const activeNavRef = useRef(activeNav);
  const activeSessionKeyRef = useRef(activeSessionKey);
  const notificationsRef = useRef(notifications);
  const initializedRef = useRef(false);
  const pendingRef = useRef(new Map<string, ChatNotificationItem>());
  const agentsMapRef = useRef(new Map<string, NotificationAgent>());
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    activeNavRef.current = activeNav;
    activeSessionKeyRef.current = activeSessionKey;
  }, [activeNav, activeSessionKey]);

  useEffect(() => {
    notificationsRef.current = notifications;
  }, [notifications]);

  // Aquece o AudioContext no primeiro gesto do usuário (política de autoplay dos navegadores)
  useEffect(() => {
    const warm = () => warmNotificationAudio();
    window.addEventListener('pointerdown', warm, { once: true });
    window.addEventListener('keydown', warm, { once: true });
    return () => {
      window.removeEventListener('pointerdown', warm);
      window.removeEventListener('keydown', warm);
    };
  }, []);

  // Carrega catálogo básico de agentes para exibir nome/emoji nas notificações em tempo real
  useEffect(() => {
    let active = true;
    fetch('/api/agents')
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (!active || !json) return;
        const parsed = AgentsCatalogSchema.safeParse(json);
        if (!parsed.success) return;
        const map = new Map<string, NotificationAgent>();
        for (const ag of parsed.data.agents) {
          map.set(ag.id, ag);
        }
        agentsMapRef.current = map;
      })
      .catch(() => {
        // Fallback usa agentId
      });
    return () => {
      active = false;
    };
  }, []);

  const showToast = useCallback((item: ChatNotificationItem) => {
    setToast(item);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((curr) => (curr?.session.key === item.session.key ? null : curr));
      toastTimerRef.current = null;
    }, 8000);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const pushNotification = useCallback(
    (item: ChatNotificationItem) => {
      const isOpen =
        activeNavRef.current === 'sessions' &&
        activeSessionKeyRef.current === item.session.key;
      if (isOpen) return;

      const existing = notificationsRef.current.find(
        (n) => n.session.key === item.session.key,
      );
      const isNewMessage =
        !existing ||
        existing.session.lastMessagePreview !== item.session.lastMessagePreview;

      setNotifications((current) => {
        const index = current.findIndex(
          (n) => n.session.key === item.session.key,
        );
        if (index < 0) return [item, ...current];
        const next = [...current];
        next[index] = item;
        return next;
      });

      if (isNewMessage) {
        playNotificationSound();
        showToast(item);
      }
    },
    [showToast],
  );

  const promotePendingWhenStopped = useCallback(
    async (key: string, owner: string) => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const pending = pendingRef.current.get(key);
        if (!pending) return;
        if (
          activeNavRef.current === 'sessions' &&
          activeSessionKeyRef.current === key
        ) {
          pendingRef.current.delete(key);
          return;
        }

        try {
          const params = new URLSearchParams({
            agentId: owner,
            limit: '200',
            offset: '0',
          });
          const res = await fetch(`/api/sessions?${params.toString()}`);
          if (res.ok) {
            const parsed = SessionsVerifySchema.safeParse(await res.json());
            const fresh = parsed.success
              ? parsed.data.sessions.find((s) => s.key === key)
              : undefined;
            if (fresh && !fresh.hasActiveRun) {
              pendingRef.current.delete(key);
              if (fresh.unread !== false && !fresh.archived) {
                pushNotification({
                  ...pending,
                  session: {
                    ...pending.session,
                    ...fresh,
                    lastMessagePreview:
                      pending.session.lastMessagePreview ??
                      fresh.lastMessagePreview,
                  },
                });
              }
              return;
            }
          }
        } catch {
          // Tenta novamente no próximo ciclo
        }

        await new Promise((resolve) => window.setTimeout(resolve, 700));
      }
    },
    [pushNotification],
  );

  const loadNotifications = useCallback(async () => {
    try {
      const res = await fetch('/api/notifications');
      if (!res.ok) return;
      const parsed = NotificationsResponseSchema.safeParse(await res.json());
      if (!parsed.success) return;

      const visible = parsed.data.notifications.filter((item) =>
        shouldNotifyChatMessage({
          sessionKey: item.session.key,
          activeNav: activeNavRef.current,
          activeSessionKey: activeSessionKeyRef.current,
          hasActiveRun: item.session.hasActiveRun,
          archived: item.session.archived,
          preview: item.session.lastMessagePreview,
        }),
      );

      const firstLoad = !initializedRef.current;
      initializedRef.current = true;

      const known = new Set(
        notificationsRef.current.map((n) => n.session.key),
      );
      setNotifications(visible);
      for (const item of visible) {
        pendingRef.current.delete(item.session.key);
      }

      if (!firstLoad) {
        const newlyArrived = visible.find((item) => !known.has(item.session.key));
        if (newlyArrived) {
          playNotificationSound();
          showToast(newlyArrived);
        }
      }
    } catch {
      // Próximo ciclo reconcilia
    }
  }, [showToast]);

  // Carga inicial + reconciliação periódica (60s, focus, visibilitychange)
  useEffect(() => {
    const boot = window.setTimeout(() => void loadNotifications(), 0);
    const refresh = () => {
      if (document.visibilityState === 'visible') {
        void loadNotifications();
      }
    };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearTimeout(boot);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [loadNotifications]);

  const markRead = useCallback(
    async (sessionsToMark: Array<{ key: string; agentId: string }>) => {
      if (sessionsToMark.length === 0) return;
      const keys = new Set(sessionsToMark.map((s) => s.key));
      for (const key of keys) {
        pendingRef.current.delete(key);
      }
      setNotifications((curr) =>
        curr.filter((item) => !keys.has(item.session.key)),
      );
      setToast((curr) => (curr && keys.has(curr.session.key) ? null : curr));

      const results = await Promise.allSettled(
        sessionsToMark.map((session) =>
          fetch('/api/sessions', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              key: session.key,
              agentId: session.agentId,
              unread: false,
            }),
          }).then((res) => ({ res, session })),
        ),
      );
      // Write-through no cache local apenas para os PATCHs bem-sucedidos (res.ok);
      // a fatia não conhece o cache — quem espelha é o composition root via callback.
      if (onSessoesMarcadasLidas) {
        const lidas = results
          .filter(
            (r): r is PromiseFulfilledResult<{
              res: Response;
              session: { key: string; agentId: string };
            }> => r.status === 'fulfilled' && r.value.res.ok,
          )
          .map((r) => ({ key: r.value.session.key, agentId: r.value.session.agentId }));
        if (lidas.length > 0) onSessoesMarcadasLidas(lidas);
      }
    },
    [onSessoesMarcadasLidas],
  );

  // Quando o usuário abre uma sessão na tela de Sessões, marca como lida automaticamente
  useEffect(() => {
    if (activeNav !== 'sessions' || !activeSessionKey) return;
    const match = notificationsRef.current.find(
      (n) => n.session.key === activeSessionKey,
    );
    if (!match) return;
    const timer = window.setTimeout(() => {
      void markRead([
        { key: match.session.key, agentId: match.session.agentId },
      ]);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [activeNav, activeSessionKey, markRead]);

  const notifyChatFinal = useCallback(
    (params: {
      sessionKey: string;
      agentId: string;
      role?: string;
      content?: string;
    }) => {
      const content = (params.content ?? '').trim();
      if (params.role && params.role !== 'assistant') return;
      if (!content || isSilentReply(content)) return;

      const isThatChatOpen =
        activeNavRef.current === 'sessions' &&
        activeSessionKeyRef.current === params.sessionKey;

      if (isThatChatOpen) {
        void markRead([{ key: params.sessionKey, agentId: params.agentId }]);
        return;
      }

      const agent = agentsMapRef.current.get(params.agentId) ?? {
        id: params.agentId,
        name: params.agentId,
      };
      const item: ChatNotificationItem = {
        agent,
        session: {
          key: params.sessionKey,
          agentId: params.agentId,
          title: params.sessionKey,
          archived: false,
          unread: true,
          hasActiveRun: false,
          lastActivityAt: Date.now(),
          updatedAt: Date.now(),
          lastMessagePreview: content,
        },
      };
      pendingRef.current.set(params.sessionKey, item);
      void promotePendingWhenStopped(params.sessionKey, params.agentId);
    },
    [markRead, promotePendingWhenStopped],
  );

  const notifySessionEvent = useCallback(
    (session: NotificationSession) => {
      const key = session.key;
      if (session.hasActiveRun) {
        setNotifications((curr) => curr.filter((n) => n.session.key !== key));
        return;
      }

      const isOpen =
        activeNavRef.current === 'sessions' &&
        activeSessionKeyRef.current === key;

      if (session.unread && !session.archived && !isOpen) {
        const pending = pendingRef.current.get(key);
        pendingRef.current.delete(key);
        if (pending) {
          pushNotification({
            ...pending,
            session: {
              ...pending.session,
              ...session,
              lastMessagePreview:
                pending.session.lastMessagePreview ??
                session.lastMessagePreview,
            },
          });
          return;
        }

        const preview = (session.lastMessagePreview ?? '').trim();
        if (preview && !isSilentReply(preview)) {
          const agent = agentsMapRef.current.get(session.agentId) ?? {
            id: session.agentId,
            name: session.agentId,
          };
          pushNotification({
            agent,
            session: { ...session, unread: true },
          });
        }
        return;
      }

      pendingRef.current.delete(key);
      setNotifications((curr) => curr.filter((n) => n.session.key !== key));
    },
    [pushNotification],
  );

  return {
    notifications,
    toast,
    dismissToast,
    markRead,
    notifyChatFinal,
    notifySessionEvent,
  };
}
