export interface PendingUserMessage {
  id: string;
  text: string;
  sentAt: number;
  runId?: string;
  lastHistoryMessageId?: string | null;
}

export interface PersistedSessionRun {
  pendingMessages: PendingUserMessage[];
  processing: boolean;
  startedAt: number;
  updatedAt: number;
}

export interface HistoryMessageLike {
  id: string;
  role: string;
  content: string;
  createdAt?: number;
  runId?: string;
}

export interface ReconcileResult {
  /** Pending messages that are NOT yet persisted in history (should be rendered optimistically). */
  unpersistedPending: PendingUserMessage[];
  /** Pending messages that have NOT yet received an assistant reply in history. */
  unansweredPending: PendingUserMessage[];
  /** True when there were pending messages and every one of them now has an assistant reply. */
  allAnswered: boolean;
}

export const PENDING_STORAGE_KEY = 'painel:chat-pending:v1';
const PENDING_TTL_MS = 30 * 60 * 1000;

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function toTimestampMs(ts?: number): number | undefined {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return undefined;
  return ts < 10_000_000_000 ? ts * 1000 : ts;
}

export function parsePersistedRuns(
  raw: string | null | undefined,
  now: number = Date.now(),
): Record<string, PersistedSessionRun> {
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};

    const result: Record<string, PersistedSessionRun> = {};
    for (const [sessionKey, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Partial<PersistedSessionRun>;
      const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
      if (now - updatedAt > PENDING_TTL_MS) continue;

      const pendingMessages = Array.isArray(entry.pendingMessages)
        ? entry.pendingMessages.filter(
            (m): m is PendingUserMessage =>
              Boolean(m) &&
              typeof m.id === 'string' &&
              typeof m.text === 'string' &&
              m.text.trim().length > 0 &&
              typeof m.sentAt === 'number' &&
              now - m.sentAt <= PENDING_TTL_MS,
          )
        : [];
      const processing = Boolean(entry.processing);

      if (pendingMessages.length === 0 && !processing) continue;

      result[sessionKey] = {
        pendingMessages,
        processing,
        startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : updatedAt,
        updatedAt,
      };
    }

    return result;
  } catch {
    return {};
  }
}

export function loadPersistedRuns(
  storage?: Pick<Storage, 'getItem'>,
  now: number = Date.now(),
): Record<string, PersistedSessionRun> {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
  if (!store) return {};

  try {
    return parsePersistedRuns(store.getItem(PENDING_STORAGE_KEY), now);
  } catch {
    return {};
  }
}

export function savePersistedRuns(
  runs: Record<string, PersistedSessionRun>,
  storage?: Pick<Storage, 'setItem' | 'removeItem'>,
): void {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
  if (!store) return;

  const compact: Record<string, PersistedSessionRun> = {};
  for (const [sessionKey, entry] of Object.entries(runs)) {
    if (entry.pendingMessages.length === 0 && !entry.processing) continue;
    compact[sessionKey] = entry;
  }

  try {
    if (Object.keys(compact).length === 0) {
      store.removeItem(PENDING_STORAGE_KEY);
    } else {
      store.setItem(PENDING_STORAGE_KEY, JSON.stringify(compact));
    }
  } catch {
    // Ignora falhas de cota ou modo privado
  }
}

function arePendingMessagesEqual(
  a: PendingUserMessage[],
  b: PendingUserMessage[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].text !== b[i].text ||
      a[i].sentAt !== b[i].sentAt ||
      a[i].runId !== b[i].runId ||
      a[i].lastHistoryMessageId !== b[i].lastHistoryMessageId
    ) {
      return false;
    }
  }
  return true;
}

export function persistSessionRun(
  sessionKey: string,
  entry: PersistedSessionRun | null,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  now: number = Date.now(),
): boolean {
  const current = loadPersistedRuns(storage, now);
  const normalized =
    entry && (entry.pendingMessages.length > 0 || entry.processing)
      ? entry
      : null;

  if (normalized === null) {
    if (!(sessionKey in current)) return false;
    delete current[sessionKey];
    savePersistedRuns(current, storage);
    return true;
  }

  const existing = current[sessionKey];
  if (
    existing &&
    existing.processing === normalized.processing &&
    existing.startedAt === normalized.startedAt &&
    arePendingMessagesEqual(existing.pendingMessages, normalized.pendingMessages)
  ) {
    return false;
  }

  current[sessionKey] = normalized;
  savePersistedRuns(current, storage);
  return true;
}

