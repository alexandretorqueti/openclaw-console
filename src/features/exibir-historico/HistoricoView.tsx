import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  Square,
  Terminal,
  User,
} from 'lucide-react';
import { ChatHistoryResponseSchema, type ChatMessage } from './schema';
import {
  detectPendingBackgroundMediaTask,
  extractInlineMediaAttachments,
  isInternalBackgroundWakeMessage,
} from './mediaHelpers';

export interface LiveActivityItem {
  id?: string;
  toolName?: string;
  tool?: string;
  name?: string;
  status?: string;
  phase?: string;
  summary?: string;
  content?: string;
  ts?: number;
}

export interface PendingMessageItem {
  id: string;
  text: string;
  sentAt: number;
}

interface HistoricoViewProps {
  sessionKey: string;
  agentId: string;
  title?: string;
  liveText?: string;
  liveThinking?: string;
  liveActivities?: LiveActivityItem[];
  pendingMessages?: PendingMessageItem[];
  processing?: boolean;
  processingStartedAt?: number;
  aborting?: boolean;
  onAbort?: () => void;
  reloadKey?: number;
  onHistoryLoaded?: (sessionKey: string, rawMessages: ChatMessage[]) => void;
}

function formatTimestamp(ts?: number): string {
  if (!ts) return '';
  const ms = ts < 10_000_000_000 ? ts * 1000 : ts;
  return new Date(ms).toLocaleString('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

function formatElapsed(startedAt?: number, now?: number): string {
  if (!startedAt || !now) return '';
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

function isSilentReply(content: string): boolean {
  return /^NO_REPLY[.!?\s]*$/i.test(content.trim());
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function getActivityLabel(act: LiveActivityItem): string {
  return act.toolName ?? act.tool ?? act.name ?? act.summary ?? act.phase ?? 'atividade';
}

function isActivityFinished(act: LiveActivityItem): boolean {
  const status = (act.status ?? '').toLowerCase();
  const phase = (act.phase ?? '').toLowerCase();
  return (
    status === 'done' ||
    status === 'ok' ||
    status === 'completed' ||
    status === 'success' ||
    status === 'error' ||
    phase === 'end' ||
    phase === 'result' ||
    phase === 'done'
  );
}

function computeStatusLabel(
  liveText: string,
  liveThinking: string,
  liveActivities: LiveActivityItem[],
): string {
  const lastActivity = liveActivities[liveActivities.length - 1];
  if (lastActivity && !isActivityFinished(lastActivity)) {
    const label = getActivityLabel(lastActivity);
    return `Executando ${label}…`;
  }
  if (liveText.trim().length > 0) return 'Respondendo…';
  if (liveThinking.trim().length > 0) return 'Raciocinando…';
  return 'Pensando…';
}

function AttachmentImage({ url, source }: { url: string; source: string }) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <div style={styles.attachmentMissing}>
        imagem indisponível ({source})
      </div>
    );
  }

  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title={`Abrir ${source} em nova aba`}
      style={styles.attachmentLink}
    >
      <img
        src={url}
        alt={`Anexo: ${source}`}
        loading="lazy"
        onError={() => setFailed(true)}
        style={styles.attachmentImg}
      />
    </a>
  );
}

function LiveThinkingBlock({
  thinking,
  isActivelyThinking,
  elapsedLabel,
}: {
  thinking: string;
  isActivelyThinking: boolean;
  elapsedLabel: string;
}) {
  const [expanded, setExpanded] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !expanded || !isActivelyThinking) return;
    el.scrollTop = el.scrollHeight;
  }, [thinking, expanded, isActivelyThinking]);

  return (
    <div style={styles.liveThinkingBlock}>
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        style={styles.liveThinkingToggle}
      >
        {isActivelyThinking ? (
          <Loader2 size={13} className="painel-spin" color="#38bdf8" />
        ) : (
          <Sparkles size={13} color="#7dd3fc" />
        )}
        <span style={styles.liveThinkingTitle}>
          {isActivelyThinking ? 'Pensando…' : 'Pensamento'}
        </span>
        {isActivelyThinking && elapsedLabel && (
          <span style={styles.liveThinkingElapsed}>{elapsedLabel}</span>
        )}
        <span style={styles.liveThinkingChevron}>
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>

      {expanded && (
        <div ref={bodyRef} style={styles.liveThinkingStream}>
          {thinking}
          {isActivelyThinking && (
            <span className="painel-cursor" aria-hidden="true" />
          )}
        </div>
      )}
    </div>
  );
}

