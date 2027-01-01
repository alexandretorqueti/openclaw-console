import { useCallback, useEffect, useRef, useState } from 'react';
import { ConsoleLayout } from './layouts/ConsoleLayout';
import { AgentSelect } from './features/list-agents/AgentSelect';
import { SessionListView } from './features/list-sessions/SessionListView';
import { HistoryView } from './features/chat-history/HistoryView';
import { ComposerView } from './features/send-message/ComposerView';
import { ProvidersView } from './features/list-providers/ProvidersView';
import { AgentsView } from './features/manage-agents/AgentsView';
import { SchedulesView } from './features/schedules/SchedulesView';
import { SettingsView } from './features/settings/SettingsView';
import { ConnectionsView } from './features/manage-connections/ConnectionsView';
import {
  NotificationBell,
  NotificationToast,
} from './features/chat-notifications/NotificationCenter';
import { useChatNotifications } from './features/chat-notifications/useChatNotifications';
import {
  ChatAbortRequestSchema,
  ChatAbortResponseSchema,
  ChatSendRequestSchema,
  ChatSendResponseSchema,
} from './features/send-message/schema';
import {
  loadPersistedQueue,
  queueFinishRun,
  queueMarkRunStarted,
  queueNext,
  queuePending,
  queueResumableSessions,
  queueReturnToIdle,
  savePersistedQueue,
} from './features/send-message/messageQueue';
import {
  useChatStream,
  type LiveActivityEvent,
} from './features/send-message/useChatStream';
import {
  PENDING_STORAGE_KEY,
  extractThinkingFromActivity,
  loadPersistedRuns,
  mergeThinkingChunk,
  normalizeToolActivity,
  parsePersistedRuns,
  persistSessionRun,
  reconcilePendingWithHistory,
  reconcileSessionsFromStorage,
  upsertLiveActivity,
  type LiveActivityLike,
  type PendingUserMessage,
  type PersistedSessionRun,
} from './features/send-message/pendingMessages';
import type { ChatMessage } from './features/chat-history/schema';
import {
  ListSessionsResponseSchema,
  type SessionItem,
} from './features/list-sessions/schema';
import {
  patchCachedSession,
  upsertCachedSession,
} from './features/list-sessions/sessionCache';

// Callback do composition root p/ useChatNotifications: espelha no cache local as sessões marcadas como lidas.
const handleSessionsMarkedRead = (items: Array<{ key: string; agentId: string }>) => {
  for (const item of items) {
    void patchCachedSession(item.agentId, item.key, { unread: false });
  }
};

interface SessionRuntimeState {
  processing: boolean;
  aborting: boolean;
  activeRunId?: string;
  userAbortedAt?: number;
  startedAt?: number;
  liveText: string;
  liveThinking: string;
  liveActivities: LiveActivityEvent[];
  pendingMessages: PendingUserMessage[];
  reloadKey: number;
  error: string | null;
  lastEventAt?: number;
  lastTerminalAt?: number;
  lastTerminalRunId?: string;
  lastHistoryMessageId?: string | null;
}

const EMPTY_SESSION_STATE: SessionRuntimeState = {
  processing: false,
  aborting: false,
  liveText: '',
  liveThinking: '',
  liveActivities: [],
  pendingMessages: [],
  reloadKey: 0,
  error: null,
};

function createEmptySessionState(): SessionRuntimeState {
  return {
    ...EMPTY_SESSION_STATE,
    liveActivities: [],
    pendingMessages: [],
  };
}

function hydrateInitialStates(): Record<string, SessionRuntimeState> {
  const persisted = loadPersistedRuns();
  const initial: Record<string, SessionRuntimeState> = {};
  for (const [sessionKey, run] of Object.entries(persisted)) {
    initial[sessionKey] = {
      ...createEmptySessionState(),
      processing: run.processing,
      startedAt: run.startedAt,
      pendingMessages: run.pendingMessages,
    };
  }
  return initial;
}

function isTerminalActivityStatus(item: LiveActivityLike | null): boolean {
  if (!item) return false;
  const status = (item.status ?? '').toLowerCase();
  const phase = (item.phase ?? '').toLowerCase();
  return (
    status === 'done' ||
    status === 'ok' ||
    status === 'completed' ||
    status === 'success' ||
    status === 'error' ||
    status === 'failed' ||
    phase === 'end' ||
    phase === 'result' ||
    phase === 'done' ||
    phase === 'error'
  );
}

function toPersistedEntry(
  state: SessionRuntimeState,
  now: number = Date.now(),
): PersistedSessionRun | null {
  if (state.pendingMessages.length === 0 && !state.processing) return null;
  return {
    pendingMessages: state.pendingMessages,
    processing: state.processing,
    startedAt: state.startedAt ?? now,
    updatedAt: now,
  };
}

function normalizeTimestampMs(ts?: number): number | undefined {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return undefined;
  return ts < 10_000_000_000 ? ts * 1000 : ts;
}

function extractAgentId(
  sessionKey: string,
  explicitAgentId?: string,
): string | undefined {
  if (explicitAgentId) return explicitAgentId;
  const match = /^agent:([^:]+):/.exec(sessionKey);
  return match?.[1];
}

