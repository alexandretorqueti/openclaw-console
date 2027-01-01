import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Box as BoxIcon,
  CheckCircle2,
  Cloud,
  Cpu,
  FileText,
  Loader2,
  MessageSquare,
  Monitor,
  Play,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Square,
  Zap,
} from 'lucide-react';
import { fetchProviders, runProviderContainerAction } from './api';
import { ModelParamsModal } from './ModelParamsModal';
import { ProviderLogsDrawer } from './ProviderLogsDrawer';
import {
  formatAgo,
  formatBytes,
  formatCompactTokens,
  formatDuration,
  isProviderActive,
  parseRunSession,
  resolveRunTokPerSec,
  sortProviders,
  type ProviderInfo,
  type ProviderModel,
  type ProviderRun,
  type ProvidersResponse,
} from './schema';

const REFRESH_MS = 20_000;

const LOCATION_LABEL: Record<ProviderModel['location'], string> = {
  vram: 'VRAM',
  ram: 'RAM',
  mixed: 'VRAM+RAM',
  cloud: 'Nuvem',
  unknown: '—',
};

type ProviderFilter = 'all' | 'active' | 'busy';

interface EnrichedRun {
  provider: ProviderInfo;
  run: ProviderRun;
}

interface ProvidersViewProps {
  onOpenSession: (sessionKey: string, agentId?: string) => void;
  onAbortSession?: (sessionKey: string, agentId?: string) => Promise<void> | void;
}

function getContainerStateMeta(state?: string, reachable?: boolean, kind?: ProviderInfo['kind']): {
  label: string;
  tone: 'green' | 'amber' | 'red' | 'neutral';
} {
  if (state === 'running') return { label: 'rodando', tone: 'green' };
  if (state === 'exited' || state === 'dead') return { label: 'parado', tone: 'neutral' };
  if (state === 'paused' || state === 'created' || state === 'restarting') {
    return { label: state, tone: 'amber' };
  }
  if (state) return { label: state, tone: 'red' };
  if (kind === 'cloud') {
    return reachable
      ? { label: 'nuvem ok', tone: 'green' }
      : { label: 'nuvem', tone: 'neutral' };
  }
  return reachable
    ? { label: 'online', tone: 'green' }
    : { label: 'fora do ar', tone: 'red' };
}

function KindIcon({ kind }: { kind: ProviderInfo['kind'] }) {
  if (kind === 'container') return <BoxIcon size={14} color="#38bdf8" />;
  if (kind === 'host-process') return <Monitor size={14} color="#a78bfa" />;
  return <Cloud size={14} color="#60a5fa" />;
}

function kindLabel(kind: ProviderInfo['kind']): string {
  if (kind === 'container') return 'Container';
  if (kind === 'host-process') return 'Host';
  return 'Nuvem';
}

function toneBadgeStyle(tone: 'green' | 'amber' | 'red' | 'neutral'): React.CSSProperties {
  if (tone === 'green') {
    return {
      backgroundColor: '#052e16',
      borderColor: '#15803d',
      color: '#86efac',
    };
  }
  if (tone === 'amber') {
    return {
      backgroundColor: '#422006',
      borderColor: '#a16207',
      color: '#fde047',
    };
  }
  if (tone === 'red') {
    return {
      backgroundColor: '#2a1215',
      borderColor: '#991b1b',
      color: '#fca5a5',
    };
  }
  return {
    backgroundColor: '#18181b',
    borderColor: '#27272a',
    color: '#a1a1aa',
  };
}

function formatRunTiming(run: ProviderRun, now: number): string {
  if (run.state === 'running') {
    if (run.startedAt) return formatDuration(run.startedAt, now);
    if (run.lastActivityAt) return `há ${formatAgo(run.lastActivityAt, now)}`;
    return 'ativo';
  }
  if (run.startedAt && run.endedAt) {
    return formatDuration(run.startedAt, run.endedAt);
  }
  return `há ${formatAgo(run.endedAt ?? run.lastActivityAt ?? now, now)}`;
}

