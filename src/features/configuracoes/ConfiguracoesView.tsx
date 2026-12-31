import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Clock,
  Cpu,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  Sliders,
  Trash2,
} from 'lucide-react';
import {
  fetchOpenClawConfig,
  fetchWatchdogState,
  saveOpenClawConfig,
  saveWatchdogConfig,
} from './api';
import {
  formatSecondsHuman,
  formatTokensHuman,
  type OpenClawConfigResponse,
  type UpdateOpenClawConfigRequest,
  type WatchdogConfig,
  type WatchdogEvent,
  type WatchdogState,
} from './schema';

type SettingsTab = 'openclaw' | 'guardiao';

interface ModelLimitDraft {
  contextWindow: number | null;
  maxTokens: number | null;
}

interface OpenClawDraft {
  maxConcurrent: number;
  timeoutSeconds: number;
  primaryModel: string;
  fallbackModels: string[];
  imageModel: string;
  toolResultMaxChars: number;
  userTimezone: string;
  compaction: OpenClawConfigResponse['compaction'];
  providerTimeouts: Record<string, number | null>;
  modelLimits: Record<string, ModelLimitDraft>;
}

const TIMEOUT_PRESETS = [
  { label: '10m', seconds: 600 },
  { label: '30m', seconds: 1800 },
  { label: '1h', seconds: 3600 },
  { label: '3h', seconds: 10800 },
];

const MAX_TOKENS_PRESETS = [
  { label: '8k', tokens: 8192 },
  { label: '16k', tokens: 16384 },
  { label: '32k', tokens: 32768 },
  { label: '64k', tokens: 65536 },
];

const CONCURRENCY_PRESETS = [3, 6, 8, 12];

const WATCHDOG_ACTION_META: Record<
  WatchdogEvent['action'],
  { label: string; bg: string; border: string; color: string }
> = {
  'loop-abort': {
    label: 'Loop interrompido',
    bg: '#2a1215',
    border: '#991b1b',
    color: '#fca5a5',
  },
  'loop-detected': {
    label: 'Loop sinalizado',
    bg: '#422006',
    border: '#a16207',
    color: '#fde047',
  },
  'error-resume': {
    label: 'Continuação enviada',
    bg: '#052e16',
    border: '#15803d',
    color: '#86efac',
  },
  'error-resume-skipped': {
    label: 'Continuação pulada',
    bg: '#18181b',
    border: '#27272a',
    color: '#a1a1aa',
  },
  'context-warning': {
    label: 'Contexto podado',
    bg: '#082f49',
    border: '#0369a1',
    color: '#bae6fd',
  },
};

function draftFromConfig(cfg: OpenClawConfigResponse): OpenClawDraft {
  const providerTimeouts: Record<string, number | null> = {};
  const modelLimits: Record<string, ModelLimitDraft> = {};
  for (const p of cfg.providers) {
    providerTimeouts[p.id] = p.timeoutSeconds;
    for (const m of p.models) {
      modelLimits[`${p.id}/${m.id}`] = {
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
      };
    }
  }
  return {
    maxConcurrent: cfg.maxConcurrent,
    timeoutSeconds: cfg.timeoutSeconds,
    primaryModel: cfg.primaryModel,
    fallbackModels: [...cfg.fallbackModels],
    imageModel: cfg.imageModel,
    toolResultMaxChars: cfg.toolResultMaxChars,
    userTimezone: cfg.userTimezone,
    compaction: { ...cfg.compaction },
    providerTimeouts,
    modelLimits,
  };
}

export function ConfiguracoesView() {
  const [activeTab, setActiveTab] = useState<SettingsTab>('openclaw');

  return (
    <div style={styles.root}>
      {/* Cabeçalho com abas */}
      <div style={styles.tabsBar} role="tablist" aria-label="Abas de configurações">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'openclaw'}
          onClick={() => setActiveTab('openclaw')}
          style={{
            ...styles.tabBtn,
            ...(activeTab === 'openclaw' ? styles.tabBtnActive : {}),
          }}
        >
          <Sliders size={14} />
          <span>OpenClaw</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'guardiao'}
          onClick={() => setActiveTab('guardiao')}
          style={{
            ...styles.tabBtn,
            ...(activeTab === 'guardiao' ? styles.tabBtnActive : {}),
          }}
        >
          <Shield size={14} />
          <span>Guardião</span>
        </button>
      </div>

      <div style={styles.tabBody}>
        {activeTab === 'openclaw' ? <OpenClawSettingsTab /> : <WatchdogSettingsTab />}
      </div>
    </div>
  );
}