function LiveActivityRow({
  act,
  processing,
}: {
  act: LiveActivityItem;
  processing: boolean;
}) {
  const [open, setOpen] = useState(false);
  const finished = isActivityFinished(act);
  const isError = (act.status ?? '').toLowerCase() === 'error';
  const label = getActivityLabel(act);
  const hasContent = Boolean(act.content && act.content.trim().length > 0);

  return (
    <div style={styles.liveActivityCard}>
      <button
        type="button"
        onClick={() => {
          if (hasContent) setOpen((v) => !v);
        }}
        style={{
          ...styles.liveActivityItem,
          cursor: hasContent ? 'pointer' : 'default',
        }}
      >
        {processing && !finished ? (
          <Loader2 size={12} className="painel-spin" color="#38bdf8" />
        ) : isError ? (
          <AlertCircle size={12} color="#f87171" />
        ) : finished ? (
          <CheckCircle2 size={12} color="#4ade80" />
        ) : (
          <Terminal size={12} color="#71717a" />
        )}
        <span style={styles.liveActivityText}>{label}</span>
        {(act.status ?? act.phase) && (
          <span
            style={{
              ...styles.liveActivityBadge,
              color: isError ? '#f87171' : '#71717a',
            }}
          >
            {act.status ?? act.phase}
          </span>
        )}
        {hasContent &&
          (open ? (
            <ChevronDown size={12} color="#71717a" />
          ) : (
            <ChevronRight size={12} color="#71717a" />
          ))}
      </button>
      {open && hasContent && (
        <pre style={styles.liveActivityContent}>{act.content}</pre>
      )}
    </div>
  );
}

