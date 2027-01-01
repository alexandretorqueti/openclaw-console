import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Pencil,
  Plus,
  Search,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { ListSessionsResponseSchema, type SessionItem } from './schema';
import {
  fetchSessionTranscript,
  getSessionVersion,
  matchSessionMetadata,
  matchSessionTranscript,
  type IndexedSessionTranscript,
  type SessionSearchMatch,
} from './search';
import {
  isCacheFresh,
  loadAgentCache,
  removeCachedSession,
  saveAgentCache,
  upsertCachedSession,
} from './sessionCache';

type SessionGroup = 'chats' | 'tasks' | 'groups' | 'subagents' | 'helpdesk';

// Rótulos exibidos na UI (PT-BR); os valores internos do tipo são EN.
const SESSION_GROUP_LABELS: Record<SessionGroup, string> = {
  chats: 'CHATS',
  tasks: 'TAREFAS',
  groups: 'GRUPOS',
  subagents: 'SUBAGENTES',
  helpdesk: 'HELPDESK',
};

interface SessionListViewProps {
  agentId: string;
  selectedId?: string | null;
  onSelectSession?: (session: SessionItem) => void;
  onFirstSessionReady?: (agentId: string, first: SessionItem | null) => void;
  onSessionRenamed?: (sessionKey: string, label: string) => void;
  onSessionDeleted?: (sessionKey: string, nextSession: SessionItem | null) => void;
  onNewChat?: () => void;
}

const GROUP_ORDER: SessionGroup[] = [
  'chats',
  'tasks',
  'groups',
  'subagents',
  'helpdesk',
];

const SEARCH_DEBOUNCE_MS = 280;
const INDEX_CONCURRENCY = 6;
const SESSIONS_PAGE_SIZE = 1000;
const MIN_CHATS_TARGET = 20;
const MAX_AUTO_PAGES = 10;

function classifyGroup(session: SessionItem): SessionGroup {
  const name = (session.label ?? session.title ?? session.key).trim();
  if (name.toLowerCase().startsWith('helpdesk')) return 'helpdesk';
  if (session.parentSessionKey) return 'subagents';
  if (session.key.includes(':group:')) return 'groups';
  if (/^(dev-|analysis-|\[TAREFA\])/i.test(name)) return 'tasks';
  return 'chats';
}

function sortByRecency(list: SessionItem[]): SessionItem[] {
  return [...list].sort((a, b) => getSessionVersion(b) - getSessionVersion(a));
}

function mergeSessions(
  existing: SessionItem[],
  incoming: SessionItem[],
): SessionItem[] {
  const map = new Map<string, SessionItem>();
  for (const s of existing) map.set(s.key, s);
  for (const s of incoming) {
    if (!s.archived) map.set(s.key, s);
  }
  return sortByRecency(Array.from(map.values()));
}

function pickFirstConversation(list: SessionItem[]): SessionItem | null {
  for (const group of GROUP_ORDER) {
    const match = list.find((s) => classifyGroup(s) === group);
    if (match) return match;
  }
  return list[0] ?? null;
}

