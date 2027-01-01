import { useEffect, useRef } from 'react';
import { ChatStreamEventSchema, type ChatStreamEvent } from './schema';

export interface LiveActivityMessage {
  id?: string;
  role?: string;
  content?: string;
  thinking?: string;
  toolName?: string;
  status?: string;
  runId?: string;
  createdAt?: number;
}

export interface LiveActivityEvent {
  id?: string;
  runId?: string;
  sessionKey?: string;
  key?: string;
  agentId?: string;
  seq?: number;
  toolName?: string;
  tool?: string;
  name?: string;
  status?: string;
  phase?: string;
  stream?: string;
  delta?: string;
  text?: string;
  thinking?: string;
  deltaThinking?: string;
  content?: string;
  summary?: string;
  message?: LiveActivityMessage;
  data?: Record<string, unknown>;
  ts?: number;
  [key: string]: unknown;
}

export interface SessionStreamSnapshot {
  key: string;
  agentId: string;
  title?: string;
  label?: string;
  archived?: boolean;
  unread?: boolean;
  hasActiveRun?: boolean;
  lastActivityAt?: number;
  updatedAt?: number;
  lastMessagePreview?: string;
}

interface UseChatStreamOptions {
  enabled?: boolean;
  onDelta: (
    sessionKey: string,
    deltaText: string,
    replace: boolean,
    event: ChatStreamEvent,
  ) => void;
  onTerminal: (sessionKey: string, event: ChatStreamEvent) => void;
  onActivity?: (sessionKey: string, event: LiveActivityEvent) => void;
  onSessionActivity?: (agentId: string, activityAt: number) => void;
  onSessionUpdate?: (session: SessionStreamSnapshot) => void;
}

export function useChatStream({
  enabled = true,
  onDelta,
  onTerminal,
  onActivity,
  onSessionActivity,
  onSessionUpdate,
}: UseChatStreamOptions) {
  const onDeltaRef = useRef(onDelta);
  const onTerminalRef = useRef(onTerminal);
  const onActivityRef = useRef(onActivity);
  const onSessionActivityRef = useRef(onSessionActivity);
  const onSessionUpdateRef = useRef(onSessionUpdate);

  useEffect(() => {
    onDeltaRef.current = onDelta;
    onTerminalRef.current = onTerminal;
    onActivityRef.current = onActivity;
    onSessionActivityRef.current = onSessionActivity;
    onSessionUpdateRef.current = onSessionUpdate;
  }, [onDelta, onTerminal, onActivity, onSessionActivity, onSessionUpdate]);

  useEffect(() => {
    if (!enabled) return;

    const es = new EventSource('/api/events');

    const handleChat = (raw: MessageEvent) => {
      try {
        const parsed = ChatStreamEventSchema.safeParse(JSON.parse(raw.data));
        if (!parsed.success) return;
        const event = parsed.data;
        const targetKey = event.sessionKey;
        if (!targetKey) return;

        if (
          event.state === 'delta' ||
          event.state === 'started' ||
          event.state === 'thinking'
        ) {
          onDeltaRef.current(
            targetKey,
            event.deltaText ?? '',
            Boolean(event.replace),
            event,
          );
          return;
        }

        if (
          event.state === 'final' ||
          event.state === 'aborted' ||
          event.state === 'error'
        ) {
          onTerminalRef.current(targetKey, event);
        }
      } catch (err) {
        console.warn('[useChatStream] falha ao ler frame chat:', err);
      }
    };

    const handleActivity = (raw: MessageEvent) => {
      try {
        const data = JSON.parse(raw.data) as LiveActivityEvent;
        const targetKey =
          typeof data.sessionKey === 'string' && data.sessionKey
            ? data.sessionKey
            : typeof data.key === 'string' && data.key
              ? data.key
              : '';
        if (!targetKey) return;
        onActivityRef.current?.(targetKey, data);
      } catch (err) {
        console.warn('[useChatStream] falha ao ler frame activity:', err);
      }
    };

    const handleSessions = (raw: MessageEvent) => {
      try {
        const data = JSON.parse(raw.data) as {
          reason?: unknown;
          session?: {
            key?: unknown;
            agentId?: unknown;
            title?: unknown;
            label?: unknown;
            archived?: unknown;
            unread?: unknown;
            hasActiveRun?: unknown;
            lastActivityAt?: unknown;
            updatedAt?: unknown;
            lastMessagePreview?: unknown;
          };
        };
        const session = data.session;
        if (
          !session ||
          typeof session.agentId !== 'string' ||
          !session.agentId
        ) {
          return;
        }
        const ts = Math.max(
          typeof session.lastActivityAt === 'number'
            ? session.lastActivityAt
            : 0,
          typeof session.updatedAt === 'number' ? session.updatedAt : 0,
        );
        if (ts > 0) {
          onSessionActivityRef.current?.(session.agentId, ts);
        }
        if (
          data.reason !== 'delete' &&
          typeof session.key === 'string' &&
          session.key
        ) {
          onSessionUpdateRef.current?.({
            key: session.key,
            agentId: session.agentId,
            ...(typeof session.title === 'string' ? { title: session.title } : {}),
            ...(typeof session.label === 'string' ? { label: session.label } : {}),
            ...(typeof session.archived === 'boolean'
              ? { archived: session.archived }
              : {}),
            ...(typeof session.unread === 'boolean'
              ? { unread: session.unread }
              : {}),
            ...(typeof session.hasActiveRun === 'boolean'
              ? { hasActiveRun: session.hasActiveRun }
              : {}),
            ...(typeof session.lastActivityAt === 'number'
              ? { lastActivityAt: session.lastActivityAt }
              : {}),
            ...(typeof session.updatedAt === 'number'
              ? { updatedAt: session.updatedAt }
              : {}),
            ...(typeof session.lastMessagePreview === 'string'
              ? { lastMessagePreview: session.lastMessagePreview }
              : {}),
          });
        }
      } catch (err) {
        console.warn('[useChatStream] falha ao ler frame sessions:', err);
      }
    };

    es.addEventListener('chat', handleChat);
    es.addEventListener('activity', handleActivity);
    es.addEventListener('sessions', handleSessions);

    return () => {
      es.removeEventListener('chat', handleChat);
      es.removeEventListener('activity', handleActivity);
      es.removeEventListener('sessions', handleSessions);
      es.close();
    };
  }, [enabled]);
}