export interface SyncableSessionState {
  processing: boolean;
  aborting: boolean;
  activeRunId?: string;
  startedAt?: number;
  lastEventAt?: number;
  lastTerminalAt?: number;
  liveText: string;
  liveThinking: string;
  liveActivities: unknown[];
  pendingMessages: PendingUserMessage[];
}

export function reconcileSessionsFromStorage<T extends SyncableSessionState>(
  prevMap: Record<string, T>,
  previousPersisted: Record<string, PersistedSessionRun>,
  currentPersisted: Record<string, PersistedSessionRun>,
  createEmpty: () => T,
  now: number = Date.now(),
): Record<string, T> {
  const touchedKeys = new Set([
    ...Object.keys(previousPersisted),
    ...Object.keys(currentPersisted),
  ]);
  if (touchedKeys.size === 0) return prevMap;

  let changed = false;
  const nextMap: Record<string, T> = { ...prevMap };

  for (const key of touchedKeys) {
    const run = currentPersisted[key];
    if (run) {
      const base = prevMap[key] ?? createEmpty();
      if (base.lastTerminalAt !== undefined && run.updatedAt <= base.lastTerminalAt) {
        continue;
      }

      const recentLocalEvent =
        base.lastEventAt !== undefined && now - base.lastEventAt < 3000;
      const nextProcessing = run.processing
        ? true
        : recentLocalEvent
          ? base.processing
          : false;
      const nextStartedAt = nextProcessing
        ? (base.startedAt ?? run.startedAt)
        : undefined;
      const pendingChanged = !arePendingMessagesEqual(
        base.pendingMessages,
        run.pendingMessages,
      );

      if (
        prevMap[key] !== undefined &&
        base.processing === nextProcessing &&
        base.startedAt === nextStartedAt &&
        !pendingChanged
      ) {
        continue;
      }

      nextMap[key] = {
        ...base,
        pendingMessages: run.pendingMessages,
        processing: nextProcessing,
        startedAt: nextStartedAt,
        ...(nextProcessing
          ? {}
          : {
              aborting: false,
              activeRunId: undefined,
              liveText: '',
              liveThinking: '',
              liveActivities: [],
            }),
      };
      changed = true;
      continue;
    }

    // Chave estava em previousPersisted e foi removida por outra aba
    const existing = prevMap[key];
    if (!existing) continue;
    if (!existing.processing && existing.pendingMessages.length === 0) continue;

    const recentLocalEvent =
      existing.lastEventAt !== undefined && now - existing.lastEventAt < 3000;
    const recentLocalSend = existing.pendingMessages.some(
      (m) => now - m.sentAt < 3000,
    );
    if (recentLocalEvent || recentLocalSend) continue;

    nextMap[key] = {
      ...existing,
      processing: false,
      aborting: false,
      activeRunId: undefined,
      startedAt: undefined,
      liveText: '',
      liveThinking: '',
      liveActivities: [],
      pendingMessages: [],
    };
    changed = true;
  }

  return changed ? nextMap : prevMap;
}

