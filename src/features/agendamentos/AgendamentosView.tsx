import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  Edit3,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  createCronJob,
  deleteCronJob,
  fetchCronAgents,
  fetchCronJobs,
  runCronJobNow,
  updateCronJob,
} from './api';
import {
  buildCronSchedule,
  createEmptyCronForm,
  cronFormFromRow,
  formatAgo,
  formatFuture,
  formatScheduleLabel,
  formatTargetLabel,
  type CronAgentOption,
  type CronFormState,
  type CronJobCreateRequest,
  type CronJobPatchRequest,
  type CronRow,
  type CronScheduleInput,
} from './schema';

const REFRESH_MS = 30_000;

type CronFilter = 'all' | 'enabled' | 'paused';

const STATUS_LABEL: Record<string, string> = {
  ok: 'ok',
  error: 'erro',
  skipped: 'pulou',
  unknown: '?',
};

export function AgendamentosView() {
  const [rows, setRows] = useState<CronRow[]>([]);
  const [agents, setAgents] = useState<CronAgentOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<CronFilter>('all');
  const [search, setSearch] = useState('');
  const [busyRunId, setBusyRunId] = useState<string | null>(null);

  const [form, setForm] = useState<CronFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [pendingDelete, setPendingDelete] = useState<CronRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  const ticketRef = useRef(0);

  const load = useCallback(async (showSpinner = false) => {
    const ticket = ++ticketRef.current;
    if (showSpinner) setLoading(true);
    try {
      const [jobs, agentList] = await Promise.all([
        fetchCronJobs(),
        fetchCronAgents(),
      ]);
      if (ticket !== ticketRef.current) return;
      setRows(jobs);
      setAgents(agentList);
      setError(null);
    } catch (err) {
      if (ticket === ticketRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (ticket === ticketRef.current) setLoading(false);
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

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((row) => {
      if (filter === 'enabled' && !row.enabled) return false;
      if (filter === 'paused' && row.enabled) return false;
      if (!q) return true;
      return (
        row.name.toLowerCase().includes(q) ||
        row.description.toLowerCase().includes(q) ||
        row.text.toLowerCase().includes(q) ||
        row.message.toLowerCase().includes(q) ||
        row.agentId.toLowerCase().includes(q) ||
        row.expr.toLowerCase().includes(q)
      );
    });
  }, [rows, filter, search]);

  const activeCount = rows.filter((r) => r.enabled).length;
  const pausedCount = rows.length - activeCount;

  function setField<K extends keyof CronFormState>(
    key: K,
    value: CronFormState[K],
  ) {
    setForm((curr) => (curr ? { ...curr, [key]: value } : curr));
  }

  async function handleToggle(row: CronRow) {
    const nextEnabled = !row.enabled;
    setRows((curr) =>
      curr.map((item) =>
        item.id === row.id ? { ...item, enabled: nextEnabled } : item,
      ),
    );
    try {
      await updateCronJob(row.id, { enabled: nextEnabled });
    } catch (err) {
      setRows((curr) =>
        curr.map((item) =>
          item.id === row.id ? { ...item, enabled: row.enabled } : item,
        ),
      );
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRunNow(row: CronRow) {
    setBusyRunId(row.id);
    setError(null);
    try {
      await runCronJobNow(row.id);
      window.setTimeout(() => void load(false), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyRunId(null);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!form) return;

    const name = form.name.trim();
    if (!name) {
      setFormError('Dê um nome ao agendamento.');
      return;
    }

    const built = buildCronSchedule(form);
    if (form.mode === 'create' && !built.schedule) {
      setFormError(built.error ?? 'Agendamento inválido.');
      return;
    }
    if (form.mode === 'edit' && !built.schedule && built.error) {
      setFormError(built.error);
      return;
    }
    if (form.payloadKind === 'systemEvent' && !form.text.trim()) {
      setFormError('Escreva o texto do evento de sistema.');
      return;
    }
    if (form.payloadKind === 'agentTurn' && !form.message.trim()) {
      setFormError('Escreva a mensagem para o agente.');
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      if (form.mode === 'create') {
        const payload: CronJobCreateRequest = {
          name,
          description: form.description.trim() || null,
          enabled: true,
          agentId:
            form.payloadKind === 'agentTurn' && form.agentId
              ? form.agentId
              : null,
          schedule: built.schedule as CronScheduleInput,
          payloadKind: form.payloadKind as 'systemEvent' | 'agentTurn',
          ...(form.payloadKind === 'systemEvent'
            ? { text: form.text }
            : { message: form.message }),
        };
        await createCronJob(payload);
      } else {
        const patch: CronJobPatchRequest['patch'] = {
          name,
          description: form.description.trim() || null,
          enabled: form.enabled,
          ...(built.schedule ? { schedule: built.schedule } : {}),
          ...(form.payloadKind === 'systemEvent'
            ? { text: form.text }
            : form.payloadKind === 'agentTurn'
              ? { message: form.message }
              : {}),
        };
        await updateCronJob(form.id, patch);
      }
      setForm(null);
      void load(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await deleteCronJob(pendingDelete.id);
      setPendingDelete(null);
      void load(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div style={styles.root}>
      {/* Barra superior */}
      <div style={styles.topBar}>
        <div>
          <div style={styles.heading}>Agendamentos</div>
          <div style={styles.subheading}>
            Jobs do cron do Gateway — execuções automáticas programadas.
          </div>
        </div>

        <div style={styles.topActions}>
          <div style={styles.filterPills}>
            {(
              [
                ['all', `Todos (${rows.length})`],
                ['enabled', `Ativos (${activeCount})`],
                ['paused', `Pausados (${pausedCount})`],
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

          <div style={styles.searchWrap}>
            <Search size={14} color="#71717a" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar agendamento…"
              style={styles.searchInput}
            />
          </div>

          <button
            type="button"
            onClick={() => void load(true)}
            disabled={loading}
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
            onClick={() => {
              setFormError(null);
              setForm(createEmptyCronForm());
            }}
            style={styles.primaryBtn}
          >
            <Plus size={14} />
            <span>Novo agendamento</span>
          </button>
        </div>
      </div>

      {error && (
        <div style={styles.errorBanner}>
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {/* Lista de jobs */}
      <div style={styles.listArea}>
        {loading && rows.length === 0 ? (
          <div style={styles.emptyState}>
            <Loader2 size={18} className="painel-spin" color="#38bdf8" />
            <span>Carregando agendamentos…</span>
          </div>
        ) : filteredRows.length === 0 ? (
          <div style={styles.emptyState}>
            <CalendarClock size={22} color="#52525b" />
            <span>
              {rows.length === 0
                ? 'Nenhum agendamento no Gateway ainda. Clique em "Novo agendamento" para criar.'
                : 'Nenhum agendamento encontrado com esse filtro.'}
            </span>
          </div>
        ) : (
          <div style={styles.jobsList}>
            {filteredRows.map((row) => {
              const preview =
                row.description ||
                (row.payloadKind === 'systemEvent' ? row.text : row.message);
              const isRunningNow = busyRunId === row.id;
              const statusColor =
                row.lastRunStatus === 'ok'
                  ? '#4ade80'
                  : row.lastRunStatus === 'error'
                    ? '#f87171'
                    : row.lastRunStatus === 'skipped'
                      ? '#fde047'
                      : '#a1a1aa';

              return (
                <div
                  key={row.id}
                  style={{
                    ...styles.jobCard,
                    opacity: row.enabled ? 1 : 0.65,
                  }}
                >
                  <div style={styles.jobMain}>
                    <div style={styles.jobTitleRow}>
                      <span
                        style={{
                          ...styles.statusDot,
                          backgroundColor: row.enabled ? '#4ade80' : '#52525b',
                        }}
                      />
                      <span style={styles.jobTitle}>{row.name}</span>
                      <span style={styles.chip}>
                        {row.payloadKind === 'systemEvent'
                          ? 'evento de sistema'
                          : row.payloadKind === 'agentTurn'
                            ? 'turno de agente'
                            : row.payloadKind || '?'}
                      </span>
                      <span style={styles.chipAccent}>
                        <Clock size={11} />
                        <span>{formatScheduleLabel(row)}</span>
                      </span>
                      <span style={styles.chipMuted}>
                        {formatTargetLabel(row)}
                      </span>
                      {row.agentId && (
                        <span style={styles.chipAgent}>@{row.agentId}</span>
                      )}
                    </div>

                    {preview && (
                      <div style={styles.jobPreview} title={preview}>
                        {preview}
                      </div>
                    )}

                    <div style={styles.jobMetaRow}>
                      <span>
                        próxima:{' '}
                        <strong>
                          {row.enabled ? formatFuture(row.nextRunAtMs) : 'pausado'}
                        </strong>
                      </span>

                      {row.lastRunStatus && (
                        <span
                          style={{ ...styles.lastRunBadge, color: statusColor }}
                          title={row.lastRunError || undefined}
                        >
                          {row.lastRunStatus === 'ok' && (
                            <CheckCircle2 size={11} />
                          )}
                          <span>
                            última:{' '}
                            {STATUS_LABEL[row.lastRunStatus] ??
                              row.lastRunStatus}
                            {row.lastRunAtMs
                              ? ` · ${formatAgo(row.lastRunAtMs)}`
                              : ''}
                          </span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div style={styles.jobActions}>
                    <button
                      type="button"
                      onClick={() => void handleToggle(row)}
                      style={{
                        ...styles.actionPillBtn,
                        ...(row.enabled
                          ? styles.actionPillActive
                          : styles.actionPillPaused),
                      }}
                      title={row.enabled ? 'Pausar job' : 'Retomar job'}
                    >
                      {row.enabled ? <Pause size={12} /> : <Play size={12} />}
                      <span>{row.enabled ? 'Ativo' : 'Pausado'}</span>
                    </button>

                    <button
                      type="button"
                      disabled={isRunningNow}
                      onClick={() => void handleRunNow(row)}
                      style={styles.iconActionBtn}
                      title="Rodar agora"
                    >
                      {isRunningNow ? (
                        <Loader2 size={14} className="painel-spin" />
                      ) : (
                        <Play size={14} />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setFormError(null);
                        setForm(cronFormFromRow(row));
                      }}
                      style={styles.iconActionBtn}
                      title="Editar agendamento"
                    >
                      <Edit3 size={14} />
                    </button>

                    <button
                      type="button"
                      onClick={() => setPendingDelete(row)}
                      style={{
                        ...styles.iconActionBtn,
                        color: '#f87171',
                        borderColor: '#7f1d1d',
                      }}
                      title="Excluir agendamento"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Modal Criar / Editar */}
      {form && (
        <div
          style={styles.backdrop}
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) setForm(null);
          }}
        >
          <form onSubmit={(e) => void handleSave(e)} style={styles.modal}>
            <div style={styles.modalHeader}>
              <div style={styles.modalTitle}>
                {form.mode === 'edit'
                  ? 'Editar agendamento'
                  : 'Novo agendamento'}
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => setForm(null)}
                style={styles.iconActionBtn}
                aria-label="Fechar"
              >
                <X size={15} />
              </button>
            </div>

            <div style={styles.modalBody}>
              {formError && <div style={styles.errorBanner}>{formError}</div>}

              <label style={styles.field}>
                <span style={styles.label}>Nome *</span>
                <input
                  type="text"
                  maxLength={120}
                  value={form.name}
                  onChange={(e) => setField('name', e.target.value)}
                  style={styles.input}
                />
              </label>

              <label style={styles.field}>
                <span style={styles.label}>Descrição (opcional)</span>
                <input
                  type="text"
                  maxLength={240}
                  value={form.description}
                  onChange={(e) => setField('description', e.target.value)}
                  style={styles.input}
                />
              </label>

              <div style={styles.sectionBox}>
                <div style={styles.sectionLabel}>QUANDO</div>
                {form.kind === 'on-exit' ? (
                  <div style={styles.helper}>
                    Dispara quando o watcher do Gateway encerrar (gerenciado pelo
                    criador do job).
                  </div>
                ) : (
                  <div style={styles.inlineRow}>
                    <select
                      value={form.kind}
                      onChange={(e) =>
                        setField('kind', e.target.value as CronFormState['kind'])
                      }
                      style={{ ...styles.select, minWidth: '165px' }}
                    >
                      <option value="cron" style={styles.option}>
                        Expressão cron
                      </option>
                      <option value="every" style={styles.option}>
                        A cada intervalo
                      </option>
                      <option value="at" style={styles.option}>
                        Uma vez, em
                      </option>
                    </select>

                    {form.kind === 'cron' && (
                      <>
                        <input
                          type="text"
                          placeholder="0 8 * * 1-5"
                          maxLength={80}
                          value={form.expr}
                          onChange={(e) => setField('expr', e.target.value)}
                          style={{
                            ...styles.input,
                            flex: 1,
                            fontFamily: 'monospace',
                          }}
                        />
                        <input
                          type="text"
                          placeholder="America/Sao_Paulo"
                          value={form.tz}
                          onChange={(e) => setField('tz', e.target.value)}
                          style={{ ...styles.input, width: '175px' }}
                        />
                      </>
                    )}

                    {form.kind === 'every' && (
                      <>
                        <input
                          type="number"
                          min={1}
                          value={form.everyValue}
                          onChange={(e) => setField('everyValue', e.target.value)}
                          style={{ ...styles.input, width: '96px' }}
                        />
                        <select
                          value={form.everyUnit}
                          onChange={(e) =>
                            setField(
                              'everyUnit',
                              e.target.value as CronFormState['everyUnit'],
                            )
                          }
                          style={styles.select}
                        >
                          <option value="minutes" style={styles.option}>
                            minutos
                          </option>
                          <option value="hours" style={styles.option}>
                            horas
                          </option>
                          <option value="days" style={styles.option}>
                            dias
                          </option>
                        </select>
                      </>
                    )}

                    {form.kind === 'at' && (
                      <input
                        type="datetime-local"
                        value={form.atLocal}
                        onChange={(e) => setField('atLocal', e.target.value)}
                        style={{ ...styles.input, flex: 1 }}
                      />
                    )}
                  </div>
                )}
              </div>

              <div style={styles.sectionBox}>
                <div style={styles.sectionLabel}>O QUE EXECUTA</div>
                {form.mode === 'create' ? (
                  <select
                    value={form.payloadKind}
                    onChange={(e) =>
                      setField(
                        'payloadKind',
                        e.target.value as CronFormState['payloadKind'],
                      )
                    }
                    style={styles.select}
                  >
                    <option value="systemEvent" style={styles.option}>
                      Evento de sistema — sessão principal
                    </option>
                    <option value="agentTurn" style={styles.option}>
                      Turno de agente — sessão isolada
                    </option>
                  </select>
                ) : form.payloadKind === 'outro' ? (
                  <div style={styles.helper}>
                    Este job usa um payload especial; nome, agenda e status
                    continuam editáveis.
                  </div>
                ) : (
                  <span style={styles.chip}>
                    {form.payloadKind === 'systemEvent'
                      ? 'Evento de sistema — sessão principal'
                      : 'Turno de agente — sessão isolada'}
                  </span>
                )}

                {form.payloadKind === 'systemEvent' && (
                  <label style={styles.field}>
                    <span style={styles.label}>Texto do evento *</span>
                    <textarea
                      rows={4}
                      value={form.text}
                      onChange={(e) => setField('text', e.target.value)}
                      placeholder="Injetado como evento na sessão principal do agente."
                      style={styles.textarea}
                    />
                  </label>
                )}

                {form.payloadKind === 'agentTurn' && (
                  <>
                    <label style={styles.field}>
                      <span style={styles.label}>Mensagem para o agente *</span>
                      <textarea
                        rows={4}
                        value={form.message}
                        onChange={(e) => setField('message', e.target.value)}
                        placeholder="Mensagem entregue ao agente no turno agendado."
                        style={styles.textarea}
                      />
                    </label>
                    {form.mode === 'create' && (
                      <label style={styles.field}>
                        <span style={styles.label}>Agente</span>
                        <select
                          value={form.agentId}
                          onChange={(e) => setField('agentId', e.target.value)}
                          style={styles.select}
                        >
                          <option value="" style={styles.option}>
                            Agente padrão do Gateway
                          </option>
                          {agents.map((ag) => (
                            <option key={ag.id} value={ag.id} style={styles.option}>
                              {ag.emoji ? `${ag.emoji} ` : ''}
                              {ag.name || ag.id}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </>
                )}
              </div>

              {form.mode === 'edit' && (
                <label style={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={form.enabled}
                    onChange={(e) => setField('enabled', e.target.checked)}
                  />
                  <span>Agendamento ativo</span>
                </label>
              )}
            </div>

            <div style={styles.modalFooter}>
              <button
                type="button"
                disabled={saving}
                onClick={() => setForm(null)}
                style={styles.secondaryBtn}
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={saving}
                style={{ ...styles.primaryBtn, opacity: saving ? 0.6 : 1 }}
              >
                {saving && <Loader2 size={14} className="painel-spin" />}
                <span>{saving ? 'Salvando…' : 'Salvar'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal confirmar exclusão */}
      {pendingDelete && (
        <div
          style={styles.backdrop}
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleting) {
              setPendingDelete(null);
            }
          }}
        >
          <div style={{ ...styles.modal, maxWidth: '420px' }}>
            <div style={styles.modalHeader}>
              <div style={styles.modalTitle}>Excluir agendamento?</div>
            </div>
            <div style={styles.modalBody}>
              <div style={{ fontSize: '13px', color: '#d4d4d8', lineHeight: 1.5 }}>
                “<strong>{pendingDelete.name}</strong>” deixará de rodar. Essa
                ação não pode ser desfeita.
              </div>
            </div>
            <div style={styles.modalFooter}>
              <button
                type="button"
                disabled={deleting}
                onClick={() => setPendingDelete(null)}
                style={styles.secondaryBtn}
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                style={styles.dangerBtn}
              >
                {deleting && <Loader2 size={14} className="painel-spin" />}
                <span>{deleting ? 'Excluindo…' : 'Excluir'}</span>
              </button>
            </div>
          </div>
        </div>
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
  topBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    flexWrap: 'wrap',
    flexShrink: 0,
  },
  heading: {
    fontSize: '16px',
    fontWeight: 700,
    color: '#f4f4f5',
  },
  subheading: {
    fontSize: '12px',
    color: '#71717a',
    marginTop: '2px',
  },
  topActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  filterPills: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
  },
  filterPill: {
    padding: '5px 10px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    backgroundColor: 'transparent',
    color: '#a1a1aa',
    fontSize: '11.5px',
    cursor: 'pointer',
  },
  filterPillActive: {
    borderColor: '#0284c7',
    backgroundColor: '#082f49',
    color: '#bae6fd',
  },
  searchWrap: {
    display: 'flex',
    alignItems: 'center',
    gap: '7px',
    padding: '7px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    width: '210px',
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    border: 'none',
    outline: 'none',
    backgroundColor: 'transparent',
    color: '#f4f4f5',
    fontSize: '12.5px',
  },
  primaryBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 12px',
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
  dangerBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 12px',
    borderRadius: '8px',
    border: '1px solid #ef4444',
    backgroundColor: '#7f1d1d',
    color: '#fecaca',
    fontSize: '12.5px',
    fontWeight: 600,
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
    flexShrink: 0,
  },
  listArea: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
  },
  emptyState: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px',
    color: '#71717a',
    fontSize: '13px',
    borderRadius: '12px',
    border: '1px dashed #27272a',
    backgroundColor: '#0c0c0f',
    padding: '28px',
  },
  jobsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  jobCard: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '14px',
    flexWrap: 'wrap',
    padding: '13px 16px',
    borderRadius: '11px',
    border: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  jobMain: {
    flex: 1,
    minWidth: '240px',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  jobTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  statusDot: {
    width: '8px',
    height: '8px',
    borderRadius: '50%',
    flexShrink: 0,
  },
  jobTitle: {
    fontSize: '14px',
    fontWeight: 600,
    color: '#f4f4f5',
  },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '2px 8px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    fontSize: '11px',
  },
  chipAccent: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '2px 8px',
    borderRadius: '999px',
    border: '1px solid #0369a1',
    backgroundColor: '#082f49',
    color: '#bae6fd',
    fontSize: '11px',
    fontFamily: 'monospace',
  },
  chipMuted: {
    padding: '2px 8px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    color: '#a1a1aa',
    fontSize: '11px',
  },
  chipAgent: {
    padding: '2px 8px',
    borderRadius: '999px',
    border: '1px solid #3730a3',
    backgroundColor: '#1e1b4b',
    color: '#c7d2fe',
    fontSize: '11px',
  },
  jobPreview: {
    fontSize: '12.5px',
    color: '#a1a1aa',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  jobMetaRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    flexWrap: 'wrap',
    fontSize: '11.5px',
    color: '#71717a',
  },
  lastRunBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontSize: '11.5px',
  },
  jobActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexShrink: 0,
  },
  actionPillBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '5px 10px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    fontSize: '11.5px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  actionPillActive: {
    borderColor: '#15803d',
    backgroundColor: '#052e16',
    color: '#86efac',
  },
  actionPillPaused: {
    borderColor: '#3f3f46',
    backgroundColor: '#18181b',
    color: '#a1a1aa',
  },
  iconActionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    cursor: 'pointer',
  },
  backdrop: {
    position: 'fixed',
    inset: 0,
    zIndex: 60,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '16px',
  },
  modal: {
    width: '100%',
    maxWidth: '620px',
    maxHeight: '90vh',
    backgroundColor: '#111114',
    border: '1px solid #27272a',
    borderRadius: '12px',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
  },
  modalHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    padding: '14px 16px',
    borderBottom: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  modalTitle: {
    fontSize: '15px',
    fontWeight: 600,
    color: '#f4f4f5',
  },
  modalBody: {
    flex: 1,
    overflowY: 'auto',
    padding: '16px',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
  },
  sectionBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    padding: '12px',
    borderRadius: '10px',
    border: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  sectionLabel: {
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.05em',
    color: '#a1a1aa',
  },
  inlineRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  field: {
    display: 'flex',
    flexDirection: 'column',
    gap: '5px',
    minWidth: 0,
  },
  label: {
    fontSize: '12px',
    fontWeight: 500,
    color: '#d4d4d8',
  },
  helper: {
    fontSize: '12px',
    color: '#a1a1aa',
  },
  input: {
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#09090b',
    color: '#f4f4f5',
    fontSize: '13px',
    outline: 'none',
  },
  select: {
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#09090b',
    color: '#f4f4f5',
    fontSize: '13px',
    outline: 'none',
    cursor: 'pointer',
  },
  option: {
    backgroundColor: '#18181b',
    color: '#f4f4f5',
  },
  textarea: {
    width: '100%',
    resize: 'vertical',
    padding: '9px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#09090b',
    color: '#f4f4f5',
    fontSize: '13px',
    fontFamily: 'inherit',
    outline: 'none',
  },
  checkboxRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '13px',
    color: '#d4d4d8',
    cursor: 'pointer',
  },
  modalFooter: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '8px',
    padding: '12px 16px',
    borderTop: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
};