export function ProvidersView({
  onOpenSession,
  onAbortSession,
}: ProvidersViewProps) {
  const [data, setData] = useState<ProvidersResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string>('');
  const [filter, setFilter] = useState<ProviderFilter>('all');
  const [search, setSearch] = useState('');
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [abortingSessionKey, setAbortingSessionKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<{
    provider: ProviderInfo;
    model: ProviderModel;
  } | null>(null);
  const [logTarget, setLogTarget] = useState<{
    providerId: string;
    runKey?: string;
  } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const loadTicketRef = useRef(0);

  const load = useCallback(async (showSpinner = false) => {
    const ticket = ++loadTicketRef.current;
    if (showSpinner) setLoading(true);
    try {
      const next = await fetchProviders();
      if (loadTicketRef.current !== ticket) return;
      setData(next);
      setError(null);
      setNow(Date.now());
    } catch (err) {
      if (loadTicketRef.current !== ticket) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadTicketRef.current === ticket) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const boot = window.setTimeout(() => void load(false), 0);
    const timer = window.setInterval(() => void load(false), REFRESH_MS);
    return () => {
      window.clearTimeout(boot);
      window.clearInterval(timer);
    };
  }, [load]);

  const sortedProviders = useMemo(
    () => sortProviders(data?.providers ?? []),
    [data],
  );

  const allEnrichedRuns = useMemo<EnrichedRun[]>(() => {
    const list: EnrichedRun[] = [];
    for (const provider of sortedProviders) {
      for (const run of provider.runs ?? []) {
        list.push({ provider, run });
      }
    }
    return list;
  }, [sortedProviders]);

  const openRuns = useMemo(
    () =>
      allEnrichedRuns
        .filter((item) => item.run.state === 'running')
        .sort(
          (a, b) =>
            (b.run.lastActivityAt ?? b.run.startedAt ?? 0) -
            (a.run.lastActivityAt ?? a.run.startedAt ?? 0),
        ),
    [allEnrichedRuns],
  );

  // Atualiza relógio a cada 1s enquanto houver alguma sessão rodando
  useEffect(() => {
    if (openRuns.length === 0) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [openRuns.length]);

  const filteredProviders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortedProviders.filter((provider) => {
      if (filter === 'active' && !isProviderActive(provider)) return false;
      if (
        filter === 'busy' &&
        !(provider.runs ?? []).some((r) => r.state === 'running') &&
        (provider.activity?.activeRuns ?? 0) === 0
      ) {
        return false;
      }
      if (!q) return true;
      return (
        provider.id.toLowerCase().includes(q) ||
        (provider.baseUrl ?? '').toLowerCase().includes(q) ||
        (provider.container?.name ?? '').toLowerCase().includes(q) ||
        provider.models.some(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            (m.alias ?? '').toLowerCase().includes(q),
        )
      );
    });
  }, [sortedProviders, filter, search]);

  const effectiveSelectedId = useMemo(() => {
    if (
      selectedId &&
      sortedProviders.some((provider) => provider.id === selectedId)
    ) {
      return selectedId;
    }
    return sortedProviders[0]?.id ?? '';
  }, [selectedId, sortedProviders]);

  const selectedProvider =
    sortedProviders.find((p) => p.id === effectiveSelectedId) ?? null;

  async function handleContainerAction(
    provider: ProviderInfo,
    action: 'start' | 'stop',
  ) {
    setBusyProviderId(provider.id);
    setError(null);
    try {
      await runProviderContainerAction(provider.id, action);
      window.setTimeout(() => void load(false), action === 'start' ? 3500 : 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      window.setTimeout(() => setBusyProviderId(null), 800);
    }
  }

  async function handleAbortRun(run: ProviderRun) {
    if (!onAbortSession) return;
    const { agent } = parseRunSession(run.sessionKey, run.agentId);
    setAbortingSessionKey(run.sessionKey);
    try {
      await onAbortSession(run.sessionKey, agent);
      window.setTimeout(() => void load(false), 1200);
    } finally {
      window.setTimeout(() => setAbortingSessionKey(null), 600);
    }
  }

  const activeProvidersCount = sortedProviders.filter(isProviderActive).length;
  const totalModelsCount = sortedProviders.reduce(
    (sum, p) => sum + p.models.length,
    0,
  );
  const loadedModelsCount = sortedProviders.reduce(
    (sum, p) => sum + p.models.filter((m) => m.loaded === true).length,
    0,
  );
  const activeAgents = Array.from(
    new Set(
      openRuns.map(
        ({ run }) => parseRunSession(run.sessionKey, run.agentId).agent ?? '—',
      ),
    ),
  );

  return (
    <div style={styles.root}>
      {/* Barra superior de telemetria */}
      <div style={styles.topStrip}>
        <div style={styles.kpiRow}>
          <div
            style={{
              ...styles.kpiCard,
              ...(openRuns.length > 0 ? styles.kpiCardLive : {}),
            }}
          >
            <div style={styles.kpiLabel}>
              <Zap
                size={13}
                color={openRuns.length > 0 ? '#4ade80' : '#71717a'}
              />
              <span>Sessões em andamento</span>
            </div>
            <div style={styles.kpiValueRow}>
              <span
                style={{
                  ...styles.kpiValue,
                  color: openRuns.length > 0 ? '#4ade80' : '#f4f4f5',
                }}
              >
                {openRuns.length}
              </span>
              {activeAgents.length > 0 && (
                <span style={styles.kpiMeta}>{activeAgents.join(', ')}</span>
              )}
            </div>
          </div>

          <div style={styles.kpiCard}>
            <div style={styles.kpiLabel}>
              <Server size={13} color="#38bdf8" />
              <span>Providers ativos</span>
            </div>
            <div style={styles.kpiValueRow}>
              <span style={styles.kpiValue}>{activeProvidersCount}</span>
              <span style={styles.kpiMeta}>de {sortedProviders.length}</span>
            </div>
          </div>

          <div style={styles.kpiCard}>
            <div style={styles.kpiLabel}>
              <Cpu size={13} color="#a78bfa" />
              <span>Modelos carregados</span>
            </div>
            <div style={styles.kpiValueRow}>
              <span style={styles.kpiValue}>{loadedModelsCount}</span>
              <span style={styles.kpiMeta}>de {totalModelsCount}</span>
            </div>
          </div>

          <div style={styles.kpiCard}>
            <div style={styles.kpiLabel}>
              <CheckCircle2 size={13} color="#71717a" />
              <span>Chamadas na janela</span>
            </div>
            <div style={styles.kpiValueRow}>
              <span style={styles.kpiValue}>{allEnrichedRuns.length}</span>
            </div>
          </div>
        </div>

        <div style={styles.topActions}>
          {data && !data.docker.available && (
            <span
              style={styles.dockerWarnPill}
              title={
                data.docker.error ??
                'Start/stop desabilitado: socket do Docker indisponível'
              }
            >
              <AlertTriangle size={13} />
              <span>Docker indisponível</span>
            </span>
          )}

          {data && (
            <span style={styles.checkedAt}>
              Atualizado{' '}
              {new Date(data.checkedAt).toLocaleTimeString('pt-BR', {
                hour12: false,
              })}
            </span>
          )}

          <button
            type="button"
            onClick={() => void load(true)}
            disabled={loading}
            style={styles.refreshBtn}
          >
            <RefreshCw
              size={14}
              className={loading ? 'painel-spin' : undefined}
            />
            <span>Atualizar</span>
          </button>
        </div>
      </div>

      {error && (
        <div style={styles.errorBanner}>
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {data && !data.docker.available && (
        <div style={styles.warnBanner}>
          Controle de containers indisponível ({data.docker.error ?? 'socket não montado'}).
          A tela segue em modo consulta para status, modelos, parâmetros e sessões ativas.
        </div>
      )}

      {/* Área principal Master-Detail */}
      <div style={styles.split}>
        {/* Coluna Esquerda: Sessões em andamento + Lista de Providers */}
        <div style={styles.leftColumn}>
          {/* Painel de Sessões em andamento */}
          <section style={styles.livePanel}>
            <div style={styles.sectionHeader}>
              <div style={styles.sectionTitleRow}>
                <Zap
                  size={13}
                  color={openRuns.length > 0 ? '#4ade80' : '#71717a'}
                />
                <span style={styles.sectionTitle}>SESSÕES EM ANDAMENTO</span>
              </div>
              <span
                style={{
                  ...styles.countBadge,
                  ...(openRuns.length > 0 ? styles.countBadgeLive : {}),
                }}
              >
                {openRuns.length}
              </span>
            </div>

            {openRuns.length === 0 ? (
              <div style={styles.emptySmall}>
                Nenhuma sessão processando no momento.
              </div>
            ) : (
              <div style={styles.liveRunsList}>
                {openRuns.map(({ provider, run }) => {
                  const { agent, label } = parseRunSession(
                    run.sessionKey,
                    run.agentId,
                  );
                  const modelShort = run.modelRef
                    ? run.modelRef.split('/').slice(1).join('/') || run.modelRef
                    : undefined;
                  const isAborting = abortingSessionKey === run.sessionKey;
                  const tokRate = resolveRunTokPerSec(run, provider);

                  return (
                    <div
                      key={`${provider.id}:${run.sessionKey}`}
                      style={styles.liveRunCard}
                    >
                      <div style={styles.liveRunTop}>
                        <span className="painel-dot" />
                        <button
                          type="button"
                          onClick={() => onOpenSession(run.sessionKey, agent)}
                          style={styles.liveRunTitleBtn}
                          title={`Abrir sessão: ${run.sessionKey}`}
                        >
                          {agent ? `${agent} · ` : ''}
                          {label}
                        </button>
                        <span style={styles.liveRunTime}>
                          {formatRunTiming(run, now)}
                        </span>
                      </div>

                      <div style={styles.liveRunMeta}>
                        <button
                          type="button"
                          onClick={() => setSelectedId(provider.id)}
                          style={styles.providerLinkPill}
                          title={`Inspecionar provider ${provider.id}`}
                        >
                          {provider.id}
                        </button>
                        {modelShort && (
                          <span style={styles.modelTinyPill} title={run.modelRef}>
                            {modelShort}
                          </span>
                        )}
                        <span
                          style={{
                            ...styles.tokRatePill,
                            ...(tokRate.value != null
                              ? styles.tokRatePillActive
                              : {}),
                          }}
                          title={tokRate.title}
                        >
                          {tokRate.label}
                        </span>
                      </div>

                      <div style={styles.liveRunActions}>
                        <button
                          type="button"
                          onClick={() => onOpenSession(run.sessionKey, agent)}
                          style={styles.miniBtn}
                        >
                          <MessageSquare size={12} />
                          <span>Abrir chat</span>
                        </button>
                        {provider.container && (
                          <button
                            type="button"
                            onClick={() =>
                              setLogTarget({
                                providerId: provider.id,
                                runKey: run.sessionKey,
                              })
                            }
                            style={styles.miniBtn}
                          >
                            <FileText size={12} />
                            <span>Log</span>
                          </button>
                        )}
                        {onAbortSession && (
                          <button
                            type="button"
                            disabled={isAborting}
                            onClick={() => void handleAbortRun(run)}
                            style={styles.miniAbortBtn}
                            title="Parar esta sessão"
                          >
                            {isAborting ? (
                              <Loader2 size={11} className="painel-spin" />
                            ) : (
                              <Square size={10} fill="currentColor" />
                            )}
                            <span>Parar</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Lista de Providers configurados */}
          <section style={styles.providersListPanel}>
            <div style={styles.sectionHeader}>
              <div style={styles.sectionTitleRow}>
                <Server size={13} color="#38bdf8" />
                <span style={styles.sectionTitle}>PROVIDERS CONFIGURADOS</span>
              </div>
              <span style={styles.countBadge}>{filteredProviders.length}</span>
            </div>

            <div style={styles.searchWrap}>
              <Search size={13} color="#71717a" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filtrar provider ou modelo…"
                style={styles.searchInput}
              />
            </div>

            <div style={styles.filterPills}>
              {(
                [
                  ['all', 'Todos'],
                  ['active', 'Ativos'],
                  ['busy', 'Em uso'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setFilter(id)}
                  style={{
                    ...styles.filterPill,
                    ...(filter === id ? styles.filterPillActive : {}),
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <div style={styles.providerListScroll}>
              {loading && !data ? (
                <div style={styles.emptySmall}>Carregando providers…</div>
              ) : filteredProviders.length === 0 ? (
                <div style={styles.emptySmall}>
                  Nenhum provider encontrado com esse filtro.
                </div>
              ) : (
                filteredProviders.map((provider) => {
                  const selected = provider.id === effectiveSelectedId;
                  const runningCount = (provider.runs ?? []).filter(
                    (r) => r.state === 'running',
                  ).length;
                  const loaded = provider.models.filter(
                    (m) => m.loaded === true,
                  ).length;
                  const stateMeta = getContainerStateMeta(
                    provider.container?.state,
                    provider.reachable,
                    provider.kind,
                  );

                  return (
                    <button
                      key={provider.id}
                      type="button"
                      onClick={() => setSelectedId(provider.id)}
                      style={{
                        ...styles.providerItem,
                        ...(selected ? styles.providerItemActive : {}),
                      }}
                    >
                      <div style={styles.providerItemTop}>
                        <div style={styles.providerItemNameWrap}>
                          <KindIcon kind={provider.kind} />
                          <span style={styles.providerItemName}>
                            {provider.id}
                          </span>
                        </div>
                        {runningCount > 0 ? (
                          <span style={styles.runningBadge}>
                            {runningCount} rodando
                          </span>
                        ) : (
                          <span
                            style={{
                              ...styles.smallStatusPill,
                              ...toneBadgeStyle(stateMeta.tone),
                            }}
                          >
                            {stateMeta.label}
                          </span>
                        )}
                      </div>

                      <div style={styles.providerItemSub}>
                        <span>{kindLabel(provider.kind)}</span>
                        <span>·</span>
                        <span>
                          {loaded}/{provider.models.length} modelo
                          {provider.models.length === 1 ? '' : 's'}
                        </span>
                        {provider.activity?.approxTokPerSec != null && (
                          <>
                            <span>·</span>
                            <span style={{ color: '#38bdf8' }}>
                              ≈{provider.activity.approxTokPerSec} tok/s
                            </span>
                          </>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </section>
        </div>

        {/* Coluna Direita: Inspetor detalhado do Provider selecionado */}
        <div style={styles.rightColumn}>
          {loading && !data ? (
            <div style={styles.emptyInspector}>
              <Loader2 size={20} className="painel-spin" color="#38bdf8" />
              <span>Carregando telemetria dos providers…</span>
            </div>
          ) : !selectedProvider ? (
            <div style={styles.emptyInspector}>
              <Server size={22} color="#52525b" />
              <span>
                Nenhum provider configurado em <code>models.providers</code>.
              </span>
            </div>
          ) : (
            <ProviderInspector
              provider={selectedProvider}
              now={now}
              busy={busyProviderId === selectedProvider.id}
              dockerAvailable={Boolean(data?.docker.available)}
              abortingSessionKey={abortingSessionKey}
              onContainerAction={(action) =>
                void handleContainerAction(selectedProvider, action)
              }
              onOpenLogs={(runKey) =>
                setLogTarget({
                  providerId: selectedProvider.id,
                  ...(runKey ? { runKey } : {}),
                })
              }
              onEditModel={(model) =>
                setEditing({ provider: selectedProvider, model })
              }
              onOpenSession={onOpenSession}
              onAbortRun={onAbortSession ? handleAbortRun : undefined}
            />
          )}
        </div>
      </div>

      {editing && (
        <ModelParamsModal
          provider={editing.provider}
          model={editing.model}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            window.setTimeout(() => void load(false), 400);
          }}
        />
      )}

      {logTarget && (
        <ProviderLogsDrawer
          key={`${logTarget.providerId}:${logTarget.runKey ?? ''}`}
          provider={
            sortedProviders.find((p) => p.id === logTarget.providerId) ?? {
              id: logTarget.providerId,
              kind: 'container',
              reachable: false,
              models: [],
            }
          }
          initialRunKey={logTarget.runKey}
          onClose={() => setLogTarget(null)}
        />
      )}
    </div>
  );
}

function ProviderInspector({
  provider,
  now,
  busy,
  dockerAvailable,
  abortingSessionKey,
  onContainerAction,
  onOpenLogs,
  onEditModel,
  onOpenSession,
  onAbortRun,
}: {
  provider: ProviderInfo;
  now: number;
  busy: boolean;
  dockerAvailable: boolean;
  abortingSessionKey: string | null;
  onContainerAction: (action: 'start' | 'stop') => void;
  onOpenLogs: (runKey?: string) => void;
  onEditModel: (model: ProviderModel) => void;
  onOpenSession: (sessionKey: string, agentId?: string) => void;
  onAbortRun?: (run: ProviderRun) => Promise<void>;
}) {
  const container = provider.container;
  const isRunning = container?.state === 'running';
  const stateMeta = getContainerStateMeta(
    container?.state,
    provider.reachable,
    provider.kind,
  );
  const activity = provider.activity;
  const runs = provider.runs ?? [];
  const runningRunsCount = runs.filter((r) => r.state === 'running').length;
  const ctxPct =
    activity && activity.windowTokens > 0
      ? Math.min(100, Math.round((activity.usedTokens / activity.windowTokens) * 100))
      : null;

  return (
    <div style={styles.inspector}>
      {/* Cabeçalho do Provider */}
      <div style={styles.inspectorHeader}>
        <div style={styles.inspectorTitleBlock}>
          <div style={styles.inspectorTitleRow}>
            <KindIcon kind={provider.kind} />
            <h2 style={styles.inspectorTitle}>{provider.id}</h2>
            <span style={styles.neutralTag}>{kindLabel(provider.kind)}</span>
            <span
              style={{
                ...styles.smallStatusPill,
                ...toneBadgeStyle(provider.reachable ? 'green' : 'neutral'),
              }}
            >
              {provider.reachable ? 'alcance ok' : 'sem resposta'}
            </span>
            <span
              style={{
                ...styles.smallStatusPill,
                ...toneBadgeStyle(stateMeta.tone),
              }}
              title={container?.status ?? container?.name}
            >
              {stateMeta.label}
            </span>
          </div>

          <div style={styles.inspectorMetaLine}>
            {provider.api && <span>API: {provider.api}</span>}
            {provider.baseUrl && <span>· {provider.baseUrl}</span>}
            {container?.name && <span>· container: {container.name}</span>}
            {container?.status && <span>({container.status})</span>}
          </div>
          {container?.image && (
            <div style={styles.inspectorImage}>imagem: {container.image}</div>
          )}
        </div>

        <div style={styles.inspectorActions}>
          {container && dockerAvailable && (
            <>
              <button
                type="button"
                disabled={busy || isRunning}
                onClick={() => onContainerAction('start')}
                style={{
                  ...styles.actionBtnPrimary,
                  opacity: busy || isRunning ? 0.45 : 1,
                }}
              >
                {busy ? (
                  <Loader2 size={13} className="painel-spin" />
                ) : (
                  <Play size={13} />
                )}
                <span>Iniciar</span>
              </button>
              <button
                type="button"
                disabled={busy || !isRunning}
                onClick={() => onContainerAction('stop')}
                style={{
                  ...styles.actionBtnDanger,
                  opacity: busy || !isRunning ? 0.45 : 1,
                }}
              >
                {busy ? (
                  <Loader2 size={13} className="painel-spin" />
                ) : (
                  <Square size={12} fill="currentColor" />
                )}
                <span>Parar</span>
              </button>
            </>
          )}

          {container && (
            <button
              type="button"
              onClick={() => onOpenLogs()}
              style={styles.actionBtnSecondary}
            >
              <FileText size={13} />
              <span>Logs ao vivo</span>
            </button>
          )}
        </div>
      </div>

      {/* Telemetria de atividade do provider */}
      {activity &&
        (activity.activeRuns > 0 ||
          activity.sessionsUsing > 0 ||
          activity.approxTokPerSec != null ||
          (activity.kvPct != null && activity.kvPct > 0)) && (
          <div style={styles.telemetryStrip}>
            <div style={styles.telemetryItem}>
              <span style={styles.telemetryLabel}>Execuções ativas</span>
              <span
                style={{
                  ...styles.telemetryValue,
                  color: activity.activeRuns > 0 ? '#4ade80' : '#f4f4f5',
                }}
              >
                {activity.activeRuns}
              </span>
            </div>

            <div style={styles.telemetryItem}>
              <span style={styles.telemetryLabel}>Sessões apontando</span>
              <span style={styles.telemetryValue}>{activity.sessionsUsing}</span>
            </div>

            {activity.approxTokPerSec != null && (
              <div style={styles.telemetryItem}>
                <span style={styles.telemetryLabel}>Throughput</span>
                <span style={{ ...styles.telemetryValue, color: '#38bdf8' }}>
                  ≈{activity.approxTokPerSec} tok/s
                </span>
              </div>
            )}

            {ctxPct !== null && (
              <div style={{ ...styles.telemetryItem, minWidth: '170px', flex: 1 }}>
                <div style={styles.barHeader}>
                  <span style={styles.telemetryLabel}>Contexto</span>
                  <span style={styles.barMeta}>
                    {formatCompactTokens(activity.usedTokens)} /{' '}
                    {formatCompactTokens(activity.windowTokens)} ({ctxPct}%)
                  </span>
                </div>
                <div style={styles.barTrack}>
                  <div
                    style={{
                      ...styles.barFill,
                      width: `${ctxPct}%`,
                      backgroundColor: ctxPct > 85 ? '#f59e0b' : '#38bdf8',
                    }}
                  />
                </div>
              </div>
            )}

            {activity.kvPct != null && activity.kvPct > 0 && (
              <div style={{ ...styles.telemetryItem, minWidth: '140px' }}>
                <div style={styles.barHeader}>
                  <span style={styles.telemetryLabel}>KV-cache</span>
                  <span style={styles.barMeta}>
                    {Math.round(activity.kvPct)}%
                  </span>
                </div>
                <div style={styles.barTrack}>
                  <div
                    style={{
                      ...styles.barFill,
                      width: `${Math.min(100, Math.round(activity.kvPct))}%`,
                      backgroundColor:
                        activity.kvPct > 85 ? '#f59e0b' : '#34d399',
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

      {/* Seção de Chamadas / Sessões neste provider */}
      <div style={styles.detailSection}>
        <div style={styles.detailSectionHeader}>
          <span style={styles.detailSectionTitle}>
            CHAMADAS E SESSÕES NESTE PROVIDER
          </span>
          <span
            style={{
              ...styles.countBadge,
              ...(runningRunsCount > 0 ? styles.countBadgeLive : {}),
            }}
          >
            {runningRunsCount}/{runs.length} em andamento
          </span>
        </div>

        {runs.length === 0 ? (
          <div style={styles.emptyBox}>
            Nenhuma chamada observada neste provider na janela atual.
          </div>
        ) : (
          <div style={styles.runsTable}>
            {runs.map((run) => {
              const { agent, label } = parseRunSession(
                run.sessionKey,
                run.agentId,
              );
              const active = run.state === 'running';
              const modelShort = run.modelRef
                ? run.modelRef.split('/').slice(1).join('/') || run.modelRef
                : undefined;
              const isAborting = abortingSessionKey === run.sessionKey;
              const tokRate = resolveRunTokPerSec(run, provider);

              return (
                <div
                  key={run.sessionKey}
                  style={{
                    ...styles.runRow,
                    ...(active ? styles.runRowActive : {}),
                  }}
                >
                  <div style={styles.runMain} title={run.sessionKey}>
                    {active ? (
                      <Zap size={14} color="#4ade80" />
                    ) : (
                      <CheckCircle2 size={14} color="#71717a" />
                    )}
                    <span
                      style={{
                        ...styles.runName,
                        color: active ? '#f4f4f5' : '#a1a1aa',
                        fontWeight: active ? 600 : 400,
                      }}
                    >
                      {agent ? `${agent} · ` : ''}
                      {label}
                    </span>
                  </div>

                  <div style={styles.runMetaGroup}>
                    {modelShort && (
                      <span style={styles.modelTinyPill} title={run.modelRef}>
                        {modelShort}
                      </span>
                    )}
                    <span
                      style={{
                        ...styles.tokRatePill,
                        ...(tokRate.value != null
                          ? styles.tokRatePillActive
                          : {}),
                      }}
                      title={tokRate.title}
                    >
                      {tokRate.label}
                    </span>
                    {run.usedTokens != null &&
                      run.windowTokens != null &&
                      run.windowTokens > 0 && (
                        <span style={styles.metricTiny}>
                          ctx {formatCompactTokens(run.usedTokens)}/
                          {formatCompactTokens(run.windowTokens)}
                        </span>
                      )}
                    <span style={styles.runTime}>
                      {formatRunTiming(run, now)}
                    </span>

                    <button
                      type="button"
                      onClick={() => onOpenSession(run.sessionKey, agent)}
                      style={styles.miniBtn}
                      title="Abrir esta conversa"
                    >
                      <MessageSquare size={12} />
                      <span>Chat</span>
                    </button>

                    {container && (
                      <button
                        type="button"
                        onClick={() => onOpenLogs(run.sessionKey)}
                        style={styles.miniBtn}
                        title="Filtrar log do container pela janela desta chamada"
                      >
                        <FileText size={12} />
                        <span>Log</span>
                      </button>
                    )}

                    {active && onAbortRun && (
                      <button
                        type="button"
                        disabled={isAborting}
                        onClick={() => void onAbortRun(run)}
                        style={styles.miniAbortBtn}
                        title="Parar esta sessão"
                      >
                        {isAborting ? (
                          <Loader2 size={11} className="painel-spin" />
                        ) : (
                          <Square size={10} fill="currentColor" />
                        )}
                        <span>Parar</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Seção de Modelos configurados */}
      <div style={styles.detailSection}>
        <div style={styles.detailSectionHeader}>
          <span style={styles.detailSectionTitle}>MODELOS CONFIGURADOS</span>
          <span style={styles.countBadge}>{provider.models.length}</span>
        </div>

        {provider.models.length === 0 ? (
          <div style={styles.emptyBox}>
            Nenhum modelo declarado na configuração deste provider.
          </div>
        ) : (
          <div style={styles.modelsGrid}>
            {provider.models.map((model) => {
              const paramEntries = Object.entries(model.params ?? {});
              return (
                <div key={model.id} style={styles.modelCard}>
                  <div style={styles.modelTop}>
                    <div style={styles.modelNameBlock}>
                      <div style={styles.modelName}>
                        {model.alias ?? model.id}
                      </div>
                      {model.alias && (
                        <div style={styles.modelId}>{model.id}</div>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => onEditModel(model)}
                      style={styles.editParamsBtn}
                      title="Editar parâmetros de runtime deste modelo"
                    >
                      <SlidersHorizontal size={13} />
                      <span>Parâmetros</span>
                    </button>
                  </div>

                  <div style={styles.modelBadges}>
                    {model.loaded === true && (
                      <span
                        style={{
                          ...styles.smallStatusPill,
                          ...toneBadgeStyle('green'),
                        }}
                      >
                        carregado
                      </span>
                    )}
                    {model.loaded === false && (
                      <span
                        style={{
                          ...styles.smallStatusPill,
                          ...toneBadgeStyle('neutral'),
                        }}
                      >
                        descarregado
                      </span>
                    )}
                    {model.loaded === null && (
                      <span
                        style={{
                          ...styles.smallStatusPill,
                          ...toneBadgeStyle('neutral'),
                        }}
                      >
                        backend não informa
                      </span>
                    )}
                    {model.busy && (
                      <span style={styles.runningBadge}>gerando</span>
                    )}
                    <span style={styles.neutralTag}>
                      {LOCATION_LABEL[model.location]}
                    </span>
                    {model.sizeBytes !== undefined && (
                      <span style={styles.modelMetaText}>
                        {formatBytes(model.sizeBytes)}
                      </span>
                    )}
                    {model.contextWindow !== undefined && (
                      <span style={styles.modelMetaText}>
                        ctx {formatCompactTokens(model.contextWindow)}
                      </span>
                    )}
                  </div>

                  {paramEntries.length > 0 && (
                    <div style={styles.paramsWrap}>
                      {paramEntries.map(([key, val]) => (
                        <span key={key} style={styles.paramChip}>
                          {key}: {String(val)}
                        </span>
                      ))}
                    </div>
                  )}

                  {model.launchArgs && model.launchArgs.length > 0 && (
                    <details style={styles.launchDetails}>
                      <summary style={styles.launchSummary}>
                        Argumentos de carga do container
                      </summary>
                      <pre style={styles.launchCode}>
                        {model.launchArgs.join(' ')}
                      </pre>
                    </details>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    height: '100%',
    minHeight: 0,
    minWidth: 0,
    overflow: 'hidden',
  },
  topStrip: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    flexWrap: 'wrap',
    flexShrink: 0,
  },
  kpiRow: {
    display: 'flex',
    alignItems: 'stretch',
    gap: '10px',
    flexWrap: 'wrap',
    flex: 1,
    minWidth: 0,
  },
  kpiCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    padding: '8px 12px',
    borderRadius: '10px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    minWidth: '148px',
  },
  kpiCardLive: {
    borderColor: '#15803d',
    backgroundColor: '#052e1655',
  },
  kpiLabel: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: '11px',
    color: '#a1a1aa',
  },
  kpiValueRow: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '6px',
  },
  kpiValue: {
    fontSize: '18px',
    fontWeight: 700,
    color: '#f4f4f5',
    fontVariantNumeric: 'tabular-nums',
  },
  kpiMeta: {
    fontSize: '11px',
    color: '#71717a',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    maxWidth: '160px',
  },
  topActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    flexShrink: 0,
  },
  dockerWarnPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '5px 9px',
    borderRadius: '999px',
    border: '1px solid #a16207',
    backgroundColor: '#422006',
    color: '#fde047',
    fontSize: '11px',
    fontWeight: 500,
  },
  checkedAt: {
    fontSize: '11px',
    color: '#71717a',
    fontVariantNumeric: 'tabular-nums',
  },
  refreshBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 12px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#f4f4f5',
    fontSize: '12px',
    fontWeight: 500,
    cursor: 'pointer',
  },
  errorBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '8px 12px',
    borderRadius: '8px',
    border: '1px solid #7f1d1d',
    backgroundColor: '#2a1215',
    color: '#fca5a5',
    fontSize: '12px',
    flexShrink: 0,
  },
  warnBanner: {
    padding: '8px 12px',
    borderRadius: '8px',
    border: '1px solid #854d0e',
    backgroundColor: '#42200666',
    color: '#fde68a',
    fontSize: '12px',
    flexShrink: 0,
  },
  split: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    display: 'flex',
    gap: '14px',
    overflow: 'hidden',
  },
  leftColumn: {
    width: '340px',
    flexShrink: 0,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    overflow: 'hidden',
  },
  livePanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    padding: '12px',
    borderRadius: '12px',
    border: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
    maxHeight: '42%',
    overflowY: 'auto',
    flexShrink: 0,
  },
  providersListPanel: {
    flex: 1,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    padding: '12px',
    borderRadius: '12px',
    border: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
    overflow: 'hidden',
  },
  sectionHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    flexShrink: 0,
  },
  sectionTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
  },
  sectionTitle: {
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.05em',
    color: '#a1a1aa',
  },
  countBadge: {
    fontSize: '11px',
    fontWeight: 600,
    padding: '1px 7px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#a1a1aa',
  },
  countBadgeLive: {
    borderColor: '#15803d',
    backgroundColor: '#052e16',
    color: '#86efac',
  },
  emptySmall: {
    fontSize: '12px',
    color: '#71717a',
    padding: '6px 2px',
  },
  liveRunsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  liveRunCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    padding: '9px 10px',
    borderRadius: '9px',
    border: '1px solid #14532d',
    backgroundColor: '#071a10',
  },
  liveRunTop: {
    display: 'flex',
    alignItems: 'center',
    gap: '7px',
    minWidth: 0,
  },
  liveRunTitleBtn: {
    flex: 1,
    minWidth: 0,
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: '#f4f4f5',
    fontSize: '12px',
    fontWeight: 600,
    textAlign: 'left',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    cursor: 'pointer',
  },
  liveRunTime: {
    fontSize: '11px',
    color: '#86efac',
    fontVariantNumeric: 'tabular-nums',
    flexShrink: 0,
  },
  liveRunMeta: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
  },
  providerLinkPill: {
    padding: '1px 6px',
    borderRadius: '5px',
    border: '1px solid #0369a1',
    backgroundColor: '#082f49',
    color: '#bae6fd',
    fontSize: '11px',
    cursor: 'pointer',
  },
  modelTinyPill: {
    padding: '1px 6px',
    borderRadius: '5px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    fontSize: '11px',
    maxWidth: '170px',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  metricTiny: {
    fontSize: '11px',
    color: '#a1a1aa',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  liveRunActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    marginTop: '2px',
  },
  miniBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '3px 8px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#e4e4e7',
    fontSize: '11px',
    cursor: 'pointer',
  },
  miniAbortBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '3px 8px',
    borderRadius: '6px',
    border: '1px solid #991b1b',
    backgroundColor: '#450a0a',
    color: '#fecaca',
    fontSize: '11px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  searchWrap: {
    display: 'flex',
    alignItems: 'center',
    gap: '7px',
    padding: '7px 9px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    flexShrink: 0,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    border: 'none',
    outline: 'none',
    backgroundColor: 'transparent',
    color: '#f4f4f5',
    fontSize: '12px',
  },
  filterPills: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexShrink: 0,
  },
  filterPill: {
    padding: '4px 9px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    backgroundColor: 'transparent',
    color: '#a1a1aa',
    fontSize: '11px',
    cursor: 'pointer',
  },
  filterPillActive: {
    borderColor: '#0284c7',
    backgroundColor: '#082f49',
    color: '#bae6fd',
  },
  providerListScroll: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  providerItem: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    padding: '9px 10px',
    borderRadius: '9px',
    border: '1px solid transparent',
    backgroundColor: '#111114',
    color: '#e4e4e7',
    textAlign: 'left',
    cursor: 'pointer',
    flexShrink: 0,
  },
  providerItemActive: {
    borderColor: '#0284c7',
    backgroundColor: '#101b27',
  },
  providerItemTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
  },
  providerItemNameWrap: {
    display: 'flex',
    alignItems: 'center',
    gap: '7px',
    minWidth: 0,
  },
  providerItemName: {
    fontSize: '13px',
    fontWeight: 600,
    color: '#f4f4f5',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  providerItemSub: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: '11px',
    color: '#71717a',
    flexWrap: 'wrap',
  },
  runningBadge: {
    fontSize: '10px',
    fontWeight: 700,
    padding: '2px 7px',
    borderRadius: '999px',
    border: '1px solid #15803d',
    backgroundColor: '#052e16',
    color: '#4ade80',
    whiteSpace: 'nowrap',
  },
  smallStatusPill: {
    fontSize: '10px',
    fontWeight: 600,
    padding: '2px 7px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    whiteSpace: 'nowrap',
  },
  neutralTag: {
    fontSize: '11px',
    padding: '2px 7px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
  },
  rightColumn: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    borderRadius: '12px',
    border: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
  },
  emptyInspector: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '10px',
    color: '#71717a',
    fontSize: '13px',
    padding: '24px',
  },
  inspector: {
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    padding: '16px',
  },
  inspectorHeader: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '12px',
    flexWrap: 'wrap',
    paddingBottom: '14px',
    borderBottom: '1px solid #27272a',
  },
  inspectorTitleBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: '5px',
    minWidth: 0,
    flex: 1,
  },
  inspectorTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  inspectorTitle: {
    margin: 0,
    fontSize: '18px',
    fontWeight: 700,
    color: '#f4f4f5',
  },
  inspectorMetaLine: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
    fontSize: '12px',
    color: '#a1a1aa',
    wordBreak: 'break-all',
  },
  inspectorImage: {
    fontSize: '11px',
    color: '#71717a',
    fontFamily: 'monospace',
    wordBreak: 'break-all',
  },
  tokRatePill: {
    display: 'inline-flex',
    alignItems: 'center',
    fontSize: '11px',
    fontFamily: 'monospace',
    fontWeight: 600,
    padding: '1px 7px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#71717a',
    whiteSpace: 'nowrap',
  },
  tokRatePillActive: {
    borderColor: '#0369a1',
    backgroundColor: '#082f49',
    color: '#7dd3fc',
  },
  inspectorActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  actionBtnPrimary: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 12px',
    borderRadius: '8px',
    border: 'none',
    backgroundColor: '#0284c7',
    color: '#ffffff',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  actionBtnDanger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 12px',
    borderRadius: '8px',
    border: '1px solid #ef4444',
    backgroundColor: '#7f1d1d',
    color: '#fecaca',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  actionBtnSecondary: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 12px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#e4e4e7',
    fontSize: '12px',
    fontWeight: 500,
    cursor: 'pointer',
  },
  telemetryStrip: {
    display: 'flex',
    alignItems: 'center',
    gap: '16px',
    flexWrap: 'wrap',
    padding: '12px 14px',
    borderRadius: '10px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
  },
  telemetryItem: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
  },
  telemetryLabel: {
    fontSize: '11px',
    color: '#71717a',
  },
  telemetryValue: {
    fontSize: '15px',
    fontWeight: 700,
    color: '#f4f4f5',
    fontVariantNumeric: 'tabular-nums',
  },
  barHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
  },
  barMeta: {
    fontSize: '11px',
    color: '#d4d4d8',
    fontVariantNumeric: 'tabular-nums',
  },
  barTrack: {
    width: '100%',
    height: '6px',
    borderRadius: '999px',
    backgroundColor: '#18181b',
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    borderRadius: '999px',
    transition: 'width 0.3s ease',
  },
  detailSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
  },
  detailSectionHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
  },
  detailSectionTitle: {
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.05em',
    color: '#a1a1aa',
  },
  emptyBox: {
    padding: '14px',
    borderRadius: '9px',
    border: '1px dashed #27272a',
    color: '#71717a',
    fontSize: '12px',
  },
  runsTable: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  runRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    flexWrap: 'wrap',
    padding: '9px 12px',
    borderRadius: '9px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
  },
  runRowActive: {
    borderColor: '#15803d',
    backgroundColor: '#071a10',
  },
  runMain: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    minWidth: 0,
    flex: 1,
  },
  runName: {
    fontSize: '13px',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  runMetaGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  runTime: {
    fontSize: '11px',
    color: '#a1a1aa',
    fontVariantNumeric: 'tabular-nums',
    minWidth: '42px',
    textAlign: 'right',
  },
  modelsGrid: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  modelCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    padding: '12px',
    borderRadius: '10px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
  },
  modelTop: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '10px',
  },
  modelNameBlock: {
    minWidth: 0,
    flex: 1,
  },
  modelName: {
    fontSize: '13px',
    fontWeight: 600,
    color: '#f4f4f5',
    wordBreak: 'break-all',
  },
  modelId: {
    fontSize: '11px',
    color: '#71717a',
    marginTop: '2px',
    wordBreak: 'break-all',
  },
  editParamsBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '5px 10px',
    borderRadius: '7px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    fontSize: '12px',
    cursor: 'pointer',
    flexShrink: 0,
  },
  modelBadges: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
  },
  modelMetaText: {
    fontSize: '11px',
    color: '#a1a1aa',
  },
  paramsWrap: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
  },
  paramChip: {
    fontSize: '11px',
    padding: '2px 7px',
    borderRadius: '6px',
    backgroundColor: '#09090b',
    border: '1px solid #27272a',
    color: '#a1a1aa',
    fontFamily: 'monospace',
  },
  launchDetails: {
    borderTop: '1px solid #27272a',
    paddingTop: '6px',
  },
  launchSummary: {
    fontSize: '11px',
    color: '#71717a',
    cursor: 'pointer',
  },
  launchCode: {
    margin: '6px 0 0',
    padding: '8px',
    borderRadius: '6px',
    backgroundColor: '#09090b',
    color: '#a1a1aa',
    fontSize: '11px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
  },
};