export function reconcilePendingWithHistory(
  pendingMessages: PendingUserMessage[],
  rawHistoryMessages: HistoryMessageLike[],
): ReconcileResult {
  if (pendingMessages.length === 0) {
    return {
      unpersistedPending: [],
      unansweredPending: [],
      allAnswered: false,
    };
  }

  const unpersistedPending: PendingUserMessage[] = [];
  const unansweredPending: PendingUserMessage[] = [];

  let lastAssistantIndex = -1;
  for (let i = rawHistoryMessages.length - 1; i >= 0; i -= 1) {
    if (rawHistoryMessages[i].role === 'assistant') {
      lastAssistantIndex = i;
      break;
    }
  }

  for (const pending of pendingMessages) {
    const targetText = normalizeText(pending.text);
    const hasExplicitAnchor = pending.lastHistoryMessageId !== undefined;
    let sliceAfterSend: HistoryMessageLike[] | null = null;

    if (pending.lastHistoryMessageId === null) {
      sliceAfterSend = rawHistoryMessages;
    } else if (typeof pending.lastHistoryMessageId === 'string') {
      const anchorIdx = rawHistoryMessages.findIndex(
        (m) => m.id === pending.lastHistoryMessageId,
      );
      if (anchorIdx >= 0) {
        sliceAfterSend = rawHistoryMessages.slice(anchorIdx + 1);
      }
    }

    let persisted = false;
    let answered = false;

    if (pending.runId) {
      const assistantWithRun = rawHistoryMessages.some(
        (m) => m.role === 'assistant' && m.runId === pending.runId,
      );
      if (assistantWithRun) {
        answered = true;
        persisted = true;
      }
    }

    if (!answered && sliceAfterSend !== null) {
      const userIdx = sliceAfterSend.findIndex(
        (m) => m.role === 'user' && normalizeText(m.content) === targetText,
      );
      if (userIdx >= 0) {
        persisted = true;
        answered = sliceAfterSend
          .slice(userIdx + 1)
          .some((m) => m.role === 'assistant');
      } else {
        // Se já existe resposta do assistente depois do ponto de envio, consideramos respondida
        answered = sliceAfterSend.some((m) => m.role === 'assistant');
        if (answered) persisted = true;
      }
    } else if (!answered && !hasExplicitAnchor) {
      const tailAfterLastAssistant = rawHistoryMessages.slice(lastAssistantIndex + 1);
      const userInTail = tailAfterLastAssistant.some(
        (m) => m.role === 'user' && normalizeText(m.content) === targetText,
      );
      if (userInTail) {
        persisted = true;
      } else {
        const assistantAfterSend = rawHistoryMessages.some((m) => {
          if (m.role !== 'assistant') return false;
          const ms = toTimestampMs(m.createdAt);
          return ms !== undefined && ms > pending.sentAt + 2000;
        });
        if (assistantAfterSend) {
          answered = true;
          persisted = true;
        }
      }
    } else if (!answered) {
      // Anchor não encontrado (ex.: janela paginada mudou): aplica fallback conservador
      const tailAfterLastAssistant = rawHistoryMessages.slice(lastAssistantIndex + 1);
      const userInTail = tailAfterLastAssistant.some(
        (m) => m.role === 'user' && normalizeText(m.content) === targetText,
      );
      if (userInTail) {
        persisted = true;
      } else {
        const assistantAfterSend = rawHistoryMessages.some((m) => {
          if (m.role !== 'assistant') return false;
          const ms = toTimestampMs(m.createdAt);
          return ms !== undefined && ms > pending.sentAt + 2000;
        });
        if (assistantAfterSend) {
          answered = true;
          persisted = true;
        }
      }
    }

    if (!answered) {
      unansweredPending.push(pending);
      if (!persisted) {
        unpersistedPending.push(pending);
      }
    }
  }

  return {
    unpersistedPending,
    unansweredPending,
    allAnswered: unansweredPending.length === 0,
  };
}

export function mergeThinkingChunk(
  prev: string,
  chunk: string,
  isDelta: boolean,
): string {
  if (!chunk) return prev;
  if (!prev) return chunk;
  if (!isDelta && chunk.startsWith(prev)) {
    return chunk;
  }
  if (!isDelta && prev.endsWith(chunk)) {
    return prev;
  }
  return prev + chunk;
}

export interface LiveActivityLike {
  id?: string;
  runId?: string;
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
  ts?: number;
  message?: {
    id?: string;
    role?: string;
    content?: string;
    thinking?: string;
    toolName?: string;
    status?: string;
    createdAt?: number;
  };
  data?: Record<string, unknown>;
}

