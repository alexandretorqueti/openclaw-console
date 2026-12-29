import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Bot,
  Check,
  Cpu,
  Edit3,
  Folder,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  X,
} from 'lucide-react';
import {
  createAgent,
  deleteAgent,
  fetchAgentContextFiles,
  fetchAgentsWorkspaceData,
  saveAgentContextFiles,
  updateAgent,
} from './api';
import {
  CONTEXT_FILE_DESCRIPTIONS,
  applyContextDiscipline,
  formatCompactNumber,
  formatModelSize,
  hasContextDiscipline,
  suggestAgentWorkspace,
  type AgentContextFile,
  type AgentContextFileName,
  type AgentRecord,
  type GatewayAdminStatus,
  type ModelChoice,
} from './schema';

interface AgentFormState {
  agentId?: string;
  name: string;
  workspace: string;
  model: string;
  emoji: string;
  avatar: string;
  deleteFiles: boolean;
}

type EditableContextFile = AgentContextFile & { dirty: boolean };

const EMPTY_FORM: AgentFormState = {
  name: '',
  workspace: '',
  model: '',
  emoji: '🤖',
  avatar: '',
  deleteFiles: false,
};

interface AgentesViewProps {
  onAgentsChanged?: () => void;
}

export function AgentesView({ onAgentsChanged }: AgentesViewProps) {
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [models, setModels] = useState<ModelChoice[]>([]);
  const [status, setStatus] = useState<GatewayAdminStatus>({ canAdmin: true });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const [form, setForm] = useState<AgentFormState | null>(null);
  const [originalWorkspace, setOriginalWorkspace] = useState('');
  const [contextFiles, setContextFiles] = useState<EditableContextFile[]>([]);
  const [selectedFile, setSelectedFile] = useState<AgentContextFileName | undefined>(
    undefined,
  );
  const [filesLoading, setFilesLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const defaultWorkspaceRoot =
    status.defaultAgentWorkspaceRoot ?? '/data/.openclaw';
  const canAdmin = status.canAdmin !== false;

  const load = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const result = await fetchAgentsWorkspaceData();
      setAgents(result.agents);
      setModels(result.models);
      setStatus(result.status);
      setError(null);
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

  const filteredAgents = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return agents;
    return agents.filter(
      (ag) =>
        ag.id.toLowerCase().includes(q) ||
        ag.name.toLowerCase().includes(q) ||
        (ag.model ?? '').toLowerCase().includes(q) ||
        (ag.workspace ?? '').toLowerCase().includes(q),
    );
  }, [agents, search]);

  function openCreate() {
    setForm(EMPTY_FORM);
    setOriginalWorkspace('');
    setContextFiles([]);
    setSelectedFile(undefined);
    setFormError(null);
  }

  function openEdit(agent: AgentRecord) {
    const workspace = agent.workspace ?? '';
    setForm({
      agentId: agent.id,
      name: agent.name,
      workspace,
      model: agent.model ?? '',
      emoji: agent.emoji ?? '',
      avatar: agent.avatar ?? '',
      deleteFiles: false,
    });
    setOriginalWorkspace(workspace);
    setContextFiles([]);
    setSelectedFile(undefined);
    setFormError(null);
    setFilesLoading(true);

    void fetchAgentContextFiles(agent.id)
      .then((res) => {
        if (res.workspace) {
          setOriginalWorkspace(res.workspace);
          setForm((curr) =>
            curr?.agentId === agent.id
              ? { ...curr, workspace: res.workspace ?? curr.workspace }
              : curr,
          );
        }
        const editable = res.files.map((file) => ({
          ...file,
          content: file.content ?? '',
          dirty: false,
        }));
        setContextFiles(editable);
        setSelectedFile(editable[0]?.name);
      })
      .catch((err) => {
        setFormError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setFilesLoading(false));
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!form) return;
    const name = form.name.trim();
    const workspace =
      form.workspace.trim() ||
      suggestAgentWorkspace(name, defaultWorkspaceRoot);
    if (!name || !workspace) {
      setFormError('Informe nome e caminho de workspace válidos.');
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      if (form.agentId) {
        await updateAgent({
          agentId: form.agentId,
          name,
          workspace,
          ...(form.model.trim() ? { model: form.model.trim() } : {}),
          emoji: form.emoji.trim(),
          ...(form.avatar.trim() ? { avatar: form.avatar.trim() } : {}),
        });

        const workspaceChanged = workspace !== originalWorkspace;
        const filesToWrite = contextFiles
          .filter((file) => file.dirty || (workspaceChanged && !file.missing))
          .map((file) => ({ name: file.name, content: file.content ?? '' }));
        if (filesToWrite.length > 0) {
          await saveAgentContextFiles(form.agentId, filesToWrite);
        }
      } else {
        await createAgent({
          name,
          workspace,
          ...(form.model.trim() ? { model: form.model.trim() } : {}),
          emoji: form.emoji.trim(),
          ...(form.avatar.trim() ? { avatar: form.avatar.trim() } : {}),
        });
      }

      setForm(null);
      await load(false);
      onAgentsChanged?.();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!form?.agentId || form.agentId === 'main') return;
    const ok = window.confirm(
      `Excluir o agente "${form.name}"?${
        form.deleteFiles
          ? ' O workspace e os arquivos do agente também serão removidos.'
          : ' O workspace será preservado.'
      }`,
    );
    if (!ok) return;

    setSaving(true);
    setFormError(null);
    try {
      await deleteAgent(form.agentId, form.deleteFiles);
      setForm(null);
      await load(false);
      onAgentsChanged?.();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function handleInsertDiscipline() {
    setContextFiles((curr) =>
      curr.map((file) =>
        file.name === 'AGENTS.md'
          ? {
              ...file,
              content: applyContextDiscipline(file.content ?? ''),
              missing: false,
              dirty: true,
            }
          : file,
      ),
    );
    setSelectedFile('AGENTS.md');
  }

  const activeFile = contextFiles.find((f) => f.name === selectedFile);
  const currentModelKnown =
    !form?.model ||
    models.some(
      (m) => `${m.provider}/${m.id}` === form.model || m.alias === form.model,
    );
  const agentsMdFile = contextFiles.find((f) => f.name === 'AGENTS.md');
  const disciplineActive = Boolean(
    agentsMdFile?.content && hasContextDiscipline(agentsMdFile.content),
  );

  return (
    <div style={styles.root}>
      {/* Barra superior */}
      <div style={styles.topBar}>
        <div>
          <div style={styles.heading}>Manutenção de Agentes</div>
          <div style={styles.subheading}>
            Identidade, workspace, modelo padrão e arquivos de contexto dos agentes.
          </div>
        </div>

        <div style={styles.topActions}>
          <div style={styles.searchWrap}>
            <Search size={14} color="#71717a" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar agente, modelo ou workspace…"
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
            onClick={openCreate}
            disabled={!canAdmin}
            style={{
              ...styles.primaryBtn,
              opacity: canAdmin ? 1 : 0.5,
            }}
          >
            <Plus size={14} />
            <span>Novo agente</span>
          </button>
        </div>
      </div>

      {!canAdmin && (
        <div style={styles.warnBanner}>
          <AlertTriangle size={14} />
          <span>
            A administração de agentes exige o escopo <code>operator.admin</code>.
            A listagem segue disponível, mas criação e edição estão bloqueadas.
          </span>
        </div>
      )}

      {error && (
        <div style={styles.errorBanner}>
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {/* Grid de cards/tabela de agentes */}
      <div style={styles.listArea}>
        {loading && agents.length === 0 ? (
          <div style={styles.emptyState}>
            <Loader2 size={18} className="painel-spin" color="#38bdf8" />
            <span>Carregando agentes configurados…</span>
          </div>
        ) : filteredAgents.length === 0 ? (
          <div style={styles.emptyState}>
            <Bot size={20} color="#52525b" />
            <span>Nenhum agente encontrado.</span>
          </div>
        ) : (
          <div style={styles.tableWrap}>
            <div style={styles.tableHead}>
              <span style={{ flex: 1.3 }}>AGENTE</span>
              <span style={{ flex: 1.2 }}>MODELO</span>
              <span style={{ flex: 1.6 }}>WORKSPACE</span>
              <span style={{ width: '90px', textAlign: 'right' }}>AÇÕES</span>
            </div>

            {filteredAgents.map((agent) => {
              const isPrincipal = agent.id === 'main' || Boolean(agent.isDefault);
              return (
                <div key={agent.id} style={styles.tableRow}>
                  <div style={{ ...styles.cellAgent, flex: 1.3 }}>
                    <div style={styles.emojiBox}>{agent.emoji || '🤖'}</div>
                    <div style={styles.agentIdentity}>
                      <div style={styles.agentNameRow}>
                        <span style={styles.agentName}>{agent.name}</span>
                        {isPrincipal && (
                          <span style={styles.principalBadge}>
                            <Shield size={10} />
                            <span>principal</span>
                          </span>
                        )}
                      </div>
                      <span style={styles.agentIdText}>{agent.id}</span>
                    </div>
                  </div>

                  <div style={{ ...styles.cellMono, flex: 1.2 }}>
                    <Cpu size={13} color="#71717a" style={{ flexShrink: 0 }} />
                    <span
                      style={styles.ellipsis}
                      title={agent.model ?? 'Modelo padrão do Gateway'}
                    >
                      {agent.model ?? 'padrão'}
                    </span>
                  </div>

                  <div style={{ ...styles.cellMono, flex: 1.6 }}>
                    <Folder size={13} color="#71717a" style={{ flexShrink: 0 }} />
                    <span
                      style={styles.ellipsis}
                      title={agent.workspace ?? 'padrão'}
                    >
                      {agent.workspace ?? 'padrão'}
                    </span>
                  </div>

                  <div style={styles.cellActions}>
                    <button
                      type="button"
                      disabled={!canAdmin}
                      onClick={() => openEdit(agent)}
                      style={{
                        ...styles.editBtn,
                        opacity: canAdmin ? 1 : 0.45,
                      }}
                    >
                      <Edit3 size={13} />
                      <span>Editar</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Modal de Criar / Editar Agente + Arquivos de Contexto */}
      {form && (
        <div
          style={styles.backdrop}
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) setForm(null);
          }}
        >
          <form onSubmit={(e) => void handleSave(e)} style={styles.modal}>
            <div style={styles.modalHeader}>
              <div>
                <div style={styles.modalTitle}>
                  {form.agentId ? `Editar agente · ${form.name}` : 'Novo agente'}
                </div>
                {form.agentId && (
                  <div style={styles.modalSub}>ID: {form.agentId}</div>
                )}
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => setForm(null)}
                style={styles.iconBtn}
                aria-label="Fechar"
              >
                <X size={16} />
              </button>
            </div>

            <div style={styles.modalBody}>
              {formError && <div style={styles.errorBanner}>{formError}</div>}

              <div style={styles.fieldRow}>
                <label style={{ ...styles.field, flex: 1 }}>
                  <span style={styles.label}>Nome *</span>
                  <input
                    type="text"
                    required
                    maxLength={120}
                    value={form.name}
                    onChange={(e) => {
                      const nextName = e.target.value;
                      setForm((curr) =>
                        curr
                          ? {
                              ...curr,
                              name: nextName,
                              ...(!curr.agentId && !curr.workspace
                                ? {
                                    workspace: suggestAgentWorkspace(
                                      nextName,
                                      defaultWorkspaceRoot,
                                    ),
                                  }
                                : {}),
                            }
                          : curr,
                      );
                    }}
                    style={styles.input}
                  />
                </label>

                <label style={{ ...styles.field, width: '96px' }}>
                  <span style={styles.label}>Emoji</span>
                  <input
                    type="text"
                    maxLength={32}
                    value={form.emoji}
                    onChange={(e) =>
                      setForm((curr) =>
                        curr ? { ...curr, emoji: e.target.value } : curr,
                      )
                    }
                    style={{ ...styles.input, textAlign: 'center' }}
                  />
                </label>
              </div>

              <label style={styles.field}>
                <span style={styles.label}>
                  Workspace (caminho dos arquivos de contexto) *
                </span>
                <input
                  type="text"
                  required
                  maxLength={1000}
                  value={form.workspace}
                  onChange={(e) =>
                    setForm((curr) =>
                      curr ? { ...curr, workspace: e.target.value } : curr,
                    )
                  }
                  style={{ ...styles.input, fontFamily: 'monospace' }}
                />
                <span style={styles.helper}>
                  Raiz sugerida: {defaultWorkspaceRoot}
                </span>
              </label>

              <div style={styles.fieldRow}>
                <label style={{ ...styles.field, flex: 1.4 }}>
                  <span style={styles.label}>Modelo</span>
                  <select
                    value={form.model}
                    onChange={(e) =>
                      setForm((curr) =>
                        curr ? { ...curr, model: e.target.value } : curr,
                      )
                    }
                    style={styles.select}
                  >
                    <option value="" style={styles.option}>
                      Modelo padrão do Gateway
                    </option>
                    {!currentModelKnown && form.model && (
                      <option value={form.model} style={styles.option}>
                        {form.model} (configurado atualmente)
                      </option>
                    )}
                    {models.map((m) => {
                      const ref = `${m.provider}/${m.id}`;
                      const size = formatModelSize(m.sizeBytes);
                      return (
                        <option key={ref} value={ref} style={styles.option}>
                          {m.name}
                          {size ? ` (${size})` : ''} · {ref}
                          {m.contextWindow
                            ? ` · ctx ${formatCompactNumber(m.contextWindow)}`
                            : ''}
                        </option>
                      );
                    })}
                  </select>
                </label>

                <label style={{ ...styles.field, flex: 1 }}>
                  <span style={styles.label}>Avatar (URL / caminho)</span>
                  <input
                    type="text"
                    value={form.avatar}
                    placeholder="Opcional"
                    onChange={(e) =>
                      setForm((curr) =>
                        curr ? { ...curr, avatar: e.target.value } : curr,
                      )
                    }
                    style={styles.input}
                  />
                </label>
              </div>

              {/* Editor de arquivos de contexto (modo edição) */}
              {form.agentId && (
                <div style={styles.contextBox}>
                  <div style={styles.contextHeader}>
                    <div>
                      <div style={styles.contextTitle}>Arquivos de contexto</div>
                      <div style={styles.helper}>
                        Lidos do workspace e sobrescritos somente ao salvar.
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={filesLoading || !agentsMdFile}
                      onClick={handleInsertDiscipline}
                      style={styles.disciplineBtn}
                      title="Insere ou atualiza no AGENTS.md as regras de disciplina de contexto"
                    >
                      {disciplineActive ? (
                        <Check size={13} color="#4ade80" />
                      ) : (
                        <BookOpen size={13} />
                      )}
                      <span>Disciplina de contexto</span>
                    </button>
                  </div>

                  {filesLoading ? (
                    <div style={styles.filesLoading}>
                      <Loader2 size={14} className="painel-spin" color="#38bdf8" />
                      <span>Carregando arquivos do workspace…</span>
                    </div>
                  ) : contextFiles.length === 0 ? (
                    <div style={styles.helper}>
                      Nenhum arquivo de contexto retornado pelo Gateway.
                    </div>
                  ) : (
                    <>
                      <div style={styles.fileTabs}>
                        {contextFiles.map((file) => {
                          const active = file.name === selectedFile;
                          return (
                            <button
                              key={file.name}
                              type="button"
                              onClick={() => setSelectedFile(file.name)}
                              style={{
                                ...styles.fileTab,
                                ...(active ? styles.fileTabActive : {}),
                              }}
                              title={CONTEXT_FILE_DESCRIPTIONS[file.name]}
                            >
                              <span>{file.name}</span>
                              {file.dirty && <span style={styles.dirtyDot}>●</span>}
                              {file.missing && !file.dirty && (
                                <span style={styles.missingTag}>novo</span>
                              )}
                            </button>
                          );
                        })}
                      </div>

                      {activeFile && (
                        <div style={styles.fileEditorWrap}>
                          <div style={styles.fileMetaRow}>
                            <span>
                              {CONTEXT_FILE_DESCRIPTIONS[activeFile.name]}
                            </span>
                            <span>
                              {activeFile.dirty
                                ? 'Alterado — será gravado ao salvar'
                                : activeFile.missing
                                  ? 'Arquivo ainda não existe'
                                  : `${formatCompactNumber(activeFile.size)} bytes`}
                            </span>
                          </div>
                          <textarea
                            rows={11}
                            value={activeFile.content ?? ''}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              setContextFiles((curr) =>
                                curr.map((item) =>
                                  item.name === activeFile.name
                                    ? {
                                        ...item,
                                        content: nextVal,
                                        missing: false,
                                        dirty: true,
                                      }
                                    : item,
                                ),
                              );
                            }}
                            style={styles.contextTextarea}
                          />
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {form.agentId && form.agentId !== 'main' && (
                <label style={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={form.deleteFiles}
                    onChange={(e) =>
                      setForm((curr) =>
                        curr ? { ...curr, deleteFiles: e.target.checked } : curr,
                      )
                    }
                  />
                  <span>
                    Excluir também workspace e arquivos ao remover este agente
                  </span>
                </label>
              )}

              {form.agentId === 'main' && (
                <div style={styles.infoNote}>
                  O agente principal (<code>main</code>) pode ser editado, mas não
                  pode ser excluído.
                </div>
              )}
            </div>

            <div style={styles.modalFooter}>
              {form.agentId && form.agentId !== 'main' ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleDelete()}
                  style={styles.dangerBtn}
                >
                  <Trash2 size={14} />
                  <span>Excluir</span>
                </button>
              ) : (
                <span />
              )}

              <div style={styles.footerRight}>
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
                  disabled={
                    saving ||
                    filesLoading ||
                    !form.name.trim() ||
                    !form.workspace.trim()
                  }
                  style={{
                    ...styles.primaryBtn,
                    opacity:
                      saving ||
                      filesLoading ||
                      !form.name.trim() ||
                      !form.workspace.trim()
                        ? 0.55
                        : 1,
                  }}
                >
                  {saving && <Loader2 size={14} className="painel-spin" />}
                  <span>{saving ? 'Salvando…' : 'Salvar'}</span>
                </button>
              </div>
            </div>
          </form>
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
  searchWrap: {
    display: 'flex',
    alignItems: 'center',
    gap: '7px',
    padding: '7px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#111114',
    width: '260px',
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
  warnBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '9px 12px',
    borderRadius: '8px',
    border: '1px solid #854d0e',
    backgroundColor: '#42200666',
    color: '#fde68a',
    fontSize: '12px',
    flexShrink: 0,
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
    borderRadius: '12px',
    border: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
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
    padding: '28px',
  },
  tableWrap: {
    display: 'flex',
    flexDirection: 'column',
  },
  tableHead: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    padding: '10px 16px',
    borderBottom: '1px solid #27272a',
    backgroundColor: '#111114',
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.05em',
    color: '#71717a',
  },
  tableRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    padding: '11px 16px',
    borderBottom: '1px solid #18181b',
  },
  cellAgent: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    minWidth: 0,
  },
  emojiBox: {
    width: '34px',
    height: '34px',
    borderRadius: '9px',
    backgroundColor: '#18181b',
    border: '1px solid #27272a',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '16px',
    flexShrink: 0,
  },
  agentIdentity: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  agentNameRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
  },
  agentName: {
    fontSize: '13.5px',
    fontWeight: 600,
    color: '#f4f4f5',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  principalBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '3px',
    padding: '1px 6px',
    borderRadius: '999px',
    border: '1px solid #0369a1',
    backgroundColor: '#082f49',
    color: '#bae6fd',
    fontSize: '10px',
    fontWeight: 600,
  },
  agentIdText: {
    fontSize: '11px',
    color: '#71717a',
    fontFamily: 'monospace',
  },
  cellMono: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    minWidth: 0,
    fontSize: '12px',
    color: '#d4d4d8',
    fontFamily: 'monospace',
  },
  ellipsis: {
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  cellActions: {
    width: '90px',
    display: 'flex',
    justifyContent: 'flex-end',
    flexShrink: 0,
  },
  editBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '5px 10px',
    borderRadius: '7px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#e4e4e7',
    fontSize: '12px',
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
    maxWidth: '780px',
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
  modalSub: {
    fontSize: '11px',
    color: '#71717a',
    fontFamily: 'monospace',
    marginTop: '2px',
  },
  iconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    borderRadius: '7px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#a1a1aa',
    cursor: 'pointer',
  },
  modalBody: {
    flex: 1,
    overflowY: 'auto',
    padding: '16px',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
  },
  fieldRow: {
    display: 'flex',
    gap: '10px',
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
    fontSize: '11px',
    color: '#71717a',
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
  contextBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    padding: '12px',
    borderRadius: '10px',
    border: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  contextHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    flexWrap: 'wrap',
  },
  contextTitle: {
    fontSize: '13px',
    fontWeight: 600,
    color: '#f4f4f5',
  },
  disciplineBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '5px 10px',
    borderRadius: '7px',
    border: '1px solid #0369a1',
    backgroundColor: '#082f49',
    color: '#bae6fd',
    fontSize: '12px',
    cursor: 'pointer',
  },
  filesLoading: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '12px',
    color: '#a1a1aa',
    padding: '8px 0',
  },
  fileTabs: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
  },
  fileTab: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '4px 9px',
    borderRadius: '7px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#a1a1aa',
    fontSize: '11.5px',
    fontFamily: 'monospace',
    cursor: 'pointer',
  },
  fileTabActive: {
    borderColor: '#0284c7',
    backgroundColor: '#082f49',
    color: '#f4f4f5',
  },
  dirtyDot: {
    color: '#38bdf8',
    fontSize: '9px',
  },
  missingTag: {
    fontSize: '9px',
    color: '#71717a',
    fontFamily: 'sans-serif',
  },
  fileEditorWrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  fileMetaRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    fontSize: '11px',
    color: '#71717a',
  },
  contextTextarea: {
    width: '100%',
    resize: 'vertical',
    padding: '10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#09090b',
    color: '#e4e4e7',
    fontSize: '12px',
    lineHeight: 1.5,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    outline: 'none',
  },
  checkboxRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '12.5px',
    color: '#d4d4d8',
    cursor: 'pointer',
  },
  infoNote: {
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid #0369a155',
    backgroundColor: '#082f4955',
    color: '#bae6fd',
    fontSize: '12px',
  },
  modalFooter: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    padding: '12px 16px',
    borderTop: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  footerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
};