export function App() {
  const [activeNav, setActiveNav] = useState('sessions');
  const [agentId, setAgentId] = useState('');
  const [autoSelectFirstForAgent, setAutoSelectFirstForAgent] = useState<
    string | null
  >(null);
  const [agentsVersion, setAgentsVersion] = useState(0);
  const [sessionsVersion, setSessionsVersion] = useState(0);
  const [agentLastActivity, setAgentLastActivity] = useState<
    Record<string, number>
  >({});
  const [activeSession, setActiveSession] = useState<SessionItem | null>(null);
  const [sessionStates, setSessionStates] = useState<
    Record<string, SessionRuntimeState>
  >(() => hydrateInitialStates());

  const {
    notifications,
    toast,
    dismissToast,
    markRead,
    notifyChatFinal,
    notifySessionEvent,
  } = useChatNotifications({
    activeNav,
    activeSessionKey: activeSession?.key ?? null,
    onSessoesMarcadasLidas: handleSessionsMarkedRead,
  });

  const touchAgentActivity = useCallback((targetAgentId: string | undefined, ts: number) => {
    if (!targetAgentId || !Number.isFinite(ts) || ts <= 0) return;
    setAgentLastActivity((current) =>
      (current[targetAgentId] ?? 0) < ts
        ? { ...current, [targetAgentId]: ts }
        : current,
    );
  }, []);

  const sessionStatesRef = useRef(sessionStates);
  useEffect(() => {
    sessionStatesRef.current = sessionStates;
  }, [sessionStates]);

  const updateSessionState = useCallback(
    (
      sessionKey: string,
      updater: (prev: SessionRuntimeState) => SessionRuntimeState,
      persist = false,
    ) => {
      setSessionStates((prevMap) => {
        const current = prevMap[sessionKey] ?? createEmptySessionState();
        const next = updater(current);
        if (next === current) return prevMap;
        const nextMap = { ...prevMap, [sessionKey]: next };
        if (persist) {
          persistSessionRun(sessionKey, toPersistedEntry(next));
        }
        return nextMap;
      });
    },
    [],
  );

  // Sincroniza mensagens pendentes e estado processing entre abas do mesmo navegador
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== PENDING_STORAGE_KEY && e.key !== null) return;
      const now = Date.now();
      const previousPersisted =
        e.key === PENDING_STORAGE_KEY ? parsePersistedRuns(e.oldValue, now) : {};
      const currentPersisted =
        e.key === PENDING_STORAGE_KEY ? parsePersistedRuns(e.newValue, now) : {};
      setSessionStates((prevMap) =>
        reconcileSessionsFromStorage(
          prevMap,
          previousPersisted,
          currentPersisted,
          createEmptySessionState,
          now,
        ),
      );
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const verifyRemoteSessionStatus = useCallback(
    async (
      sessionKey: string,
      targetAgentId: string,
      signal?: AbortSignal,
      options?: { reloadIfStillActive?: boolean },
    ) => {
      if (!sessionKey || !targetAgentId) return;
      const requestStartedAt = Date.now();
      try {
        const params = new URLSearchParams({
          agentId: targetAgentId,
          limit: '200',
          offset: '0',
        });
        const res = await fetch(`/api/sessions?${params.toString()}`, { signal });
        if (!res.ok) return;
        const parsed = ListSessionsResponseSchema.safeParse(await res.json());
        if (!parsed.success) return;

        const match = parsed.data.sessions.find((s) => s.key === sessionKey);
        if (!match) return;

        const now = Date.now();
        updateSessionState(
          sessionKey,
          (prev) => {
            if (match.hasActiveRun) {
              if (prev.processing) {
                if (options?.reloadIfStillActive) {
                  return {
                    ...prev,
                    reloadKey: prev.reloadKey + 1,
                  };
                }
                return prev;
              }
              if (
                prev.lastTerminalAt !== undefined &&
                (prev.lastTerminalAt >= requestStartedAt ||
                  now - prev.lastTerminalAt < 5000)
              ) {
                return prev;
              }
              return {
                ...prev,
                processing: true,
                startedAt:
                  prev.startedAt ??
                  normalizeTimestampMs(match.lastActivityAt ?? match.updatedAt) ??
                  now,
              };
            }

            // Só limpa processing com base em hasActiveRun=false se não houve envio ou evento recente
            const recentEvent =
              prev.lastEventAt !== undefined && now - prev.lastEventAt < 3500;
            const recentSend = prev.pendingMessages.some(
              (m) => now - m.sentAt < 5000,
            );
            if (!prev.processing || recentEvent || recentSend) {
              return prev;
            }

            return {
              ...prev,
              processing: false,
              aborting: false,
              activeRunId: undefined,
              lastTerminalAt: now,
              startedAt: undefined,
              liveText: '',
              liveThinking: '',
              liveActivities: [],
              reloadKey: prev.reloadKey + 1,
            };
          },
          !match.hasActiveRun,
        );
      } catch {
        // Ignora abort ou falha temporária de rede na verificação auxiliar
      }
    },
    [updateSessionState],
  );

  // ---------------------------------------------------------------------------
  // Auto-flush da fila ao término do run (task-p19-1414 subtarefa 3): orquestra o
  // envio sequencial das mensagens enfileiradas (contrato persistido
  // `painel:chat-queue:v1`) pelo caminho de dispatch existente — updates otimistas
  // de onStartSend + POST /api/chat/send + semantics de onSent/onSendError. Itens
  // só ganham entrada em pendingMessages/HistoricoView no instante exato em que saem
  // para envio real; enquanto aguardam vivem apenas na fila. Sequencial por construção:
  // a máquina IDLE→SENDING→WAITING_RUN bloqueia novo disparo até o terminal atual.
  // Falha de envio → item volta à frente da fila, erro visível na sessão e flush parado.
  const activeSessionRef = useRef(activeSession);
  useEffect(() => {
    activeSessionRef.current = activeSession;
  }, [activeSession]);

  // Pausa por sessão do auto-flush (postdeploy-c5578f22): marcada quando o flush é
  // interrompido por falha de envio ou run terminando em erro; enquanto pausada,
  // NENHUM disparo automático toca a fila e o erro permanece visível (auto-drain nunca
  // limpa `error`). Só interação explícita do usuário com a fila/envio manual despausa.
  const pausedQueueSessionsRef = useRef(new Set<string>());

  function pauseQueueFlush(sessionKey: string) {
    pausedQueueSessionsRef.current.add(sessionKey);
  }

  function unpauseQueueFlush(sessionKey: string) {
    pausedQueueSessionsRef.current.delete(sessionKey);
  }

  /** Dispara UMA mensagem da fila pelo caminho de dispatch existente. */
  const drainNextQueuedMessage = useCallback(
    async (sessionKey: string) => {
      const map = loadPersistedQueue();
      const queueState = map[sessionKey];
      // Interrompe se não há fila ou um fluxo anterior ainda está em voo.
      if (!queueState || queueState.flush !== 'IDLE') return false;
      if (queuePending(map, sessionKey).length === 0) return false;

      const advanced = queueNext(map, sessionKey);
      if (!advanced.item) return false;
      savePersistedQueue(advanced.map);

      const item = advanced.item;
      const now = Date.now();
      touchAgentActivity(extractAgentId(sessionKey), now);
      updateSessionState(
        sessionKey,
        (prev) => ({
          ...prev,
          error: null,
          liveText: '',
          liveThinking: '',
          liveActivities: [],
          processing: true,
          lastTerminalRunId: undefined,
          startedAt: now,
          pendingMessages: [
            ...prev.pendingMessages,
            {
              id: item.id,
              text: item.text,
              sentAt: now,
              lastHistoryMessageId: prev.lastHistoryMessageId,
            },
          ],
        }),
        true,
      );

      try {
        const body = ChatSendRequestSchema.parse({
          sessionKey,
          ...(activeSessionRef.current?.agentId
            ? { agentId: activeSessionRef.current.agentId }
            : {}),
          message: item.text,
          // Reusa o id do slot da fila como chave de idempotência deduplicável.
          idempotencyKey: item.id,
          ...(item.attachments && item.attachments.length > 0
            ? { attachments: item.attachments }
            : {}),
        });
        const res = await fetch('/api/chat/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          throw new Error(
            `HTTP ${res.status}${detail ? `: ${detail.slice(0, 140)}` : ''}`,
          );
        }
        const data = ChatSendResponseSchema.parse(await res.json());
        // Aceito pelo Gateway → run em andamento; só sai definitivamente no terminal.
        savePersistedQueue(queueMarkRunStarted(loadPersistedQueue(), sessionKey));
        updateSessionState(
          sessionKey,
          (prev) => ({
            ...prev,
            activeRunId: data.runId,
            pendingMessages: prev.pendingMessages.map((m) =>
              m.id === item.id ? { ...m, runId: data.runId } : m,
            ),
          }),
          true,
        );
        return true;
      } catch (err) {
        // Falha antes do run: pausa o auto-flush, devolve o item à frente da fila e mantém
        // o erro visível — sem isso o watcher re-dispararia POST /api/chat/send em loop.
        pauseQueueFlush(sessionKey);
        savePersistedQueue(queueReturnToIdle(loadPersistedQueue(), sessionKey));
        const msg = err instanceof Error ? err.message : String(err);
        updateSessionState(
          sessionKey,
          (prev) => {
            const remaining = prev.pendingMessages.filter((m) => m.id !== item.id);
            return {
              ...prev,
              processing: remaining.length > 0 ? prev.processing : false,
              startedAt: remaining.length > 0 ? prev.startedAt : undefined,
              pendingMessages: remaining,
              error: `Falha ao enviar mensagem da fila: ${msg}`,
            };
          },
          true,
        );
        return false;
      }
    },
    [touchAgentActivity, updateSessionState],
  );

  /** Só retoma o flush se a sessão não está pausada e está de fato ociosa. */
  const maybeResumeQueuedFlush = useCallback(
    (sessionKey: string | null | undefined) => {
      if (!sessionKey) return;
      // Sessão com auto-flush pausado (falha de envio/run em erro): interação manual é exigida.
      if (pausedQueueSessionsRef.current.has(sessionKey)) return;
      const runtime = sessionStatesRef.current[sessionKey];
      if (runtime?.processing || runtime?.aborting) return;
      void drainNextQueuedMessage(sessionKey);
    },
    [drainNextQueuedMessage],
  );

  // Retomada pós-mount/carregamento de sessão (inclui reload da página): fila
  // persistida + sessão ociosa → dispara sozinha. A janela curta dá chance ao
  // verifyRemoteSessionStatus/hidratação marcarem processing antes do primeiro disparo.
  useEffect(() => {
    if (!activeSession?.key) return undefined;
    const targetKey = activeSession.key;
    const timer = window.setTimeout(() => maybeResumeQueuedFlush(targetKey), 900);
    return () => window.clearTimeout(timer);
  }, [activeSession?.key, maybeResumeQueuedFlush]);

  // Observa transição processing true→false por sessão (após sessionStatesRef sincronizar)
  // para disparar o auto-flush da fila persistida quando o run termina.
  // Gate de retomada: SEMPRE com previousStates → a função exige transição estrita
  // (prev.processing === true) e o ramo "já estava ocioso" NÃO existe mais; qualquer
  // mudança incidental em runtime states (reloadKey, SSE de outras sessões) não dispara
  // POST automático. A retomada pós-mount/reload fica exclusivamente no efeito de 900ms
  // acima — via maybeResumeQueuedFlush/drainNextQueuedMessage, que checam a ref de pausa
  // e processamento ANTES do primeiro disparo — preservando a janela que dá chance ao
  // verifyRemoteSessionStatus/hidratação marcarem processing antes do primeiro envio.
  const prevStatesRef = useRef<Record<string, SessionRuntimeState>>(sessionStates);
  useEffect(() => {
    const prevMap = prevStatesRef.current;
    prevStatesRef.current = sessionStates;

    const persistedQueue = loadPersistedQueue();
    const resumable = queueResumableSessions({
      runtimeStates: sessionStates,
      previousStates: prevMap,
      queueMap: persistedQueue,
    });
    for (const sessionKey of resumable) {
      // Guarda anti-loop: sessões pausadas (falha de envio/run em erro) nunca são
      // re-disparadas automaticamente — o usuário precisa interagir novamente.
      if (pausedQueueSessionsRef.current.has(sessionKey)) continue;
      void drainNextQueuedMessage(sessionKey);
    }
  }, [sessionStates, drainNextQueuedMessage]);

  // Stream SSE global: acompanha todas as sessões sem perder eventos ao trocar de chat
  useChatStream({
    enabled: true,
    onSessionActivity: (activityAgentId, activityAt) => {
      touchAgentActivity(activityAgentId, activityAt);
    },
    onSessionUpdate: (session) => {
      notifySessionEvent(session);
    },
    onDelta: (sessionKey, delta, replace, ev) => {
      const now = Date.now();
      touchAgentActivity(extractAgentId(sessionKey, ev.agentId), now);
      const thinkingChunk =
        typeof ev.deltaThinking === 'string' && ev.deltaThinking
          ? { chunk: ev.deltaThinking, isDelta: true }
          : typeof ev.thinking === 'string' && ev.thinking
            ? { chunk: ev.thinking, isDelta: false }
            : typeof ev.message?.thinking === 'string' && ev.message.thinking
              ? { chunk: ev.message.thinking, isDelta: false }
              : null;

      updateSessionState(
        sessionKey,
        (prev) => {
          if (
            ev.runId &&
            prev.lastTerminalRunId &&
            ev.runId === prev.lastTerminalRunId
          ) {
            return prev;
          }
          if (ev.state === 'delta' && !delta && !thinkingChunk && !prev.processing) {
            return prev;
          }
          return {
            ...prev,
            processing: true,
            aborting: false,
            activeRunId: ev.runId ?? prev.activeRunId,
            lastTerminalRunId:
              ev.runId && ev.runId !== prev.lastTerminalRunId
                ? undefined
                : prev.lastTerminalRunId,
            startedAt: prev.startedAt ?? now,
            lastEventAt: now,
            liveText: replace ? delta : prev.liveText + delta,
            liveThinking: thinkingChunk
              ? mergeThinkingChunk(
                  prev.liveThinking,
                  thinkingChunk.chunk,
                  thinkingChunk.isDelta,
                )
              : prev.liveThinking,
          };
        },
        false,
      );
    },
    onActivity: (sessionKey, ev) => {
      const now = Date.now();
      const nestedPhase =
        typeof ev.data?.phase === 'string' ? ev.data.phase : undefined;
      const phase = (ev.phase ?? nestedPhase ?? '').toLowerCase();
      if (ev.stream === 'lifecycle' && (phase === 'end' || phase === 'error')) {
        // Terminal já é tratado pelo watcher de transição processing true→false.
        return;
      }

      const { chunk, isDelta, replace } = extractThinkingFromActivity(ev);
      const activityItem = normalizeToolActivity(ev);
      if (!chunk && !activityItem) return;

      updateSessionState(
        sessionKey,
        (prev) => {
          if (
            ev.runId &&
            prev.lastTerminalRunId &&
            ev.runId === prev.lastTerminalRunId
          ) {
            return prev;
          }
          if (
            !prev.processing &&
            !chunk &&
            isTerminalActivityStatus(activityItem)
          ) {
            return prev;
          }
          return {
            ...prev,
            processing: true,
            aborting: false,
            activeRunId: ev.runId ?? prev.activeRunId,
            lastTerminalRunId:
              ev.runId && ev.runId !== prev.lastTerminalRunId
                ? undefined
                : prev.lastTerminalRunId,
            startedAt: prev.startedAt ?? now,
            lastEventAt: now,
            liveThinking: chunk
              ? replace
                ? chunk
                : mergeThinkingChunk(prev.liveThinking, chunk, isDelta)
              : prev.liveThinking,
            liveActivities: activityItem
              ? upsertLiveActivity(
                  prev.liveActivities,
                  activityItem as LiveActivityEvent,
                )
              : prev.liveActivities,
          };
        },
        false,
      );
    },
    onTerminal: (sessionKey, ev) => {
      const now = Date.now();
      const ownerAgentId = extractAgentId(sessionKey, ev.agentId);
      touchAgentActivity(ownerAgentId, now);
      const isError = ev.state === 'error' || ev.state === 'aborted';

      if (ev.state === 'final' && ownerAgentId) {
        const fallbackText =
          !ev.message || ev.message.role === 'assistant'
            ? sessionStatesRef.current[sessionKey]?.liveText
            : undefined;
        notifyChatFinal({
          sessionKey,
          agentId: ownerAgentId,
          role: ev.message?.role,
          content: ev.message?.content || fallbackText,
        });
      }

      updateSessionState(
        sessionKey,
        (prev) => {
          const wasUserAbort =
            ev.state === 'aborted' &&
            prev.userAbortedAt !== undefined &&
            now - prev.userAbortedAt < 10_000;

          return {
            ...prev,
            processing: false,
            aborting: false,
            activeRunId: undefined,
            lastTerminalAt: now,
            lastTerminalRunId: ev.runId ?? prev.activeRunId,
            startedAt: undefined,
            lastEventAt: now,
            liveText: '',
            liveThinking: '',
            liveActivities: [],
            reloadKey: prev.reloadKey + 1,
            error:
              isError && !wasUserAbort
                ? (ev.errorMessage ?? `Execução encerrada (${ev.state}).`)
                : null,
          };
        },
        true,
      );

      // Aguarda um instante para o Gateway persistir o turno antes de reconciliar o histórico
      window.setTimeout(() => {
        updateSessionState(sessionKey, (prev) => ({
          ...prev,
          reloadKey: prev.reloadKey + 1,
        }));
      }, 900);

      window.setTimeout(() => {
        updateSessionState(sessionKey, (prev) => {
          if (prev.pendingMessages.length === 0) return prev;
          return {
            ...prev,
            reloadKey: prev.reloadKey + 1,
          };
        });
      }, 2200);

      // Auto-flush pós-run terminal (subtarefa 3): consolida o slot em voo conforme o desfecho.
      // - 'final': encerra o run e mantém a cadeia automática — o watcher de transição
      //   processing true→false drena o próximo item sem interação (requisito postdeploy-1414).
      // - 'error': pausa o auto-flush desta sessão + devolve o item em voo à frente da fila;
      //   com o fix de returnToIdle valendo para WAITING_RUN, nenhum disparo automático retoma:
      //   só interação manual do usuário despausa (onStartSend → unpauseQueueFlush). Erro fica visível.
      // - 'aborted': DECISÃO EXPLÍCITA — cai no ramo else e segue queueFinishRun, que descarta o
      //   slot em voo SEM pausar nem devolver (mesmo comportamento anterior ao watcher reativo);
      //   não mudar sem aprovação explícita. O watcher pode então retomar a cadeia para os itens restantes.
      const persistedAfterRun = loadPersistedQueue();
      if (persistedAfterRun[sessionKey]) {
        if (ev.state === 'error') {
          // Run terminou em erro: pausa o auto-flush, devolve o item em voo à frente da
          // fila e mantém o erro visível sem disparo automático adicional.
          pauseQueueFlush(sessionKey);
          savePersistedQueue(queueReturnToIdle(loadPersistedQueue(), sessionKey));
        } else {
          savePersistedQueue(queueFinishRun(loadPersistedQueue(), sessionKey));
        }
      }
    },
  });

  // Verifica status remoto ao abrir/trocar de sessão
  useEffect(() => {
    if (!activeSession) return;
    const controller = new AbortController();
    const { key, agentId: targetAgentId } = activeSession;
    const timer = window.setTimeout(() => {
      void verifyRemoteSessionStatus(key, targetAgentId, controller.signal);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeSession, verifyRemoteSessionStatus]);

  const activeState = activeSession
    ? (sessionStates[activeSession.key] ?? EMPTY_SESSION_STATE)
    : EMPTY_SESSION_STATE;

  // Polling leve de reconciliação apenas enquanto a sessão aberta está processando sem SSE recente
  useEffect(() => {
    if (!activeSession || !activeState.processing) return;
    const targetKey = activeSession.key;
    const targetAgent = activeSession.agentId;

    const timer = window.setInterval(() => {
      const current = sessionStatesRef.current[targetKey];
      if (!current?.processing) return;
      const idleMs = Date.now() - (current.lastEventAt ?? 0);
      if (idleMs < 3500) return;

      void verifyRemoteSessionStatus(targetKey, targetAgent, undefined, {
        reloadIfStillActive: true,
      });
    }, 4000);

    return () => window.clearInterval(timer);
  }, [activeSession, activeState.processing, verifyRemoteSessionStatus]);

  const handleSelectSession = useCallback(
    (session: SessionItem) => {
      setActiveSession(session);

      updateSessionState(
        session.key,
        (prev) => {
          const sessionSnapshotTs =
            normalizeTimestampMs(session.lastActivityAt ?? session.updatedAt) ?? 0;
          const terminalIsNewer =
            prev.lastTerminalAt !== undefined &&
            prev.lastTerminalAt >= sessionSnapshotTs;
          const shouldMarkProcessing =
            prev.processing || (session.hasActiveRun && !terminalIsNewer);
          return {
            ...prev,
            error: null,
            processing: shouldMarkProcessing,
            startedAt: shouldMarkProcessing
              ? (prev.startedAt ??
                normalizeTimestampMs(
                  session.lastActivityAt ?? session.updatedAt,
                ) ??
                Date.now())
              : undefined,
          };
        },
        false,
      );
    },
    [updateSessionState],
  );

  const handleHistoryLoaded = useCallback(
    (sessionKey: string, rawMessages: ChatMessage[]) => {
      const lastId = rawMessages.length > 0 ? rawMessages[rawMessages.length - 1].id : null;

      updateSessionState(
        sessionKey,
        (prev) => {
          const reconciled = reconcilePendingWithHistory(
            prev.pendingMessages,
            rawMessages,
          );

          const pendingChanged =
            reconciled.unansweredPending.length !== prev.pendingMessages.length;
          const shouldStopProcessing =
            reconciled.allAnswered &&
            prev.processing &&
            (prev.lastEventAt === undefined || Date.now() - prev.lastEventAt > 2000);

          if (
            !pendingChanged &&
            !shouldStopProcessing &&
            prev.lastHistoryMessageId === lastId
          ) {
            return prev;
          }

          return {
            ...prev,
            lastHistoryMessageId: lastId,
            pendingMessages: reconciled.unansweredPending,
            ...(shouldStopProcessing
              ? {
                  processing: false,
                  startedAt: undefined,
                  liveText: '',
                  liveThinking: '',
                  liveActivities: [],
                }
              : {}),
          };
        },
        true,
      );
    },
    [updateSessionState],
  );

  const handleAbortSession = useCallback(
    async (targetSessionKey: string, targetAgentId: string) => {
      const current = sessionStatesRef.current[targetSessionKey];
      if (!targetSessionKey || current?.aborting) return;

      const runId =
        current?.activeRunId ??
        current?.pendingMessages.findLast((m) => Boolean(m.runId))?.runId;

      const payload = ChatAbortRequestSchema.parse({
        sessionKey: targetSessionKey,
        ...(targetAgentId ? { agentId: targetAgentId } : {}),
        ...(runId ? { runId } : {}),
      });

      updateSessionState(targetSessionKey, (prev) => ({
        ...prev,
        aborting: true,
        error: null,
      }));

      try {
        const res = await fetch('/api/chat/abort', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          throw new Error(
            `HTTP ${res.status}${detail ? `: ${detail.slice(0, 140)}` : ''}`,
          );
        }

        const rawText = await res.text().catch(() => '');
        if (rawText.trim()) {
          try {
            ChatAbortResponseSchema.safeParse(JSON.parse(rawText));
          } catch {
            // Resposta não-JSON válida é aceita quando status HTTP é 2xx
          }
        }

        const now = Date.now();
        updateSessionState(
          targetSessionKey,
          (prev) => ({
            ...prev,
            processing: false,
            aborting: false,
            activeRunId: undefined,
            lastTerminalAt: now,
            lastTerminalRunId: runId ?? prev.activeRunId,
            userAbortedAt: now,
            startedAt: undefined,
            lastEventAt: now,
            liveText: '',
            liveThinking: '',
            liveActivities: [],
            reloadKey: prev.reloadKey + 1,
            error: null,
          }),
          true,
        );

        window.setTimeout(() => {
          updateSessionState(targetSessionKey, (prev) => ({
            ...prev,
            reloadKey: prev.reloadKey + 1,
          }));
        }, 900);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        updateSessionState(targetSessionKey, (prev) => ({
          ...prev,
          aborting: false,
          error: `Falha ao parar sessão: ${msg}`,
        }));
      }
    },
    [updateSessionState],
  );

  const handleCreateNewChat = useCallback(async () => {
    if (!agentId) return;
    const stamp = new Date().toLocaleTimeString('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const label = `Chat ${stamp}`;
    try {
      const res = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId, label }),
      });
      if (!res.ok) return;
      const json = (await res.json()) as { key?: string };
      if (typeof json.key === 'string' && json.key) {
        // Write-through: espelha a sessão nova no cache local ANTES do remount por
        // sessionsVersion — sem await, o loadAgentCache do novo mount leria o snapshot
        // anterior (race leitura+grava no IndexedDB) e, com cache fresco, mostraria a
        // lista sem o chat novo. Falha de cache não impede o remount.
        try {
          await upsertCachedSession(agentId, {
            key: json.key,
            agentId,
            title: label,
            label,
            state: 'idle',
            archived: false,
            pinned: false,
            unread: false,
            hasActiveRun: false,
            contextPercent: 0,
            updatedAt: Date.now(),
            createdAt: Date.now(),
          });
        } catch {
          // upsertCachedSession já trata os próprios erros; este catch é rede de segurança
          // para nunca deixar de incrementar sessionsVersion (fetch remoto no remount converge).
        }
        setSessionsVersion((v) => v + 1);
        setActiveSession({
          key: json.key,
          agentId,
          title: label,
          label,
          state: 'idle',
          archived: false,
          pinned: false,
          unread: false,
          hasActiveRun: false,
          contextPercent: 0,
        });
      }
    } catch {
      // Ignora erro silencioso se criação falhar
    }
  }, [agentId]);

  const handleOpenSessionFromProviders = useCallback(
    async (sessionKey: string, explicitAgentId?: string) => {
      const targetAgent =
        extractAgentId(sessionKey, explicitAgentId) ?? agentId ?? 'main';

      setActiveNav('sessions');
      setAutoSelectFirstForAgent(null);
      setAgentId(targetAgent);
      setActiveSession((prev) =>
        prev?.key === sessionKey
          ? prev
          : {
              key: sessionKey,
              agentId: targetAgent,
              title: sessionKey,
              state: 'active',
              archived: false,
              pinned: false,
              unread: false,
              hasActiveRun: true,
              contextPercent: 0,
            },
      );

      try {
        const params = new URLSearchParams({
          agentId: targetAgent,
          limit: '200',
          offset: '0',
        });
        const res = await fetch(`/api/sessions?${params.toString()}`);
        if (!res.ok) return;
        const parsed = ListSessionsResponseSchema.safeParse(await res.json());
        if (!parsed.success) return;
        const found = parsed.data.sessions.find((s) => s.key === sessionKey);
        if (found) {
          setActiveSession(found);
        }
      } catch {
        // Mantém a sessão mínima já aberta se a busca de metadados falhar
      }
    },
    [agentId],
  );

  const handleAgentSelectChange = useCallback(
    (nextAgentId: string) => {
      if (!nextAgentId || nextAgentId === agentId) return;
      setAgentId(nextAgentId);
      setActiveSession(null);
      setAutoSelectFirstForAgent(nextAgentId);
    },
    [agentId],
  );

  const handleFirstSessionReady = useCallback(
    (loadedAgentId: string, first: SessionItem | null) => {
      if (autoSelectFirstForAgent !== loadedAgentId) return;
      setAutoSelectFirstForAgent(null);
      if (first) {
        handleSelectSession(first);
      }
    },
    [autoSelectFirstForAgent, handleSelectSession],
  );

  const handleSessionRenamed = useCallback(
    (sessionKey: string, label: string) => {
      setActiveSession((prev) =>
        prev && prev.key === sessionKey
          ? { ...prev, label, title: label }
          : prev,
      );
    },
    [],
  );

  const handleSessionDeleted = useCallback(
    (sessionKey: string, nextSession: SessionItem | null) => {
      if (activeSession?.key !== sessionKey) return;
      if (nextSession) {
        handleSelectSession(nextSession);
      } else {
        setActiveSession(null);
      }
    },
    [activeSession, handleSelectSession],
  );

  function handleModelChanged(modelRef: string) {
    if (!activeSession) return;
    const slash = modelRef.indexOf('/');
    const modelProvider = slash > 0 ? modelRef.slice(0, slash) : undefined;
    const model = slash > 0 ? modelRef.slice(slash + 1) : modelRef;
    setActiveSession((prev) =>
      prev ? { ...prev, model, ...(modelProvider ? { modelProvider } : {}) } : prev,
    );
    // Write-through no cache: sem isso, trocar de agente/voltar/recarregar dentro
    // do TTL de 60s restaura a sessão com model/modelProvider antigos.
    void patchCachedSession(activeSession.agentId, activeSession.key, {
      model,
      ...(modelProvider !== undefined ? { modelProvider } : {}),
    });
  }

  const currentModelRef = activeSession?.model
    ? activeSession.model.includes('/')
      ? activeSession.model
      : activeSession.modelProvider
        ? `${activeSession.modelProvider}/${activeSession.model}`
        : activeSession.model
    : undefined;

  const composerProcessingLabel = activeState.liveText.trim()
    ? 'Respondendo…'
    : activeState.liveThinking.trim()
      ? 'Raciocinando…'
      : 'Pensando…';

  const pageTitle =
    activeNav === 'providers'
      ? 'Providers'
      : activeNav === 'connections'
        ? 'Conexões'
        : activeNav === 'agents'
          ? 'Manutenção de Agentes'
          : activeNav === 'schedules'
            ? 'Agendamentos'
            : activeNav === 'settings'
              ? 'Configurações'
              : activeNav === 'sessions'
                ? (activeSession ? activeSession.title : 'Sessões OpenClaw')
                : activeNav;

  return (
    <ConsoleLayout
      activeNav={activeNav}
      onSelectNav={setActiveNav}
      title={pageTitle}
      headerRight={
        <NotificationBell
          notifications={notifications}
          onSelectNotification={(item) => {
            void markRead([
              { key: item.session.key, agentId: item.session.agentId },
            ]);
            void handleOpenSessionFromProviders(
              item.session.key,
              item.session.agentId,
            );
          }}
          onMarkAllRead={() => {
            void markRead(
              notifications.map((n) => ({
                key: n.session.key,
                agentId: n.session.agentId,
              })),
            );
          }}
        />
      }
    >
      {activeNav === 'sessions' ? (
        <div
          style={{
            display: 'flex',
            gap: '16px',
            height: '100%',
            minWidth: 0,
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
              width: '260px',
              flexShrink: 0,
              minHeight: 0,
              overflowY: 'auto',
            }}
          >
            <AgentSelect
              key={agentsVersion}
              value={agentId}
              onChange={handleAgentSelectChange}
              recentActivity={agentLastActivity}
            />
            {agentId && (
              <SessionListView
                key={`${agentId}:${sessionsVersion}`}
                agentId={agentId}
                selectedId={activeSession?.key}
                onSelectSession={handleSelectSession}
                onFirstSessionReady={handleFirstSessionReady}
                onSessionRenamed={handleSessionRenamed}
                onSessionDeleted={handleSessionDeleted}
                onNewChat={() => void handleCreateNewChat()}
              />
            )}
          </div>

          {activeSession ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                height: '100%',
                minWidth: 0,
                gap: '8px',
              }}
            >
              <HistoryView
                key={activeSession.key}
                sessionKey={activeSession.key}
                agentId={activeSession.agentId}
                title={activeSession.label ?? activeSession.title}
                liveText={activeState.liveText}
                liveThinking={activeState.liveThinking}
                liveActivities={activeState.liveActivities}
                pendingMessages={activeState.pendingMessages}
                processing={activeState.processing}
                processingStartedAt={activeState.startedAt}
                aborting={activeState.aborting}
                onAbort={() => {
                  void handleAbortSession(activeSession.key, activeSession.agentId);
                }}
                reloadKey={activeState.reloadKey}
                onHistoryLoaded={handleHistoryLoaded}
              />
              {activeState.error && (
                <div
                  style={{
                    fontSize: '12px',
                    color: '#f87171',
                    padding: '6px 10px',
                    background: '#2a1215',
                    borderRadius: '6px',
                  }}
                >
                  {activeState.error}
                </div>
              )}
              <ComposerView
                sessionKey={activeSession.key}
                agentId={activeSession.agentId}
                modelRef={currentModelRef}
                processing={activeState.processing}
                processingLabel={composerProcessingLabel}
                aborting={activeState.aborting}
                onAbort={() => {
                  void handleAbortSession(activeSession.key, activeSession.agentId);
                }}
                onModelChange={handleModelChanged}
                onStartSend={(text, clientMessageId, targetSessionKey) => {
                  // Envio manual do usuário despausa o auto-flush da sessão: se havia
                  // falha pendente na fila, a retomada automática volta a valer.
                  unpauseQueueFlush(targetSessionKey);
                  const now = Date.now();
                  touchAgentActivity(activeSession.agentId, now);
                  updateSessionState(
                    targetSessionKey,
                    (prev) => ({
                      ...prev,
                      error: null,
                      liveText: '',
                      liveThinking: '',
                      liveActivities: [],
                      processing: true,
                      lastTerminalRunId: undefined,
                      startedAt: now,
                      pendingMessages: [
                        ...prev.pendingMessages,
                        {
                          id: clientMessageId,
                          text,
                          sentAt: now,
                          lastHistoryMessageId: prev.lastHistoryMessageId,
                        },
                      ],
                    }),
                    true,
                  );
                }}
                onSent={(runId, clientMessageId, targetSessionKey) => {
                  updateSessionState(
                    targetSessionKey,
                    (prev) => ({
                      ...prev,
                      activeRunId: runId,
                      pendingMessages: prev.pendingMessages.map((m) =>
                        m.id === clientMessageId ? { ...m, runId } : m,
                      ),
                    }),
                    true,
                  );
                }}
                onSendError={(msg, clientMessageId, targetSessionKey) => {
                  updateSessionState(
                    targetSessionKey,
                    (prev) => {
                      const remaining = clientMessageId
                        ? prev.pendingMessages.filter((m) => m.id !== clientMessageId)
                        : prev.pendingMessages;
                      return {
                        ...prev,
                        processing: remaining.length > 0 ? prev.processing : false,
                        startedAt: remaining.length > 0 ? prev.startedAt : undefined,
                        pendingMessages: remaining,
                        error: msg,
                      };
                    },
                    true,
                  );
                }}
              />
            </div>
          ) : (
            <div style={{ flex: 1, color: '#a1a1aa', fontSize: '14px' }}>
              Selecione uma sessão à esquerda.
            </div>
          )}
        </div>
      ) : activeNav === 'providers' ? (
        <ProvidersView
          onOpenSession={(sessionKey, targetAgentId) => {
            void handleOpenSessionFromProviders(sessionKey, targetAgentId);
          }}
          onAbortSession={(sessionKey, targetAgentId) =>
            handleAbortSession(
              sessionKey,
              extractAgentId(sessionKey, targetAgentId) ?? agentId,
            )
          }
        />
      ) : activeNav === 'connections' ? (
        <ConnectionsView />
      ) : activeNav === 'agents' ? (
        <AgentsView
          onAgentsChanged={() => setAgentsVersion((v) => v + 1)}
        />
      ) : activeNav === 'schedules' ? (
        <SchedulesView />
      ) : activeNav === 'settings' ? (
        <SettingsView />
      ) : (
        <div style={{ color: '#a1a1aa', fontSize: '14px' }}>
          Em breve: fatia <strong>{activeNav}</strong>.
        </div>
      )}

      <NotificationToast
        item={toast}
        onOpen={(item) => {
          dismissToast();
          void markRead([
            { key: item.session.key, agentId: item.session.agentId },
          ]);
          void handleOpenSessionFromProviders(
            item.session.key,
            item.session.agentId,
          );
        }}
        onDismiss={dismissToast}
      />
    </ConsoleLayout>
  );
}

export default App;
