import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  Camera,
  CornerDownLeft,
  Cpu,
  File as FileIcon,
  ListOrdered,
  Loader2,
  Minimize2,
  Paperclip,
  RotateCcw,
  Send,
  Square,
  X,
} from 'lucide-react';
import {
  captureScreenshot,
  formatAttachmentSize,
  useAttachments,
  type ScreenshotCapture,
} from './attachments';
import { ScreenshotCropModal } from './ScreenshotCropModal';
import { clearDraft, loadDraft, saveDraft } from './composerDrafts';
import {
  loadPersistedQueue,
  queueEnqueue,
  queuePending,
  queueRemove,
  savePersistedQueue,
  subscribeQueueChanges,
  type QueueMap,
} from './messageQueue';
import {
  ChatSendRequestSchema,
  ChatSendResponseSchema,
  ModelsResponseSchema,
  type ModelItem,
} from './schema';

type SendShortcut = 'ctrl-enter' | 'enter';

const SHORTCUT_STORAGE_KEY = 'painel:chat-send-shortcut:v1';

function loadSendShortcut(): SendShortcut {
  try {
    const saved = window.localStorage.getItem(SHORTCUT_STORAGE_KEY);
    return saved === 'enter' ? 'enter' : 'ctrl-enter';
  } catch {
    return 'ctrl-enter';
  }
}

interface ComposerViewProps {
  sessionKey: string;
  agentId: string;
  modelRef?: string;
  processing: boolean;
  processingLabel?: string;
  aborting?: boolean;
  onModelChange?: (modelRef: string) => void;
  onStartSend: (text: string, clientMessageId: string, targetSessionKey: string) => void;
  onSent: (runId: string, clientMessageId: string, targetSessionKey: string) => void;
  onSendError: (message: string, clientMessageId: string, targetSessionKey: string) => void;
  onAbort?: () => void;
}

