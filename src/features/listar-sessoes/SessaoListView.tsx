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
import { ListarSessoesResponseSchema, type SessaoItem } from './schema';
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

type SessaoGrupo = 'CHATS' | 'TAREFAS' | 'GRUPOS' | 'SUBAGENTES' | 'HELPDESK';

interface SessaoListViewProps {
  agente: string;
  selectedId?: string | null;
  onSelectSessao?: (sessao: SessaoItem) => void;
  onFirstSessionReady?: (agente: string, first: SessaoItem | null) => void;
  onSessionRenamed?: (sessionKey: string, label: string) => void;
  onSessionDeleted?: (sessionKey: string, nextSession: SessaoItem | null) => void;
  onNovoChat?: () => void;
}

const GRUPOS_ORDEM: SessaoGrupo[] = [
  'CHATS',
  'TAREFAS',
  'GRUPOS',
  'SUBAGENTES',
  'HELPDESK',
];

const SEARCH_DEBOUNCE_MS = 280;
const INDEX_CONCURRENCY = 6;
const SESSIONS_PAGE_SIZE = 1000;
const MIN_CHATS_TARGET = 20;
const MAX_AUTO_PAGES = 10;

function classificarGrupo(sessao: SessaoItem): SessaoGrupo {
  const nome = (sessao.label ?? sessao.title ?? sessao.key).trim();
  if (nome.toLowerCase().startsWith('helpdesk')) return 'HELPDESK';
  if (sessao.parentSessionKey) return 'SUBAGENTES';
  if (sessao.key.includes(':group:')) return 'GRUPOS';
  if (/^(dev-|analysis-|\[TAREFA\])/i.test(nome)) return 'TAREFAS';
  return 'CHATS';
}

function ordenarPorRecencia(lista: SessaoItem[]): SessaoItem[] {
  return [...lista].sort((a, b) => getSessionVersion(b) - getSessionVersion(a));
}

function mesclarSessoes(
  existentes: SessaoItem[],
  novas: SessaoItem[],
): SessaoItem[] {
  const mapa = new Map<string, SessaoItem>();
  for (const s of existentes) mapa.set(s.key, s);
  for (const s of novas) {
    if (!s.archived) mapa.set(s.key, s);
  }
  return ordenarPorRecencia(Array.from(mapa.values()));
}

function pickFirstConversation(lista: SessaoItem[]): SessaoItem | null {
  for (const grupo of GRUPOS_ORDEM) {
    const match = lista.find((s) => classificarGrupo(s) === grupo);
    if (match) return match;
  }
  return lista[0] ?? null;
}