function ToolBlock({ msg }: { msg: ChatMessage }) {
  const [aberto, setAberto] = useState(false);
  const label = msg.toolName ? `Atividade técnica · ${msg.toolName}` : 'Atividade técnica';

  return (
    <div style={styles.toolBlock}>
      <button onClick={() => setAberto((v) => !v)} style={styles.toolHeader}>
        {aberto ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <Terminal size={13} color="#a1a1aa" />
        <span style={styles.toolTitle}>{label}</span>
        {msg.status && (
          <span
            style={{
              ...styles.toolStatus,
              color: msg.status === 'error' ? '#f87171' : '#a1a1aa',
            }}
          >
            {msg.status}
          </span>
        )}
      </button>
      {aberto && (
        <pre style={styles.toolContent}>{msg.content || '(sem conteúdo)'}</pre>
      )}
    </div>
  );
}

export interface ToolRunGroup {
  type: 'tool-run';
  items: ChatMessage[];
}

export type HistoryRenderItem = ChatMessage | ToolRunGroup;

// Colapsa sequências consecutivas de mensagens role='tool' em um único grupo
// {type:'tool-run', items}; demais mensagens mantêm ordem e posição originais.
export function groupToolRuns(messages: ChatMessage[]): HistoryRenderItem[] {
  const out: HistoryRenderItem[] = [];
  for (const msg of messages) {
    if (msg.role === 'tool') {
      const last = out[out.length - 1];
      if (last && 'items' in last) {
        last.items.push(msg);
      } else {
        out.push({ type: 'tool-run', items: [msg] });
      }
    } else {
      out.push(msg);
    }
  }
  return out;
}

// Container único para um run de comandos: nasce minimizado, sem persistência.
function ToolRunContainer({ items }: { items: ChatMessage[] }) {
  const [aberto, setAberto] = useState(false);
  return (
    <div style={styles.toolRunContainer}>
      <button
        type="button"
        onClick={() => setAberto((v) => !v)}
        style={styles.toolRunHeader}
        aria-expanded={aberto}
        title={aberto ? 'Minimizar comandos executados' : 'Maximizar comandos executados'}
      >
        {aberto ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <Terminal size={13} color="#a1a1aa" />
        <span style={styles.toolRunTitle}>Comandos executados ({items.length})</span>
      </button>
      {aberto && (
        <div style={styles.toolRunBody}>
          {items.map((msg) => (
            <ToolBlock key={msg.id} msg={msg} />
          ))}
        </div>
      )}
    </div>
  );
}

// Atividades ao vivo no mesmo princípio: container minimizado por padrão com contador.
function LiveActivitiesGroup({
  activities,
  processing,
}: {
  activities: LiveActivityItem[];
  processing: boolean;
}) {
  const [aberto, setAberto] = useState(false);
  return (
    <div style={{ ...styles.toolRunContainer, marginBottom: '8px' }}>
      <button
        type="button"
        onClick={() => setAberto((v) => !v)}
        style={styles.activityGroupHeader}
        aria-expanded={aberto}
        title={aberto ? 'Minimizar atividades' : 'Maximizar atividades'}
      >
        {aberto ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <Terminal size={12} color="#71717a" />
        <span style={styles.toolRunTitle}>Comandos executados ({activities.length})</span>
      </button>
      {aberto && (
        <div style={styles.toolRunBody}>
          {activities.map((act, idx) => (
            <LiveActivityRow
              key={act.id ?? `${getActivityLabel(act)}-${act.ts ?? idx}`}
              act={act}
              processing={processing}
            />
          ))}
        </div>
      )}
    </div>
  );
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // contexto inseguro (túnel) ou negado: cai no fallback legado
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function CopyResponseButton({ text }: { text: string }) {
  const [copiado, setCopiado] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleClick = () => {
    void copyToClipboard(text).then((ok) => {
      if (!ok) return; // falha silenciosa: não quebra a UI
      setCopiado(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopiado(false), 2000);
    });
  };

  return (
    <div style={styles.copyRow}>
      <button
        type="button"
        onClick={handleClick}
        style={{
          ...styles.copyBtn,
          ...(copiado ? styles.copyBtnCopied : {}),
        }}
        title="Copiar resposta"
        aria-label="Copiar resposta"
      >
        {copiado ? <Check size={12} /> : <Copy size={12} />}
        <span>{copiado ? 'Copiado' : 'Copiar'}</span>
      </button>
    </div>
  );
}

function MessageBubble({
  msg,
  agentId,
  pendingTag,
}: {
  msg: ChatMessage;
  agentId: string;
  pendingTag?: string;
}) {
  const isUser = msg.role === 'user';
  const isTool = msg.role === 'tool';
  const isSystem = msg.role === 'system';

  if (isTool) {
    return <ToolBlock msg={msg} />;
  }

  if (isSystem) {
    return <div style={styles.systemMsg}>{msg.content}</div>;
  }

  const author = msg.author ?? (isUser ? 'Você' : agentId);
  const time = formatTimestamp(msg.createdAt);
  const { content: cleanContent, attachments } =
    extractInlineMediaAttachments(msg);

  return (
    <div
      style={{
        ...styles.row,
        justifyContent: isUser ? 'flex-end' : 'flex-start',
      }}
    >
      {!isUser && (
        <div style={styles.avatarBot}>
          <Bot size={16} color="#38bdf8" />
        </div>
      )}

      <div
        style={{
          ...styles.bubble,
          ...(isUser ? styles.bubbleUser : styles.bubbleAssistant),
        }}
      >
        <div style={styles.meta}>
          <span style={styles.author}>{author}</span>
          <span style={styles.metaRight}>
            {pendingTag && <span style={styles.pendingTag}>{pendingTag}</span>}
            {time && <span style={styles.time}>{time}</span>}
          </span>
        </div>

        {msg.thinking && (
          <details style={styles.thinking}>
            <summary style={styles.thinkingSummary}>
              <Sparkles size={11} color="#7dd3fc" />
              <span>Pensamento</span>
            </summary>
            <div style={styles.thinkingBody}>{msg.thinking}</div>
          </details>
        )}

        {attachments.length > 0 && (
          <div style={styles.attachmentsGrid}>
            {attachments.map((att) => (
              <AttachmentImage
                key={att.source}
                url={att.url}
                source={att.source}
              />
            ))}
          </div>
        )}

        {cleanContent && <div style={styles.content}>{cleanContent}</div>}
        {!isUser && cleanContent && <CopyResponseButton text={cleanContent} />}
      </div>

      {isUser && (
        <div style={styles.avatarUser}>
          <User size={16} color="#e4e4e7" />
        </div>
      )}
    </div>
  );
}

export function HistoricoView({
  sessionKey,
  agentId,
  title,
  liveText = '',
  liveThinking = '',
  liveActivities = [],
  pendingMessages = [],
  processing = false,
  processingStartedAt,
  aborting = false,
  onAbort,
  reloadKey = 0,
  onHistoryLoaded,
}: HistoricoViewProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [backgroundReloadTick, setBackgroundReloadTick] = useState(0);
  const [carregando, setCarregando] = useState(Boolean(sessionKey));
  const [erro, setErro] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const streamRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const hasLoadedOnceRef = useRef(false);
  const prevPendingCountRef = useRef(pendingMessages.length);
  const onHistoryLoadedRef = useRef(onHistoryLoaded);

  useEffect(() => {
    onHistoryLoadedRef.current = onHistoryLoaded;
  }, [onHistoryLoaded]);

  const pendingMediaTask = detectPendingBackgroundMediaTask(messages);
  const pendingMediaKey = pendingMediaTask
    ? `${pendingMediaTask.kind}:${pendingMediaTask.taskId ?? ''}`
    : '';

  useEffect(() => {
    if (!processing && !pendingMediaKey) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [processing, pendingMediaKey]);

  // Enquanto houver geração de mídia em segundo plano (ex.: image_generate via sessions_yield),
  // rebusca o histórico periodicamente para exibir a imagem automaticamente assim que ficar pronta.
  useEffect(() => {
    if (!sessionKey || !pendingMediaKey) return;
    const id = window.setInterval(() => {
      setBackgroundReloadTick((tick) => tick + 1);
    }, 5000);
    return () => window.clearInterval(id);
  }, [sessionKey, pendingMediaKey]);

  useEffect(() => {
    if (!sessionKey) return;

    let ativo = true;
    const controller = new AbortController();

    async function carregar() {
      const isInitial = !hasLoadedOnceRef.current;
      if (isInitial) setCarregando(true);
      setErro(null);
      try {
        const params = new URLSearchParams({
          sessionKey,
          ...(agentId ? { agentId } : {}),
          limit: '100',
          offset: '0',
        });

        const res = await fetch(`/api/chat/history?${params.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const data = ChatHistoryResponseSchema.parse(json);

        if (ativo) {
          hasLoadedOnceRef.current = true;
          onHistoryLoadedRef.current?.(sessionKey, data.messages);
          setMessages(
            data.messages.filter(
              (m) =>
                !(m.role === 'assistant' && isSilentReply(m.content)) &&
                !isInternalBackgroundWakeMessage(m),
            ),
          );
        }
      } catch (e: unknown) {
        if (ativo && (e as { name?: string })?.name !== 'AbortError') {
          console.error('[HistoricoView]', e);
          setErro('Não foi possível carregar o histórico desta sessão.');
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
  }, [sessionKey, agentId, reloadKey, backgroundReloadTick]);

  // Filtra defensivamente mensagens otimistas que já apareceram no final do histórico
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  const trailingUserTexts = new Set(
    messages
      .slice(lastAssistantIdx + 1)
      .filter((m) => m.role === 'user')
      .map((m) => normalizeText(m.content)),
  );
  const visiblePendingMessages = pendingMessages.filter(
    (p) => !trailingUserTexts.has(normalizeText(p.text)),
  );

  const historyItems = useMemo(() => groupToolRuns(messages), [messages]);

  const hasLiveAssistant =
    processing ||
    liveText.length > 0 ||
    liveThinking.length > 0 ||
    liveActivities.length > 0;

  const statusLabel = computeStatusLabel(liveText, liveThinking, liveActivities);
  const elapsedLabel = processing ? formatElapsed(processingStartedAt, now) : '';
  const pendingMediaElapsed = pendingMediaTask
    ? formatElapsed(pendingMediaTask.startedAt, now)
    : '';

  // Auto-scroll inteligente: rola para o fim ao abrir, ao enviar mensagem ou quando o usuário já está no final
  useEffect(() => {
    const el = streamRef.current;
    if (!el) return;

    const addedPending = pendingMessages.length > prevPendingCountRef.current;
    prevPendingCountRef.current = pendingMessages.length;

    if (addedPending) {
      isNearBottomRef.current = true;
    }

    if (isNearBottomRef.current) {
      const raf = window.requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight;
        setShowScrollBottom(false);
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [
    messages.length,
    visiblePendingMessages.length,
    pendingMessages.length,
    liveText,
    liveThinking,
    liveActivities.length,
    processing,
    carregando,
  ]);

  function handleScroll() {
    const el = streamRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distanceFromBottom < 80;
    isNearBottomRef.current = near;
    setShowScrollBottom(!near);
  }

  function scrollToBottom() {
    const el = streamRef.current;
    if (!el) return;
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }

  const isEmpty =
    !carregando &&
    !erro &&
    messages.length === 0 &&
    visiblePendingMessages.length === 0 &&
    !hasLiveAssistant;

  return (
    <div style={styles.container}>
      <div style={styles.header}>
        <div style={styles.headerMain}>
          <div style={styles.title}>{title || sessionKey}</div>
          <div style={styles.subtitle}>
            {agentId} · {sessionKey}
          </div>
        </div>

        {(processing || pendingMediaTask) && (
          <div style={styles.headerActions}>
            <div style={styles.statusPill} role="status" aria-live="polite">
              <Loader2 size={13} className="painel-spin" color="#38bdf8" />
              <span>
                {processing
                  ? aborting
                    ? 'Parando…'
                    : statusLabel
                  : pendingMediaTask?.label}
              </span>
              {(processing ? elapsedLabel : pendingMediaElapsed) && (
                <span style={styles.statusElapsed}>
                  {processing ? elapsedLabel : pendingMediaElapsed}
                </span>
              )}
            </div>

            {processing && onAbort && (
              <button
                type="button"
                onClick={onAbort}
                disabled={aborting}
                style={{
                  ...styles.headerAbortBtn,
                  opacity: aborting ? 0.7 : 1,
                  cursor: aborting ? 'wait' : 'pointer',
                }}
                title="Parar execução atual da sessão"
              >
                {aborting ? (
                  <Loader2 size={12} className="painel-spin" />
                ) : (
                  <Square size={11} fill="currentColor" />
                )}
                <span>{aborting ? 'Parando…' : 'Parar'}</span>
              </button>
            )}
          </div>
        )}
      </div>

      <div style={styles.streamWrap}>
        <div ref={streamRef} onScroll={handleScroll} style={styles.stream}>
          {carregando && messages.length === 0 && (
            <div style={styles.stateText}>Carregando mensagens...</div>
          )}
          {!carregando && erro && <div style={styles.errorText}>{erro}</div>}
          {isEmpty && (
            <div style={styles.stateText}>Nenhuma mensagem nesta sessão.</div>
          )}
          {!erro &&
            historyItems.map((item) =>
              'items' in item ? (
                <ToolRunContainer
                  key={`tool-run-${item.items[0].id}`}
                  items={item.items}
                />
              ) : (
                <MessageBubble key={item.id} msg={item} agentId={agentId} />
              ),
            )}
          {visiblePendingMessages.map((pending) => (
            <MessageBubble
              key={`pending-${pending.id}`}
              msg={{
                id: `pending-${pending.id}`,
                role: 'user',
                content: pending.text,
                author: 'Você',
                createdAt: pending.sentAt,
              }}
              agentId={agentId}
              pendingTag="Enviada"
            />
          ))}
          {pendingMediaTask && !hasLiveAssistant && (
            <div style={{ ...styles.row, justifyContent: 'flex-start' }}>
              <div style={styles.avatarBot} className="painel-avatar-active">
                <Bot size={16} color="#38bdf8" />
              </div>

              <div
                style={{
                  ...styles.bubble,
                  ...styles.bubbleAssistant,
                  ...styles.bubbleAssistantLive,
                }}
              >
                <div style={styles.meta}>
                  <span style={styles.author}>{agentId}</span>
                  <span style={styles.liveMetaStatus}>
                    <Loader2 size={11} className="painel-spin" color="#38bdf8" />
                    <span>{pendingMediaTask.label}</span>
                    {pendingMediaElapsed && (
                      <span style={styles.statusElapsed}>
                        {pendingMediaElapsed}
                      </span>
                    )}
                  </span>
                </div>
                <div style={styles.pendingMediaBody}>
                  <ImageIcon size={15} color="#38bdf8" />
                  <span>
                    Aguardando a conclusão da geração — a imagem será exibida
                    aqui automaticamente assim que ficar pronta.
                  </span>
                </div>
              </div>
            </div>
          )}
          {hasLiveAssistant && (
            <div style={{ ...styles.row, justifyContent: 'flex-start' }}>
              <div
                style={styles.avatarBot}
                className={processing ? 'painel-avatar-active' : undefined}
              >
                <Bot size={16} color="#38bdf8" />
              </div>

              <div
                style={{
                  ...styles.bubble,
                  ...styles.bubbleAssistant,
                  ...(processing ? styles.bubbleAssistantLive : {}),
                }}
              >
                <div style={styles.meta}>
                  <span style={styles.author}>{agentId}</span>
                  {processing && (
                    <span style={styles.liveMetaStatus}>
                      <Loader2 size={11} className="painel-spin" color="#38bdf8" />
                      <span>{statusLabel}</span>
                      {elapsedLabel && (
                        <span style={styles.statusElapsed}>{elapsedLabel}</span>
                      )}
                    </span>
                  )}
                </div>

                {liveThinking && (
                  <LiveThinkingBlock
                    thinking={liveThinking}
                    isActivelyThinking={processing && !liveText}
                    elapsedLabel={elapsedLabel}
                  />
                )}

                {liveActivities.length > 0 && (
                  <LiveActivitiesGroup
                    activities={liveActivities}
                    processing={processing}
                  />
                )}

                {liveText ? (
                  <div style={styles.content}>
                    {liveText}
                    {processing && <span className="painel-cursor" aria-hidden="true" />}
                  </div>
                ) : (
                  processing &&
                  !liveThinking && (
                    <div style={styles.thinkingIndicator} role="status" aria-live="polite">
                      <Loader2 size={14} className="painel-spin" color="#38bdf8" />
                      <span style={styles.thinkingText}>{statusLabel}</span>
                      <span style={styles.dotsWrap} aria-hidden="true">
                        <span className="painel-dot" />
                        <span className="painel-dot painel-dot-2" />
                        <span className="painel-dot painel-dot-3" />
                      </span>
                    </div>
                  )
                )}
                {liveText && <CopyResponseButton text={liveText} />}
              </div>
            </div>
          )}
        </div>

        {showScrollBottom && (
          <button
            type="button"
            onClick={scrollToBottom}
            style={{
              ...styles.scrollBottomBtn,
              ...(processing ? styles.scrollBottomBtnActive : {}),
            }}
            title="Ir para o final da conversa"
          >
            {processing ? (
              <>
                <Loader2 size={13} className="painel-spin" color="#38bdf8" />
                <span>{statusLabel}</span>
              </>
            ) : (
              <span>Ir para o final</span>
            )}
            <ArrowDown size={13} />
          </button>
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minWidth: 0,
    minHeight: 0,
    backgroundColor: '#0c0c0f',
    border: '1px solid #27272a',
    borderRadius: '12px',
    overflow: 'hidden',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    padding: '12px 16px',
    borderBottom: '1px solid #27272a',
    backgroundColor: '#111114',
    flexShrink: 0,
  },
  headerMain: {
    minWidth: 0,
    flex: 1,
  },
  title: {
    fontSize: '15px',
    fontWeight: 600,
    color: '#f4f4f5',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  subtitle: {
    fontSize: '12px',
    color: '#71717a',
    marginTop: '2px',
    wordBreak: 'break-all',
  },
  headerActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexShrink: 0,
  },
  headerAbortBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '5px 10px',
    borderRadius: '999px',
    border: '1px solid #ef4444',
    backgroundColor: '#7f1d1d',
    color: '#fecaca',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  statusPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '5px 10px',
    borderRadius: '999px',
    backgroundColor: '#082f49',
    border: '1px solid #0369a1',
    color: '#bae6fd',
    fontSize: '12px',
    fontWeight: 500,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  statusElapsed: {
    color: '#7dd3fc',
    fontVariantNumeric: 'tabular-nums',
    fontSize: '11px',
    opacity: 0.9,
  },
  streamWrap: {
    position: 'relative',
    flex: 1,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
  },
  stream: {
    flex: 1,
    overflowY: 'auto',
    padding: '16px',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
  },
  stateText: {
    fontSize: '13px',
    color: '#71717a',
    padding: '12px 0',
  },
  errorText: {
    fontSize: '13px',
    color: '#f87171',
    backgroundColor: '#2a1215',
    padding: '10px 12px',
    borderRadius: '8px',
  },
  row: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
    flexShrink: 0,
  },
  avatarBot: {
    width: '28px',
    height: '28px',
    borderRadius: '50%',
    backgroundColor: '#18181b',
    border: '1px solid #27272a',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  avatarUser: {
    width: '28px',
    height: '28px',
    borderRadius: '50%',
    backgroundColor: '#27272a',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  bubble: {
    maxWidth: '80%',
    borderRadius: '10px',
    padding: '10px 14px',
    border: '1px solid #27272a',
  },
  bubbleUser: {
    backgroundColor: '#1e1b4b',
    borderColor: '#3730a3',
  },
  bubbleAssistant: {
    backgroundColor: '#111114',
  },
  bubbleAssistantLive: {
    borderColor: '#0369a1',
    backgroundColor: '#0d1520',
  },
  meta: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    marginBottom: '6px',
  },
  metaRight: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
  },
  author: {
    fontSize: '12px',
    fontWeight: 600,
    color: '#e4e4e7',
  },
  time: {
    fontSize: '11px',
    color: '#71717a',
  },
  pendingTag: {
    fontSize: '10px',
    color: '#a5b4fc',
    backgroundColor: '#312e81',
    padding: '1px 6px',
    borderRadius: '999px',
  },
  liveMetaStatus: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    fontSize: '11px',
    color: '#7dd3fc',
  },
  liveActivitiesList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    marginBottom: '8px',
  },
  liveActivityCard: {
    borderRadius: '6px',
    backgroundColor: '#09090b',
    border: '1px solid #27272a',
    overflow: 'hidden',
  },
  liveActivityItem: {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '6px 8px',
    border: 'none',
    backgroundColor: 'transparent',
    fontSize: '12px',
    color: '#d4d4d8',
    textAlign: 'left',
  },
  liveActivityContent: {
    margin: 0,
    padding: '8px 10px',
    borderTop: '1px solid #27272a',
    backgroundColor: '#070709',
    color: '#a1a1aa',
    fontSize: '11.5px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    maxHeight: '180px',
    overflowY: 'auto',
  },
  liveActivityText: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  liveActivityBadge: {
    fontSize: '10px',
    color: '#71717a',
    textTransform: 'lowercase',
  },
  liveThinkingBlock: {
    marginBottom: '10px',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  liveThinkingToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '7px',
    padding: '3px 0',
    border: 'none',
    backgroundColor: 'transparent',
    color: '#bae6fd',
    fontSize: '12.5px',
    fontWeight: 500,
    cursor: 'pointer',
    textAlign: 'left',
  },
  liveThinkingTitle: {
    color: '#bae6fd',
  },
  liveThinkingElapsed: {
    fontSize: '11px',
    color: '#7dd3fc',
    opacity: 0.85,
    fontVariantNumeric: 'tabular-nums',
  },
  liveThinkingChevron: {
    display: 'inline-flex',
    alignItems: 'center',
    color: '#71717a',
  },
  liveThinkingStream: {
    marginLeft: '6px',
    paddingLeft: '12px',
    paddingRight: '4px',
    borderLeft: '2px solid #0369a188',
    fontSize: '12.5px',
    lineHeight: 1.55,
    color: '#94a3b8',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    maxHeight: '260px',
    overflowY: 'auto',
  },
  thinkingIndicator: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '2px 0',
  },
  dotsWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
  },
  thinkingText: {
    fontSize: '13px',
    color: '#bae6fd',
  },
  attachmentsGrid: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '8px',
    marginBottom: '8px',
  },
  attachmentLink: {
    display: 'block',
    borderRadius: '8px',
    overflow: 'hidden',
    border: '1px solid #27272a',
    backgroundColor: '#09090b',
    maxWidth: '100%',
  },
  attachmentImg: {
    display: 'block',
    maxWidth: '320px',
    maxHeight: '320px',
    width: 'auto',
    height: 'auto',
    objectFit: 'contain',
  },
  attachmentMissing: {
    fontSize: '12px',
    color: '#71717a',
    padding: '6px 10px',
    borderRadius: '6px',
    border: '1px dashed #27272a',
    backgroundColor: '#09090b',
  },
  content: {
    fontSize: '14px',
    lineHeight: 1.5,
    color: '#e4e4e7',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  copyRow: {
    display: 'flex',
    justifyContent: 'flex-end',
    marginTop: '6px',
  },
  copyBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontSize: '11px',
    color: '#71717a',
    background: 'transparent',
    border: '1px solid #27272a',
    borderRadius: '6px',
    padding: '2px 8px',
    cursor: 'pointer',
  },
  copyBtnCopied: {
    color: '#38bdf8',
    borderColor: '#1e3a5f',
  },
  thinking: {
    marginBottom: '8px',
  },
  thinkingSummary: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: '12px',
    color: '#94a3b8',
    cursor: 'pointer',
    userSelect: 'none',
  },
  thinkingBody: {
    fontSize: '12.5px',
    lineHeight: 1.55,
    color: '#94a3b8',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    marginLeft: '5px',
    marginTop: '6px',
    paddingLeft: '12px',
    borderLeft: '2px solid #27272a',
    maxHeight: '240px',
    overflowY: 'auto',
  },
  toolBlock: {
    border: '1px solid #27272a',
    borderRadius: '8px',
    backgroundColor: '#111114',
    overflow: 'hidden',
    flexShrink: 0,
  },
  toolHeader: {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '8px 10px',
    border: 'none',
    background: 'transparent',
    color: '#d4d4d8',
    fontSize: '12px',
    cursor: 'pointer',
    textAlign: 'left',
  },
  toolTitle: {
    flex: 1,
    fontWeight: 500,
  },
  toolStatus: {
    fontSize: '11px',
  },
  toolContent: {
    margin: 0,
    padding: '10px 12px',
    borderTop: '1px solid #27272a',
    backgroundColor: '#09090b',
    color: '#a1a1aa',
    fontSize: '12px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    maxHeight: '260px',
    overflowY: 'auto',
  },
  toolRunContainer: {
    border: '1px solid #27272a',
    borderRadius: '8px',
    backgroundColor: '#111114',
    overflow: 'hidden',
    flexShrink: 0,
  },
  toolRunHeader: {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '8px 10px',
    border: 'none',
    background: 'transparent',
    color: '#d4d4d8',
    fontSize: '12px',
    cursor: 'pointer',
    textAlign: 'left',
  },
  toolRunTitle: {
    flex: 1,
    fontWeight: 500,
  },
  toolRunBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    padding: '8px 10px',
    borderTop: '1px solid #27272a',
    backgroundColor: '#09090b',
  },
  activityGroupHeader: {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '6px 8px',
    border: 'none',
    background: 'transparent',
    color: '#d4d4d8',
    fontSize: '12px',
    cursor: 'pointer',
    textAlign: 'left',
  },
  systemMsg: {
    fontSize: '12px',
    color: '#a1a1aa',
    textAlign: 'center',
    padding: '6px 10px',
    borderRadius: '6px',
    backgroundColor: '#18181b',
    border: '1px dashed #27272a',
    flexShrink: 0,
  },
  scrollBottomBtn: {
    position: 'absolute',
    right: '16px',
    bottom: '12px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '6px 12px',
    borderRadius: '999px',
    border: '1px solid #3f3f46',
    backgroundColor: '#18181be6',
    color: '#e4e4e7',
    fontSize: '12px',
    fontWeight: 500,
    cursor: 'pointer',
    boxShadow: '0 4px 12px rgba(0, 0, 0, 0.45)',
  },
  scrollBottomBtnActive: {
    borderColor: '#0369a1',
    backgroundColor: '#082f49eb',
    color: '#bae6fd',
  },
  pendingMediaBody: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '13px',
    color: '#bae6fd',
    lineHeight: 1.45,
  },
};
