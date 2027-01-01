import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  KeyRound,
  Loader2,
  MessageCircle,
  Plug,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Users,
} from 'lucide-react';
import {
  fetchAvailableAgents,
  fetchChannelsOverview,
  startWhatsappQrLogin,
  updateChannelConfig,
  waitWhatsappQrLogin,
} from './api';
import {
  formatRelativeTimestamp,
  getPrimaryChannelAgent,
  type ChannelAgentOption,
  type ChannelSummary,
  type UpdateChannelRequest,
} from './schema';

interface ChannelDraft {
  enabled: boolean;
  dmPolicy: 'open' | 'pairing' | 'allowlist' | 'disabled';
  groupPolicy: 'open' | 'allowlist' | 'disabled';
  requireMention: boolean;
  allowFromText: string;
  groupAllowFromText: string;
  defaultTo: string;
  debounceMs: string;
  mediaMaxMb: string;
  mode: string;
  agentId: string;
  botToken: string;
  appToken: string;
}

const DM_POLICY_OPTIONS: { value: ChannelDraft['dmPolicy']; label: string }[] =
  [
    { value: 'open', label: 'Aberto (qualquer pessoa)' },
    { value: 'pairing', label: 'Pareamento (código de aprovação)' },
    { value: 'allowlist', label: 'Lista de permissão (allowFrom)' },
    { value: 'disabled', label: 'Desabilitado' },
  ];

const GROUP_POLICY_OPTIONS: {
  value: ChannelDraft['groupPolicy'];
  label: string;
}[] = [
  { value: 'open', label: 'Aberto' },
  { value: 'allowlist', label: 'Lista de permissão (groupAllowFrom)' },
  { value: 'disabled', label: 'Desabilitado' },
];

const EXTRA_CHANNEL_PRESETS = [
  { id: 'discord', label: 'Discord' },
  { id: 'signal', label: 'Signal' },
];

function parsePolicyDm(raw?: string): ChannelDraft['dmPolicy'] {
  if (
    raw === 'open' ||
    raw === 'pairing' ||
    raw === 'allowlist' ||
    raw === 'disabled'
  ) {
    return raw;
  }
  return 'pairing';
}

function parsePolicyGroup(raw?: string): ChannelDraft['groupPolicy'] {
  if (raw === 'open' || raw === 'allowlist' || raw === 'disabled') return raw;
  return 'disabled';
}

function draftFromChannel(ch: ChannelSummary): ChannelDraft {
  return {
    enabled: ch.enabled,
    dmPolicy: parsePolicyDm(ch.dmPolicy),
    groupPolicy: parsePolicyGroup(ch.groupPolicy),
    requireMention: ch.requireMention ?? false,
    allowFromText: ch.allowFrom.join('\n'),
    groupAllowFromText: ch.groupAllowFrom.join('\n'),
    defaultTo: ch.defaultTo ?? '',
    debounceMs: ch.debounceMs !== undefined ? String(ch.debounceMs) : '',
    mediaMaxMb: ch.mediaMaxMb !== undefined ? String(ch.mediaMaxMb) : '',
    mode: ch.mode ?? '',
    agentId: getPrimaryChannelAgent(ch),
    botToken: '',
    appToken: '',
  };
}