export function SessionListView({
  agentId,
  selectedId,
  onSelectSession,
  onFirstSessionReady,
  onSessionRenamed,
  onSessionDeleted,
  onNewChat,
}: SessionListViewProps) {
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [searchingContent, setSearchingContent] = useState(false);
  const [searchProgress, setSearchProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [transcriptCache, setTranscriptCache] = useState<
    Record<string, IndexedSessionTranscript>
  >({});
  const [expanded, setExpanded] = useState<Record<SessionGroup, boolean>>({
    chats: true,
    tasks: false,
    groups: false,
    subagents: false,
    helpdesk: false,
  });

  // Espelho em ref apenas para o efeito de indexação saber o que já está em cache sem reiniciar o efeito
  const transcriptCacheRef = useRef(transcriptCache);
  const onFirstSessionReadyRef = useRef(onFirstSessionReady);
  useEffect(() => {
    transcriptCacheRef.current = transcriptCache;
    onFirstSessionReadyRef.current = onFirstSessionReady;
  }, [transcriptCache, onFirstSessionReady]);

  useEffect(() => {
    const trimmed = query.trim();
    const timer = window.setTimeout(
      () => setDebouncedQuery(trimmed),
      trimmed ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();

    async function load() {
      if (!agentId) {
        setSessions([]);
        setHasMore(false);
        setNextOffset(0);
        return;
      }

      setError(null);

      // Hidratação stale-while-revalidate a partir do cache local (IndexedDB).
      const entry = await loadAgentCache(agentId).catch(() => null); // nunca lança; redundância defensiva
      if (!alive) return;

      let cached: SessionItem[] = [];

      if (entry) {
        // Cache presente: popula imediatamente, sem spinner bloqueante.
        cached = sortByRecency(entry.sessions);
        setSessions(cached);
        setHasMore(entry.hasMore ?? false);
        setNextOffset(entry.nextOffset ?? 0);
        onFirstSessionReadyRef.current?.(
          agentId,
          pickFirstConversation(cached),
        );

        if (isCacheFresh(entry)) return; // dentro do TTL: nada a buscar
      } else {
        // Sem cache: mantém exatamente o fluxo atual (spinner + páginas remotas).
        setLoading(true);
      }

      try {
        let accumulated: SessionItem[] = cached; // acumula sobre cache/tela — revalidação não apaga a lista em exibição
        let offset = 0;
        let morePages = true;

        for (let page = 0; page < MAX_AUTO_PAGES && morePages; page += 1) {
          const params = new URLSearchParams({
            agentId: agentId,
            limit: String(SESSIONS_PAGE_SIZE),
            offset: String(offset),
          });
          const res = await fetch(`/api/sessions?${params.toString()}`, {
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = ListSessionsResponseSchema.parse(await res.json());
          if (!alive) return;

          const received = data.sessions;
          accumulated = mergeSessions(accumulated, received);
          setSessions(accumulated);

          const newOffset = data.nextOffset ?? offset + received.length;
          const total = data.totalCount;
          morePages =
            received.length > 0 &&
            newOffset > offset &&
            (data.hasMore ??
              (total !== undefined
                ? newOffset < total
                : received.length >= SESSIONS_PAGE_SIZE));

          offset = newOffset;
          setHasMore(morePages);
          setNextOffset(offset);

          // Write-through por página concluída (cobre também a consolidação sem cache).
          void saveAgentCache(agentId, {
            sessions: accumulated,
            nextOffset: offset,
            hasMore: morePages,
          });

          const chatsCount = accumulated.filter(
            (s) => classifyGroup(s) === 'chats',
          ).length;
          if (chatsCount >= MIN_CHATS_TARGET) break;
        }
        if (alive) {
          onFirstSessionReadyRef.current?.(
            agentId,
            pickFirstConversation(accumulated),
          );
        }
      } catch (e: unknown) {
        if (alive && (e as { name?: string })?.name !== 'AbortError') {
          console.error('[SessionListView]', e);
          setError('Não foi possível carregar as sessões.');
        }
      } finally {
        if (alive) setLoading(false);
      }
    }

    void load();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [agentId]);

  async function loadMoreSessions() {
    if (!agentId || loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({
        agentId: agentId,
        limit: String(SESSIONS_PAGE_SIZE),
        offset: String(nextOffset),
      });
      const res = await fetch(`/api/sessions?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = ListSessionsResponseSchema.parse(await res.json());
      const received = data.sessions;
      setSessions((prev) => mergeSessions(prev, received));

      const newOffset = data.nextOffset ?? nextOffset + received.length;
      const total = data.totalCount;
      const more =
        received.length > 0 &&
        newOffset > nextOffset &&
        (data.hasMore ??
          (total !== undefined
            ? newOffset < total
            : received.length >= SESSIONS_PAGE_SIZE));
      setNextOffset(newOffset);
      setHasMore(more);

      // Espelha a página consolidada no cache após merge (estado segue com update funcional acima).
      void saveAgentCache(agentId, {
        sessions: mergeSessions(sessions, received),
        nextOffset: newOffset,
        hasMore: more,
      });
    } catch (e) {
      console.error('[SessionListView] carregar mais:', e);
    } finally {
      setLoadingMore(false);
    }
  }

  // Indexação sob demanda do conteúdo completo (mensagens + comandos + thinking) ao buscar
  useEffect(() => {
    if (!debouncedQuery || sessions.length === 0) return;

    const pending = [...sessions]
      .sort((a, b) => getSessionVersion(b) - getSessionVersion(a))
      .filter((session) => {
        const cached = transcriptCacheRef.current[session.key];
        return !cached || cached.version !== getSessionVersion(session);
      });

    if (pending.length === 0) return;

    let alive = true;
    const controller = new AbortController();
    let cursor = 0;
    let completed = 0;

    async function worker() {
      while (alive && !controller.signal.aborted) {
        const idx = cursor;
        cursor += 1;
        if (idx >= pending.length) return;

        const session = pending[idx];
        try {
          const messages = await fetchSessionTranscript(
            session,
            controller.signal,
          );
          if (!alive || controller.signal.aborted) return;
          const entry: IndexedSessionTranscript = {
            version: getSessionVersion(session),
            messages,
          };
          transcriptCacheRef.current = {
            ...transcriptCacheRef.current,
            [session.key]: entry,
          };
          setTranscriptCache((prev) => ({
            ...prev,
            [session.key]: entry,
          }));
        } catch {
          if (!alive || controller.signal.aborted) return;
        } finally {
          if (alive && !controller.signal.aborted) {
            completed += 1;
            setSearchProgress({ done: completed, total: pending.length });
          }
        }
      }
    }

    async function run() {
      setSearchingContent(true);
      setSearchProgress({ done: 0, total: pending.length });
      const workersCount = Math.min(INDEX_CONCURRENCY, pending.length);
      await Promise.all(Array.from({ length: workersCount }, () => worker()));
      if (alive) {
        setSearchingContent(false);
        setSearchProgress(null);
      }
    }

    void run();
    return () => {
      alive = false;
      controller.abort();
      setSearchingContent(false);
      setSearchProgress(null);
    };
  }, [debouncedQuery, sessions]);

  const queryTerm = query.trim();

  const { filtradas, matchByKey } = useMemo(() => {
    if (!queryTerm) {
      return {
        filtradas: sessions,
        matchByKey: new Map<string, SessionSearchMatch>(),
      };
    }

    const matches = new Map<string, SessionSearchMatch>();
    const list: SessionItem[] = [];

    for (const session of sessions) {
      const metaMatch = matchSessionMetadata(session, queryTerm);
      const cached = transcriptCache[session.key];
      const transcriptMatch = cached
        ? matchSessionTranscript(cached.messages, queryTerm)
        : null;

      // Se achou no conteúdo/comando, guarda o snippet; senão usa o match do nome/preview
      const best =
        metaMatch?.source === 'title'
          ? (transcriptMatch ?? metaMatch)
          : (transcriptMatch ?? metaMatch);

      if (best) {
        matches.set(session.key, best);
        list.push(session);
      }
    }

    return { filtradas: list, matchByKey: matches };
  }, [sessions, queryTerm, transcriptCache]);

  function toggleGroup(group: SessionGroup) {
    setExpanded((prev) => ({ ...prev, [group]: !prev[group] }));
  }

  function startRename(session: SessionItem) {
    setError(null);
    setEditingKey(session.key);
    setEditingLabel(session.label ?? session.title ?? session.key);
  }

  function cancelRename() {
    setEditingKey(null);
    setEditingLabel('');
  }

  async function commitRename(session: SessionItem) {
    const nextLabel = editingLabel.trim();
    const currentLabel = (session.label ?? session.title ?? session.key).trim();
    if (!nextLabel || nextLabel === currentLabel) {
      cancelRename();
      return;
    }

    setBusyKey(session.key);
    setError(null);
    try {
      const res = await fetch('/api/sessions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: session.key,
          agentId: session.agentId || agentId,
          label: nextLabel,
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          error?: string;
          message?: string;
        } | null;
        throw new Error(
          errBody?.error ?? errBody?.message ?? `HTTP ${res.status}`,
        );
      }

      setSessions((prev) =>
        prev.map((item) =>
          item.key === session.key
            ? { ...item, label: nextLabel, title: nextLabel }
            : item,
        ),
      );
      void upsertCachedSession(agentId, { ...session, label: nextLabel, title: nextLabel }); // espelha o rename no cache local (write-through)
      onSessionRenamed?.(session.key, nextLabel);
      cancelRename();
    } catch (e) {
      setError(
        `Falha ao renomear sessão: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDelete(session: SessionItem) {
    if (session.hasActiveRun || busyKey === session.key) return;
    const label = session.label ?? session.title ?? session.key;
    if (
      !window.confirm(
        `Excluir definitivamente a sessão “${label}”? O histórico será arquivado pelo Gateway.`,
      )
    ) {
      return;
    }

    setBusyKey(session.key);
    setError(null);
    try {
      const res = await fetch('/api/sessions', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: session.key,
          agentId: session.agentId || agentId,
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          error?: string;
          message?: string;
        } | null;
        throw new Error(
          errBody?.error ?? errBody?.message ?? `HTTP ${res.status}`,
        );
      }
      const result = (await res.json().catch(() => ({}))) as {
        deleted?: boolean;
      };
      if (result.deleted === false) {
        throw new Error('O Gateway não excluiu a sessão');
      }

      const remaining = sessions.filter((item) => item.key !== session.key);
      setSessions(remaining);
      void removeCachedSession(agentId, session.key); // espelha a exclusão no cache local (write-through)
      if (editingKey === session.key) cancelRename();
      onSessionDeleted?.(session.key, pickFirstConversation(remaining));
    } catch (e) {
      setError(
        `Falha ao excluir sessão: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div style={styles.container}>
      <div style={styles.searchWrap}>
        <div style={styles.searchBox}>
          {searchingContent ? (
            <Loader2 size={14} color="#38bdf8" className="painel-spin" />
          ) : (
            <Search size={15} color="#71717a" />
          )}
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar nome, chat ou comando"
            style={styles.searchInput}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              style={styles.clearBtn}
              title="Limpar busca"
              aria-label="Limpar busca"
            >
              <X size={13} />
            </button>
          )}
        </div>

        {searchingContent && searchProgress && (
          <div style={styles.searchProgress}>
            Buscando no conteúdo e comandos… ({searchProgress.done}/
            {searchProgress.total})
          </div>
        )}
      </div>

      <button type="button" onClick={onNewChat} style={styles.newChatBtn}>
        <Plus size={15} />
        <span>Novo chat</span>
      </button>

      {error && <div style={styles.error}>{error}</div>}

      <div style={styles.list}>
        {loading && sessions.length === 0 ? (
          <div style={styles.empty}>Carregando sessões...</div>
        ) : (
          GROUP_ORDER.map((group) => {
            const items = filtradas.filter((s) => classifyGroup(s) === group);
            const isOpen = queryTerm ? items.length > 0 : expanded[group];
            return (
              <div key={group} style={styles.group}>
                <button
                  type="button"
                  onClick={() => toggleGroup(group)}
                  style={styles.groupHeader}
                >
                  {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <span style={styles.groupTitle}>{SESSION_GROUP_LABELS[group]}</span>
                  <span style={styles.badge}>{items.length}</span>
                </button>

                {isOpen && (
                  <div style={styles.items}>
                    {items.length === 0 ? (
                      <div style={styles.emptyItem}>Nenhuma sessão</div>
                    ) : (
                      items.map((session) => {
                        const selected = session.key === selectedId;
                        const label = session.label ?? session.title ?? session.key;
                        const match = matchByKey.get(session.key);
                        const isEditing = editingKey === session.key;
                        const isBusy = busyKey === session.key;
                        const showActions =
                          selected || hoveredKey === session.key || isBusy;

                        return (
                          <div
                            key={session.key}
                            onMouseEnter={() => setHoveredKey(session.key)}
                            onMouseLeave={() =>
                              setHoveredKey((prev) =>
                                prev === session.key ? null : prev,
                              )
                            }
                            style={{
                              ...styles.itemRow,
                              ...(selected ? styles.itemActive : {}),
                            }}
                          >
                            {isEditing ? (
                              <div style={styles.editRow}>
                                <input
                                  type="text"
                                  value={editingLabel}
                                  autoFocus
                                  disabled={isBusy}
                                  onChange={(e) =>
                                    setEditingLabel(e.target.value)
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void commitRename(session);
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      cancelRename();
                                    }
                                  }}
                                  style={styles.editInput}
                                  aria-label="Novo nome da sessão"
                                />
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void commitRename(session)}
                                  style={styles.actionBtn}
                                  title="Salvar nome"
                                  aria-label="Salvar nome"
                                >
                                  {isBusy ? (
                                    <Loader2 size={12} className="painel-spin" />
                                  ) : (
                                    <Check size={13} color="#4ade80" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={cancelRename}
                                  style={styles.actionBtn}
                                  title="Cancelar edição"
                                  aria-label="Cancelar edição"
                                >
                                  <X size={13} color="#a1a1aa" />
                                </button>
                              </div>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => onSelectSession?.(session)}
                                  style={{
                                    ...styles.itemSelectBtn,
                                    color: selected ? '#38bdf8' : '#d4d4d8',
                                  }}
                                  title={
                                    match?.snippet
                                      ? `${label}\n${match.snippet}`
                                      : label
                                  }
                                >
                                  <span style={styles.itemLabel}>{label}</span>
                                  {match?.snippet && (
                                    <span style={styles.matchSnippet}>
                                      {match.source === 'command' && (
                                        <Terminal
                                          size={10}
                                          color="#38bdf8"
                                          style={{ flexShrink: 0 }}
                                        />
                                      )}
                                      <span style={styles.matchSnippetText}>
                                        {match.snippet}
                                      </span>
                                    </span>
                                  )}
                                </button>

                                {showActions && (
                                  <div style={styles.itemActions}>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        startRename(session);
                                      }}
                                      style={styles.actionBtn}
                                      title="Editar nome da sessão"
                                      aria-label="Editar nome da sessão"
                                    >
                                      <Pencil size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isBusy || session.hasActiveRun}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleDelete(session);
                                      }}
                                      style={{
                                        ...styles.actionBtn,
                                        ...styles.deleteBtn,
                                        ...(isBusy || session.hasActiveRun
                                          ? styles.actionBtnDisabled
                                          : {}),
                                      }}
                                      title={
                                        session.hasActiveRun
                                          ? 'Pare a sessão antes de excluir'
                                          : 'Excluir sessão'
                                      }
                                      aria-label="Excluir sessão"
                                    >
                                      {isBusy ? (
                                        <Loader2
                                          size={12}
                                          className="painel-spin"
                                        />
                                      ) : (
                                        <Trash2 size={12} />
                                      )}
                                    </button>
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}

        {hasMore && !loading && (
          <button
            type="button"
            onClick={() => void loadMoreSessions()}
            disabled={loadingMore}
            style={styles.loadMoreBtn}
          >
            {loadingMore && <Loader2 size={13} className="painel-spin" />}
            <span>
              {loadingMore ? 'Carregando mais…' : 'Carregar mais sessões'}
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: { display: 'flex', flexDirection: 'column', gap: '12px', width: '100%' },
  searchWrap: { display: 'flex', flexDirection: 'column', gap: '4px' },
  searchBox: {
    display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px',
    borderRadius: '8px', border: '1px solid #27272a', backgroundColor: '#111114',
  },
  searchInput: {
    flex: 1, minWidth: 0, backgroundColor: 'transparent', border: 'none', outline: 'none',
    color: '#e4e4e7', fontSize: '13px',
  },
  clearBtn: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    padding: '2px', border: 'none', outline: 'none', backgroundColor: 'transparent',
    color: '#71717a', cursor: 'pointer', flexShrink: 0,
  },
  searchProgress: {
    fontSize: '11px', color: '#7dd3fc', paddingLeft: '4px',
  },
  newChatBtn: {
    display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px',
    borderRadius: '8px', border: '1px solid #27272a', backgroundColor: '#18181b',
    color: '#f4f4f5', fontSize: '13px', fontWeight: 500, cursor: 'pointer',
  },
  error: {
    fontSize: '12px', color: '#f87171', padding: '6px 8px',
    borderRadius: '6px', backgroundColor: '#2a1215',
  },
  list: { display: 'flex', flexDirection: 'column', gap: '6px' },
  group: { display: 'flex', flexDirection: 'column', gap: '2px' },
  groupHeader: {
    display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 4px',
    backgroundColor: 'transparent', border: 'none', outline: 'none', color: '#a1a1aa',
    fontSize: '11px', fontWeight: 600, letterSpacing: '0.04em', cursor: 'pointer',
  },
  groupTitle: { flex: 1, textAlign: 'left' },
  badge: {
    fontSize: '11px', padding: '1px 6px', borderRadius: '999px',
    backgroundColor: '#18181b', color: '#a1a1aa', border: '1px solid #27272a',
  },
  items: { display: 'flex', flexDirection: 'column', gap: '2px', paddingLeft: '8px' },
  itemRow: {
    display: 'flex', alignItems: 'center', gap: '4px',
    borderRadius: '6px', border: '1px solid transparent',
    backgroundColor: 'transparent',
    minWidth: 0, overflow: 'hidden',
  },
  itemActive: {
    // 'border' completo (não só borderColor): ao deselecionar, o React troca o
    // shorthand e a borda volta a 'transparent'. Usar só borderColor deixava
    // border-width/style residuais sem cor -> currentColor = borda branca.
    backgroundColor: '#18181b', border: '1px solid #27272a',
  },
  itemSelectBtn: {
    flex: 1, display: 'flex', flexDirection: 'column', gap: '3px',
    padding: '7px 8px', border: 'none', outline: 'none', backgroundColor: 'transparent',
    fontSize: '13px', textAlign: 'left', cursor: 'pointer',
    minWidth: 0, overflow: 'hidden',
  },
  itemActions: {
    display: 'flex', alignItems: 'center', gap: '2px',
    paddingRight: '4px', flexShrink: 0,
  },
  actionBtn: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    width: '22px', height: '22px', borderRadius: '4px',
    border: 'none', outline: 'none', backgroundColor: 'transparent',
    color: '#a1a1aa', cursor: 'pointer', flexShrink: 0,
  },
  deleteBtn: {
    color: '#f87171',
  },
  actionBtnDisabled: {
    opacity: 0.35, cursor: 'not-allowed',
  },
  editRow: {
    display: 'flex', alignItems: 'center', gap: '4px',
    width: '100%', padding: '4px 6px', minWidth: 0,
  },
  editInput: {
    flex: 1, minWidth: 0, padding: '3px 6px', borderRadius: '4px',
    border: '1px solid #38bdf8', backgroundColor: '#09090b',
    color: '#f4f4f5', fontSize: '12px', outline: 'none',
  },
  itemLabel: {
    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
  },
  matchSnippet: {
    display: 'flex', alignItems: 'center', gap: '4px',
    fontSize: '11px', color: '#a1a1aa', minWidth: 0,
  },
  matchSnippetText: {
    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
  },
  empty: { fontSize: '13px', color: '#71717a', padding: '12px 4px' },
  emptyItem: { fontSize: '12px', color: '#52525b', padding: '4px 10px' },
  loadMoreBtn: {
    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
    marginTop: '6px', padding: '7px 10px', borderRadius: '8px',
    border: '1px solid #27272a', backgroundColor: '#111114',
    color: '#a1a1aa', fontSize: '12px', cursor: 'pointer',
  },
};