export function ComposerView({
  sessionKey,
  agentId,
  modelRef,
  processing,
  processingLabel = 'Pensando…',
  aborting = false,
  onModelChange,
  onStartSend,
  onSent,
  onSendError,
  onAbort,
}: ComposerViewProps) {
  const [texto, setTexto] = useState(() => loadDraft(sessionKey));
  const [enviando, setEnviando] = useState(false);
  const [capturandoPrint, setCapturandoPrint] = useState(false);
  // Prévia do print com seleção de área (Opção A): null = sem modal aberto.
  const [printCaptura, setPrintCaptura] = useState<ScreenshotCapture | null>(null);
  const [models, setModels] = useState<ModelItem[]>([]);
  const [trocandoModelo, setTrocandoModelo] = useState(false);
  const [sendShortcut, setSendShortcut] = useState<SendShortcut>(() =>
    loadSendShortcut(),
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const prevSessionKeyRef = useRef(sessionKey);

  // Ao trocar de sessão, restaura o rascunho persistido daquela sessão
  // (o rascunho da sessão anterior já foi salvo a cada tecla digitada).
  useEffect(() => {
    if (prevSessionKeyRef.current === sessionKey) return;
    prevSessionKeyRef.current = sessionKey;
    setTexto(loadDraft(sessionKey));
  }, [sessionKey]);
  const {
    items: attachmentItems,
    processing: attachmentsProcessing,
    error: attachmentError,
    attachFiles,
    remove: removeAttachment,
    clear: clearAttachments,
    setError: setAttachmentError,
  } = useAttachments();
  const [fila, setFila] = useState<QueueMap>(() => loadPersistedQueue());

  useEffect(() => {
    setFila(loadPersistedQueue());
    return subscribeQueueChanges(() => {
      setFila(loadPersistedQueue());
    });
  }, [sessionKey]);

  const ocupado = processing || enviando;
  // Itens enfileirados desta sessão (ordem FIFO), para o indicador de fila.
  const filaItens = queuePending(fila, sessionKey);
  // O bloqueio de envio é apenas durante `enviando` (request em voo, para não
  // enviar 2x). Com o agente ocupado (processing) o envio vai para a fila.
  const podeEnviar =
    !enviando &&
    !attachmentsProcessing &&
    !capturandoPrint &&
    (Boolean(texto.trim()) || attachmentItems.length > 0);

  function toggleSendShortcut() {
    setSendShortcut((prev) => {
      const next: SendShortcut = prev === 'ctrl-enter' ? 'enter' : 'ctrl-enter';
      try {
        window.localStorage.setItem(SHORTCUT_STORAGE_KEY, next);
      } catch {
        // Ignora indisponibilidade de storage
      }
      return next;
    });
  }

  useEffect(() => {
    let ativo = true;
    fetch('/api/models')
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((json) => {
        const parsed = ModelsResponseSchema.safeParse(json);
        if (ativo && parsed.success) {
          setModels(parsed.data.models);
        }
      })
      .catch((err) => {
        console.warn('[ComposerView] falha ao carregar modelos:', err);
      });
    return () => {
      ativo = false;
    };
  }, []);

  async function handleSelectModel(nextRef: string) {
    if (!nextRef || nextRef === modelRef || ocupado) return;
    setTrocandoModelo(true);
    try {
      const res = await fetch('/api/sessions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: sessionKey,
          agentId,
          model: nextRef,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      onModelChange?.(nextRef);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onSendError(`Falha ao trocar modelo: ${msg}`, '', sessionKey);
    } finally {
      setTrocandoModelo(false);
    }
  }

  async function handleCaptureScreen() {
    if (capturandoPrint || ocupado) return;
    setCapturandoPrint(true);
    try {
      const shot = await captureScreenshot();
      setPrintCaptura(shot);
    } catch (err) {
      setAttachmentError(err instanceof Error ? err.message : String(err));
    } finally {
      setCapturandoPrint(false);
    }
  }

  // "Tela toda": anexa o print bruto sem recorte.
  async function handleAttachFullPrint() {
    const shot = printCaptura;
    setPrintCaptura(null);
    if (!shot) return;
    try {
      const bytes = Uint8Array.from(atob(shot.base64), (ch) => ch.charCodeAt(0));
      const file = new File([bytes], shot.name, { type: 'image/jpeg' });
      await attachFiles([file]);
    } catch (err) {
      setAttachmentError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAttachCroppedPrint(file: File) {
    setPrintCaptura(null);
    await attachFiles([file]).catch((err: unknown) =>
      setAttachmentError(err instanceof Error ? err.message : String(err)),
    );
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();
    void attachFiles(files);
  }

  async function dispatchMessage(
    messageText: string,
    pendingAttachments: typeof attachmentItems,
    restoreDraftOnError?: string,
  ) {
    const targetSessionKey = sessionKey;
    const idempotencyKey = crypto.randomUUID();
    const body = ChatSendRequestSchema.parse({
      sessionKey: targetSessionKey,
      agentId,
      message: messageText,
      ...(modelRef ? { modelRef } : {}),
      idempotencyKey,
      ...(pendingAttachments.length > 0
        ? {
            attachments: pendingAttachments.map((item) => ({
              name: item.name,
              mimeType: item.mimeType,
              content: item.base64,
            })),
          }
        : {}),
    });

    setEnviando(true);
    onStartSend(messageText, idempotencyKey, targetSessionKey);

    try {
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
      if (pendingAttachments.length > 0) clearAttachments();
      clearDraft(targetSessionKey);
      onSent(data.runId, idempotencyKey, targetSessionKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (restoreDraftOnError !== undefined) setTexto(restoreDraftOnError);
      onSendError(msg, idempotencyKey, targetSessionKey);
    } finally {
      setEnviando(false);
    }
  }

  // Agente ocupado: a mensagem entra na fila (persistida em localStorage pelo
  // contrato `painel:chat-queue:v1`) e será enviada quando o agente terminar.
  function enfileirar(
    messageText: string,
    pendingAttachments: typeof attachmentItems,
  ) {
    const id = crypto.randomUUID();
    const next = queueEnqueue(loadPersistedQueue(), sessionKey, {
      id,
      text: messageText,
      sentAt: Date.now(),
      ...(pendingAttachments.length > 0
        ? {
            attachments: pendingAttachments.map((item) => ({
              name: item.name,
              mimeType: item.mimeType,
              content: item.base64,
            })),
          }
        : {}),
    });
    setFila(next);
    savePersistedQueue(next);
    setTexto('');
    clearDraft(sessionKey);
    if (pendingAttachments.length > 0) clearAttachments();
  }

  function removerDaFila(id: string) {
    const next = queueRemove(loadPersistedQueue(), sessionKey, id);
    setFila(next);
    savePersistedQueue(next);
  }

  async function enviar() {
    const trimmed = texto.trim();
    const pendingAttachments = attachmentItems;
    if ((!trimmed && pendingAttachments.length === 0) || enviando) return;

    const messageText = trimmed || '(anexo)';
    if (processing) {
      enfileirar(messageText, pendingAttachments);
      return;
    }
    setTexto('');
    await dispatchMessage(messageText, pendingAttachments, trimmed);
  }

  async function enviarComando(command: '/new' | '/compact') {
    if (ocupado) return;
    await dispatchMessage(command, []);
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void enviar();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Enter') return;
    if (sendShortcut === 'ctrl-enter') {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        void enviar();
      }
      return;
    }
    if (!e.shiftKey) {
      e.preventDefault();
      void enviar();
    }
  }

  return (
    <>
    <form onSubmit={handleSubmit} style={styles.form}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length > 0) void attachFiles(files);
        }}
      />

      {attachmentError && (
        <div style={styles.attError}>{attachmentError}</div>
      )}

      {attachmentItems.length > 0 && (
        <div style={styles.previews} aria-label="Anexos da mensagem">
          {attachmentItems.map((item) => (
            <div key={item.id} style={styles.attChip}>
              {item.kind === 'image' && item.previewUrl ? (
                <img
                  src={item.previewUrl}
                  alt={item.name}
                  style={styles.attThumb}
                />
              ) : (
                <div style={styles.attFileIcon}>
                  <FileIcon size={15} color="#a1a1aa" />
                </div>
              )}
              <div style={styles.attMeta}>
                <span style={styles.attName} title={item.name}>
                  {item.name}
                </span>
                <span style={styles.attSize}>
                  {formatAttachmentSize(item.size)}
                </span>
              </div>
              <button
                type="button"
                onClick={() => removeAttachment(item.id)}
                disabled={enviando}
                style={styles.attRemove}
                aria-label={`Remover anexo ${item.name}`}
                title="Remover anexo"
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      {filaItens.length > 0 && (
        <div style={styles.queueBox} aria-label="Mensagens na fila">
          <div style={styles.queueHeader} role="status" aria-live="polite">
            <ListOrdered size={13} color="#7dd3fc" />
            <span>
              {filaItens.length} na fila —
              {processing || enviando
                ? ' serão enviadas quando o agente terminar'
                : ' enviando em instantes'}
            </span>
          </div>
          <ul style={styles.queueList}>
            {filaItens.map((item, idx) => (
              <li key={item.id} style={styles.queueItem}>
                <span style={styles.queueIndex}>{idx + 1}.</span>
                <span style={styles.queuePreview} title={item.text}>
                  {item.text.length > 60 ? `${item.text.slice(0, 60)}…` : item.text}
                  {item.attachments && item.attachments.length > 0 && (
                    <span style={styles.queueAtt}>
                      {' '}
                      +{item.attachments.length} anexo
                      {item.attachments.length > 1 ? 's' : ''}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => removerDaFila(item.id)}
                  style={styles.queueRemove}
                  aria-label={`Remover mensagem ${idx + 1} da fila`}
                  title="Remover da fila"
                >
                  <X size={13} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <textarea
        value={texto}
        onChange={(e) => {
          setTexto(e.target.value);
          saveDraft(sessionKey, e.target.value);
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        placeholder={
          processing
            ? 'Agente ocupado — sua mensagem entra na fila e é enviada quando ele terminar'
            : sendShortcut === 'ctrl-enter'
              ? `Enviar mensagem para ${agentId}... (Ctrl+Enter envia, Enter quebra linha)`
              : `Enviar mensagem para ${agentId}... (Enter envia, Shift+Enter quebra linha)`
        }
        rows={2}
        disabled={enviando}
        style={styles.textarea}
      />

      <div style={styles.toolbar}>
        <div style={styles.leftTools}>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={ocupado || attachmentsProcessing}
            style={{
              ...styles.toolIconBtn,
              opacity: ocupado || attachmentsProcessing ? 0.5 : 1,
            }}
            title="Anexar arquivo ou imagem (também aceita Ctrl+V)"
            aria-label="Anexar arquivo"
          >
            {attachmentsProcessing ? (
              <Loader2 size={14} className="painel-spin" color="#38bdf8" />
            ) : (
              <Paperclip size={14} />
            )}
          </button>

          <button
            type="button"
            onClick={() => void handleCaptureScreen()}
            disabled={ocupado || capturandoPrint}
            style={{
              ...styles.toolIconBtn,
              opacity: ocupado || capturandoPrint ? 0.5 : 1,
            }}
            title="Tirar print da tela — dá pra recortar um pedaço ou enviar inteira"
            aria-label="Tirar print da tela"
          >
            {capturandoPrint ? (
              <Loader2 size={14} className="painel-spin" color="#38bdf8" />
            ) : (
              <Camera size={14} />
            )}
            <span>Print</span>
          </button>

          <button
            type="button"
            onClick={() => void enviarComando('/new')}
            disabled={ocupado}
            style={{
              ...styles.toolIconBtn,
              opacity: ocupado ? 0.5 : 1,
            }}
            title="Nova sessão (/new)"
            aria-label="Nova sessão (/new)"
          >
            <RotateCcw size={13} color="#38bdf8" />
            <span>new</span>
          </button>

          <button
            type="button"
            onClick={() => void enviarComando('/compact')}
            disabled={ocupado}
            style={{
              ...styles.toolIconBtn,
              opacity: ocupado ? 0.5 : 1,
            }}
            title="Compactar contexto da sessão (/compact)"
            aria-label="Compactar contexto (/compact)"
          >
            <Minimize2 size={13} color="#a78bfa" />
            <span>compact</span>
          </button>

          <div style={styles.modelWrap}>
            <Cpu size={14} color="#71717a" />
            <select
              value={modelRef ?? ''}
              onChange={(e) => void handleSelectModel(e.target.value)}
              disabled={ocupado || trocandoModelo || models.length === 0}
              style={styles.modelSelect}
              aria-label="Selecionar modelo de IA"
              title={modelRef ?? 'Modelo padrão'}
            >
              <option value="" style={styles.option}>
                {modelRef ? modelRef : 'Modelo padrão'}
              </option>
              {models.map((m) => {
                const ref = `${m.provider}/${m.id}`;
                if (ref === modelRef) return null;
                return (
                  <option key={ref} value={ref} style={styles.option}>
                    {m.name} ({m.provider})
                  </option>
                );
              })}
            </select>
          </div>

          <button
            type="button"
            onClick={toggleSendShortcut}
            style={styles.shortcutBtn}
            title={
              sendShortcut === 'ctrl-enter'
                ? 'Enviando com Ctrl+Enter — clique para trocar para Enter'
                : 'Enviando com Enter — clique para trocar para Ctrl+Enter'
            }
          >
            <CornerDownLeft size={12} color="#38bdf8" />
            <span>
              {sendShortcut === 'ctrl-enter' ? 'Ctrl+Enter' : 'Enter'}
            </span>
          </button>

          {ocupado && (
            <div style={styles.busyStatus} role="status" aria-live="polite">
              <Loader2 size={13} className="painel-spin" color="#38bdf8" />
              <span>
                {aborting
                  ? 'Parando sessão…'
                  : enviando
                    ? 'Enviando…'
                    : processingLabel}
              </span>
            </div>
          )}
        </div>

        <div style={styles.rightTools}>
          {processing && onAbort && (
            <button
              type="button"
              onClick={onAbort}
              disabled={aborting}
              style={{
                ...styles.abortBtn,
                opacity: aborting ? 0.7 : 1,
                cursor: aborting ? 'wait' : 'pointer',
              }}
              title="Parar execução atual da sessão"
            >
              {aborting ? (
                <Loader2 size={14} className="painel-spin" />
              ) : (
                <Square size={13} fill="currentColor" />
              )}
              <span>{aborting ? 'Parando…' : 'Parar'}</span>
            </button>
          )}
          <button
            type="submit"
            disabled={!podeEnviar}
            style={{
              ...styles.sendBtn,
              opacity: podeEnviar ? 1 : 0.5,
            }}
            title={
              enviando
                ? 'Enviando…'
                : processing
                  ? 'Adicionar à fila (agente ocupado)'
                  : 'Enviar mensagem'
            }
          >
            {enviando ? (
              <Loader2 size={15} className="painel-spin" />
            ) : (
              <Send size={15} />
            )}
          </button>
        </div>
      </div>
    </form>
    {printCaptura && (
      <ScreenshotCropModal
        capture={printCaptura}
        onCropped={(f) => void handleAttachCroppedPrint(f)}
        onFull={() => void handleAttachFullPrint()}
        onCancel={() => setPrintCaptura(null)}
      />
    )}
    </>
  );
}

const styles: Record<string, React.CSSProperties> = {
  form: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    padding: '10px 12px',
    border: '1px solid #27272a',
    borderRadius: '10px',
    backgroundColor: '#111114',
    flexShrink: 0,
  },
  attError: {
    fontSize: '12px',
    color: '#fca5a5',
    backgroundColor: '#2a1215',
    border: '1px solid #7f1d1d',
    borderRadius: '7px',
    padding: '6px 10px',
  },
  previews: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  attChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    padding: '4px 6px 4px 4px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    maxWidth: '240px',
  },
  attThumb: {
    width: '36px',
    height: '36px',
    borderRadius: '6px',
    objectFit: 'cover',
    flexShrink: 0,
    backgroundColor: '#09090b',
  },
  attFileIcon: {
    width: '32px',
    height: '32px',
    borderRadius: '6px',
    backgroundColor: '#09090b',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  attMeta: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  attName: {
    fontSize: '11.5px',
    color: '#f4f4f5',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  attSize: {
    fontSize: '10px',
    color: '#71717a',
  },
  attRemove: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    height: '22px',
    borderRadius: '6px',
    border: 'none',
    backgroundColor: 'transparent',
    color: '#a1a1aa',
    cursor: 'pointer',
    flexShrink: 0,
  },
  textarea: {
    width: '100%',
    resize: 'none',
    backgroundColor: 'transparent',
    color: '#f4f4f5',
    border: 'none',
    padding: '2px 0',
    fontSize: '14px',
    outline: 'none',
    fontFamily: 'inherit',
  },
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
  },
  leftTools: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    minWidth: 0,
    flex: 1,
    flexWrap: 'wrap',
  },
  toolIconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '5px',
    height: '28px',
    padding: '0 8px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    fontSize: '11.5px',
    fontWeight: 500,
    cursor: 'pointer',
    flexShrink: 0,
  },
  modelWrap: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '4px 8px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    minWidth: 0,
    maxWidth: '300px',
  },
  modelSelect: {
    background: 'transparent',
    border: 'none',
    outline: 'none',
    color: '#d4d4d8',
    fontSize: '12px',
    cursor: 'pointer',
    maxWidth: '260px',
  },
  option: {
    backgroundColor: '#18181b',
    color: '#f4f4f5',
  },
  shortcutBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    height: '28px',
    padding: '0 9px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    fontSize: '11.5px',
    fontWeight: 500,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  busyStatus: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: '12px',
    color: '#7dd3fc',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  queueBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    padding: '6px 8px',
    borderRadius: '8px',
    border: '1px solid #164e63',
    backgroundColor: '#0c1a20',
  },
  queueHeader: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: '11.5px',
    fontWeight: 600,
    color: '#7dd3fc',
  },
  queueList: {
    listStyle: 'none',
    margin: 0,
    padding: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    maxHeight: '132px',
    overflowY: 'auto',
  },
  queueItem: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    minWidth: 0,
  },
  queueIndex: {
    fontSize: '11px',
    color: '#71717a',
    flexShrink: 0,
    minWidth: '16px',
  },
  queuePreview: {
    fontSize: '12px',
    color: '#d4d4d8',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    minWidth: 0,
    flex: 1,
  },
  queueAtt: {
    fontSize: '10.5px',
    color: '#7dd3fc',
  },
  queueRemove: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    borderRadius: '5px',
    border: 'none',
    backgroundColor: 'transparent',
    color: '#a1a1aa',
    cursor: 'pointer',
    flexShrink: 0,
  },
  rightTools: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexShrink: 0,
  },
  sendBtn: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '36px',
    height: '36px',
    borderRadius: '8px',
    border: 'none',
    backgroundColor: '#0284c7',
    color: '#ffffff',
    cursor: 'pointer',
    flexShrink: 0,
  },
  abortBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '6px',
    height: '36px',
    padding: '0 12px',
    borderRadius: '8px',
    border: '1px solid #ef4444',
    backgroundColor: '#dc2626',
    color: '#ffffff',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
    flexShrink: 0,
  },
};