function parseLines(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function statusMetaForChannel(ch: ChannelSummary): {
  label: string;
  color: string;
  bg: string;
  border: string;
} {
  if (!ch.enabled && !ch.running) {
    return {
      label: 'Desabilitado',
      color: '#a1a1aa',
      bg: '#18181b',
      border: '#27272a',
    };
  }
  if (ch.lastError) {
    return {
      label: 'Com erro',
      color: '#fca5a5',
      bg: '#2a1215',
      border: '#991b1b',
    };
  }
  if (ch.connected) {
    return {
      label: 'Conectado',
      color: '#86efac',
      bg: '#052e16',
      border: '#15803d',
    };
  }
  if (ch.running) {
    return {
      label: 'Rodando',
      color: '#7dd3fc',
      bg: '#082f49',
      border: '#0369a1',
    };
  }
  return {
    label: 'Desconectado',
    color: '#fde047',
    bg: '#422006',
    border: '#a16207',
  };
}

function ChannelIcon({ id, size = 16 }: { id: string; size?: number }) {
  if (id === 'telegram') return <Send size={size} color="#38bdf8" />;
  if (id === 'whatsapp') return <MessageCircle size={size} color="#4ade80" />;
  if (id === 'slack') return <Users size={size} color="#c084fc" />;
  return <Plug size={size} color="#a1a1aa" />;
}

export function ConnectionsView() {
  const [channels, setChannels] = useState<ChannelSummary[]>([]);
  const [agents, setAgents] = useState<ChannelAgentOption[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [draft, setDraft] = useState<ChannelDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [addChannelId, setAddChannelId] = useState('');

  // Estado do pareamento WhatsApp QR
  const [qrAccountId, setQrAccountId] = useState('default');
  const [qrImage, setQrImage] = useState<string | null>(null);
  const [qrStatus, setQrStatus] = useState<string | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const qrAbortRef = useRef<AbortController | null>(null);

  const selectedChannel = useMemo(
    () => channels.find((ch) => ch.id === selectedId) ?? null,
    [channels, selectedId],
  );

  const loadAll = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const [overview, agentsList] = await Promise.all([
        fetchChannelsOverview(),
        fetchAvailableAgents(),
      ]);
      setChannels(overview.channels);
      setAgents(agentsList);
      setSelectedId((prev) => {
        const keep = overview.channels.find((c) => c.id === prev);
        const target = keep ?? overview.channels[0];
        if (target) {
          setDraft(draftFromChannel(target));
          return target.id;
        }
        return '';
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadAll(false), 0);
    return () => {
      window.clearTimeout(timer);
      qrAbortRef.current?.abort();
    };
  }, [loadAll]);

  function handleSelectChannel(ch: ChannelSummary) {
    qrAbortRef.current?.abort();
    setQrImage(null);
    setQrStatus(null);
    setQrLoading(false);
    setSelectedId(ch.id);
    setDraft(draftFromChannel(ch));
    setSavedNotice(false);
    setError(null);
  }

  function handleAddExtraChannel(id: string) {
    if (!id) return;
    const existing = channels.find((c) => c.id === id);
    if (existing) {
      handleSelectChannel(existing);
      setAddChannelId('');
      return;
    }
    const preset = EXTRA_CHANNEL_PRESETS.find((p) => p.id === id);
    const placeholder: ChannelSummary = {
      id,
      label: preset?.label ?? id.charAt(0).toUpperCase() + id.slice(1),
      enabled: false,
      configured: false,
      running: false,
      connected: false,
      allowFrom: [],
      groupAllowFrom: [],
      hasBotToken: false,
      hasAppToken: false,
      accounts: [],
      bindings: [],
    };
    setChannels((prev) => [...prev, placeholder]);
    handleSelectChannel(placeholder);
    setAddChannelId('');
  }

  const isDirty = useMemo(() => {
    if (!selectedChannel || !draft) return false;
    return (
      JSON.stringify(draft) !== JSON.stringify(draftFromChannel(selectedChannel))
    );
  }, [selectedChannel, draft]);

  async function handleSave() {
    if (!selectedChannel || !draft || !isDirty) return;
    setSaving(true);
    setError(null);
    setSavedNotice(false);
    try {
      const payload: UpdateChannelRequest = {
        enabled: draft.enabled,
        dmPolicy: draft.dmPolicy,
        groupPolicy: draft.groupPolicy,
        allowFrom: parseLines(draft.allowFromText),
        groupAllowFrom: parseLines(draft.groupAllowFromText),
        agentId: draft.agentId.trim() || null,
      };

      if (
        selectedChannel.id === 'slack' ||
        selectedChannel.requireMention !== undefined ||
        draft.requireMention
      ) {
        payload.requireMention = draft.requireMention;
      }
      if (draft.mode.trim()) {
        payload.mode = draft.mode.trim();
      }
      if (selectedChannel.id === 'whatsapp') {
        payload.defaultTo = draft.defaultTo.trim() || null;
        if (draft.debounceMs.trim()) {
          const parsedDebounce = Number.parseInt(draft.debounceMs, 10);
          if (Number.isFinite(parsedDebounce)) {
            payload.debounceMs = parsedDebounce;
          }
        }
        if (draft.mediaMaxMb.trim()) {
          const parsedMedia = Number.parseInt(draft.mediaMaxMb, 10);
          if (Number.isFinite(parsedMedia)) {
            payload.mediaMaxMb = parsedMedia;
          }
        }
      }
      if (draft.botToken.trim()) {
        payload.botToken = draft.botToken.trim();
      }
      if (selectedChannel.id === 'slack' && draft.appToken.trim()) {
        payload.appToken = draft.appToken.trim();
      }

      const result = await updateChannelConfig(selectedChannel.id, payload);
      setChannels(result.channels);
      const updated =
        result.channel ??
        result.channels.find((c) => c.id === selectedChannel.id);
      if (updated) {
        setDraft(draftFromChannel(updated));
      }
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleStartWhatsappQr() {
    qrAbortRef.current?.abort();
    const controller = new AbortController();
    qrAbortRef.current = controller;
    setQrLoading(true);
    setQrStatus('Gerando QR Code de pareamento…');
    setQrImage(null);
    setError(null);
    const targetAccount = qrAccountId.trim() || 'default';

    try {
      const started = await startWhatsappQrLogin(targetAccount);
      if (controller.signal.aborted) return;
      setQrImage(started.qr);
      setQrStatus('Escaneie o QR Code no WhatsApp do celular…');

      const waited = await waitWhatsappQrLogin(
        targetAccount,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (waited.status === 'paired') {
        setQrImage(null);
        setQrStatus(
          waited.phone
            ? `WhatsApp pareado com sucesso (${waited.phone}).`
            : 'WhatsApp pareado com sucesso.',
        );
        void loadAll(false);
      } else if (waited.status === 'expired') {
        setQrImage(null);
        setQrStatus('QR Code expirado. Gere um novo para tentar novamente.');
      } else if (waited.status === 'failed') {
        setQrImage(null);
        setQrStatus('Falha no pareamento. Verifique se o canal está habilitado.');
      } else {
        if (waited.qr) setQrImage(waited.qr);
        setQrStatus('Ainda aguardando leitura do QR Code…');
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setQrStatus(null);
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!controller.signal.aborted) {
        setQrLoading(false);
      }
    }
  }

  const onlineCount = channels.filter((c) => c.connected || c.running).length;
  const availableExtras = EXTRA_CHANNEL_PRESETS.filter(
    (preset) => !channels.some((c) => c.id === preset.id),
  );

  if (loading && channels.length === 0) {
    return (
      <div style={styles.centerBox}>
        <Loader2 size={18} color="#38bdf8" />
        <span>Carregando conexões…</span>
      </div>
    );
  }

  return (
    <div style={styles.root}>
      {/* Coluna esquerda: lista de conexões */}
      <aside style={styles.listPane}>
        <div style={styles.listHeader}>
          <div>
            <div style={styles.listTitle}>Canais configurados</div>
            <div style={styles.listSubtitle}>
              {onlineCount} ativo{onlineCount === 1 ? '' : 's'} de{' '}
              {channels.length}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadAll(true)}
            style={styles.iconBtn}
            title="Atualizar status das conexões"
            aria-label="Atualizar status das conexões"
          >
            <RefreshCw size={14} />
          </button>
        </div>

        <div style={styles.listItems}>
          {channels.map((ch) => {
            const active = ch.id === selectedId;
            const badge = statusMetaForChannel(ch);
            const boundAgent = getPrimaryChannelAgent(ch);
            return (
              <button
                key={ch.id}
                type="button"
                onClick={() => handleSelectChannel(ch)}
                style={{
                  ...styles.channelCard,
                  ...(active ? styles.channelCardActive : {}),
                }}
              >
                <div style={styles.channelCardTop}>
                  <div style={styles.channelCardName}>
                    <ChannelIcon id={ch.id} size={16} />
                    <span>{ch.label}</span>
                  </div>
                  <span
                    style={{
                      ...styles.statusPill,
                      color: badge.color,
                      backgroundColor: badge.bg,
                      borderColor: badge.border,
                    }}
                  >
                    {badge.label}
                  </span>
                </div>

                <div style={styles.channelCardMeta}>
                  <span>{ch.mode ? `modo: ${ch.mode}` : ch.id}</span>
                  {boundAgent && (
                    <span style={styles.agentChip}>
                      <Bot size={11} />
                      <span>{boundAgent}</span>
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        {availableExtras.length > 0 && (
          <div style={styles.addBox}>
            <select
              value={addChannelId}
              onChange={(e) => setAddChannelId(e.target.value)}
              style={styles.addSelect}
              aria-label="Adicionar novo canal"
            >
              <option value="">Adicionar canal…</option>
              {availableExtras.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!addChannelId}
              onClick={() => handleAddExtraChannel(addChannelId)}
              style={{
                ...styles.addBtn,
                ...(addChannelId ? {} : styles.disabledBtn),
              }}
              title="Configurar canal"
            >
              <Plus size={14} />
            </button>
          </div>
        )}
      </aside>

      {/* Coluna direita: detalhes e formulário */}
      <div style={styles.detailPane}>
        {!selectedChannel || !draft ? (
          <div style={styles.centerBox}>
            Selecione uma conexão à esquerda para visualizar e configurar.
          </div>
        ) : (
          <div style={styles.detailScroll}>
            {/* Cabeçalho */}
            <div style={styles.detailHeader}>
              <div style={styles.detailTitleRow}>
                <ChannelIcon id={selectedChannel.id} size={22} />
                <div>
                  <h2 style={styles.detailTitle}>{selectedChannel.label}</h2>
                  <div style={styles.detailSubtitle}>
                    Canal <code>channels.{selectedChannel.id}</code>
                    {selectedChannel.mode ? ` · ${selectedChannel.mode}` : ''}
                    {selectedChannel.healthState
                      ? ` · saúde: ${selectedChannel.healthState}`
                      : ''}
                  </div>
                </div>
              </div>

              {(() => {
                const badge = statusMetaForChannel(selectedChannel);
                return (
                  <span
                    style={{
                      ...styles.statusPillLarge,
                      color: badge.color,
                      backgroundColor: badge.bg,
                      borderColor: badge.border,
                    }}
                  >
                    {badge.label}
                  </span>
                );
              })()}
            </div>

            {error && (
              <div style={styles.errorBanner} role="alert">
                <AlertTriangle size={15} />
                <span>{error}</span>
              </div>
            )}

            {selectedChannel.lastError && (
              <div style={styles.errorBanner}>
                <AlertTriangle size={15} />
                <span>
                  Último erro do Gateway: {selectedChannel.lastError}
                </span>
              </div>
            )}

            {savedNotice && (
              <div style={styles.successBanner}>
                <Check size={15} />
                <span>
                  Configuração de {selectedChannel.label} salva e aplicada no
                  OpenClaw.
                </span>
              </div>
            )}

            {/* Card de Status em tempo real */}
            <section style={styles.card}>
              <div style={styles.cardHeader}>
                <ShieldCheck size={15} color="#38bdf8" />
                <span>Status ao vivo & Contas</span>
              </div>

              <div style={styles.metricsGrid}>
                <div style={styles.metricBox}>
                  <span style={styles.metricLabel}>Iniciado</span>
                  <span style={styles.metricValue}>
                    {formatRelativeTimestamp(selectedChannel.lastStartAt)}
                  </span>
                </div>
                <div style={styles.metricBox}>
                  <span style={styles.metricLabel}>Última conexão</span>
                  <span style={styles.metricValue}>
                    {formatRelativeTimestamp(selectedChannel.lastConnectedAt)}
                  </span>
                </div>
                <div style={styles.metricBox}>
                  <span style={styles.metricLabel}>Última entrada</span>
                  <span style={styles.metricValue}>
                    {formatRelativeTimestamp(selectedChannel.lastInboundAt)}
                  </span>
                </div>
                <div style={styles.metricBox}>
                  <span style={styles.metricLabel}>Última saída</span>
                  <span style={styles.metricValue}>
                    {formatRelativeTimestamp(selectedChannel.lastOutboundAt)}
                  </span>
                </div>
              </div>

              {selectedChannel.accounts.length > 0 && (
                <div style={styles.accountsList}>
                  {selectedChannel.accounts.map((acc) => (
                    <div key={acc.accountId} style={styles.accountRow}>
                      <div style={styles.accountMain}>
                        <strong>{acc.accountId}</strong>
                        {acc.phone && (
                          <span style={styles.mutedText}>{acc.phone}</span>
                        )}
                        {acc.agentId && (
                          <span style={styles.agentChip}>
                            <Bot size={11} />
                            <span>{acc.agentId}</span>
                          </span>
                        )}
                      </div>
                      <span
                        style={{
                          ...styles.miniBadge,
                          color: acc.connected ? '#86efac' : '#a1a1aa',
                          borderColor: acc.connected ? '#15803d' : '#27272a',
                        }}
                      >
                        {acc.connected
                          ? 'Conectado'
                          : acc.running
                            ? 'Rodando'
                            : 'Parado'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Pareamento QR exclusivo do WhatsApp */}
            {selectedChannel.id === 'whatsapp' && (
              <section style={styles.card}>
                <div style={styles.cardHeader}>
                  <QrCode size={15} color="#4ade80" />
                  <span>Pareamento WhatsApp Web (QR Code)</span>
                </div>

                <div style={styles.qrControls}>
                  <label style={styles.inlineField}>
                    <span style={styles.label}>Conta (accountId)</span>
                    <input
                      type="text"
                      value={qrAccountId}
                      onChange={(e) => setQrAccountId(e.target.value)}
                      placeholder="default"
                      style={styles.input}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={qrLoading}
                    onClick={() => void handleStartWhatsappQr()}
                    style={{
                      ...styles.secondaryBtn,
                      ...(qrLoading ? styles.disabledBtn : {}),
                    }}
                  >
                    {qrLoading ? (
                      <Loader2 size={14} />
                    ) : (
                      <QrCode size={14} />
                    )}
                    <span>{qrLoading ? 'Aguardando…' : 'Gerar QR Code'}</span>
                  </button>
                </div>

                {qrStatus && <div style={styles.qrStatus}>{qrStatus}</div>}

                {qrImage && (
                  <div style={styles.qrPreview}>
                    {qrImage.startsWith('data:image/') ? (
                      <img
                        src={qrImage}
                        alt="QR Code de pareamento do WhatsApp"
                        style={styles.qrImg}
                      />
                    ) : (
                      <code style={styles.qrRaw}>{qrImage}</code>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Formulário de configuração */}
            <section style={styles.card}>
              <div style={styles.cardHeader}>
                <Plug size={15} color="#38bdf8" />
                <span>Configuração da conexão</span>
              </div>

              <div style={styles.formGrid}>
                <label style={styles.toggleRow}>
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev ? { ...prev, enabled: e.target.checked } : prev,
                      )
                    }
                  />
                  <div>
                    <div style={styles.toggleTitle}>Conexão habilitada</div>
                    <div style={styles.hint}>
                      Liga ou desliga este canal no OpenClaw Gateway (hot-reload).
                    </div>
                  </div>
                </label>

                <label style={styles.field}>
                  <span style={styles.label}>Agente vinculado (roteamento)</span>
                  <select
                    value={draft.agentId}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev ? { ...prev, agentId: e.target.value } : prev,
                      )
                    }
                    style={styles.input}
                  >
                    <option value="">(Padrão do OpenClaw)</option>
                    {agents.map((ag) => (
                      <option key={ag.id} value={ag.id}>
                        {ag.name ? `${ag.name} (${ag.id})` : ag.id}
                      </option>
                    ))}
                    {draft.agentId &&
                      !agents.some((ag) => ag.id === draft.agentId) && (
                        <option value={draft.agentId}>{draft.agentId}</option>
                      )}
                  </select>
                </label>

                <label style={styles.field}>
                  <span style={styles.label}>Política de DM</span>
                  <select
                    value={draft.dmPolicy}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              dmPolicy: e.target
                                .value as ChannelDraft['dmPolicy'],
                            }
                          : prev,
                      )
                    }
                    style={styles.input}
                  >
                    {DM_POLICY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label style={styles.field}>
                  <span style={styles.label}>Política de grupos</span>
                  <select
                    value={draft.groupPolicy}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              groupPolicy: e.target
                                .value as ChannelDraft['groupPolicy'],
                            }
                          : prev,
                      )
                    }
                    style={styles.input}
                  >
                    {GROUP_POLICY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                {(selectedChannel.id === 'slack' ||
                  selectedChannel.id === 'telegram') && (
                  <label style={styles.field}>
                    <span style={styles.label}>Modo de transporte</span>
                    <select
                      value={draft.mode}
                      onChange={(e) =>
                        setDraft((prev) =>
                          prev ? { ...prev, mode: e.target.value } : prev,
                        )
                      }
                      style={styles.input}
                    >
                      <option value="">Padrão</option>
                      {selectedChannel.id === 'slack' ? (
                        <>
                          <option value="socket">Socket Mode</option>
                          <option value="http">HTTP / Events API</option>
                        </>
                      ) : (
                        <>
                          <option value="polling">Long Polling</option>
                          <option value="webhook">Webhook</option>
                        </>
                      )}
                    </select>
                  </label>
                )}

                {(selectedChannel.id === 'slack' ||
                  selectedChannel.id === 'telegram' ||
                  selectedChannel.id === 'discord') && (
                  <label style={styles.toggleRow}>
                    <input
                      type="checkbox"
                      checked={draft.requireMention}
                      onChange={(e) =>
                        setDraft((prev) =>
                          prev
                            ? { ...prev, requireMention: e.target.checked }
                            : prev,
                        )
                      }
                    />
                    <div>
                      <div style={styles.toggleTitle}>
                        Exigir menção em grupos
                      </div>
                      <div style={styles.hint}>
                        Quando ativo, o bot só responde em grupos se for mencionado.
                      </div>
                    </div>
                  </label>
                )}

                <label style={styles.field}>
                  <span style={styles.label}>
                    Permitidos em DM (allowFrom) — um por linha
                  </span>
                  <textarea
                    rows={3}
                    value={draft.allowFromText}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev ? { ...prev, allowFromText: e.target.value } : prev,
                      )
                    }
                    placeholder={'*\n+5521999999999'}
                    style={styles.textarea}
                  />
                </label>

                <label style={styles.field}>
                  <span style={styles.label}>
                    Permitidos em grupos (groupAllowFrom) — um por linha
                  </span>
                  <textarea
                    rows={3}
                    value={draft.groupAllowFromText}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev
                          ? { ...prev, groupAllowFromText: e.target.value }
                          : prev,
                      )
                    }
                    placeholder={'*\n+5521999999999'}
                    style={styles.textarea}
                  />
                </label>

                {selectedChannel.id === 'whatsapp' && (
                  <>
                    <label style={styles.field}>
                      <span style={styles.label}>
                        Destinatário padrão (defaultTo)
                      </span>
                      <input
                        type="text"
                        value={draft.defaultTo}
                        onChange={(e) =>
                          setDraft((prev) =>
                            prev ? { ...prev, defaultTo: e.target.value } : prev,
                          )
                        }
                        placeholder="+5521988161553"
                        style={styles.input}
                      />
                    </label>

                    <div style={styles.twoCol}>
                      <label style={styles.field}>
                        <span style={styles.label}>Debounce (ms)</span>
                        <input
                          type="number"
                          min={0}
                          max={30000}
                          value={draft.debounceMs}
                          onChange={(e) =>
                            setDraft((prev) =>
                              prev
                                ? { ...prev, debounceMs: e.target.value }
                                : prev,
                            )
                          }
                          placeholder="800"
                          style={styles.input}
                        />
                      </label>

                      <label style={styles.field}>
                        <span style={styles.label}>Mídia máx. (MB)</span>
                        <input
                          type="number"
                          min={1}
                          max={500}
                          value={draft.mediaMaxMb}
                          onChange={(e) =>
                            setDraft((prev) =>
                              prev
                                ? { ...prev, mediaMaxMb: e.target.value }
                                : prev,
                            )
                          }
                          placeholder="50"
                          style={styles.input}
                        />
                      </label>
                    </div>
                  </>
                )}
              </div>
            </section>

            {/* Credenciais (nunca exibe o valor atual) */}
            {selectedChannel.id !== 'whatsapp' && (
              <section style={styles.card}>
                <div style={styles.cardHeader}>
                  <KeyRound size={15} color="#f59e0b" />
                  <span>Credenciais (escrita segura)</span>
                </div>

                <div style={styles.formGrid}>
                  <label style={styles.field}>
                    <div style={styles.labelRow}>
                      <span style={styles.label}>Bot Token</span>
                      <span
                        style={{
                          ...styles.miniBadge,
                          color: selectedChannel.hasBotToken
                            ? '#86efac'
                            : '#a1a1aa',
                          borderColor: selectedChannel.hasBotToken
                            ? '#15803d'
                            : '#27272a',
                        }}
                      >
                        {selectedChannel.hasBotToken
                          ? `Configurado (${selectedChannel.tokenSource ?? 'config'})`
                          : 'Não configurado'}
                      </span>
                    </div>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={draft.botToken}
                      onChange={(e) =>
                        setDraft((prev) =>
                          prev ? { ...prev, botToken: e.target.value } : prev,
                        )
                      }
                      placeholder="Deixe em branco para manter o token atual"
                      style={styles.input}
                    />
                  </label>

                  {selectedChannel.id === 'slack' && (
                    <label style={styles.field}>
                      <div style={styles.labelRow}>
                        <span style={styles.label}>
                          App Token (Socket Mode)
                        </span>
                        <span
                          style={{
                            ...styles.miniBadge,
                            color: selectedChannel.hasAppToken
                              ? '#86efac'
                              : '#a1a1aa',
                            borderColor: selectedChannel.hasAppToken
                              ? '#15803d'
                              : '#27272a',
                          }}
                        >
                          {selectedChannel.hasAppToken
                            ? 'Configurado'
                            : 'Não configurado'}
                        </span>
                      </div>
                      <input
                        type="password"
                        autoComplete="new-password"
                        value={draft.appToken}
                        onChange={(e) =>
                          setDraft((prev) =>
                            prev ? { ...prev, appToken: e.target.value } : prev,
                          )
                        }
                        placeholder="Deixe em branco para manter o App Token atual"
                        style={styles.input}
                      />
                    </label>
                  )}
                </div>
              </section>
            )}

            {/* Barra de salvar/descartar */}
            <div style={styles.actionBar}>
              <button
                type="button"
                disabled={!isDirty || saving}
                onClick={() => {
                  setDraft(draftFromChannel(selectedChannel));
                  setSavedNotice(false);
                  setError(null);
                }}
                style={{
                  ...styles.secondaryBtn,
                  ...(!isDirty || saving ? styles.disabledBtn : {}),
                }}
              >
                <RotateCcw size={14} />
                <span>Descartar</span>
              </button>

              <button
                type="button"
                disabled={!isDirty || saving}
                onClick={() => void handleSave()}
                style={{
                  ...styles.primaryBtn,
                  ...(!isDirty || saving ? styles.disabledBtn : {}),
                }}
              >
                {saving ? <Loader2 size={14} /> : <Save size={14} />}
                <span>{saving ? 'Salvando…' : 'Salvar alterações'}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  root: {
    display: 'grid',
    gridTemplateColumns: '290px minmax(0, 1fr)',
    gap: '16px',
    height: '100%',
    minHeight: 0,
    overflow: 'hidden',
  },
  centerBox: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px',
    height: '100%',
    color: '#a1a1aa',
    fontSize: '14px',
  },
  listPane: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    border: '1px solid #27272a',
    borderRadius: '10px',
    backgroundColor: '#111114',
    padding: '12px',
    minHeight: 0,
    overflow: 'hidden',
  },
  listHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
  },
  listTitle: {
    fontSize: '14px',
    fontWeight: 600,
    color: '#f4f4f5',
  },
  listSubtitle: {
    fontSize: '12px',
    color: '#a1a1aa',
  },
  iconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '30px',
    height: '30px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    cursor: 'pointer',
  },
  listItems: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    overflowY: 'auto',
    flex: 1,
    minHeight: 0,
  },
  channelCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    textAlign: 'left',
    padding: '10px 12px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#e4e4e7',
    cursor: 'pointer',
  },
  channelCardActive: {
    borderColor: '#38bdf8',
    backgroundColor: '#0c1f2e',
  },
  channelCardTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
  },
  channelCardName: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '14px',
    fontWeight: 600,
  },
  channelCardMeta: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '6px',
    fontSize: '11px',
    color: '#a1a1aa',
  },
  statusPill: {
    fontSize: '11px',
    fontWeight: 600,
    padding: '2px 7px',
    borderRadius: '999px',
    borderWidth: '1px',
    borderStyle: 'solid',
    whiteSpace: 'nowrap',
  },
  statusPillLarge: {
    fontSize: '12px',
    fontWeight: 600,
    padding: '4px 10px',
    borderRadius: '999px',
    borderWidth: '1px',
    borderStyle: 'solid',
    whiteSpace: 'nowrap',
  },
  agentChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '1px 6px',
    borderRadius: '999px',
    backgroundColor: '#27272a',
    color: '#d4d4d8',
    fontSize: '11px',
  },
  addBox: {
    display: 'flex',
    gap: '6px',
    paddingTop: '8px',
    borderTop: '1px solid #27272a',
  },
  addSelect: {
    flex: 1,
    padding: '6px 8px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#e4e4e7',
    fontSize: '12px',
  },
  addBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    borderRadius: '6px',
    border: '1px solid #0369a1',
    backgroundColor: '#082f49',
    color: '#7dd3fc',
    cursor: 'pointer',
  },
  detailPane: {
    border: '1px solid #27272a',
    borderRadius: '10px',
    backgroundColor: '#111114',
    minHeight: 0,
    overflow: 'hidden',
    display: 'flex',
    flexDirection: 'column',
  },
  detailScroll: {
    padding: '16px 20px',
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
    flex: 1,
    minHeight: 0,
  },
  detailHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    paddingBottom: '12px',
    borderBottom: '1px solid #27272a',
  },
  detailTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
  },
  detailTitle: {
    margin: 0,
    fontSize: '18px',
    fontWeight: 600,
    color: '#f4f4f5',
  },
  detailSubtitle: {
    fontSize: '12px',
    color: '#a1a1aa',
    marginTop: '2px',
  },
  errorBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '10px 12px',
    borderRadius: '8px',
    border: '1px solid #991b1b',
    backgroundColor: '#2a1215',
    color: '#fca5a5',
    fontSize: '13px',
  },
  successBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '10px 12px',
    borderRadius: '8px',
    border: '1px solid #15803d',
    backgroundColor: '#052e16',
    color: '#86efac',
    fontSize: '13px',
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    padding: '14px 16px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
  },
  cardHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '13px',
    fontWeight: 600,
    color: '#e4e4e7',
  },
  metricsGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
    gap: '8px',
  },
  metricBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
    padding: '8px 10px',
    borderRadius: '6px',
    backgroundColor: '#111114',
    border: '1px solid #27272a',
  },
  metricLabel: {
    fontSize: '11px',
    color: '#a1a1aa',
  },
  metricValue: {
    fontSize: '13px',
    fontWeight: 500,
    color: '#f4f4f5',
  },
  accountsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  accountRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    padding: '8px 10px',
    borderRadius: '6px',
    backgroundColor: '#111114',
    border: '1px solid #27272a',
    fontSize: '12px',
  },
  accountMain: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  mutedText: {
    color: '#a1a1aa',
  },
  miniBadge: {
    fontSize: '11px',
    padding: '1px 7px',
    borderRadius: '999px',
    borderWidth: '1px',
    borderStyle: 'solid',
  },
  qrControls: {
    display: 'flex',
    alignItems: 'flex-end',
    gap: '10px',
    flexWrap: 'wrap',
  },
  inlineField: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: '180px',
  },
  qrStatus: {
    fontSize: '12px',
    color: '#7dd3fc',
  },
  qrPreview: {
    display: 'flex',
    justifyContent: 'center',
    padding: '12px',
    borderRadius: '8px',
    backgroundColor: '#ffffff',
    width: 'fit-content',
  },
  qrImg: {
    width: '220px',
    height: '220px',
    objectFit: 'contain',
  },
  qrRaw: {
    color: '#09090b',
    fontSize: '11px',
    wordBreak: 'break-all',
  },
  formGrid: {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
  },
  twoCol: {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: '10px',
  },
  field: {
    display: 'flex',
    flexDirection: 'column',
    gap: '5px',
  },
  labelRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
  },
  label: {
    fontSize: '12px',
    fontWeight: 500,
    color: '#d4d4d8',
  },
  hint: {
    fontSize: '11px',
    color: '#a1a1aa',
  },
  toggleRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
    padding: '8px 10px',
    borderRadius: '6px',
    backgroundColor: '#111114',
    border: '1px solid #27272a',
    cursor: 'pointer',
  },
  toggleTitle: {
    fontSize: '13px',
    fontWeight: 500,
    color: '#f4f4f5',
  },
  input: {
    padding: '8px 10px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    color: '#f4f4f5',
    fontSize: '13px',
    outline: 'none',
  },
  textarea: {
    padding: '8px 10px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    color: '#f4f4f5',
    fontSize: '12px',
    fontFamily: 'monospace',
    resize: 'vertical',
    outline: 'none',
  },
  actionBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '10px',
    paddingTop: '4px',
  },
  primaryBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '8px 14px',
    borderRadius: '6px',
    border: '1px solid #0284c7',
    backgroundColor: '#0369a1',
    color: '#f0f9ff',
    fontSize: '13px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  secondaryBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '8px 12px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#e4e4e7',
    fontSize: '13px',
    fontWeight: 500,
    cursor: 'pointer',
  },
  disabledBtn: {
    opacity: 0.45,
    cursor: 'not-allowed',
  },
};