export function SessaoListView({
  agente,
  selectedId,
  onSelectSessao,
  onFirstSessionReady,
  onSessionRenamed,
  onSessionDeleted,
  onNovoChat,
}: SessaoListViewProps) {
  const [sessoes, setSessoes] = useState<SessaoItem[]>([]);
  const [busca, setBusca] = useState('');
  const [buscaDebounced, setBuscaDebounced] = useState('');
  const [erro, setErro] = useState<string | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [carregandoMais, setCarregandoMais] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [buscandoConteudo, setBuscandoConteudo] = useState(false);
  const [progressoBusca, setProgressoBusca] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [transcriptCache, setTranscriptCache] = useState<
    Record<string, IndexedSessionTranscript>
  >({});
  const [abertos, setAbertos] = useState<Record<SessaoGrupo, boolean>>({
    CHATS: true,
    TAREFAS: false,
    GRUPOS: false,
    SUBAGENTES: false,
    HELPDESK: false,
  });

  // Espelho em ref apenas para o efeito de indexação saber o que já está em cache sem reiniciar o efeito
  const transcriptCacheRef = useRef(transcriptCache);
  const onFirstSessionReadyRef = useRef(onFirstSessionReady);
  useEffect(() => {
    transcriptCacheRef.current = transcriptCache;
    onFirstSessionReadyRef.current = onFirstSessionReady;
  }, [transcriptCache, onFirstSessionReady]);

  useEffect(() => {
    const trimmed = busca.trim();
    const timer = window.setTimeout(
      () => setBuscaDebounced(trimmed),
      trimmed ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => window.clearTimeout(timer);
  }, [busca]);

  useEffect(() => {
    let ativo = true;
    const controller = new AbortController();

    async function carregar() {
      if (!agente) {
        setSessoes([]);
        setHasMore(false);
        setNextOffset(0);
        return;
      }

      setErro(null);

      // Hidratação stale-while-revalidate a partir do cache local (IndexedDB).
      const entry = await loadAgentCache(agente).catch(() => null); // nunca lança; redundância defensiva
      if (!ativo) return;

      let base: SessaoItem[] = [];

      if (entry) {
        // Cache presente: popula imediatamente, sem spinner bloqueante.
        base = ordenarPorRecencia(entry.sessions);
        setSessoes(base);
        setHasMore(entry.hasMore ?? false);
        setNextOffset(entry.nextOffset ?? 0);
        onFirstSessionReadyRef.current?.(
          agente,
          pickFirstConversation(base),
        );

        if (isCacheFresh(entry)) return; // dentro do TTL: nada a buscar
      } else {
        // Sem cache: mantém exatamente o fluxo atual (spinner + páginas remotas).
        setCarregando(true);
      }

      try {
        let acumuladas = base; // acumula sobre cache/tela — revalidação não apaga a lista em exibição
        let offset = 0;
        let maisPaginas = true;

        for (let pagina = 0; pagina < MAX_AUTO_PAGES && maisPaginas; pagina += 1) {
          const params = new URLSearchParams({
            agentId: agente,
            limit: String(SESSIONS_PAGE_SIZE),
            offset: String(offset),
          });
          const res = await fetch(`/api/sessoes?${params.toString()}`, {
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = ListarSessoesResponseSchema.parse(await res.json());
          if (!ativo) return;

          const recebidas = data.sessions;
          acumuladas = mesclarSessoes(acumuladas, recebidas);
          setSessoes(acumuladas);

          const proxOffset = data.nextOffset ?? offset + recebidas.length;
          const total = data.totalCount;
          maisPaginas =
            recebidas.length > 0 &&
            proxOffset > offset &&
            (data.hasMore ??
              (total !== undefined
                ? proxOffset < total
                : recebidas.length >= SESSIONS_PAGE_SIZE));

          offset = proxOffset;
          setHasMore(maisPaginas);
          setNextOffset(offset);

          // Write-through por página concluída (cobre também a consolidação sem cache).
          void saveAgentCache(agente, {
            sessions: acumuladas,
            nextOffset: offset,
            hasMore: maisPaginas,
          });

          const chatsCount = acumuladas.filter(
            (s) => classificarGrupo(s) === 'CHATS',
          ).length;
          if (chatsCount >= MIN_CHATS_TARGET) break;
        }
        if (ativo) {
          onFirstSessionReadyRef.current?.(
            agente,
            pickFirstConversation(acumuladas),
          );
        }
      } catch (e: unknown) {
        if (ativo && (e as { name?: string })?.name !== 'AbortError') {
          console.error('[SessaoListView]', e);
          setErro('Não foi possível carregar as sessões.');
        }
      } finally {
        if (ativo) setCarregando(false);
      }
    }

    void carregar();
    return () => {
      ativo = false;
      controller.abort();
    };
  }, [agente]);

  async function carregarMaisSessoes() {
    if (!agente || carregandoMais || !hasMore) return;
    setCarregandoMais(true);
    try {
      const params = new URLSearchParams({
        agentId: agente,
        limit: String(SESSIONS_PAGE_SIZE),
        offset: String(nextOffset),
      });
      const res = await fetch(`/api/sessoes?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = ListarSessoesResponseSchema.parse(await res.json());
      const recebidas = data.sessions;
      setSessoes((prev) => mesclarSessoes(prev, recebidas));

      const proxOffset = data.nextOffset ?? nextOffset + recebidas.length;
      const total = data.totalCount;
      const mais =
        recebidas.length > 0 &&
        proxOffset > nextOffset &&
        (data.hasMore ??
          (total !== undefined
            ? proxOffset < total
            : recebidas.length >= SESSIONS_PAGE_SIZE));
      setNextOffset(proxOffset);
      setHasMore(mais);

      // Espelha a página consolidada no cache após merge (estado segue com update funcional acima).
      void saveAgentCache(agente, {
        sessions: mesclarSessoes(sessoes, recebidas),
        nextOffset: proxOffset,
        hasMore: mais,
      });
    } catch (e) {
      console.error('[SessaoListView] carregar mais:', e);
    } finally {
      setCarregandoMais(false);
    }
  }

  // Indexação sob demanda do conteúdo completo (mensagens + comandos + thinking) ao buscar
  useEffect(() => {
    if (!buscaDebounced || sessoes.length === 0) return;

    const pendentes = [...sessoes]
      .sort((a, b) => getSessionVersion(b) - getSessionVersion(a))
      .filter((sessao) => {
        const cached = transcriptCacheRef.current[sessao.key];
        return !cached || cached.version !== getSessionVersion(sessao);
      });

    if (pendentes.length === 0) return;

    let ativo = true;
    const controller = new AbortController();
    let cursor = 0;
    let concluidas = 0;

    async function worker() {
      while (ativo && !controller.signal.aborted) {
        const idx = cursor;
        cursor += 1;
        if (idx >= pendentes.length) return;

        const sessao = pendentes[idx];
        try {
          const messages = await fetchSessionTranscript(
            sessao,
            controller.signal,
          );
          if (!ativo || controller.signal.aborted) return;
          const entry: IndexedSessionTranscript = {
            version: getSessionVersion(sessao),
            messages,
          };
          transcriptCacheRef.current = {
            ...transcriptCacheRef.current,
            [sessao.key]: entry,
          };
          setTranscriptCache((prev) => ({
            ...prev,
            [sessao.key]: entry,
          }));
        } catch {
          if (!ativo || controller.signal.aborted) return;
        } finally {
          if (ativo && !controller.signal.aborted) {
            concluidas += 1;
            setProgressoBusca({ done: concluidas, total: pendentes.length });
          }
        }
      }
    }

    async function executar() {
      setBuscandoConteudo(true);
      setProgressoBusca({ done: 0, total: pendentes.length });
      const workersCount = Math.min(INDEX_CONCURRENCY, pendentes.length);
      await Promise.all(Array.from({ length: workersCount }, () => worker()));
      if (ativo) {
        setBuscandoConteudo(false);
        setProgressoBusca(null);
      }
    }

    void executar();
    return () => {
      ativo = false;
      controller.abort();
      setBuscandoConteudo(false);
      setProgressoBusca(null);
    };
  }, [buscaDebounced, sessoes]);

  const termoBusca = busca.trim();

  const { filtradas, matchByKey } = useMemo(() => {
    if (!termoBusca) {
      return {
        filtradas: sessoes,
        matchByKey: new Map<string, SessionSearchMatch>(),
      };
    }

    const matches = new Map<string, SessionSearchMatch>();
    const list: SessaoItem[] = [];

    for (const sessao of sessoes) {
      const metaMatch = matchSessionMetadata(sessao, termoBusca);
      const cached = transcriptCache[sessao.key];
      const transcriptMatch = cached
        ? matchSessionTranscript(cached.messages, termoBusca)
        : null;

      // Se achou no conteúdo/comando, guarda o snippet; senão usa o match do nome/preview
      const best =
        metaMatch?.source === 'title'
          ? (transcriptMatch ?? metaMatch)
          : (transcriptMatch ?? metaMatch);

      if (best) {
        matches.set(sessao.key, best);
        list.push(sessao);
      }
    }

    return { filtradas: list, matchByKey: matches };
  }, [sessoes, termoBusca, transcriptCache]);

  function toggleGrupo(grupo: SessaoGrupo) {
    setAbertos((prev) => ({ ...prev, [grupo]: !prev[grupo] }));
  }

  function startRename(sessao: SessaoItem) {
    setErro(null);
    setEditingKey(sessao.key);
    setEditingLabel(sessao.label ?? sessao.title ?? sessao.key);
  }

  function cancelRename() {
    setEditingKey(null);
    setEditingLabel('');
  }

  async function commitRename(sessao: SessaoItem) {
    const nextLabel = editingLabel.trim();
    const currentLabel = (sessao.label ?? sessao.title ?? sessao.key).trim();
    if (!nextLabel || nextLabel === currentLabel) {
      cancelRename();
      return;
    }

    setBusyKey(sessao.key);
    setErro(null);
    try {
      const res = await fetch('/api/sessions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: sessao.key,
          agentId: sessao.agentId || agente,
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

      setSessoes((prev) =>
        prev.map((item) =>
          item.key === sessao.key
            ? { ...item, label: nextLabel, title: nextLabel }
            : item,
        ),
      );
      void upsertCachedSession(agente, { ...sessao, label: nextLabel, title: nextLabel }); // espelha o rename no cache local (write-through)
      onSessionRenamed?.(sessao.key, nextLabel);
      cancelRename();
    } catch (e) {
      setErro(
        `Falha ao renomear sessão: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDelete(sessao: SessaoItem) {
    if (sessao.hasActiveRun || busyKey === sessao.key) return;
    const label = sessao.label ?? sessao.title ?? sessao.key;
    if (
      !window.confirm(
        `Excluir definitivamente a sessão “${label}”? O histórico será arquivado pelo Gateway.`,
      )
    ) {
      return;
    }

    setBusyKey(sessao.key);
    setErro(null);
    try {
      const res = await fetch('/api/sessions', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: sessao.key,
          agentId: sessao.agentId || agente,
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

      const restantes = sessoes.filter((item) => item.key !== sessao.key);
      setSessoes(restantes);
      void removeCachedSession(agente, sessao.key); // espelha a exclusão no cache local (write-through)
      if (editingKey === sessao.key) cancelRename();
      onSessionDeleted?.(sessao.key, pickFirstConversation(restantes));
    } catch (e) {
      setErro(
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
          {buscandoConteudo ? (
            <Loader2 size={14} color="#38bdf8" className="painel-spin" />
          ) : (
            <Search size={15} color="#71717a" />
          )}
          <input
            type="text"
            value={busca}
            onChange={(e) => setBusca(e.target.value)}
            placeholder="Buscar nome, chat ou comando"
            style={styles.searchInput}
          />
          {busca && (
            <button
              type="button"
              onClick={() => setBusca('')}
              style={styles.clearBtn}
              title="Limpar busca"
              aria-label="Limpar busca"
            >
              <X size={13} />
            </button>
          )}
        </div>

        {buscandoConteudo && progressoBusca && (
          <div style={styles.searchProgress}>
            Buscando no conteúdo e comandos… ({progressoBusca.done}/
            {progressoBusca.total})
          </div>
        )}
      </div>

      <button type="button" onClick={onNovoChat} style={styles.newChatBtn}>
        <Plus size={15} />
        <span>Novo chat</span>
      </button>

      {erro && <div style={styles.erro}>{erro}</div>}

      <div style={styles.lista}>
        {carregando && sessoes.length === 0 ? (
          <div style={styles.vazio}>Carregando sessões...</div>
        ) : (
          GRUPOS_ORDEM.map((grupo) => {
            const itens = filtradas.filter((s) => classificarGrupo(s) === grupo);
            const aberto = termoBusca ? itens.length > 0 : abertos[grupo];
            return (
              <div key={grupo} style={styles.grupo}>
                <button
                  type="button"
                  onClick={() => toggleGrupo(grupo)}
                  style={styles.grupoHeader}
                >
                  {aberto ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <span style={styles.grupoTitulo}>{grupo}</span>
                  <span style={styles.badge}>{itens.length}</span>
                </button>

                {aberto && (
                  <div style={styles.itens}>
                    {itens.length === 0 ? (
                      <div style={styles.vazioItem}>Nenhuma sessão</div>
                    ) : (
                      itens.map((sessao) => {
                        const selecionada = sessao.key === selectedId;
                        const label = sessao.label ?? sessao.title ?? sessao.key;
                        const match = matchByKey.get(sessao.key);
                        const isEditing = editingKey === sessao.key;
                        const isBusy = busyKey === sessao.key;
                        const showActions =
                          selecionada || hoveredKey === sessao.key || isBusy;

                        return (
                          <div
                            key={sessao.key}
                            onMouseEnter={() => setHoveredKey(sessao.key)}
                            onMouseLeave={() =>
                              setHoveredKey((prev) =>
                                prev === sessao.key ? null : prev,
                              )
                            }
                            style={{
                              ...styles.itemRow,
                              ...(selecionada ? styles.itemAtivo : {}),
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
                                      void commitRename(sessao);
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
                                  onClick={() => void commitRename(sessao)}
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
                                  onClick={() => onSelectSessao?.(sessao)}
                                  style={{
                                    ...styles.itemSelectBtn,
                                    color: selecionada ? '#38bdf8' : '#d4d4d8',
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
                                        startRename(sessao);
                                      }}
                                      style={styles.actionBtn}
                                      title="Editar nome da sessão"
                                      aria-label="Editar nome da sessão"
                                    >
                                      <Pencil size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isBusy || sessao.hasActiveRun}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleDelete(sessao);
                                      }}
                                      style={{
                                        ...styles.actionBtn,
                                        ...styles.deleteBtn,
                                        ...(isBusy || sessao.hasActiveRun
                                          ? styles.actionBtnDisabled
                                          : {}),
                                      }}
                                      title={
                                        sessao.hasActiveRun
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

        {hasMore && !carregando && (
          <button
            type="button"
            onClick={() => void carregarMaisSessoes()}
            disabled={carregandoMais}
            style={styles.loadMoreBtn}
          >
            {carregandoMais && <Loader2 size={13} className="painel-spin" />}
            <span>
              {carregandoMais ? 'Carregando mais…' : 'Carregar mais sessões'}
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
  erro: {
    fontSize: '12px', color: '#f87171', padding: '6px 8px',
    borderRadius: '6px', backgroundColor: '#2a1215',
  },
  lista: { display: 'flex', flexDirection: 'column', gap: '6px' },
  grupo: { display: 'flex', flexDirection: 'column', gap: '2px' },
  grupoHeader: {
    display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 4px',
    backgroundColor: 'transparent', border: 'none', outline: 'none', color: '#a1a1aa',
    fontSize: '11px', fontWeight: 600, letterSpacing: '0.04em', cursor: 'pointer',
  },
  grupoTitulo: { flex: 1, textAlign: 'left' },
  badge: {
    fontSize: '11px', padding: '1px 6px', borderRadius: '999px',
    backgroundColor: '#18181b', color: '#a1a1aa', border: '1px solid #27272a',
  },
  itens: { display: 'flex', flexDirection: 'column', gap: '2px', paddingLeft: '8px' },
  itemRow: {
    display: 'flex', alignItems: 'center', gap: '4px',
    borderRadius: '6px', border: '1px solid transparent',
    backgroundColor: 'transparent',
    minWidth: 0, overflow: 'hidden',
  },
  itemAtivo: {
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
  vazio: { fontSize: '13px', color: '#71717a', padding: '12px 4px' },
  vazioItem: { fontSize: '12px', color: '#52525b', padding: '4px 10px' },
  loadMoreBtn: {
    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
    marginTop: '6px', padding: '7px 10px', borderRadius: '8px',
    border: '1px solid #27272a', backgroundColor: '#111114',
    color: '#a1a1aa', fontSize: '12px', cursor: 'pointer',
  },
};