function OpenClawSettingsTab() {
  const [config, setConfig] = useState<OpenClawConfigResponse | null>(null);
  const [draft, setDraft] = useState<OpenClawDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newFallback, setNewFallback] = useState('');

  const load = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const next = await fetchOpenClawConfig();
      setConfig(next);
      setDraft(draftFromConfig(next));
      setError(null);
      setSavedNotice(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(false), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const isDirty = Boolean(
    config &&
      draft &&
      JSON.stringify(draft) !== JSON.stringify(draftFromConfig(config)),
  );

  async function handleSave() {
    if (!draft || !isDirty) return;
    setSaving(true);
    setError(null);
    setSavedNotice(false);
    try {
      const payload: UpdateOpenClawConfigRequest = {
        maxConcurrent: draft.maxConcurrent,
        timeoutSeconds: draft.timeoutSeconds,
        primaryModel: draft.primaryModel,
        fallbackModels: draft.fallbackModels,
        imageModel: draft.imageModel,
        toolResultMaxChars: draft.toolResultMaxChars,
        userTimezone: draft.userTimezone,
        compaction: draft.compaction,
        providerTimeouts: draft.providerTimeouts,
        modelLimits: draft.modelLimits,
      };
      const updated = await saveOpenClawConfig(payload);
      setConfig(updated);
      setDraft(draftFromConfig(updated));
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function handleDiscard() {
    if (!config) return;
    setDraft(draftFromConfig(config));
    setError(null);
    setSavedNotice(false);
  }

  function moveFallback(index: number, delta: -1 | 1) {
    setDraft((curr) => {
      if (!curr) return curr;
      const target = index + delta;
      if (target < 0 || target >= curr.fallbackModels.length) return curr;
      const list = [...curr.fallbackModels];
      const [item] = list.splice(index, 1);
      list.splice(target, 0, item);
      return { ...curr, fallbackModels: list };
    });
    setSavedNotice(false);
  }

  function removeFallback(index: number) {
    setDraft((curr) =>
      curr
        ? {
            ...curr,
            fallbackModels: curr.fallbackModels.filter((_, i) => i !== index),
          }
        : curr,
    );
    setSavedNotice(false);
  }

  function addFallback() {
    const ref = newFallback.trim();
    if (!ref || !draft) return;
    if (draft.fallbackModels.includes(ref)) {
      setNewFallback('');
      return;
    }
    setDraft((curr) =>
      curr ? { ...curr, fallbackModels: [...curr.fallbackModels, ref] } : curr,
    );
    setNewFallback('');
    setSavedNotice(false);
  }

  if (loading && !draft) {
    return (
      <div style={styles.centerState}>
        <Loader2 size={18} className="painel-spin" color="#38bdf8" />
        <span>Carregando configuração do OpenClaw…</span>
      </div>
    );
  }

  if (!config || !draft) {
    return (
      <div style={styles.centerState}>
        <AlertTriangle size={20} color="#f87171" />
        <span>{error ?? 'Não foi possível ler a configuração do OpenClaw.'}</span>
        <button
          type="button"
          onClick={() => void load(true)}
          style={styles.secondaryBtn}
        >
          <RefreshCw size={14} />
          <span>Tentar novamente</span>
        </button>
      </div>
    );
  }

  const availableFallbackChoices = config.models.filter(
    (m) => !draft.fallbackModels.includes(m.ref),
  );

  return (
    <div style={styles.tabContent}>
      {/* Barra de ações */}
      <div style={styles.actionBar}>
        <div>
          <div style={styles.sectionHeading}>Configurações do OpenClaw Gateway</div>
          <div style={styles.sectionSub}>
            Alterações são validadas e gravadas via <code>openclaw config set</code>{' '}
            com hot-reload (sem reiniciar o Gateway).
          </div>
        </div>

        <div style={styles.actionButtons}>
          {savedNotice && (
            <span style={styles.savedPill}>
              <Check size={13} />
              <span>Salvo (hot-reload)</span>
            </span>
          )}

          <button
            type="button"
            disabled={loading || saving}
            onClick={() => void load(true)}
            style={styles.secondaryBtn}
          >
            <RefreshCw
              size={14}
              className={loading ? 'painel-spin' : undefined}
            />
            <span>Recarregar</span>
          </button>

          {isDirty && (
            <button
              type="button"
              disabled={saving}
              onClick={handleDiscard}
              style={styles.secondaryBtn}
            >
              <RotateCcw size={14} />
              <span>Descartar</span>
            </button>
          )}

          <button
            type="button"
            disabled={!isDirty || saving}
            onClick={() => void handleSave()}
            style={{
              ...styles.primaryBtn,
              opacity: !isDirty || saving ? 0.5 : 1,
            }}
          >
            {saving ? (
              <Loader2 size={14} className="painel-spin" />
            ) : (
              <Save size={14} />
            )}
            <span>{saving ? 'Salvando…' : 'Salvar alterações'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div style={styles.errorBanner}>
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {/* Card 1: Concorrência e Timeout Global */}
      <section style={styles.card}>
        <div style={styles.cardHeader}>
          <Layers size={15} color="#38bdf8" />
          <div>
            <div style={styles.cardTitle}>Concorrência e Timeout Global</div>
            <div style={styles.cardSub}>
              Controla quantas sessões executam ao mesmo tempo no <code>lane=main</code>{' '}
              e o tempo máximo padrão de um turno de agente.
            </div>
          </div>
        </div>

        <div style={styles.twoCols}>
          <div style={styles.fieldGroup}>
            <label style={styles.label}>
              Agentes em paralelo (<code>agents.defaults.maxConcurrent</code>)
            </label>
            <div style={styles.inputWithPresets}>
              <input
                type="number"
                min={1}
                max={32}
                value={draft.maxConcurrent}
                onChange={(e) => {
                  const val = Math.max(1, Math.min(32, Number(e.target.value) || 1));
                  setDraft((curr) =>
                    curr ? { ...curr, maxConcurrent: Math.round(val) } : curr,
                  );
                  setSavedNotice(false);
                }}
                style={{ ...styles.numberInput, width: '90px' }}
              />
              <div style={styles.presetsRow}>
                {CONCURRENCY_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => {
                      setDraft((curr) =>
                        curr ? { ...curr, maxConcurrent: n } : curr,
                      );
                      setSavedNotice(false);
                    }}
                    style={{
                      ...styles.presetBtn,
                      ...(draft.maxConcurrent === n ? styles.presetBtnActive : {}),
                    }}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
            <span style={styles.helper}>
              Evita que tarefas lentas (CPU/nuvem) travem chats em GPUs ociosas.
            </span>
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>
              Timeout global por turno (<code>agents.defaults.timeoutSeconds</code>)
            </label>
            <div style={styles.inputWithPresets}>
              <input
                type="number"
                min={30}
                max={86400}
                step={60}
                value={draft.timeoutSeconds}
                onChange={(e) => {
                  const val = Math.max(
                    30,
                    Math.min(86400, Number(e.target.value) || 30),
                  );
                  setDraft((curr) =>
                    curr ? { ...curr, timeoutSeconds: Math.round(val) } : curr,
                  );
                  setSavedNotice(false);
                }}
                style={{ ...styles.numberInput, width: '110px' }}
              />
              <span style={styles.humanBadge}>
                {formatSecondsHuman(draft.timeoutSeconds)}
              </span>
              <div style={styles.presetsRow}>
                {TIMEOUT_PRESETS.map((p) => (
                  <button
                    key={p.seconds}
                    type="button"
                    onClick={() => {
                      setDraft((curr) =>
                        curr ? { ...curr, timeoutSeconds: p.seconds } : curr,
                      );
                      setSavedNotice(false);
                    }}
                    style={{
                      ...styles.presetBtn,
                      ...(draft.timeoutSeconds === p.seconds
                        ? styles.presetBtnActive
                        : {}),
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <span style={styles.helper}>
              Tempo máximo (em segundos) que um turno de agente pode permanecer ativo.
            </span>
          </div>
        </div>
      </section>

      {/* Card 2: Timeouts, Contexto e Max Tokens por Provider / Modelo */}
      <section style={styles.card}>
        <div style={styles.cardHeader}>
          <Clock size={15} color="#38bdf8" />
          <div>
            <div style={styles.cardTitle}>
              Providers e Limites de Modelos (Timeout, Contexto e Max Tokens)
            </div>
            <div style={styles.cardSub}>
              Ajuste o timeout HTTP/stream por provider e a janela de contexto (
              <code>contextWindow</code>) + limite de saída (
              <code>maxTokens</code>) de cada modelo.
            </div>
          </div>
        </div>

        <div style={styles.providerTable}>
          {config.providers.map((provider) => {
            const val = draft.providerTimeouts[provider.id] ?? null;
            return (
              <div key={provider.id} style={styles.providerBlock}>
                <div style={styles.providerRow}>
                  <div style={styles.providerInfo}>
                    <div style={styles.providerTitleRow}>
                      <span style={styles.providerId}>{provider.id}</span>
                      <span style={styles.miniTag}>
                        {provider.modelCount} modelo
                        {provider.modelCount === 1 ? '' : 's'}
                      </span>
                      {provider.api && (
                        <span style={styles.miniTagMuted}>{provider.api}</span>
                      )}
                    </div>
                    {provider.baseUrl && (
                      <div style={styles.providerUrl}>{provider.baseUrl}</div>
                    )}
                  </div>

                  <div style={styles.providerControl}>
                    <span style={styles.controlLabel}>Timeout (s)</span>
                    <input
                      type="number"
                      min={10}
                      max={86400}
                      step={60}
                      placeholder="padrão"
                      value={val ?? ''}
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        const nextVal =
                          raw === ''
                            ? null
                            : Math.max(
                                10,
                                Math.min(86400, Math.round(Number(raw))),
                              );
                        setDraft((curr) =>
                          curr
                            ? {
                                ...curr,
                                providerTimeouts: {
                                  ...curr.providerTimeouts,
                                  [provider.id]: Number.isFinite(nextVal)
                                    ? nextVal
                                    : null,
                                },
                              }
                            : curr,
                        );
                        setSavedNotice(false);
                      }}
                      style={{ ...styles.numberInput, width: '96px' }}
                      aria-label={`Timeout em segundos do provider ${provider.id}`}
                    />
                    <span style={styles.humanBadge}>
                      {formatSecondsHuman(val)}
                    </span>
                    <div style={styles.presetsRow}>
                      {TIMEOUT_PRESETS.map((p) => (
                        <button
                          key={p.seconds}
                          type="button"
                          onClick={() => {
                            setDraft((curr) =>
                              curr
                                ? {
                                    ...curr,
                                    providerTimeouts: {
                                      ...curr.providerTimeouts,
                                      [provider.id]: p.seconds,
                                    },
                                  }
                                : curr,
                            );
                            setSavedNotice(false);
                          }}
                          style={{
                            ...styles.presetBtn,
                            ...(val === p.seconds ? styles.presetBtnActive : {}),
                          }}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {provider.models.length > 0 && (
                  <div style={styles.modelLimitsList}>
                    {provider.models.map((model) => {
                      const ref = `${provider.id}/${model.id}`;
                      const limits = draft.modelLimits[ref] ?? {
                        contextWindow: model.contextWindow,
                        maxTokens: model.maxTokens,
                      };
                      const updateModelLimit = (
                        patch: Partial<ModelLimitDraft>,
                      ) => {
                        setDraft((curr) =>
                          curr
                            ? {
                                ...curr,
                                modelLimits: {
                                  ...curr.modelLimits,
                                  [ref]: {
                                    contextWindow: limits.contextWindow,
                                    maxTokens: limits.maxTokens,
                                    ...patch,
                                  },
                                },
                              }
                            : curr,
                        );
                        setSavedNotice(false);
                      };

                      return (
                        <div key={ref} style={styles.modelLimitRow}>
                          <div style={styles.modelLimitName} title={ref}>
                            <span style={styles.modelLimitId}>{model.id}</span>
                            {model.name && model.name !== model.id && (
                              <span style={styles.miniTagMuted}>
                                {model.name}
                              </span>
                            )}
                          </div>

                          <div style={styles.modelLimitControls}>
                            <div style={styles.limitInputGroup}>
                              <span style={styles.controlLabel}>Contexto</span>
                              <input
                                type="number"
                                min={1024}
                                max={4000000}
                                step={4096}
                                placeholder="padrão"
                                value={limits.contextWindow ?? ''}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const nextVal =
                                    raw === ''
                                      ? null
                                      : Math.max(
                                          1024,
                                          Math.min(
                                            4_000_000,
                                            Math.round(Number(raw)),
                                          ),
                                        );
                                  updateModelLimit({
                                    contextWindow: Number.isFinite(nextVal)
                                      ? nextVal
                                      : null,
                                  });
                                }}
                                style={{ ...styles.numberInput, width: '104px' }}
                                aria-label={`Contexto (contextWindow) do modelo ${ref}`}
                              />
                              <span style={styles.humanBadge}>
                                {formatTokensHuman(limits.contextWindow)}
                              </span>
                            </div>

                            <div style={styles.limitInputGroup}>
                              <span style={styles.controlLabel}>Max tokens</span>
                              <input
                                type="number"
                                min={256}
                                max={500000}
                                step={1024}
                                placeholder="padrão"
                                value={limits.maxTokens ?? ''}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const nextVal =
                                    raw === ''
                                      ? null
                                      : Math.max(
                                          256,
                                          Math.min(
                                            500_000,
                                            Math.round(Number(raw)),
                                          ),
                                        );
                                  updateModelLimit({
                                    maxTokens: Number.isFinite(nextVal)
                                      ? nextVal
                                      : null,
                                  });
                                }}
                                style={{ ...styles.numberInput, width: '92px' }}
                                aria-label={`Max tokens de saída do modelo ${ref}`}
                              />
                              <span style={styles.humanBadge}>
                                {formatTokensHuman(limits.maxTokens)}
                              </span>
                              <div style={styles.presetsRow}>
                                {MAX_TOKENS_PRESETS.map((p) => (
                                  <button
                                    key={p.tokens}
                                    type="button"
                                    onClick={() =>
                                      updateModelLimit({ maxTokens: p.tokens })
                                    }
                                    style={{
                                      ...styles.presetBtn,
                                      ...(limits.maxTokens === p.tokens
                                        ? styles.presetBtnActive
                                        : {}),
                                    }}
                                  >
                                    {p.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Card 3: Modelos Padrão e Fallbacks */}
      <section style={styles.card}>
        <div style={styles.cardHeader}>
          <Cpu size={15} color="#a78bfa" />
          <div>
            <div style={styles.cardTitle}>Modelos Padrão e Fallbacks</div>
            <div style={styles.cardSub}>
              Modelo principal dos agentes, ordem de contingência (fallbacks) e modelo
              para análise de imagens.
            </div>
          </div>
        </div>

        <div style={styles.twoCols}>
          <div style={styles.fieldGroup}>
            <label style={styles.label}>Modelo principal</label>
            <select
              value={draft.primaryModel}
              onChange={(e) => {
                setDraft((curr) =>
                  curr ? { ...curr, primaryModel: e.target.value } : curr,
                );
                setSavedNotice(false);
              }}
              style={styles.select}
            >
              {!config.models.some((m) => m.ref === draft.primaryModel) &&
                draft.primaryModel && (
                  <option value={draft.primaryModel} style={styles.option}>
                    {draft.primaryModel}
                  </option>
                )}
              {config.models.map((m) => (
                <option key={m.ref} value={m.ref} style={styles.option}>
                  {m.alias ? `${m.alias} (${m.ref})` : m.ref}
                </option>
              ))}
            </select>
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>Modelo de visão / imagem</label>
            <select
              value={draft.imageModel}
              onChange={(e) => {
                setDraft((curr) =>
                  curr ? { ...curr, imageModel: e.target.value } : curr,
                );
                setSavedNotice(false);
              }}
              style={styles.select}
            >
              <option value="" style={styles.option}>
                Mesmo do modelo principal
              </option>
              {draft.imageModel &&
                !config.models.some((m) => m.ref === draft.imageModel) && (
                  <option value={draft.imageModel} style={styles.option}>
                    {draft.imageModel}
                  </option>
                )}
              {config.models.map((m) => (
                <option key={m.ref} value={m.ref} style={styles.option}>
                  {m.alias ? `${m.alias} (${m.ref})` : m.ref}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div style={styles.fieldGroup}>
          <label style={styles.label}>Fallbacks em ordem de tentativa</label>
          <div style={styles.fallbackList}>
            {draft.fallbackModels.length === 0 ? (
              <div style={styles.helper}>Nenhum fallback configurado.</div>
            ) : (
              draft.fallbackModels.map((ref, idx) => {
                const meta = config.models.find((m) => m.ref === ref);
                return (
                  <div key={ref} style={styles.fallbackItem}>
                    <span style={styles.fallbackIndex}>#{idx + 1}</span>
                    <span style={styles.fallbackName}>
                      {meta?.alias ? `${meta.alias} · ${ref}` : ref}
                    </span>
                    <div style={styles.fallbackBtns}>
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveFallback(idx, -1)}
                        style={styles.tinyIconBtn}
                        title="Subir prioridade"
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        disabled={idx === draft.fallbackModels.length - 1}
                        onClick={() => moveFallback(idx, 1)}
                        style={styles.tinyIconBtn}
                        title="Descer prioridade"
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeFallback(idx)}
                        style={{ ...styles.tinyIconBtn, color: '#f87171' }}
                        title="Remover fallback"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {availableFallbackChoices.length > 0 && (
            <div style={styles.addFallbackRow}>
              <select
                value={newFallback}
                onChange={(e) => setNewFallback(e.target.value)}
                style={{ ...styles.select, flex: 1 }}
              >
                <option value="" style={styles.option}>
                  Adicionar modelo fallback…
                </option>
                {availableFallbackChoices.map((m) => (
                  <option key={m.ref} value={m.ref} style={styles.option}>
                    {m.alias ? `${m.alias} (${m.ref})` : m.ref}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!newFallback}
                onClick={addFallback}
                style={{
                  ...styles.secondaryBtn,
                  opacity: newFallback ? 1 : 0.5,
                }}
              >
                <Plus size={14} />
                <span>Adicionar</span>
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Card 4: Compactação e Limites de Contexto */}
      <section style={styles.card}>
        <div style={styles.cardHeader}>
          <Sliders size={15} color="#34d399" />
          <div>
            <div style={styles.cardTitle}>
              Compactação, Limites de Contexto e Ambiente
            </div>
            <div style={styles.cardSub}>
              Controla como o OpenClaw resume conversas longas e limita saídas
              grandes de ferramentas.
            </div>
          </div>
        </div>

        <div style={styles.twoCols}>
          <div style={styles.fieldGroup}>
            <label style={styles.label}>Modelo de compactação</label>
            <select
              value={draft.compaction.model}
              onChange={(e) => {
                setDraft((curr) =>
                  curr
                    ? {
                        ...curr,
                        compaction: { ...curr.compaction, model: e.target.value },
                      }
                    : curr,
                );
                setSavedNotice(false);
              }}
              style={styles.select}
            >
              {draft.compaction.model &&
                !config.models.some((m) => m.ref === draft.compaction.model) && (
                  <option value={draft.compaction.model} style={styles.option}>
                    {draft.compaction.model}
                  </option>
                )}
              {config.models.map((m) => (
                <option key={m.ref} value={m.ref} style={styles.option}>
                  {m.alias ? `${m.alias} (${m.ref})` : m.ref}
                </option>
              ))}
            </select>
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>Timeout da compactação (s)</label>
            <div style={styles.inputWithPresets}>
              <input
                type="number"
                min={30}
                max={7200}
                step={60}
                value={draft.compaction.timeoutSeconds}
                onChange={(e) => {
                  const val = Math.max(
                    30,
                    Math.min(7200, Math.round(Number(e.target.value) || 30)),
                  );
                  setDraft((curr) =>
                    curr
                      ? {
                          ...curr,
                          compaction: { ...curr.compaction, timeoutSeconds: val },
                        }
                      : curr,
                  );
                  setSavedNotice(false);
                }}
                style={{ ...styles.numberInput, width: '110px' }}
              />
              <span style={styles.humanBadge}>
                {formatSecondsHuman(draft.compaction.timeoutSeconds)}
              </span>
            </div>
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>
              Reserva mínima de tokens (<code>reserveTokensFloor</code>)
            </label>
            <input
              type="number"
              min={1000}
              max={500000}
              step={1000}
              value={draft.compaction.reserveTokensFloor}
              onChange={(e) => {
                const val = Math.max(
                  1000,
                  Math.min(500000, Math.round(Number(e.target.value) || 1000)),
                );
                setDraft((curr) =>
                  curr
                    ? {
                        ...curr,
                        compaction: {
                          ...curr.compaction,
                          reserveTokensFloor: val,
                        },
                      }
                    : curr,
                );
                setSavedNotice(false);
              }}
              style={styles.numberInput}
            />
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>
              Limite de transcript ativo (<code>maxActiveTranscriptBytes</code>)
            </label>
            <input
              type="text"
              value={draft.compaction.maxActiveTranscriptBytes}
              onChange={(e) => {
                setDraft((curr) =>
                  curr
                    ? {
                        ...curr,
                        compaction: {
                          ...curr.compaction,
                          maxActiveTranscriptBytes: e.target.value,
                        },
                      }
                    : curr,
                );
                setSavedNotice(false);
              }}
              placeholder="12mb"
              style={styles.textInput}
            />
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>
              Máx. caracteres por resultado de tool (<code>toolResultMaxChars</code>)
            </label>
            <input
              type="number"
              min={1000}
              max={2000000}
              step={5000}
              value={draft.toolResultMaxChars}
              onChange={(e) => {
                const val = Math.max(
                  1000,
                  Math.min(2000000, Math.round(Number(e.target.value) || 1000)),
                );
                setDraft((curr) =>
                  curr ? { ...curr, toolResultMaxChars: val } : curr,
                );
                setSavedNotice(false);
              }}
              style={styles.numberInput}
            />
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>
              Fuso horário padrão (<code>userTimezone</code>)
            </label>
            <input
              type="text"
              value={draft.userTimezone}
              onChange={(e) => {
                setDraft((curr) =>
                  curr ? { ...curr, userTimezone: e.target.value } : curr,
                );
                setSavedNotice(false);
              }}
              placeholder="America/Sao_Paulo"
              style={styles.textInput}
            />
          </div>
        </div>

        <div style={styles.checksGrid}>
          <label style={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={draft.compaction.midTurnPrecheckEnabled}
              onChange={(e) => {
                setDraft((curr) =>
                  curr
                    ? {
                        ...curr,
                        compaction: {
                          ...curr.compaction,
                          midTurnPrecheckEnabled: e.target.checked,
                        },
                      }
                    : curr,
                );
                setSavedNotice(false);
              }}
            />
            <span>Pré-verificação no meio do turno (midTurnPrecheck)</span>
          </label>

          <label style={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={draft.compaction.notifyUser}
              onChange={(e) => {
                setDraft((curr) =>
                  curr
                    ? {
                        ...curr,
                        compaction: {
                          ...curr.compaction,
                          notifyUser: e.target.checked,
                        },
                      }
                    : curr,
                );
                setSavedNotice(false);
              }}
            />
            <span>Avisar usuário ao compactar (notifyUser)</span>
          </label>

          <label style={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={draft.compaction.truncateAfterCompaction}
              onChange={(e) => {
                setDraft((curr) =>
                  curr
                    ? {
                        ...curr,
                        compaction: {
                          ...curr.compaction,
                          truncateAfterCompaction: e.target.checked,
                        },
                      }
                    : curr,
                );
                setSavedNotice(false);
              }}
            />
            <span>Truncar transcript após compactação</span>
          </label>
        </div>
      </section>
    </div>
  );
}

function WatchdogSettingsTab() {
  const [state, setState] = useState<WatchdogState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const next = await fetchWatchdogState();
      setState(next);
      setError(null);
      setSavedNotice(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(false), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  function patchConfig(patch: Partial<WatchdogConfig>) {
    setState((curr) =>
      curr ? { ...curr, config: { ...curr.config, ...patch } } : curr,
    );
    setSavedNotice(false);
  }

  async function handleSave() {
    if (!state) return;
    setSaving(true);
    setError(null);
    try {
      const next = await saveWatchdogConfig(state.config);
      setState(next);
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  if (loading && !state) {
    return (
      <div style={styles.centerState}>
        <Loader2 size={18} className="painel-spin" color="#38bdf8" />
        <span>Carregando Guardião…</span>
      </div>
    );
  }

  return (
    <div style={styles.tabContent}>
      <div style={styles.actionBar}>
        <div>
          <div style={styles.sectionHeading}>Guardião de Execução (Watchdog)</div>
          <div style={styles.sectionSub}>
            Vigia todas as sessões no servidor contra loops, erros intermitentes e
            despejos gigantes de contexto.
          </div>
        </div>

        <div style={styles.actionButtons}>
          {savedNotice && (
            <span style={styles.savedPill}>
              <Check size={13} />
              <span>Salvo</span>
            </span>
          )}
          <button
            type="button"
            disabled={loading || saving}
            onClick={() => void load(true)}
            style={styles.secondaryBtn}
          >
            <RefreshCw
              size={14}
              className={loading ? 'painel-spin' : undefined}
            />
            <span>Atualizar</span>
          </button>
          <button
            type="button"
            disabled={!state || saving}
            onClick={() => void handleSave()}
            style={styles.primaryBtn}
          >
            {saving ? (
              <Loader2 size={14} className="painel-spin" />
            ) : (
              <Save size={14} />
            )}
            <span>{saving ? 'Salvando…' : 'Salvar Guardião'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div style={styles.errorBanner}>
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {state && (
        <>
          <section style={styles.card}>
            <div style={styles.watchdogGroup}>
              <label style={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={state.config.loopControlEnabled}
                  onChange={(e) =>
                    patchConfig({ loopControlEnabled: e.target.checked })
                  }
                />
                <strong>Interromper loops do agente</strong>
              </label>
              <div style={styles.watchdogSub}>
                <span style={styles.helper}>Repetições até interromper (2–12):</span>
                <input
                  type="number"
                  min={2}
                  max={12}
                  value={state.config.loopRepeats}
                  onChange={(e) => {
                    const v = Math.max(
                      2,
                      Math.min(12, Math.round(Number(e.target.value) || 2)),
                    );
                    patchConfig({ loopRepeats: v });
                  }}
                  style={{ ...styles.numberInput, width: '80px' }}
                />
              </div>
            </div>

            <div style={styles.watchdogGroup}>
              <label style={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={state.config.errorResumeEnabled}
                  onChange={(e) =>
                    patchConfig({ errorResumeEnabled: e.target.checked })
                  }
                />
                <strong>Continuar sozinho após erro</strong>
              </label>
              <span style={{ ...styles.helper, paddingLeft: '24px' }}>
                Envia continuação automática ~5s após erro (máx. 2× em 10 min;
                nunca cutuca contexto cheio ou recusa).
              </span>
            </div>

            <div style={styles.watchdogGroup}>
              <label style={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={state.config.contextGuardEnabled}
                  onChange={(e) =>
                    patchConfig({ contextGuardEnabled: e.target.checked })
                  }
                />
                <strong>Xerife de contexto (resultados imensos)</strong>
              </label>
              <div style={styles.watchdogSub}>
                <span style={styles.helper}>Limite por resultado (chars):</span>
                <input
                  type="number"
                  min={5000}
                  max={500000}
                  step={5000}
                  value={state.config.contextMaxResultChars}
                  onChange={(e) => {
                    const v = Math.max(
                      5000,
                      Math.min(500000, Math.round(Number(e.target.value) || 5000)),
                    );
                    patchConfig({ contextMaxResultChars: v });
                  }}
                  style={{ ...styles.numberInput, width: '120px' }}
                />
              </div>
            </div>
          </section>

          <section style={styles.card}>
            <div style={styles.cardTitle}>Ações recentes do Guardião</div>
            {state.recent.length === 0 ? (
              <div style={styles.helper}>
                Nenhuma ação registrada desde o início do servidor.
              </div>
            ) : (
              <div style={styles.eventsList}>
                {state.recent.map((ev, idx) => {
                  const meta = WATCHDOG_ACTION_META[ev.action];
                  return (
                    <div key={`${ev.at}-${idx}`} style={styles.eventRow}>
                      <span style={styles.eventTime}>
                        {new Date(ev.at).toLocaleTimeString('pt-BR', {
                          hour12: false,
                        })}
                      </span>
                      <span
                        style={{
                          ...styles.eventBadge,
                          backgroundColor: meta.bg,
                          borderColor: meta.border,
                          color: meta.color,
                        }}
                      >
                        {meta.label}
                      </span>
                      {ev.managed ? (
                        <span
                          style={styles.eventManagedBadge}
                          title="watchdog não atua nesta sessão — criada pelo Motor v3"
                        >
                          Gerenciada pelo Motor
                        </span>
                      ) : null}
                      <span style={styles.eventReason}>{ev.reason}</span>
                      <span style={styles.eventSession}>{ev.sessionKey}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}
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
  tabsBar: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    borderBottom: '1px solid #27272a',
    paddingBottom: '10px',
    flexShrink: 0,
  },
  tabBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '7px',
    padding: '7px 14px',
    borderRadius: '8px',
    border: '1px solid transparent',
    backgroundColor: 'transparent',
    color: '#a1a1aa',
    fontSize: '13px',
    fontWeight: 500,
    cursor: 'pointer',
  },
  tabBtnActive: {
    borderColor: '#0369a1',
    backgroundColor: '#082f49',
    color: '#f4f4f5',
  },
  tabBody: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingRight: '4px',
  },
  tabContent: {
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
    maxWidth: '1040px',
    paddingBottom: '24px',
  },
  centerState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '10px',
    padding: '48px 16px',
    color: '#a1a1aa',
    fontSize: '13px',
  },
  actionBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    flexWrap: 'wrap',
  },
  sectionHeading: {
    fontSize: '15px',
    fontWeight: 700,
    color: '#f4f4f5',
  },
  sectionSub: {
    fontSize: '12px',
    color: '#71717a',
    marginTop: '2px',
  },
  actionButtons: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  savedPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '5px 10px',
    borderRadius: '999px',
    border: '1px solid #15803d',
    backgroundColor: '#052e16',
    color: '#86efac',
    fontSize: '12px',
    fontWeight: 600,
  },
  primaryBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 14px',
    borderRadius: '8px',
    border: 'none',
    backgroundColor: '#0284c7',
    color: '#ffffff',
    fontSize: '12.5px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  secondaryBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 12px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#e4e4e7',
    fontSize: '12.5px',
    cursor: 'pointer',
  },
  errorBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '9px 12px',
    borderRadius: '8px',
    border: '1px solid #7f1d1d',
    backgroundColor: '#2a1215',
    color: '#fca5a5',
    fontSize: '12px',
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
    padding: '16px',
    borderRadius: '12px',
    border: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  cardHeader: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
  },
  cardTitle: {
    fontSize: '14px',
    fontWeight: 600,
    color: '#f4f4f5',
  },
  cardSub: {
    fontSize: '12px',
    color: '#71717a',
    marginTop: '2px',
  },
  twoCols: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
    gap: '14px',
  },
  fieldGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    minWidth: 0,
  },
  label: {
    fontSize: '12px',
    fontWeight: 500,
    color: '#d4d4d8',
  },
  helper: {
    fontSize: '11.5px',
    color: '#71717a',
  },
  inputWithPresets: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  numberInput: {
    padding: '7px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    color: '#f4f4f5',
    fontSize: '13px',
    fontVariantNumeric: 'tabular-nums',
    outline: 'none',
  },
  textInput: {
    padding: '7px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    color: '#f4f4f5',
    fontSize: '13px',
    outline: 'none',
  },
  select: {
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    color: '#f4f4f5',
    fontSize: '12.5px',
    outline: 'none',
    cursor: 'pointer',
    minWidth: 0,
  },
  option: {
    backgroundColor: '#18181b',
    color: '#f4f4f5',
  },
  humanBadge: {
    fontSize: '11.5px',
    fontWeight: 600,
    color: '#7dd3fc',
    minWidth: '52px',
    fontVariantNumeric: 'tabular-nums',
  },
  presetsRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
  },
  presetBtn: {
    padding: '4px 8px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#a1a1aa',
    fontSize: '11px',
    cursor: 'pointer',
  },
  presetBtnActive: {
    borderColor: '#0284c7',
    backgroundColor: '#082f49',
    color: '#bae6fd',
  },
  providerTable: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
  },
  providerBlock: {
    display: 'flex',
    flexDirection: 'column',
    borderRadius: '9px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    overflow: 'hidden',
  },
  providerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    flexWrap: 'wrap',
    padding: '10px 12px',
  },
  controlLabel: {
    fontSize: '11px',
    color: '#a1a1aa',
    whiteSpace: 'nowrap',
  },
  modelLimitsList: {
    display: 'flex',
    flexDirection: 'column',
    borderTop: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  modelLimitRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    flexWrap: 'wrap',
    padding: '8px 12px',
    borderBottom: '1px solid #18181b',
  },
  modelLimitName: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    minWidth: '180px',
    flex: 1,
    flexWrap: 'wrap',
  },
  modelLimitId: {
    fontSize: '12px',
    fontFamily: 'monospace',
    fontWeight: 600,
    color: '#e4e4e7',
  },
  modelLimitControls: {
    display: 'flex',
    alignItems: 'center',
    gap: '14px',
    flexWrap: 'wrap',
  },
  limitInputGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
  },
  providerInfo: {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
    minWidth: '200px',
    flex: 1,
  },
  providerTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '7px',
    flexWrap: 'wrap',
  },
  providerId: {
    fontSize: '13px',
    fontWeight: 600,
    color: '#f4f4f5',
  },
  miniTag: {
    fontSize: '10.5px',
    padding: '1px 6px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
  },
  miniTagMuted: {
    fontSize: '10.5px',
    color: '#71717a',
  },
  providerUrl: {
    fontSize: '11px',
    color: '#71717a',
    fontFamily: 'monospace',
    wordBreak: 'break-all',
  },
  providerControl: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  fallbackList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  fallbackItem: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '7px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
  },
  fallbackIndex: {
    fontSize: '11px',
    fontWeight: 700,
    color: '#38bdf8',
    width: '22px',
  },
  fallbackName: {
    flex: 1,
    fontSize: '12.5px',
    color: '#e4e4e7',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  fallbackBtns: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
  },
  tinyIconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    cursor: 'pointer',
  },
  addFallbackRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    marginTop: '4px',
  },
  checksGrid: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    paddingTop: '4px',
  },
  checkboxRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '13px',
    color: '#e4e4e7',
    cursor: 'pointer',
  },
  watchdogGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  watchdogSub: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    paddingLeft: '24px',
    flexWrap: 'wrap',
  },
  eventsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  eventRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid #18181b',
    backgroundColor: '#111114',
    fontSize: '12px',
  },
  eventTime: {
    fontSize: '11px',
    color: '#71717a',
    fontVariantNumeric: 'tabular-nums',
  },
  eventBadge: {
    fontSize: '10.5px',
    fontWeight: 600,
    padding: '2px 7px',
    borderRadius: '999px',
    border: '1px solid #27272a',
  },
  // (Fantasmas E — Desvio 1b, subtarefa 5) Cinta "Gerenciada pelo Motor": pill igual ao eventBadge,
  // cor âmbar (não é status). Segue o padrão da tela Guardião: cores literais do tema escuro — este
  // repo não tem mecanismo de tema claro/escuro (nenhum provider / prefers-color-scheme em src/).
  eventManagedBadge: {
    fontSize: '10.5px',
    fontWeight: 600,
    padding: '2px 7px',
    borderRadius: '999px',
    border: '1px solid #78350f',
    backgroundColor: '#451a03',
    color: '#fbbf24',
    cursor: 'help',
    whiteSpace: 'nowrap',
  },
  eventReason: {
    color: '#d4d4d8',
    flex: 1,
    minWidth: '200px',
  },
  eventSession: {
    fontSize: '11px',
    color: '#71717a',
    fontFamily: 'monospace',
    wordBreak: 'break-all',
  },
};