export function extractThinkingFromActivity(ev: LiveActivityLike): {
  chunk: string;
  isDelta: boolean;
  replace: boolean;
} {
  // Formato canônico do OpenClaw BFF (normalizeAgentEvent):
  // { runId, sessionKey, message: { id: "live-thinking-<runId>", role: "assistant", thinking: "..." } }
  if (typeof ev.message?.thinking === 'string' && ev.message.thinking) {
    return {
      chunk: ev.message.thinking,
      isDelta: false,
      replace: Boolean(ev.message.id?.startsWith('live-thinking-')),
    };
  }

  const nested = ev.data ?? {};
  const stream = typeof ev.stream === 'string' ? ev.stream.toLowerCase() : '';
  const isThinkingStream = stream === 'thinking' || stream === 'reasoning';

  if (typeof ev.deltaThinking === 'string' && ev.deltaThinking) {
    return { chunk: ev.deltaThinking, isDelta: true, replace: false };
  }
  if (typeof nested.deltaThinking === 'string' && nested.deltaThinking) {
    return { chunk: nested.deltaThinking, isDelta: true, replace: false };
  }
  if (typeof ev.thinking === 'string' && ev.thinking) {
    return { chunk: ev.thinking, isDelta: false, replace: false };
  }
  if (typeof nested.thinking === 'string' && nested.thinking) {
    return { chunk: nested.thinking, isDelta: false, replace: false };
  }
  if (isThinkingStream) {
    if (typeof ev.delta === 'string' && ev.delta) {
      return { chunk: ev.delta, isDelta: true, replace: false };
    }
    if (typeof nested.delta === 'string' && nested.delta) {
      return { chunk: nested.delta, isDelta: true, replace: false };
    }
    if (typeof ev.text === 'string' && ev.text) {
      return { chunk: ev.text, isDelta: false, replace: false };
    }
    if (typeof nested.text === 'string' && nested.text) {
      return { chunk: nested.text, isDelta: false, replace: false };
    }
  }

  return { chunk: '', isDelta: false, replace: false };
}

export function normalizeToolActivity(
  ev: LiveActivityLike,
): LiveActivityLike | null {
  // Formato canônico do OpenClaw BFF (normalizeAgentEvent): message.role === "tool"
  if (ev.message && ev.message.role === 'tool') {
    const id = ev.message.id ?? ev.id;
    return {
      ...(id ? { id } : {}),
      ...(ev.message.toolName ? { toolName: ev.message.toolName } : {}),
      ...(ev.message.status ? { status: ev.message.status } : {}),
      ...(ev.message.content !== undefined ? { content: ev.message.content } : {}),
      ts: ev.message.createdAt ?? ev.ts ?? Date.now(),
    };
  }

  // Ignora message de thinking puro para não gerar card de ferramenta vazio
  if (ev.message && ev.message.role === 'assistant' && ev.message.thinking) {
    return null;
  }

  const nested = ev.data ?? {};
  const toolName =
    (typeof ev.toolName === 'string' && ev.toolName) ||
    (typeof ev.tool === 'string' && ev.tool) ||
    (typeof ev.name === 'string' && ev.name) ||
    (typeof nested.toolName === 'string' && nested.toolName) ||
    (typeof nested.tool === 'string' && nested.tool) ||
    (typeof nested.name === 'string' && nested.name) ||
    undefined;
  const summary =
    (typeof ev.summary === 'string' && ev.summary) ||
    (typeof nested.summary === 'string' && nested.summary) ||
    undefined;
  const status =
    (typeof ev.status === 'string' && ev.status) ||
    (typeof nested.status === 'string' && nested.status) ||
    undefined;
  const phase =
    (typeof ev.phase === 'string' && ev.phase) ||
    (typeof nested.phase === 'string' && nested.phase) ||
    undefined;

  if (!toolName && !summary && !status && !phase) return null;
  if (ev.stream === 'lifecycle' && !toolName && !summary) return null;

  return {
    ...(ev.id ? { id: ev.id } : {}),
    ...(toolName ? { toolName } : {}),
    ...(summary ? { summary } : {}),
    ...(status ? { status } : {}),
    ...(phase ? { phase } : {}),
    ...(typeof ev.content === 'string' ? { content: ev.content } : {}),
    ts: ev.ts ?? Date.now(),
  };
}

export function upsertLiveActivity<T extends LiveActivityLike>(
  current: T[],
  incoming: T,
  maxItems = 20,
): T[] {
  if (incoming.id) {
    const idx = current.findIndex((item) => item.id === incoming.id);
    if (idx >= 0) {
      const existing = current[idx];
      const merged: T = {
        ...existing,
        ...incoming,
        // command_output pode vir sem toolName; preserva o nome do evento start
        toolName: incoming.toolName || existing.toolName,
        // phase:end sem conteúdo não deve apagar o conteúdo já capturado
        content:
          incoming.content && incoming.content.length > 0
            ? incoming.content
            : existing.content,
      };
      const next = [...current];
      next[idx] = merged;
      return next;
    }
  }
  return [...current.slice(-(maxItems - 1)), incoming];
}
