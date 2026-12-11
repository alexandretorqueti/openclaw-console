import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { JsonGrid, LayoutContainer, LayoutItem, useBibliotecaTheme } from "@alexandretorqueti/biblioteca-global-ui";
import {
  AddRounded, AttachmentRounded, AutoAwesomeRounded, CallSplitRounded, ChatBubbleOutlineRounded, ChevronRightRounded,
  ContentCopyRounded, DarkModeRounded, DataObjectRounded, DeleteOutlineRounded, DownloadRounded, EditRounded, GroupRounded, HubRounded, InfoOutlined, KeyboardArrowDownRounded, LightModeRounded, MicRounded, MoreVertRounded, NotificationsNoneRounded, PsychologyRounded,
  DesktopWindowsRounded, MicOffRounded, PhotoCameraRounded, RefreshRounded, SendRounded, SettingsRounded, SmartToyOutlined, StorageRounded, StopCircleRounded, VideocamOffOutlined, VideocamRounded,
  TerminalRounded,
  VisibilityOffRounded,
  VisibilityRounded,
  VolumeUpRounded, SearchRounded,
  VolumeOffRounded,
} from "@mui/icons-material";
import {
  Alert, Avatar, Badge, Box, Button, Checkbox, Chip, CircularProgress, ClickAwayListener, Dialog, DialogActions, DialogContent, DialogTitle, Divider, FormControlLabel, IconButton, InputAdornment,
  LinearProgress, Menu, MenuItem, Paper, Popover, Select, Stack, Switch, TextField, Tooltip, Typography,
} from "@mui/material";
import { api, type ApiAgent, type ApiAgentContextFile, type ApiMessage, type ApiModel, type ApiNotification, type ApiSession, type ApiSessionSummary, type GatewayStatus } from "./api";
import { API_BASE_URL, getStoredToken } from "./auth";
import { readCachedSessions, saveSessions } from "./sessionDb";
import { GroupsPanel, GroupChatPane, GroupFormDialog, ManageAgentsDialog, useAgentGroups } from "./AgentGroups";
import { ProvidersPanel } from "./ProvidersPanel";
import { SettingsView } from "./SettingsView";
import { loadVigiaConfig, saveVigiaConfig, vigiaSessionKeyFor, type VigiaConfig } from "./vigiaConfig";
import { faceInterviewInstructions, faceKnownCooldownPrompt, faceKnownPrompt, faceUnknownPrompt, interviewSpeechMessage, looksLikeEcho, parseFaceMarkers, stripConsoleMarkers } from "./vigiaFaces";
import { useTextToSpeech } from "./useTextToSpeech";
import { MessageSpeechButton, MessageSpeechContext } from "./MessageSpeech";
import { MultiColumnStream, useColumnLayout, useMeasuredHeight, type MultiColumnStreamHandle } from "./MultiColumnStream";
import { AttachmentPreviews } from "./AttachmentPreviews";
import { useAttachments, type AttachmentItem } from "./attachments";
import { parseVoiceCommand, parseConfirmReply, normalizeText, hasRealWords } from "./voiceCommands";
import { getTtsConfig } from "./ttsConfig";
import { startWaitingMusic, stopWaitingMusic, pauseWaitingMusic, resumeWaitingMusic } from "./waitingMusic";
import { Bailarina } from "./Bailarina";
import { applyDictationTextTransforms, createWakeGate, createWhisperDictation, dictationSupported, playMicWarmupTone, playVoiceBeep, stripWakeKeyword, type DictationOutcome, type WakeGate, type WhisperDictation } from "./dictation";

const colors = ["#7c6df2", "#24b47e", "#f0a23a", "#4c9ffe", "#e06c9f", "#27b4c8"];
type ConsoleView = "conversations" | "agents" | "groups" | "providers" | "vigia";
const navigation = [
  { icon: <ChatBubbleOutlineRounded />, label: "Conversas", view: "conversations" as const },
  { icon: <SmartToyOutlined />, label: "Agentes", view: "agents" as const },
  { icon: <GroupRounded />, label: "Grupos", view: "groups" as const },
  { icon: <StorageRounded />, label: "Providers", view: "providers" as const },
  { icon: <HubRounded />, label: "Workflows" },
  { icon: <DataObjectRounded />, label: "Contratos" },
  { icon: <TerminalRounded />, label: "Modelos" },
];

function agentColor(agent: ApiAgent) {
  let hash = 0;
  for (const char of agent.id) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  return colors[Math.abs(hash) % colors.length];
}
function contextPercent(session?: ApiSession): number | undefined {
  if (!session) return undefined;
  return Math.min(100, Math.max(0, Math.round(session.contextPercent ?? 0)));
}
function formatTokens(value?: number, compact = false) { if (value === undefined) return "—"; return new Intl.NumberFormat("pt-BR", compact ? { notation: "compact", maximumFractionDigits: 1 } : undefined).format(value); }
function truncateLabel(value: string, maximum = 38) { return value.length <= maximum ? value : `${value.slice(0, maximum - 1).trimEnd()}…`; }
function suggestSessionName(firstMessage: string): string | undefined {
  const clean = firstMessage.replace(/^\/\w+\s*/i, "").replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  const stopWords = new Set(["como", "quero", "preciso", "faça", "faz", "me", "para", "por", "de", "da", "do", "um", "uma", "o", "a", "em", "com", "vou", "pode", "poderia", "ajuda", "pode" ]);
  const words = clean.split(" ").filter((word) => word.length > 2 && !stopWords.has(word.toLowerCase())).slice(0, 5);
  if (!words.length) return truncateLabel(clean.replace(/\s+/g, " "), 40);
  return truncateLabel(words.join(" "), 40);
}
function formatModelSize(sizeBytes?: number) { return sizeBytes === undefined ? undefined : `${new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(sizeBytes / 1_000_000_000)} GB`; }
function contextLabel(session?: ApiSession) { const percent = contextPercent(session); if (percent === undefined) return "—"; return `${percent}% · ${session?.contextTokens === undefined ? "total desconhecido" : `${formatTokens(session.contextTokens, true)} tokens`}`; }
// Troca de modelo só é permitida se o contexto (janela) do novo modelo comportar o
// contexto já ocupado na sessão (totalTokens). Retorna o motivo do bloqueio ou undefined.
function modelSwitchBlockReason(model: ApiModel | undefined, session: ApiSession | undefined): string | undefined {
  if (!model || !session) return undefined;
  if (model.contextWindow === undefined || session.totalTokens === undefined) return undefined;
  if (model.contextWindow < session.totalTokens) {
    return `Troca bloqueada: ${model.name} tem janela de ${formatTokens(model.contextWindow, true)} tokens, menor que os ${formatTokens(session.totalTokens, true)} tokens já ocupados nesta conversa.`;
  }
  return undefined;
}
function agentIdFromSessionKey(key: string, fallback?: string) { return key.startsWith("agent:") ? key.split(":")[1] || fallback : fallback; }
function sessionAgentId(session: ApiSession) { return agentIdFromSessionKey(session.key, session.agentId) ?? session.agentId; }
function displayModel(session?: ApiSession, agent?: ApiAgent) {
  const model = session?.model ?? agent?.model;
  if (!model) return "modelo padrão";
  if (!session?.modelProvider || model.includes("/")) return model;
  return `${session.modelProvider}/${model}`;
}
function relativeTime(value?: number) {
  if (!value) return "sem data";
  const ms = value < 10_000_000_000 ? value * 1000 : value;
  const minutes = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (minutes < 1) return "agora";
  if (minutes < 60) return `há ${minutes} min`;
  if (minutes < 1440) return `há ${Math.round(minutes / 60)} h`;
  return `há ${Math.round(minutes / 1440)} d`;
}
function messageText(message: ApiMessage) {
  // marcadores de console ([[CADASTRAR…]], [[FIM…]]) nunca aparecem na tela —
  // são ordens para o console, invisíveis por design (2026-12-07)
  return stripConsoleMarkers(message.content || "");
}
// O BFF pode devolver URLs de mídia relativas (`/api/media/...`). Em produção o
// front roda em origem diferente da API (Pages vs. túnel), então `src` relativo
// quebraria a imagem. Reescrevemos para a base da API com o token no query
// (as rotas de mídia aceitam `?token=*** <img> não envia header).
function mediaSrc(url: string): string {
  if (!url.startsWith("/api/")) return url;
  const absolute = new URL(`${API_BASE_URL}${url.slice("/api".length)}`);
  const token = getStoredToken();
  if (token) absolute.searchParams.set("token", token);
  return absolute.toString();
}
function messageTimestampMs(message: ApiMessage): number | undefined {
  if (typeof message.timestamp !== "number" || !Number.isFinite(message.timestamp)) return undefined;
  return message.timestamp < 10_000_000_000 ? message.timestamp * 1000 : message.timestamp;
}
// O Gateway pode persistir a mensagem do usuário alguns instantes depois do
// evento final da resposta. Nesse intervalo ela fica pendente e precisa ser
// reinserida no histórico pela data, não simplesmente anexada ao final.
function mergePendingMessages(history: ApiMessage[], pending: ApiMessage[]): ApiMessage[] {
  const merged = [...history];
  for (const message of pending) {
    const timestamp = messageTimestampMs(message);
    if (timestamp === undefined) {
      merged.push(message);
      continue;
    }
    const index = merged.findIndex((existing) => {
      const existingTimestamp = messageTimestampMs(existing);
      return existingTimestamp !== undefined && existingTimestamp > timestamp;
    });
    merged.splice(index < 0 ? merged.length : index, 0, message);
  }
  return merged;
}
function chatAuthor(message: ApiMessage, agent?: ApiAgent) {
  if (message.role === "user") return message.author ?? "Usuário";
  if (message.role === "tool") return `Tool${message.toolName ? ` · ${message.toolName}` : ""}`;
  return message.author ?? agent?.name ?? "Assistente";
}
function formatChatTimestamp(value?: number): string {
  if (!value) return "";
  const ms = value < 10_000_000_000 ? value * 1000 : value;
  return new Date(ms).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}
// Gera o download de toda a conversa (do início até a última mensagem) em texto.
function downloadChat(agent: ApiAgent | undefined, session: ApiSession | undefined, messages: ApiMessage[]) {
  const name = session?.title ?? session?.label ?? session?.key ?? "conversa";
  const lines: string[] = [`Conversa: ${name}`, `Agente: ${agent?.name ?? "—"}`, `Sessão: ${session?.key ?? "—"}`, `Exportado em: ${formatChatTimestamp(Date.now())}`,"", "".padEnd(48, "-")];
  for (const message of messages) {
    const role = message.role === "user" ? "Você" : message.role === "tool" ? "Ferramenta" : "Assistente";
    const stamp = formatChatTimestamp(message.timestamp);
    lines.push(`[${role}${stamp ? ` · ${stamp}` : ""}] ${chatAuthor(message, agent)}`);
    const content = messageText(message).trim();
    if (content) lines.push(content);
    lines.push("");
  }
  const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  const safeName = name.replace(/[\\/:*?"<>|]/g, "_").trim() || "conversa";
  anchor.href = url;
  anchor.download = `${safeName}.txt`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
function clientId() { return globalThis.crypto?.randomUUID?.() ?? `client-${Date.now()}-${Math.random().toString(36).slice(2)}`; }

function BrandRail({ view, onNavigate, notifications, notificationsAnchor, onToggleNotifications, onCloseNotifications, onSelectNotification, onMarkAllRead, monitorMode, monitorError, onCycleMonitorMode, vigiaListening }: {
  view: ConsoleView; onNavigate: (view: ConsoleView) => void;
  notifications: ApiNotification[]; notificationsAnchor: HTMLElement | null;
  onToggleNotifications: (anchor: HTMLElement) => void; onCloseNotifications: () => void;
  onSelectNotification: (session: ApiSession) => void; onMarkAllRead: () => void;
  monitorMode: MonitorMode; monitorError: string | null; onCycleMonitorMode: () => void;
  vigiaListening?: boolean;
}) {
  return <Box className="brand-rail">
    <Box className="brand-mark">C</Box>
    <Tooltip title={notifications.length ? `${notifications.length} notificação${notifications.length === 1 ? "" : "es"}` : "Notificações"} placement="right">
      <IconButton className={notificationsAnchor ? "rail-button active notification-bell" : "rail-button notification-bell"} onClick={(event) => onToggleNotifications(event.currentTarget)} aria-label="Notificações">
        <Badge badgeContent={notifications.length} color="error" max={99} overlap="circular">
          <NotificationsNoneRounded />
        </Badge>
      </IconButton>
    </Tooltip>
    <NotificationsPopover
      notifications={notifications}
      anchorEl={notificationsAnchor}
      onClose={onCloseNotifications}
      onSelect={onSelectNotification}
      onMarkAllRead={onMarkAllRead}
    />
    <Tooltip placement="right" title={vigiaListening ? "🎙️ O vigia está OUVINDO você agora (entrevista de rosto desconhecido) — fale naturalmente; ele encerra sozinho" : monitorError ? `Modo vigia falhou: ${monitorError}` : monitorMode === "screen" ? "Vigia de TELA ligado: sessão dedicada do agente configurável em segundo plano, voz sempre ativa — clique para trocar p/ WEBCAM" : monitorMode === "webcam" ? "Vigia de WEBCAM ligado: sessão dedicada do agente configurável em segundo plano, voz sempre ativa — clique para desligar" : "Modo vigia: acompanha a TELA ou a WEBCAM do servidor numa sessão dedicada em segundo plano e fala quando há algo útil — clique para ligar (tela → webcam → off)"}>
      <IconButton className={`rail-button${monitorMode === "screen" ? " monitor-screen" : monitorMode === "webcam" ? " monitor-webcam" : ""}${vigiaListening ? " monitor-listening" : ""}`} onClick={onCycleMonitorMode} aria-label="Modo vigia" aria-pressed={monitorMode !== "off"}>
        {monitorMode === "screen" ? <DesktopWindowsRounded /> : monitorMode === "webcam" ? <VideocamRounded /> : <VideocamOffOutlined />}
      </IconButton>
    </Tooltip>
    <Stack spacing={1.2} alignItems="center" sx={{ mt: 2 }}>
      {navigation.map((item) => <Tooltip title={item.label} placement="right" key={item.label}>
        <IconButton className={item.view === view ? "rail-button active" : "rail-button"} disabled={!item.view} onClick={() => item.view && onNavigate(item.view)}>{item.icon}</IconButton>
      </Tooltip>)}
    </Stack>
    <Box sx={{ flex: 1 }} />
    <Tooltip title="Configurações — vigia (agente e prompts) e voz (motor, vozes, velocidade)" placement="right"><IconButton className={view === "vigia" ? "rail-button active" : "rail-button"} onClick={() => onNavigate("vigia")} aria-label="Configurações do vigia"><SettingsRounded /></IconButton></Tooltip>
    <Avatar sx={{ width: 34, height: 34, fontSize: 13, bgcolor: "#5d50d6", mt: 1.5 }}>AT</Avatar>
  </Box>;
}

function NotificationsPopover({ notifications, anchorEl, onClose, onSelect, onMarkAllRead }: {
  notifications: ApiNotification[]; anchorEl: HTMLElement | null; onClose: () => void;
  onSelect: (session: ApiSession) => void; onMarkAllRead: () => void;
}) {
  return <Popover
    open={Boolean(anchorEl)}
    anchorEl={anchorEl}
    onClose={onClose}
    anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
    transformOrigin={{ vertical: "top", horizontal: "right" }}
    slotProps={{ paper: { className: "notifications-paper" } }}
  >
    <Box className="notifications-popover">
      <Box className="notifications-header">
        <Typography variant="subtitle1" fontWeight={750}>Notificações</Typography>
        {notifications.length > 0 && <Button size="small" onClick={onMarkAllRead}>Limpar tudo</Button>}
      </Box>
      {notifications.length === 0
        ? <Box className="notifications-empty">Nenhuma notificação. Quando um agente responder em uma conversa que você não está vendo, ela aparece aqui.</Box>
        : <Box className="notifications-list">{notifications.map(({ session, agent }) => {
          const name = session.label ?? session.title ?? session.key;
          return <Box className="notification-item" key={session.key} onClick={() => onSelect(session)}>
            <Avatar className="notification-avatar" sx={{ bgcolor: `${agentColor(agent)}25`, border: `1px solid ${agentColor(agent)}55` }}>{agent.emoji ?? "🤖"}</Avatar>
            <Box className="notification-body">
              <Box className="notification-row">
                <Typography variant="subtitle2" className="notification-title" title={name}>{name}</Typography>
                <Typography variant="caption" color="text.secondary" className="notification-time">{relativeTime(session.lastActivityAt ?? session.updatedAt)}</Typography>
              </Box>
              <Typography variant="caption" className="notification-preview">{agent.name} · {session.lastMessagePreview ?? "Nova atividade na conversa"}</Typography>
            </Box>
          </Box>; })}
        </Box>}
    </Box>
  </Popover>;
}

// Sessões de grupo têm key no padrão `agent:<id>:group:<groupId>` (ver AgentGroups.tsx).
// Elas são separadas dos chats 1:1 na lista de conversas.
function isGroupSession(session: ApiSession): boolean { return session.key.includes(":group:"); }

// Sub-sessões são sessões criadas por outro agente via sessions_spawn: o contrato
// expõe parentSessionKey (chave da sessão pai) quando isso acontece.
function isSubSession(session: ApiSession): boolean { return Boolean(session.parentSessionKey); }

// Estado de colapso das seções da lista de conversas, persistido localmente.
// `true` = seção minimizada. `subagents` nasce minimizada por padrão.
const chatSectionsStorageKey = "openclaw-console-chat-sections";
type ChatSectionsState = { chats: boolean; groups: boolean; hidden: boolean; helpdesk: boolean; subagents: boolean; tasks: boolean };
function loadChatSectionsState(): ChatSectionsState {
  try {
    const raw = localStorage.getItem(chatSectionsStorageKey);
    if (!raw) return { chats: false, groups: false, hidden: true, helpdesk: false, subagents: true, tasks: false };
    const parsed = JSON.parse(raw) as Partial<ChatSectionsState>;
    return { chats: parsed.chats === true, groups: parsed.groups === true, hidden: parsed.hidden !== false, helpdesk: parsed.helpdesk === true, subagents: parsed.subagents !== false, tasks: parsed.tasks === true };
  } catch {
    return { chats: false, groups: false, hidden: true, helpdesk: false, subagents: true, tasks: false };
  }
}

function ChatSection({ title, count, collapsed, onToggle, children }: { title: string; count: number; collapsed: boolean; onToggle: () => void; children: ReactNode }) {
  return <Box className="chat-section">
    <Box className={collapsed ? "chat-section-header collapsed" : "chat-section-header"} role="button" tabIndex={0} aria-expanded={!collapsed} onClick={onToggle} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onToggle(); } }}>
      <KeyboardArrowDownRounded className="chat-section-chevron" fontSize="small" />
      <Typography variant="overline" className="chat-section-title">{title}</Typography>
      {count > 0 && <Typography variant="caption" className="chat-section-count">{count}</Typography>}
    </Box>
    {!collapsed && <Box className="chat-list">{children}</Box>}
  </Box>;
}

function ChatsPanel({ agents, selectedAgentId, onAgentSelect, sessions, summary, selected, search, onSearchChange, loading, loadingMore, hasMore, onSelect, onCreate, onLoadMore, onRename, onDelete, onToggleHidden, onShowDetails, onClose }: {
  agents: ApiAgent[]; selectedAgentId: string; onAgentSelect: (agentId: string) => void; sessions: ApiSession[]; selected?: ApiSession;
  summary?: ApiSessionSummary; search: string; onSearchChange: (value: string) => void;
  loading: boolean; loadingMore: boolean; hasMore: boolean;
  onSelect: (session: ApiSession) => void; onCreate: () => void; onLoadMore: () => void;
  onRename: (session: ApiSession) => void; onDelete: (session: ApiSession) => void; onToggleHidden: (session: ApiSession) => void; onShowDetails: (session: ApiSession) => void;
  onClose?: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null); const sentinelRef = useRef<HTMLDivElement>(null);
  const [menuFor, setMenuFor] = useState<ApiSession | null>(null); const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [miniFor, setMiniFor] = useState<ApiSession | null>(null); const [miniPos, setMiniPos] = useState<{ x: number; y: number } | null>(null);
  const [sectionsCollapsed, setSectionsCollapsed] = useState<ChatSectionsState>(loadChatSectionsState);
  const toggleSection = (section: keyof ChatSectionsState) => setSectionsCollapsed((current) => { const next = { ...current, [section]: !current[section] }; try { localStorage.setItem(chatSectionsStorageKey, JSON.stringify(next)); } catch { /* armazenamento indisponível */ } return next; });
  useEffect(() => { const sentinel = sentinelRef.current; if (!sentinel || !hasMore || loading || loadingMore) return; const observer = new IntersectionObserver(([entry]) => { if (entry?.isIntersecting) onLoadMore(); }, { root: panelRef.current, rootMargin: "120px" }); observer.observe(sentinel); return () => observer.disconnect(); }, [hasMore, loading, loadingMore, onLoadMore]);
  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId);
  const sessionName = (session: ApiSession) => session.label ?? session.title ?? session.key;
  const isHelpdesk = (session: ApiSession) => sessionName(session).trim().toLowerCase().startsWith("helpdesk");
  const isTask = (s: ApiSession) => { const n = sessionName(s); return n.startsWith('dev-') || n.startsWith('analysis-') || n.startsWith('[TAREFA]'); };
  const hasSearch = Boolean(search.trim());
  const taskSessions = sessions.filter((session) => !session.archived && !isHelpdesk(session) && isTask(session));
  const chatSessions = sessions.filter((session) => !session.archived && !isHelpdesk(session) && !isGroupSession(session) && !isSubSession(session) && !isTask(session));
  const groupSessions = sessions.filter((session) => !session.archived && !isHelpdesk(session) && isGroupSession(session));
  const subagentSessions = sessions.filter((session) => !session.archived && !isHelpdesk(session) && isSubSession(session));
  const helpdeskSessions = sessions.filter((session) => !session.archived && isHelpdesk(session));
  const hiddenSessions = sessions.filter((session) => session.archived);
  const renderSessionItem = (session: ApiSession) => {
    const name = session.label ?? session.title ?? session.key;
    return <Box key={session.key} className={[selected?.key === session.key ? "chat-item selected" : "chat-item", session.archived ? "archived" : ""].filter(Boolean).join(" ")} onClick={() => onSelect(session)}>
      {isGroupSession(session) && <GroupRounded fontSize="small" className="chat-kind-icon" />}
      {isSubSession(session) && <HubRounded fontSize="small" className="chat-kind-icon" />}
      <Typography className="chat-name" title={name}>{name}</Typography>
      <IconButton className="chat-more" size="small" onClick={(event) => { event.stopPropagation(); setMenuFor(session); setMenuAnchor(event.currentTarget); }} aria-label="Opções da conversa"><MoreVertRounded /></IconButton>
    </Box>;
  };
  return <Box className="chats-panel" ref={panelRef}>
    <Box className="chats-brand"><Box className="brand-mark">C</Box><Typography variant="h6" sx={{ flex: 1 }}>Global IA</Typography>{onClose && <IconButton size="small" className="chats-close" onClick={onClose} aria-label="Fechar conversas"><ChevronRightRounded fontSize="small" /></IconButton>}</Box>
    <Select size="small" className="chats-agent-select" value={selectedAgentId} onChange={(event) => onAgentSelect(String(event.target.value))} renderValue={(value) => { const agent = agents.find((a) => a.id === value); return agent ? `${agent.emoji ?? "🤖"} ${agent.name}` : value; }}>
      {agents.map((agent) => <MenuItem key={agent.id} value={agent.id}>{agent.emoji ?? "🤖"} {agent.name}</MenuItem>)}
    </Select>
    <TextField className="chats-search" size="small" fullWidth value={search} onChange={(event) => onSearchChange(event.target.value)} placeholder="Buscar sessões" aria-label="Buscar sessões pelo nome" InputProps={{ startAdornment: <InputAdornment position="start"><SearchRounded fontSize="small" /></InputAdornment> }} />
    <Button className="new-chat-button" startIcon={<AddRounded />} disabled={!selectedAgent} onClick={onCreate}>Novo chat</Button>
    {loading && <LinearProgress className="chats-loading-progress" />}
    <ChatSection title="Chats" count={hasSearch ? chatSessions.length : summary?.chats ?? chatSessions.length} collapsed={sectionsCollapsed.chats} onToggle={() => toggleSection("chats")}>
      {chatSessions.map(renderSessionItem)}
      {!loading && !chatSessions.length && <Box className="chat-empty">Nenhum chat 1:1 deste agente.</Box>}
    </ChatSection>
    <ChatSection title="Tarefas" count={hasSearch ? taskSessions.length : summary?.tasks ?? taskSessions.length} collapsed={sectionsCollapsed.tasks} onToggle={() => toggleSection('tasks' as any)}>
      {taskSessions.map(renderSessionItem)}
      {!loading && !taskSessions.length && <Box className="chat-empty">Nenhuma tarefa.</Box>}
    </ChatSection>
    <ChatSection title="Grupos" count={hasSearch ? groupSessions.length : summary?.groups ?? groupSessions.length} collapsed={sectionsCollapsed.groups} onToggle={() => toggleSection("groups")}>
      {groupSessions.map(renderSessionItem)}
      {!loading && !groupSessions.length && <Box className="chat-empty">Nenhuma sessão de grupo deste agente.</Box>}
    </ChatSection>
    <ChatSection title="SubAgentes" count={hasSearch ? subagentSessions.length : summary?.subagents ?? subagentSessions.length} collapsed={sectionsCollapsed.subagents} onToggle={() => toggleSection("subagents")}>
      {subagentSessions.map(renderSessionItem)}
      {!loading && !subagentSessions.length && <Box className="chat-empty">Nenhuma sub-sessão criada por outro agente.</Box>}
    </ChatSection>
    <ChatSection title="Helpdesk" count={helpdeskSessions.length} collapsed={sectionsCollapsed.helpdesk} onToggle={() => toggleSection("helpdesk")}>
      {helpdeskSessions.map(renderSessionItem)}
      {!loading && !helpdeskSessions.length && <Box className="chat-empty">Nenhuma sessão de helpdesk.</Box>}
    </ChatSection>
    {hiddenSessions.length > 0 && <ChatSection title="Ocultas" count={hiddenSessions.length} collapsed={sectionsCollapsed.hidden} onToggle={() => toggleSection("hidden")}>
      {hiddenSessions.map(renderSessionItem)}
      <Box className="chat-empty">Ocultar esconde a conversa da lista sem excluí-la. Use o menu da conversa para mostrá-la novamente.</Box>
    </ChatSection>}
    <Box ref={sentinelRef} className="chats-more-sentinel">{loadingMore && <><CircularProgress size={18} /><Typography variant="caption">Carregando mais…</Typography></>}</Box>
    <Menu anchorEl={menuAnchor} open={Boolean(menuAnchor)} onClose={() => { setMenuAnchor(null); setMenuFor(null); }}>
      <MenuItem onClick={() => { if (menuFor) onRename(menuFor); setMenuAnchor(null); setMenuFor(null); }}><EditRounded fontSize="small" sx={{ mr: 1 }} />Editar</MenuItem>
      <MenuItem onClick={() => { if (menuFor) onToggleHidden(menuFor); setMenuAnchor(null); setMenuFor(null); }}>{menuFor?.archived ? <VisibilityRounded fontSize="small" sx={{ mr: 1 }} /> : <VisibilityOffRounded fontSize="small" sx={{ mr: 1 }} />}{menuFor?.archived ? "Mostrar" : "Ocultar"}</MenuItem>
      <MenuItem onClick={() => { if (menuFor) onDelete(menuFor); setMenuAnchor(null); setMenuFor(null); }}><DeleteOutlineRounded fontSize="small" sx={{ mr: 1 }} color="error" />Excluir</MenuItem>
      <MenuItem onClick={() => { if (menuFor) { setMiniFor(menuFor); setMiniPos(menuAnchor ? { x: menuAnchor.getBoundingClientRect().right, y: menuAnchor.getBoundingClientRect().top } : null); } setMenuAnchor(null); setMenuFor(null); }}><InfoOutlined fontSize="small" sx={{ mr: 1 }} />Detalhes</MenuItem>
    </Menu>
    {miniFor && miniPos && <ClickAwayListener onClickAway={() => { setMiniFor(null); setMiniPos(null); }}><Box className="session-mini-modal" sx={{ left: miniPos.x + 10, top: Math.max(8, miniPos.y - 10) }}>
      <Typography variant="overline" className="section-muted">Detalhes</Typography>
      <Box className="mini-detail-row"><Typography variant="caption" className="detail-label">Modelo</Typography><Typography variant="body2">{displayModel(miniFor, selectedAgent)}</Typography></Box>
      <Box className="mini-detail-row"><Typography variant="caption" className="detail-label">Tempo de uso</Typography><Typography variant="body2">{relativeTime(miniFor.updatedAt ?? miniFor.createdAt)}</Typography></Box>
      <Box className="mini-detail-row"><Typography variant="caption" className="detail-label">Tokens</Typography><Typography variant="body2">{contextPercent(miniFor) === undefined ? "—" : `${contextPercent(miniFor)}%`}</Typography></Box>
      <Box className="mini-context-bar"><LinearProgress variant="determinate" value={contextPercent(miniFor) ?? 0} color={(contextPercent(miniFor) ?? 0) > 70 ? "warning" : "primary"} /><Typography variant="caption">{contextPercent(miniFor) === undefined ? "—" : `${contextPercent(miniFor)}%`}</Typography></Box>
      <Button size="small" sx={{ mt: 1.2 }} onClick={() => { onShowDetails(miniFor); setMiniFor(null); setMiniPos(null); }}>Ver detalhes completos</Button>
    </Box></ClickAwayListener>}
  </Box>;
}

// <img> de anexo com fallback: se o arquivo sumiu do disco entre a resposta do
// BFF e o render (ou o token expirou), mostra um chip discreto em vez do ícone
// quebrado com o texto alt transbordando na bolha.
function AttachmentImage({ url, source }: { url: string; source: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Box className="message-attachment missing"><Typography variant="caption">imagem indisponível</Typography></Box>;
  return <img src={url} alt={`Anexo: ${source}`} loading="lazy" onError={() => setFailed(true)} />;
}

const MessageBubble = memo(function MessageBubble({ message, agent }: { message: ApiMessage; agent: ApiAgent }) {
  const [copied, setCopied] = useState(false);
  const isUser = message.role === "user";
  const isSystem = message.role === "system";
  const attachments = message.attachments ?? [];
  const canvas = message.canvas;
  if (isSystem) { const isError = message.content.startsWith("⚠️"); return <Box className={isError ? "system-message error" : "system-message"}><CallSplitRounded /><Box><Typography variant="caption">{messageText(message)}</Typography></Box></Box>; }
  return <Box className={isUser ? "message-row user" : "message-row"}>
    {!isUser && <Avatar sx={{ bgcolor: `${agentColor(agent)}25`, border: `1px solid ${agentColor(agent)}55` }}>{agent.emoji ?? "🤖"}</Avatar>}
    <Box className={isUser ? "message-bubble user" : "message-bubble"}><Stack direction="row" justifyContent="space-between" spacing={3}>
      <Typography variant="subtitle2">{message.author ?? (isUser ? "Alexandre" : agent.name)}</Typography>
      <Stack direction="row" spacing={0.3} alignItems="center"><Typography variant="caption" color="text.secondary">{formatChatTimestamp(message.timestamp)}</Typography>{!isUser && <MessageSpeechButton id={message.id} text={messageText(message)} />}{!isUser && <Tooltip title={copied ? "Copiado" : "Copiar resposta"}><IconButton className="copy-message" size="small" aria-label="Copiar resposta" onClick={() => void copyText(messageText(message)).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); })}><ContentCopyRounded /></IconButton></Tooltip>}</Stack>
    </Stack>
    {attachments.length > 0 && <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mt: 1, minWidth: 0, maxWidth: "100%" }}>
      {attachments.map((a) => (
        <a key={a.source} href={mediaSrc(a.url)} target="_blank" rel="noreferrer" className="message-attachment" title="Abrir em nova aba">
          <AttachmentImage url={mediaSrc(a.url)} source={a.source} />
        </a>
      ))}
    </Stack>}
    {canvas && <Box className="message-canvas" sx={{ mt: 1.2 }}>
      <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 0.5 }}>
        <Typography variant="caption" color="text.secondary">{canvas.title ?? "Canvas"}</Typography>
        <a href={canvas.url} target="_blank" rel="noreferrer"><Typography variant="caption" color="primary">Abrir em nova aba</Typography></a>
      </Stack>
      <iframe src={canvas.url} title={canvas.title ?? "Canvas"} className="message-canvas-frame" />
    </Box>}
    <Typography variant="body2" className="message-content">{messageText(message)}</Typography></Box>
  </Box>;
});
async function copyText(value: string) { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return; } const area = document.createElement("textarea"); area.value = value; area.style.position = "fixed"; area.style.opacity = "0"; document.body.appendChild(area); area.select(); document.execCommand("copy"); area.remove(); }

type DisplayMessage = { kind: "message"; message: ApiMessage } | { kind: "activity"; id: string; messages: ApiMessage[] } | { kind: "thinking"; id: string; content: string } | { kind: "collapsed"; id: string; items: DisplayMessage[] };
function groupDisplayMessages(messages: ApiMessage[]): DisplayMessage[] {
  const result: DisplayMessage[] = [];
  for (const message of messages) {
    if (message.thinking) result.push({ kind: "thinking", id: `thinking-${message.id}`, content: message.thinking });
    if (!message.content && message.role === "assistant" && !message.attachments?.length) continue;
    if (message.role !== "tool") { result.push({ kind: "message", message }); continue; }
    const previous = result[result.length - 1];
    if (previous?.kind === "activity") previous.messages.push(message);
    else result.push({ kind: "activity", id: `activity-${message.id}`, messages: [message] });
  }
  // Funde blocos de atividade/pensamento consecutivos (sem mensagem de texto
  // entre eles) em um único bloco colapsado com contador — clicar expande tudo.
  const merged: DisplayMessage[] = [];
  let run: DisplayMessage[] | null = null;
  const flushRun = () => {
    if (!run) return;
    if (run.length === 1) merged.push(run[0]);
    else {
      const first = run[0];
      merged.push({ kind: "collapsed", id: `collapsed-${first.kind === "message" ? first.message.id : first.id}`, items: run });
    }
    run = null;
  };
  for (const item of result) {
    const isNonText = item.kind === "activity" || item.kind === "thinking";
    if (isNonText) { (run ??= []).push(item); continue; }
    flushRun();
    merged.push(item);
  }
  flushRun();
  return merged;
}
function CollapsedActivity({ items }: { items: DisplayMessage[] }) {
  const activities = items.filter((item) => item.kind === "activity").length;
  const thinkings = items.length - activities;
  const label = activities > 0 && thinkings > 0
    ? `Atividade técnica · ${activities} ${activities === 1 ? "bloco" : "blocos"} · 💭 ${thinkings}`
    : activities > 0
      ? `Atividade técnica · ${activities} ${activities === 1 ? "bloco" : "blocos"}`
      : `Pensando · ${thinkings}`;
  return (
    <details className="collapsed-activity">
      <summary>{activities > 0 ? <TerminalRounded /> : <PsychologyRounded />}<Box><Typography variant="caption" fontWeight={700}>{label}</Typography><Typography variant="caption" color="text.secondary">Clique para expandir</Typography></Box></summary>
      <Box className="collapsed-activity-items">
        {items.map((item) => {
          if (item.kind === "activity") return <TechnicalActivity key={item.id} messages={item.messages} />;
          if (item.kind === "thinking") return <ThinkingActivity key={item.id} content={item.content} />;
          return null;
        })}
      </Box>
    </details>
  );
}

function ThinkingActivity({ content }: { content: string }) {
  return <details className="thinking-activity"><summary><PsychologyRounded /><Box><Typography variant="caption" fontWeight={700}>Pensando</Typography><Typography variant="caption" color="text.secondary">Raciocínio disponibilizado pelo modelo</Typography></Box></summary><Typography component="pre" variant="caption">{content}</Typography></details>;
}
function TechnicalActivity({ messages }: { messages: ApiMessage[] }) {
  const containerRef = useRef<HTMLDetailsElement>(null);
  const tools = [...new Set(messages.flatMap((message) => message.toolName?.split(",").map((name) => name.trim()).filter(Boolean) ?? []))];
  const errors = messages.filter((message) => message.status === "error").length;
  const results = messages.filter((message) => message.status === "completed" || message.status === "error").length;
  const operations = results || messages.filter((message) => message.status === "requested").length || messages.length;
  return <details ref={containerRef} onToggle={(event) => { if (!event.currentTarget.open) event.currentTarget.querySelectorAll(".technical-entry[open]").forEach((entry) => entry.removeAttribute("open")); }} className={errors ? "technical-activity has-error" : "technical-activity"}>
    <summary><TerminalRounded /><Box className="technical-summary"><Typography variant="caption" fontWeight={700}>Atividade técnica · {operations} {operations === 1 ? "operação" : "operações"}</Typography><Typography variant="caption" color="text.secondary">{tools.slice(0, 4).join(" · ") || "processamento interno"}{tools.length > 4 ? ` +${tools.length - 4}` : ""}</Typography></Box><Chip size="small" color={errors ? "error" : "default"} label={errors ? `${errors} erro${errors > 1 ? "s" : ""}` : "Concluída"} /></summary>
    <Box className="technical-details">{messages.map((message) => <details className={message.status === "error" ? "technical-entry error" : "technical-entry"} key={message.id}><summary><Box><Typography variant="caption" fontWeight={700}>{message.toolName ?? "ferramenta"}</Typography><Typography variant="caption" color="text.secondary">{toolActivityPreview(message)}</Typography></Box><Typography variant="caption" color={message.status === "error" ? "error" : "text.secondary"}>{message.status === "requested" ? "comando" : message.status === "error" ? "erro" : "retorno"}</Typography></summary><Box className="technical-entry-content"><ToolActivityContent message={message} /></Box></details>)}</Box>
  </details>;
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}
function toolRequest(message: ApiMessage): { command: string; details?: unknown } | undefined {
  if (message.status !== "requested" || !message.content) return undefined;
  const lineBreak = message.content.indexOf("\n");
  const raw = lineBreak >= 0 ? message.content.slice(lineBreak + 1).trim() : "";
  const input = parseJson(raw) as Record<string, unknown> | undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) return { command: message.content };
  const tool = message.toolName?.split(",")[0]?.trim() ?? "ferramenta";
  const command = tool === "exec" && typeof input.command === "string" ? input.command
    : tool === "read" && typeof input.path === "string" ? `Ler ${input.path}${input.offset ? ` a partir da linha ${input.offset}` : ""}`
    : (tool === "edit" || tool === "write" || tool === "apply_patch") && typeof input.path === "string" ? `${tool === "write" ? "Gravar" : "Editar"} ${input.path}`
    : tool === "web_search" && typeof input.query === "string" ? `Buscar na web: ${input.query}`
    : tool === "web_fetch" && typeof input.url === "string" ? `Acessar ${input.url}`
    : tool === "browser" ? `${String(input.action ?? "ação")} ${String(input.url ?? input.targetUrl ?? input.targetId ?? "")}`.trim()
    : `${tool} ${Object.entries(input).slice(0, 2).map(([key, value]) => `${key}=${typeof value === "string" ? value : "…"}`).join(" ")}`.trim();
  const details = Object.fromEntries(Object.entries(input).filter(([key]) => !["command", "path", "query", "url", "targetUrl", "action"].includes(key)));
  return { command, ...(Object.keys(details).length ? { details } : {}) };
}
function StructuredValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <Typography variant="caption" color="text.secondary">—</Typography>;
  if (typeof value !== "object") return <Typography component="pre" variant="caption">{String(value)}</Typography>;
  const rows = Array.isArray(value) ? value.map((item, index) => [String(index + 1), item] as const) : Object.entries(value);
  return <Box className="structured-value">{rows.slice(0, 30).map(([key, item]) => <Box className="structured-row" key={key}><Typography variant="caption" className="structured-key">{key}</Typography>{typeof item === "object" && item !== null ? <StructuredValue value={item} /> : <Typography component="pre" variant="caption">{String(item ?? "—")}</Typography>}</Box>)}{rows.length > 30 && <Typography variant="caption" color="text.secondary">Mais {rows.length - 30} itens…</Typography>}</Box>;
}
function ToolActivityContent({ message }: { message: ApiMessage }) {
  const request = toolRequest(message);
  if (request) return <Box className="tool-command"><Typography component="code" variant="caption">{request.command}</Typography>{request.details !== undefined && <StructuredValue value={request.details} />}</Box>;
  if (!message.content) return null;
  const parsed = parseJson(message.content);
  return parsed === undefined ? <Typography component="pre" variant="caption">{message.content}</Typography> : <StructuredValue value={parsed} />;
}
function toolActivityPreview(message: ApiMessage) {
  const request = toolRequest(message);
  const value = request?.command ?? message.content.split("\n").find(Boolean) ?? "Sem detalhes";
  return value.length > 110 ? `${value.slice(0, 107)}…` : value;
}

type SendShortcut = "enter" | "ctrl-enter";
// ------------------------- Ditado por voz (Whisper) -------------------------
// Captura local com MediaRecorder + VAD por RMS → POST /api/stt → Whisper
// (sentinel-whisper no host). O motor do ditado está em ./dictation.ts.


// Persona do modo vigia: um assistente esperto por trás do ombro — generalista,
// entende o que o usuário faz (qualquer atividade), comenta no momento oportuno,
// sugere e aponta problemas; não é narrador de tela nem focado em programação.

// Convenção de silêncio do OpenClaw: resposta exatamente "NO_REPLY" significa
// "nada a dizer" — o console esconde a bolha, não fala, não notifica.
const isSilentReply = (text: string | undefined): boolean => {
  if (!text) return false;
  const trimmed = text.trim();
  if (/^NO_REPLY[.!?\s]*$/i.test(trimmed)) return true;
  // Defesa: o modelo às vezes embrulha o NO_REPLY ("Sem novidades aqui. NO_REPLY").
  // Se o token aparece e o RESTO do texto é curto (≤30 chars), é silêncio — falar
  // "sem novidades" em voz alta e na bolha é exatamente o bug que isso evita.
  // O modelo embrulha o NO_REPLY de formas variadas ("Sem novidades. NO_REPLY",
  // "NO_REPLY\n\n(nada novo no frame...)"). A brief manda usar o token SOMENTE
  // quando não há nada a dizer — então se a palavra aparece em qualquer posição,
  // a intenção do modelo é calar; o resto é nota de raciocínio. Comentário útil
  // de verdade nunca carrega a palavra. Qualquer ocorrência → silêncio.
  return trimmed.toUpperCase().includes("NO_REPLY");
};

// ---- Vigia global (botão da rail): sessão dedicada do agente `main`, com o
// loop rodando em segundo plano no ConsoleApp — independente do chat aberto.
// A chave é fixa; o contexto é zerado a cada ciclo (a memória rolante vive no
// prompt) e a sessão pode ser aberta normalmente na lista de chats do main.
const VIGIA_MODE_STORAGE_KEY = "openclaw-console:vigia:mode";
type MonitorMode = "off" | "screen" | "webcam";

// Captura tela (/screenshot) ou webcam (/webcam) via BFF — o BFF já devolve o
// JPEG em resolução reduzida mas legível (lado máx. 1280px), pronto p/ anexar.
async function fetchCapture(kind: "screenshot" | "webcam"): Promise<{ name: string; base64: string }> {
  const response = await fetch(`${API_BASE_URL}/${kind}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${getStoredToken() ?? ""}` },
  });
  const data = (await response.json().catch(() => null)) as { name?: string; base64?: string; error?: string | { code?: string; message?: string } } | null;
  const errText = typeof data?.error === "string" ? data.error : data?.error?.message;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  if (kind === "webcam") {
    if (!response.ok || !data?.base64) throw new Error(errText || `Falha ao capturar a webcam (HTTP ${response.status}).`);
    return { name: data.name || `webcam-${stamp}.jpg`, base64: data.base64 };
  }
  if (!response.ok || !data?.base64) throw new Error(errText || `Falha ao capturar a tela (HTTP ${response.status}).`);
  return { name: data.name || `print-tela-${stamp}.jpg`, base64: data.base64 };
}

// Assinatura em miniatura (grayscale ~80px de lado) p/ detecção de cena parada.
function shotSignature(base64: string): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      const w = 80;
      const h = Math.max(1, Math.round((w * image.height) / image.width));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return resolve(null);
      context.drawImage(image, 0, 0, w, h);
      const data = context.getImageData(0, 0, w, h).data;
      const gray = new Uint8Array(w * h);
      for (let i = 0, p = 0; i < data.length; i += 4, p += 1) gray[p] = Math.round((data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000);
      resolve(gray);
    };
    image.onerror = () => resolve(null);
    image.src = `data:image/jpeg;base64,${base64}`;
  });
}

// RMS da diferença entre assinaturas. threshold: tela 1,5% (cursor/relógio não
// contam); webcam 4,5% (ruído de sensor e variação de luz).
function signatureUnchanged(current: Uint8Array | null, previous: Uint8Array | null, threshold: number): boolean {
  if (!current || !previous || current.length !== previous.length) return false;
  let sum = 0;
  for (let i = 0; i < current.length; i += 1) { const d = current[i] - previous[i]; sum += d * d; }
  return Math.sqrt(sum / current.length) / 255 < threshold;
}

// Melhor esforço: se o reset falhar, o ciclo seguinte continua (só acumula contexto).
async function resetSessionContext(key: string): Promise<void> {
  try {
    await fetch(`${API_BASE_URL}/session/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${getStoredToken() ?? ""}` },
      body: JSON.stringify({ key }),
    });
  } catch { /* rede caiu? próximo ciclo tenta de novo */ }
}

function ChatPane({ agent, session, messages, loading, processing, streamText, sendShortcut, models, initialDraft = "", onDraftChange, mobile = false, onToggleChats, onShortcutChange, onSend, onModelChange, onAbort, onFork, onShowDetails, ttsEnabled = false, ttsSpeaking = false, ttsSupported = false, onToggleTts, micEnabled = true, onToggleMic, vramVisible = false, vramEnabled = true, onToggleVram, onSpeakText, onSpeakDetached, onVoiceNavigate, onVoiceOpenAgent, onVoiceSpeech }: {
  agent?: ApiAgent; session?: ApiSession; messages: ApiMessage[]; loading: boolean; processing: boolean; streamText: string; sendShortcut: SendShortcut;
  models: ApiModel[]; initialDraft?: string; onDraftChange: (text: string) => void; mobile?: boolean; onToggleChats: () => void; onShortcutChange: (shortcut: SendShortcut) => void; onSend: (message: string, attachments?: AttachmentItem[], opts?: { viaVoiceConfirm?: boolean }) => Promise<void>; onModelChange: (modelRef: string) => Promise<void>; onAbort: () => Promise<void>; onFork: () => void; onShowDetails: () => void;
  ttsEnabled?: boolean; ttsSpeaking?: boolean; ttsSupported?: boolean; onToggleTts?: () => void;
  // Fala com cancelamento pelo hook (pergunta "Está OK?") e fala transitória de
  // cortesia ("enviando a mensagem") — confirmação de envio por voz, 2026-12-09.
  // onSpeakText devolve a Promise da fala: a janela de resposta re-arma no fim.
  onSpeakText?: (text: string) => void | Promise<void>; onSpeakDetached?: (text: string) => void;
  micEnabled?: boolean; onToggleMic?: () => void;
  vramVisible?: boolean; vramEnabled?: boolean; onToggleVram?: () => void;
  onVoiceNavigate?: (direction: "next" | "previous") => void;
  onVoiceOpenAgent?: (name: string) => void;
  // Comandos de voz sobre a leitura da última resposta ("repita", "a parte final
  // sem resumir", "resumo menos conciso") — ligado ao hook de TTS (2026-12-09).
  onVoiceSpeech?: (cmd: { pedido?: string }) => void;
}) {
  // O rascunho sobrevive à troca de chat/agente: o estado inicial vem do mapa de
  // rascunhos do ConsoleApp (por sessão) e toda alteração é propagada de volta.
  const [draft, setDraft] = useState(initialDraft);
  // Ref espelho do rascunho, sempre atualizado no render: o debounce do Enter lê
  // daqui (e não do closure do render), evitando estado obsoleto/draft vazio.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const updateDraft = (value: string) => { setDraft(value); onDraftChange(value); clearEnterDebounce(); };
  // Anexos do composer (botão de upload + colagem Ctrl+V).
  const attachments = useAttachments();
  const attachmentsRef = useRef<AttachmentItem[]>([]);
  attachmentsRef.current = attachments.items;
  // Colagem (Ctrl+V) de arquivos/imagens no composer: captura antes do
  // default do textarea para a imagem nunca vira texto no rascunho.
  const handleComposerPaste = (event: React.ClipboardEvent) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    void attachments.attachFiles(files);
  };
  // Erros de anexos (tamanho excedido etc.) têm vida curta: somem sozinhos em
  // 5s se o usuário não anexar nada novo; o botão de enviar nunca fica travado.
  useEffect(() => {
    if (!attachments.error) return;
    const timer = setTimeout(() => attachments.clearError(), 5_000);
    return () => clearTimeout(timer);
  }, [attachments.error]);
  const textareaInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MultiColumnStreamHandle | null>(null);
  const columnLayout = useColumnLayout<HTMLDivElement>();
  const composerMeasure = useMeasuredHeight<HTMLDivElement>();
  // Callbacks de navegação por voz: refs mantêm a versão mais recente (o
  // reconhecimento fecha closures na criação — padrão usado pelo draft/envio).
  const onVoiceNavigateRef = useRef(onVoiceNavigate);
  onVoiceNavigateRef.current = onVoiceNavigate;
  const onVoiceOpenAgentRef = useRef(onVoiceOpenAgent);
  onVoiceOpenAgentRef.current = onVoiceOpenAgent;
  const onVoiceSpeechRef = useRef(onVoiceSpeech);
  onVoiceSpeechRef.current = onVoiceSpeech;
  // Janela pós-bip do "repita" (2026-12-09): depois do gatilho, a próxima fala é
  // enviada como pedido livre à IA resumidora; silencios → replay puro.
  const SPEECH_FOLLOW_MS = 4_500;
  const speechFollowUntilRef = useRef(0);
  const speechFollowTimerRef = useRef<number | undefined>(undefined);
  const clearSpeechFollow = () => {
    speechFollowUntilRef.current = 0;
    if (speechFollowTimerRef.current !== undefined) { window.clearTimeout(speechFollowTimerRef.current); speechFollowTimerRef.current = undefined; }
  };
  // Confirmação de envio em dois tempos (Alexandre, 2026-12-09, 22:53): "enviar"
  // não manda mais direto — a voz relê o rascunho e pergunta "Está OK?", e a
  // próxima fala é a RESPOSTA: "ok/manda/pode" envia; "leia/de novo" relê e
  // re-pergunta; "não/cancela" desiste (rascunho fica); qualquer outra coisa é
  // instrução de correção (4B via /api/voice-quick "edit"). Silêncio até a
  // janela expirar = cancela — nada sai sem um "sim" falado.
  const onSpeakTextRef = useRef(onSpeakText);
  onSpeakTextRef.current = onSpeakText;
  const onSpeakDetachedRef = useRef(onSpeakDetached);
  onSpeakDetachedRef.current = onSpeakDetached;
  const sendConfirmUntilRef = useRef(0);
  const sendConfirmTimerRef = useRef<number | undefined>(undefined);
  const clearSendConfirm = () => {
    sendConfirmUntilRef.current = 0;
    if (sendConfirmTimerRef.current !== undefined) { window.clearTimeout(sendConfirmTimerRef.current); sendConfirmTimerRef.current = undefined; }
  };
  const armConfirmDeadline = (ms: number) => {
    sendConfirmUntilRef.current = Date.now() + ms;
    if (sendConfirmTimerRef.current !== undefined) window.clearTimeout(sendConfirmTimerRef.current);
    sendConfirmTimerRef.current = window.setTimeout(() => { sendConfirmUntilRef.current = 0; sendConfirmTimerRef.current = undefined; }, ms);
  };
  const askSendConfirm = (text: string) => {
    const toRead = text.length > 500 ? `${text.slice(0, 500)} …o resto não vou ler` : text;
    // BUG (queixa 2026-12-10 00:16): a janela contava do início da leitura e o
    // mic fica PAUSADO enquanto a voz fala — quando a pergunta terminava já
    // estava morta. Agora: teto estimado da leitura (150ms/char + 20s) e o
    // efeito abaixo re-arma 12s DEPOIS que o áudio da pergunta termina, que é
    // quando o microfone volta a ligar.
    armConfirmDeadline(Math.min(150 * toRead.length, 90_000) + 20_000);
    void onSpeakTextRef.current?.(`${toRead} Está OK?`);
  };
  const prevTtsSpeakingRef = useRef(false);
  useEffect(() => {
    if (prevTtsSpeakingRef.current && !ttsSpeaking && sendConfirmUntilRef.current > 0) {
      armConfirmDeadline(14_000);
      playVoiceBeep("await");
      // (2026-12-10 10:11) O beep fixo de 900ms saiu: o "pode responder" agora é
      // o pip natural do fim do tom de aquecimento, disparado no onReady do mic —
      // ou seja, exatamente quando a calibração termina e a fala passa a contar.
    }
    prevTtsSpeakingRef.current = ttsSpeaking;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsSpeaking]);
  const handleSendConfirmReply = async (utterance: string): Promise<void> => {
    const text = (draftRef.current || "").trim();
    if (!text) { clearSendConfirm(); return; }
    const kind = parseConfirmReply(applyDictationTextTransforms(utterance).trim());
    if (kind === "ok") {
      clearSendConfirm();
      playVoiceBeep("sent");
      void onSpeakDetachedRef.current?.("enviando a mensagem");
      void submitDraft({ viaVoiceConfirm: true });
      return;
    }
    if (kind === "read") { playVoiceBeep("cmd"); askSendConfirm(text); return; }
    if (kind === "cancel") {
      clearSendConfirm();
      void onSpeakDetachedRef.current?.("deixei aqui na caixa");
      return;
    }
    // Correção: o 4B reescreve o rascunho com o ditado; re-leio e re-pergunto.
    const fixed = await api.voiceQuick("edit", { texto: text, fala: utterance.slice(0, 1200) });
    if (!sendConfirmUntilRef.current) return; // janela fechou enquanto o 4B pensava
    const next = fixed && fixed !== text && fixed.length <= text.length * 2 + 300 ? fixed : text;
    draftRef.current = next;
    updateDraft(next);
    askSendConfirm(next || text);
  };
  // Timer do "Enter com debounce": no modo ctrl-enter, Enter quebra linha; se o
  // usuário não digitar mais nada em 1s, a mensagem é enviada automaticamente.
  const enterDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearEnterDebounce = useCallback(() => { if (enterDebounceRef.current) { clearTimeout(enterDebounceRef.current); enterDebounceRef.current = undefined; } }, []);
  useEffect(() => clearEnterDebounce, [clearEnterDebounce]);
  const busy = processing || Boolean(session?.hasActiveRun);
  // Ref espelho de "ocupado", para o debounce ler o valor vivo no disparo do timer.
  const busyRef = useRef(busy);
  busyRef.current = busy;

  // ---- Ditado por voz: o botão de microfone transcreve a fala e anexa o texto
  // ao rascunho. Se o usuário ficar 6s sem falar (com o mic ligado), o texto
  // acumulado é enviado automaticamente (com countdown visível no botão);
  // desligar o botão cancela o envio. Após a resposta do agente, o mic religa
  // sozinho para o fluxo contínuo de ditado. ----
  const DICTATION_PAUSE_GAP_MS = 900; // pausa que fecha segmento (texto "quase ao vivo")
  const WAKE_WINDOW_MS = 45_000;         // janela de ditado após "ei, console"
  // ---- Print da tela: o BFF consulta o helper console-shot no host (portal
  // Wayland), que captura a tela real; o front reduz e anexa ao composer.
  const [screenshotBusy, setScreenshotBusy] = useState(false);
  const [screenshotError, setScreenshotError] = useState<string | null>(null);
  // Erros do screenshot somem sozinhos em 5s (mesma regra do erro de anexos).
  useEffect(() => {
    if (!screenshotError) return;
    const timer = setTimeout(() => setScreenshotError(null), 5_000);
    return () => clearTimeout(timer);
  }, [screenshotError]);
  // Captura o print da tela via BFF (helper de módulo — o vigia global usa o mesmo).
  const fetchScreenshot = useCallback(() => fetchCapture("screenshot"), []);
  const captureScreen = useCallback(async () => {
    if (screenshotBusy) return;
    setScreenshotBusy(true);
    setScreenshotError(null);
    try {
      const shot = await fetchScreenshot();
      const bytes = Uint8Array.from(atob(shot.base64), (c) => c.charCodeAt(0));
      const file = new File([bytes], shot.name, { type: "image/jpeg" });
      void attachments.attachFiles([file]).catch((e: unknown) => setScreenshotError(e instanceof Error ? e.message : String(e)));
    } catch (e) {
      setScreenshotError(e instanceof Error ? e.message : String(e));
    } finally {
      setScreenshotBusy(false);
    }
  }, [screenshotBusy, attachments, fetchScreenshot]);

  const [listening, setListening] = useState(false);
  const [wakeRemainingMs, setWakeRemainingMs] = useState<number | null>(null);
  const [speakingPulse, setSpeakingPulse] = useState(false);
  const pulseTimerRef = useRef<number | undefined>(undefined);
  const [transcribing, setTranscribing] = useState(false);
  const [sttError, setSttError] = useState<string | null>(null);
  const dictationRef = useRef<WhisperDictation | null>(null);
  const wakeGateRef = useRef<WakeGate | null>(null);
  const wakeIntervalRef = useRef<number | undefined>(undefined);
  const autoResumeRef = useRef(false);
  const wasProcessingRef = useRef(false);
  const pausedForTtsRef = useRef(false);
  // Parada intencional (botão, clique/digitação, envio) → não religa sozinho.
  const intentionalStopRef = useRef(false);
  // Bip longo de "esquentando o mic" (pedido 2026-12-10 10:11): começa quando o
  // microfone liga e termina NO onReady (calibração de ruído concluída) com um
  // pip agudo — quando o som para, o microfone já está ouvindo de verdade.
  const micToneStopRef = useRef<((opts?: { silent?: boolean }) => void) | null>(null);
  const stopMicTone = (opts?: { silent?: boolean }) => {
    const stop = micToneStopRef.current;
    micToneStopRef.current = null;
    stop?.(opts);
  };
  // Gate de wake: nada vai para a caixa sem antes dizer "ei, console"; a janela
  // renova a cada fala aceita e fecha por expiração, "enviar" ou mic desligado.
  if (!wakeGateRef.current) wakeGateRef.current = createWakeGate({ windowMs: WAKE_WINDOW_MS });
  const stopWakeCountdown = () => {
    if (wakeIntervalRef.current !== undefined) { window.clearInterval(wakeIntervalRef.current); wakeIntervalRef.current = undefined; }
    setWakeRemainingMs(null);
  };
  const startWakeCountdown = () => {
    stopWakeCountdown();
    wakeIntervalRef.current = window.setInterval(() => {
      const remaining = wakeGateRef.current?.remainingMs() ?? 0;
      setWakeRemainingMs(remaining > 0 ? remaining : null);
    }, 250);
  };
  // ---- Finalização de segmento ditado (Whisper) ----
  // Transcreve o blob no BFF (POST /api/stt → sentinel-whisper). Erro aparece
  // no tooltip do mic e some sozinho em 6s.
  const transcribeSegment = async (blob: Blob): Promise<string> => {
    setTranscribing(true);
    setSttError(null);
    try {
      return await api.stt(blob);
    } catch (error) {
      setSttError(error instanceof Error ? error.message : "Falha ao transcrever o ditado.");
      return "";
    } finally {
      setTranscribing(false);
    }
  };
  // Aplica pontuação falada + comandos de voz (enviar/navegar/abrir agente).
  // O envio é SEMPRE intencional: "enviar" por voz, Enter ou botão — nunca por
  // silêncio; o ditado apenas escreve na caixa enquanto a janela está aberta.
  const processDictatedText = (raw: string): DictationOutcome => {
    const transcript = applyDictationTextTransforms(raw).trim();
    if (!transcript) return "empty";
    const voiceCommand = parseVoiceCommand(transcript);
    if (voiceCommand) {
      if (voiceCommand.type === "send") {
        wakeGateRef.current?.close(); // próximo ditado pede novo "ei, console"
        const currentText = (draftRef.current || "").trim();
        if (currentText && ttsEnabled && onSpeakTextRef.current) {
          // Confirmar por voz antes de mandar (2026-12-09): sem TTS ligado,
          // continua o envio direto de sempre.
          playVoiceBeep("cmd");
          clearSpeechFollow();
          askSendConfirm(currentText);
        } else if (currentText) void submitDraft();
      } else if (voiceCommand.type === "nextChat") {
        onVoiceNavigateRef.current?.("next");
      } else if (voiceCommand.type === "previousChat") {
        onVoiceNavigateRef.current?.("previous");
      } else if (voiceCommand.type === "openAgent") {
        onVoiceOpenAgentRef.current?.(voiceCommand.name);
      } else if (voiceCommand.type === "clearDraft") {
        draftRef.current = "";
        updateDraft("");
      } else if (voiceCommand.type === "speech") {
        // Gatilho de leitura (2026-12-09): bip e a próxima fala vira o pedido — "repita"
        // sozinho (silêncio depois) = replay do último áudio; "repita <pedido>" na
        // mesma frase ou na seguinte = IA resumidora com texto + resumo anterior.
        playVoiceBeep("cmd");
        clearSpeechFollow();
        if (voiceCommand.pedido) {
          void onVoiceSpeechRef.current?.({ pedido: voiceCommand.pedido });
        } else {
          speechFollowUntilRef.current = Date.now() + SPEECH_FOLLOW_MS;
          speechFollowTimerRef.current = window.setTimeout(() => {
            speechFollowUntilRef.current = 0;
            speechFollowTimerRef.current = undefined;
            void onVoiceSpeechRef.current?.({});
          }, SPEECH_FOLLOW_MS);
        }
      } else if (voiceCommand.type === "undoWords") {
        const keptText = (draftRef.current || "").replace(/\s+$/, "");
        if (keptText) {
          const words = keptText.split(/\s+/);
          const next = words.slice(0, Math.max(0, words.length - voiceCommand.count)).join(" ");
          draftRef.current = next;
          updateDraft(next);
        }
      }
      return "command";
    }
    const current = draftRef.current;
    const startsWithPunctuation = /^[\.,;:!?\n]/.test(transcript);
    const separator = startsWithPunctuation ? "" : " ";
    const next = current.trim() ? `${current.trimEnd()}${separator}${transcript}` : transcript;
    draftRef.current = next; // submit no mesmo tick precisa ver o texto novo
    updateDraft(next);
    return "appended";
  };
  // Pausa de fala (~0,9s) fecha um segmento: transcreve no Whisper e, com a
  // janela "ei, console" aberta, escreve na caixa. Sem gatilho, o áudio morre aqui.
  const handleDictationSegment = async (blob: Blob): Promise<void> => {
    const gate = wakeGateRef.current;
    if (!gate) return;
    const raw = await transcribeSegment(blob);
    const trimmed = raw.trim();
    if (!trimmed) {
      setSttError("O microfone gravou, mas nenhuma fala foi detectada — verifique o volume/dispositivo de entrada do microfone.");
      return;
    }
    // (11:39) Barulho que o Whisper converte em interjeição vazia ("Oh.", "Hã",
    // alucinações "thank you") NÃO dispara o thunk de recusa nem o tooltip —
    // só fala com palavra real.
    if (!hasRealWords(trimmed)) return;
    // Janela de confirmação de envio (2026-12-09): se a voz perguntou "Está OK?",
    // a fala seguinte é a RESPOSTA — vale "enviar" de novo (vira "ok").
    if (sendConfirmUntilRef.current && Date.now() < sendConfirmUntilRef.current) {
      void handleSendConfirmReply(trimmed);
      return;
    }
    // Comandos PUROS ("enviar"/"envio", "apaga tudo", "volta duas palavras")
    // independem da janela "ei, console": com o microfone ligado, dizê-los
    // sozinhos é sempre intencional. Sem isso, "enviar" dito depois de os 45s
    // expirarem era descartado em silêncio (queixa de 2026-12-07: "errando mais").
    if (parseVoiceCommand(applyDictationTextTransforms(trimmed).trim())) { processDictatedText(trimmed); return; }
    // Janela do "repita" (2026-12-09): depois do bip, o que vier a seguir é
    // instrução livre para a IA da leitura — não precisa de "ei console".
    if (speechFollowUntilRef.current && Date.now() < speechFollowUntilRef.current) {
      clearSpeechFollow();
      void onVoiceSpeechRef.current?.({ pedido: trimmed });
      return;
    }
    // Camada 2 (2026-12-07): IA local desambigua homófonos que a regra não pega
    // ("te viajo"/"boa viagem" ← "envia") usando a caixa como contexto. Sem
    // resposta útil, segue com o texto bruto (a rota nunca trava o ditado).
    let base = trimmed;
    const polished = await api.polishDictation(trimmed, draftRef.current || "");
    if (polished) {
      base = polished;
      if (parseVoiceCommand(applyDictationTextTransforms(base).trim())) { processDictatedText(base); return; }
    }
    const wasGateClosed = !gate.open;
    const kept = gate.filter(base);
    if (kept !== null) {
      // Bip de "entendi o gatilho" só na ABERTURA da janela (renovação silenciosa).
      if (wasGateClosed && stripWakeKeyword(base) !== null) playVoiceBeep("wake");
      processDictatedText(kept);
    } else {
      // Mostra o que o Whisper ouviu: sem isso, um gatilho mal transcrito
      // ("O concel" etc.) é invisível para quem usa.
      playVoiceBeep("reject");
      setSttError('Gatilho não reconhecido. O microfone ouviu: "' + trimmed.slice(0, 60) + '"');
      return;
    }
  };
  const startListening = async () => {
    if (!micEnabled) return;
    if (dictationRef.current?.isActive()) return;
    if (!dictationSupported()) return;
    // O tom cobre o tempo real de setup (getUserMedia + calibração): em vez de
    // um beep em tempo fixo que avisava "pode falar" antes do mic estar vivo,
    // o usuário ouve um bip contínuo que ACABA quando o VAD passa a detectar.
    stopMicTone({ silent: true });
    micToneStopRef.current = playMicWarmupTone();
    const dictation = createWhisperDictation({
      // Feedback visual de "o microfone te ouviu": o botão pisca verde a cada
      // fala detectada pelo VAD (sem isso, o usuário não tem como distinguir
      // limiar alto de microfone mudo).
      onSpeechActivity: () => {
        setSpeakingPulse(true);
        if (pulseTimerRef.current !== undefined) window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = window.setTimeout(() => setSpeakingPulse(false), 700);
      },
      onSegmentEnd: (blob) => { void handleDictationSegment(blob); },
      onReady: () => { stopMicTone(); },
      onError: (message) => {
        stopMicTone({ silent: true });
        setSttError(message);
        if (dictationRef.current === dictation) {
          dictationRef.current = null;
          setListening(false);
        }
      },
    }, { pauseGapMs: DICTATION_PAUSE_GAP_MS });
    dictationRef.current = dictation;
    intentionalStopRef.current = false;
    await dictation.start();
    if (!dictation.isActive()) {
      stopMicTone({ silent: true });
      if (dictationRef.current === dictation) {
        dictationRef.current = null;
        setListening(false);
      }
      return;
    }
    setListening(true);
    startWakeCountdown();
  };
  const stopListening = (opts?: { keepVoiceFlows?: boolean }) => {
    intentionalStopRef.current = true;
    // CAUSA RAIZ do "falo OK e não envia" (queixa 2026-12-10 00:16): enquanto a
    // voz lê o rascunho, o efeito ttsSpeaking chama stopListening() — que estava
    // CANCELANDO a janela de confirmação que a própria fala abriu. A pausa por
    // fala do agente mantém as janelas de voz vivas; só o desligamento
    // intencional do mic (botão/comando) cancela.
    if (!opts?.keepVoiceFlows) { clearSpeechFollow(); clearSendConfirm(); }
    stopMicTone({ silent: true });
    wakeGateRef.current?.close(); stopWakeCountdown(); autoResumeRef.current = false; dictationRef.current?.stop(); dictationRef.current = null; setListening(false);
  };
  const toggleListening = () => { if (dictationRef.current?.isActive()) stopListening(); else void startListening(); };
  // Mic desativado no topo da página: interrompe o ditado em andamento imediatamente.
  useEffect(() => {
    if (!micEnabled && dictationRef.current?.isActive()) stopListening();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [micEnabled]);
  // Evita que o reconhecimento capte a própria voz do agente. Se o usuário
  // estava ditando antes da fala, retoma automaticamente quando ela termina;
  // se o microfone já estava parado, não inicia nada por conta própria.
  useEffect(() => {
    if (ttsSpeaking) {
      if (dictationRef.current?.isActive()) {
        pausedForTtsRef.current = true;
        stopListening({ keepVoiceFlows: true });
      }
      return;
    }
    if (!pausedForTtsRef.current) return;
    pausedForTtsRef.current = false;
    if (micEnabled && !busyRef.current && !loading) {
      window.setTimeout(() => {
        if (micEnabled && !busyRef.current && !loading && !dictationRef.current?.isActive()) void startListening();
      }, 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsSpeaking, micEnabled, processing, loading]);
  // Quando a resposta do agente chega (processing true→false) e o envio foi
  // automático pelo silêncio, religa o microfone para continuar ditando.
  useEffect(() => {
    const finished = wasProcessingRef.current && !processing;
    wasProcessingRef.current = processing;
    if (finished) playVoiceBeep("arrived");
    if (finished && autoResumeRef.current && micEnabled && !dictationRef.current?.isActive()) {
      autoResumeRef.current = false;
      void startListening();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processing]);
  // Trilha de espera (acessibilidade 2026-12-10): "musiquinha de elevador"
  // enquanto o agente processa; pausa quando a voz fala para não brigar com a
  // leitura; config na tela de Voz (waitingMusic).
  // Refino (12:11): com leitura ativada, o fim do processamento NÃO para a
  // trilha — entre o fim do run e a voz começar há o resumo + síntese (segundos).
  // A música segura até a leitura efetivamente começar (pausa ao falar, para de
  // vez ~2,5s depois que a leitura termina) ou até a janela de tolerância expirar.
  const musicActiveRef = useRef(false);
  // (20:36) Teto de segurança: run pendurado no servidor (ex.: modelo travado num
  // GPU em pane) mantém processing=true para sempre e a trilha infinita. 5 min
  // seguidos de música = chega; silencia e só religa quando o run fechar e outro
  // começar (processing=false limpa o teto).
  const musicSinceRef = useRef(0);
  const musicCappedRef = useRef(false);
  const musicReadSeenRef = useRef(false);
  const musicGraceTimerRef = useRef<number | null>(null);
  const musicSettleTimerRef = useRef<number | null>(null);
  const clearMusicTimers = () => {
    if (musicGraceTimerRef.current !== null) { window.clearTimeout(musicGraceTimerRef.current); musicGraceTimerRef.current = null; }
    if (musicSettleTimerRef.current !== null) { window.clearTimeout(musicSettleTimerRef.current); musicSettleTimerRef.current = null; }
  };
  const stopMusicAndReset = () => { stopWaitingMusic(); musicActiveRef.current = false; musicReadSeenRef.current = false; };
  useEffect(() => {
    if (!getTtsConfig().waitingMusic) { clearMusicTimers(); stopMusicAndReset(); return; }
    if (processing) {
      clearMusicTimers();
      musicReadSeenRef.current = false;
      if (ttsSpeaking) { pauseWaitingMusic(); return; } // voz fala por cima: pausa, mantém posição
      if (!musicActiveRef.current) {
        if (musicCappedRef.current) return; // run atual já levou sua dose de trilha
        startWaitingMusic(); musicActiveRef.current = true; musicSinceRef.current = Date.now();
      }
      else {
        if (musicCappedRef.current) return;
        if (Date.now() - musicSinceRef.current > 300_000) { stopMusicAndReset(); musicCappedRef.current = true; return; }
        resumeWaitingMusic();
      }
      return;
    }
    musicCappedRef.current = false; // run fechou: teto vale só por run
    if (!musicActiveRef.current) return; // trilha nem estava tocando neste ciclo
    if (ttsSpeaking) {
      // a leitura COMEÇOU de fato: pausa a trilha (mantém posição) e cancela grace
      clearMusicTimers();
      musicReadSeenRef.current = true;
      pauseWaitingMusic();
      return;
    }
    if (musicReadSeenRef.current) {
      // leitura terminou: assenta janelas entre chunks (2,5s) e derruba a trilha
      if (musicSettleTimerRef.current === null) {
        musicSettleTimerRef.current = window.setTimeout(() => { musicSettleTimerRef.current = null; stopMusicAndReset(); }, 2500);
      }
      return;
    }
    if (!ttsEnabled) { clearMusicTimers(); stopMusicAndReset(); return; } // sem leitura: fim = fim
    // run acabou e a leitura ainda não começou: música continua segurando
    resumeWaitingMusic();
    if (musicGraceTimerRef.current === null) {
      musicGraceTimerRef.current = window.setTimeout(() => { musicGraceTimerRef.current = null; clearMusicTimers(); stopMusicAndReset(); }, 45_000);
    }
  }, [processing, ttsSpeaking, ttsEnabled]);
  useEffect(() => () => { clearMusicTimers(); stopWaitingMusic(); }, []);
  useEffect(() => () => { intentionalStopRef.current = true; dictationRef.current?.stop(); dictationRef.current = null; stopWakeCountdown(); if (pulseTimerRef.current !== undefined) window.clearTimeout(pulseTimerRef.current); }, []);
  // Auto-liga a escuta ao abrir o chat (quando ocioso): com o gate de wake,
  // nada vai para a caixa sem "ei, console" — ligar o mic não gera envio
  // acidental. autoResumeRef=true mantém o mic de pé após a resposta do agente.
  const autoStartPendingRef = useRef(false);
  useEffect(() => {
    if (!dictationSupported()) return;
    if (!micEnabled) return;
    if (!session) return;
    if (busyRef.current || loading) { autoStartPendingRef.current = true; return; }
    autoResumeRef.current = true;
    void startListening();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Se a auto-escuta foi adiada (chat ocupado/carregando na montagem), liga na
  // primeira vez que o composer ficar ocioso.
  useEffect(() => {
    if (!autoStartPendingRef.current || !micEnabled) return;
    if (busy || loading || !session) return;
    if (dictationRef.current?.isActive()) { autoStartPendingRef.current = false; return; }
    autoStartPendingRef.current = false;
    autoResumeRef.current = true;
    void startListening();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, loading, session, micEnabled]);

  const submitDraft = async (opts?: { viaVoiceConfirm?: boolean }) => {
    clearEnterDebounce();
    clearSendConfirm();
    // Enviar fecha a janela de ditado; o mic continua armado (próximo texto
    // pede o gatilho "ei, console" de novo).
    wakeGateRef.current?.close();
    // Lê sempre o valor vivo via refs — seguro para o debounce (setTimeout) chamar
    // sem depender de closure de render.
    const text = (draftRef.current || "").trim();
    if (busyRef.current || loading) return;
    const pendingAttachments = attachmentsRef.current;
    if (!text && pendingAttachments.length === 0) return;
    setDraft("");
    onDraftChange("");
    streamRef.current?.stickToEnd();
    try {
      await onSend(text || "(anexo)", pendingAttachments.length > 0 ? pendingAttachments : undefined, opts?.viaVoiceConfirm ? { viaVoiceConfirm: true } : undefined);
      attachments.clear(); // só libera as previews (e os objectURLs) após o envio terminar
    } catch (e) {
      // Falha de envio: devolve o rascunho e mantém os anexos para nova tentativa.
      setDraft(text);
      onDraftChange(text);
      throw e;
    }
  };
  const sendForm = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await submitDraft();
    } catch { /* submitDraft já restaura rascunho/anexos e o send já mostra o erro na tela */ }
    // Retorna o foco para o textarea após enviar
    requestAnimationFrame(() => { textareaInputRef.current?.focus(); });
  };

  const streamMessage = streamText && agent ? { id: "live-stream", role: "assistant" as const, author: agent.name, content: streamText } : undefined;
  // Quando a última mensagem persistida já contém exatamente o texto em streaming,
  // ela assume a key fixa "live-stream" e a bolha avulsa não é renderizada: o React
  // reutiliza o mesmo DOM na transição streaming → histórico, sem piscada.
  const tailMatchesStream = Boolean(streamMessage) && (() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role === "tool") continue;
      return message.role === "assistant" && message.content.trim() === streamText.trim();
    }
    return false;
  })();
  const tailReusesStreamKey = !streamMessage || tailMatchesStream;
  // IMPORTANTE (Rules of Hooks): este useMemo precisa rodar em TODOS os renders,
  // por isso fica ANTES do early return abaixo. Com agentId restaurado do
  // localStorage, session e agent podem ficar definidos em renders diferentes
  // (sessions carrega antes de agents); se o useMemo só rodasse com ambos já
  // presentes, a contagem de hooks mudava entre renders e o React derrubava a
  // árvore inteira ("Rendered more hooks than during the previous render" →
  // tela azul vazia no F5).
  const messageItems = useMemo(() => {
    if (!agent) return [];
    // NO_REPLY = silêncio do vigia: não vira bolha nem fala.
    const display = groupDisplayMessages(messages.filter((message) => !(message.role === "assistant" && isSilentReply(message.content))));
    let lastMessageIndex = -1;
    for (let index = display.length - 1; index >= 0; index -= 1) if (display[index].kind === "message") { lastMessageIndex = index; break; }
    return display.map((item, index) => {
      if (item.kind === "activity") return <TechnicalActivity key={item.id} messages={item.messages} />;
      if (item.kind === "thinking") return <ThinkingActivity key={item.id} content={item.content} />;
      if (item.kind === "collapsed") return <CollapsedActivity key={item.id} items={item.items} />;
      const key = index === lastMessageIndex && tailReusesStreamKey ? "live-stream" : item.message.id;
      return <MessageBubble key={key} message={item.message} agent={agent} />;
    });
  }, [messages, agent, tailReusesStreamKey]);
  // Itens da corrente para as colunas contínuas (chave estável por mensagem).
  const streamItems = useMemo(
    () => messageItems.map((element) => ({ key: String(element.key), node: element })),
    [messageItems],
  );
  // Bolha de streaming em andamento (só quando o histórico ainda não contém o texto).
  const streamTail = streamMessage && !tailMatchesStream && agent && !isSilentReply(streamText)
    ? <MessageBubble key="live-stream" message={streamMessage} agent={agent} />
    : undefined;

  if (!agent || !session) return <Box ref={columnLayout.ref} className="empty-chat"><AutoAwesomeRounded /><Typography variant="h6">Escolha uma sessão</Typography><Typography color="text.secondary">Abra uma conversa existente ou inicie uma nova.</Typography></Box>;

  return <Box ref={columnLayout.ref} className="chat-pane"><Box className="chat-header"><Box className="chat-header-title"><Stack direction="row" spacing={1} alignItems="center"><Tooltip title={mobile ? "Abrir conversas" : "Ocultar/mostrar conversas"}><IconButton size="small" className="toggle-chats" onClick={onToggleChats}><ChatBubbleOutlineRounded fontSize="small" /></IconButton></Tooltip><Typography variant="h6">{session.title ?? session.label ?? "Sessão"}</Typography></Stack>
    <Typography variant="caption" color="text.secondary">{agent.name} · {session.key}</Typography></Box>
    <Stack direction="row" spacing={0.6} alignItems="center" className="chat-header-controls">
      <Tooltip title={session.contextTokens === undefined ? "Tamanho total do contexto indisponível" : `${formatTokens(session.totalTokens)} de ${formatTokens(session.contextTokens)} tokens utilizados`}><Chip size="small" variant="outlined" label={`Contexto ${contextLabel(session)}`} /></Tooltip>
      {ttsSupported && <Tooltip title={ttsEnabled ? "Desativar leitura em voz alta" : "Ativar leitura em voz alta"}>
        <IconButton size="small" onClick={onToggleTts} color={ttsEnabled ? "primary" : "default"}>
          {ttsSpeaking ? <VolumeUpRounded fontSize="small" sx={{ animation: "pulse 1.2s infinite" }} /> : ttsEnabled ? <VolumeUpRounded fontSize="small" /> : <VolumeOffRounded fontSize="small" />}
        </IconButton>
      </Tooltip>}
      <Tooltip title={micEnabled ? "Desativar microfone (esconde os botões de ditado por voz)" : "Ativar microfone (mostra os botões de ditado por voz)"}>
        <IconButton size="small" onClick={onToggleMic} color={micEnabled ? "primary" : "default"} aria-label={micEnabled ? "Desativar microfone" : "Ativar microfone"}>
          {micEnabled ? <MicRounded fontSize="small" /> : <MicOffRounded fontSize="small" />}
        </IconButton>
      </Tooltip>
      <Tooltip title="Salvar conversa"><IconButton size="small" onClick={() => downloadChat(agent, session, messages)} disabled={messages.length === 0}><DownloadRounded fontSize="small" /></IconButton></Tooltip>
      <Tooltip title="Detalhes da sessão"><IconButton size="small" onClick={onShowDetails}><DataObjectRounded fontSize="small" /></IconButton></Tooltip>
      {busy && <Tooltip title="Interromper"><IconButton color="error" size="small" onClick={() => void onAbort()}><StopCircleRounded /></IconButton></Tooltip>}
      <Tooltip title="Criar fork"><IconButton size="small" onClick={onFork}><CallSplitRounded fontSize="small" /></IconButton></Tooltip>
    </Stack></Box>
    <MultiColumnStream ref={streamRef} className="stream-mode" layout={columnLayout.layout} items={streamItems} tail={streamTail} loading={loading} composerHeight={composerMeasure.height} />
    <Box className="stream-composer-row" ref={composerMeasure.ref} style={{ width: columnLayout.layout.columnWidth, left: columnLayout.layout.padX }}>
    <Box component="form" onSubmit={sendForm} className={`composer-wrap${columnLayout.layout.columns > 1 ? " stream-composer" : ""}`}><Paper className="composer" elevation={0}>
      <input ref={attachments.fileInputRef} type="file" multiple hidden onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; if (files.length > 0) void attachments.attachFiles(files); }} />
      {(attachments.items.length > 0 || attachments.error || attachments.processing) && (
        <Box>
          {attachments.items.length > 0 && <AttachmentPreviews items={attachments.items} onRemove={attachments.remove} />}
          {attachments.error && <Typography variant="caption" color="error" role="alert" className="attachment-error">{attachments.error}</Typography>}
        </Box>
      )}
      <TextField inputRef={textareaInputRef} multiline maxRows={5} fullWidth onPaste={handleComposerPaste} placeholder={loading ? "Carregando histórico…" : busy ? `Escreva aqui (o envio só habilita quando ${agent.name} terminar)…` : `Conversar com ${agent.name} nesta sessão…`} disabled={false} value={draft} onChange={(e) => { clearSendConfirm(); updateDraft(e.target.value); }} minRows={1} variant="standard" InputProps={{ disableUnderline: true }} onFocus={() => { /* mic pode continuar armado: sem auto-envio, digitar é seguro */ }} onKeyDown={(event) => {
      // Regra única de envio, fiel ao atalho configurado:
      //  - "enter": Enter envia; Shift+Enter quebra linha.
      //  - "ctrl-enter": Ctrl/Cmd+Enter envia; Enter quebra linha.
      // Durante a resposta (busy) o atalho de envio vira quebra de linha, permitindo
      // adiantar o próximo texto — mas o envio em si nunca fica "inalcançável": no
      // modo ctrl-enter, Ctrl+Enter envia assim que o agente termina.
      //
      // Modo ctrl-enter + Enter simples: insere quebra de linha e arma um debounce
      // de 1s — se o usuário parar de digitar, a mensagem é enviada sozinha.
      // NÃO dependemos de event.nativeEvent.isComposing para decidir: alguns
      // teclados/Android deixam isComposing=true mesmo em Enter simples, o que
      // impedia o debounce de armar ("enter não envia").
      if (event.key !== "Enter") { clearEnterDebounce(); return; }
      const modifier = event.ctrlKey || event.metaKey;
      const composing = event.nativeEvent.isComposing;
      const isSendCombination = sendShortcut === "ctrl-enter" ? modifier && !event.shiftKey : !event.shiftKey;

      // No modo "Enter envia", aguarda um instante antes de enviar. Isso dá
      // ao usuário uma janela para começar a digitar e cancelar o envio.
      if (sendShortcut === "enter" && !modifier && !event.shiftKey) {
        event.preventDefault();
        clearEnterDebounce();
        // Como o envio é adiado, reproduzimos aqui o comportamento padrão do
        // textarea: o Enter ainda insere uma quebra de linha.
        const nextDraft = `${draftRef.current}\n`;
        draftRef.current = nextDraft;
        setDraft(nextDraft);
        onDraftChange(nextDraft);
        if (!busyRef.current && !loading) {
          enterDebounceRef.current = setTimeout(() => {
            enterDebounceRef.current = undefined;
            void submitDraft();
          }, 1000);
        }
        return;
      }

      if (isSendCombination) {
        clearEnterDebounce();
        if (busyRef.current || loading || composing) return; // compono/ocupado: não envia
        event.preventDefault();
        void submitDraft();
        return;
      }
      // Enter de quebra de linha (Shift+Enter sempre, ou Enter no modo ctrl-enter):
      // arma o debounce mesmo durante composição — o delay de 1s é justamente para
      // deixar o usuário seguir digitando (ou o IME confirmar) sem enviar por engano.
      if (sendShortcut === "enter" || busyRef.current || loading) { clearEnterDebounce(); return; }
      clearEnterDebounce();
      if (draftRef.current.trim()) {
        enterDebounceRef.current = setTimeout(() => { enterDebounceRef.current = undefined; void submitDraft(); }, 1000);
      }
    }} />
      <Box className="composer-toolbar">
        <Box className="composer-toolbar-left">
          {busy && <Box className="composer-processing" role="status" aria-live="polite"><CircularProgress size={13} thickness={5} /><Typography variant="caption">Processando</Typography></Box>}
          <Tooltip title={displayModel(session, agent)}><Select className="model-select" size="small" value={displayModel(session, agent)} disabled={busy} onChange={(event) => { const ref = String(event.target.value); if (ref && ref !== displayModel(session, agent)) void onModelChange(ref); }} renderValue={(value) => truncateLabel(String(value))} aria-label="Modelo da sessão"><MenuItem value={displayModel(session, agent)}>Modelo atual</MenuItem>{models.map((model) => { const ref = `${model.provider}/${model.id}`; const current = ref === displayModel(session, agent) || model.name === displayModel(session, agent); if (current) return null; const blockedReason = modelSwitchBlockReason(model, session); return <MenuItem value={ref} key={ref} disabled={Boolean(blockedReason)} title={blockedReason ?? model.name}>{model.name}{blockedReason ? " · contexto insuficiente" : ""}</MenuItem>; })}</Select></Tooltip>
          {vramVisible && <Tooltip title={vramEnabled ? "VRAM (estado atual na config deste modelo): carregamento na placa de vídeo. Desmarque para que um modelo ainda não carregado suba para a RAM (num_gpu: 0) já na próxima mensagem." : "VRAM desmarcado na config deste modelo: ele sobe para a RAM (num_gpu: 0) quando ainda não está carregado — e o Ollama pode desovar outros modelos para liberar RAM. Marque para voltar à VRAM."}>
            <FormControlLabel sx={{ ml: 0.25 }} control={<Checkbox size="small" checked={vramEnabled} onChange={() => onToggleVram?.()} aria-label="Carregar modelos locais em VRAM" />} label={<Typography variant="caption" color={vramEnabled ? "text.secondary" : "warning.main"}>VRAM</Typography>} />
          </Tooltip>}
          <Select className="send-shortcut" size="small" value={sendShortcut} onChange={(event) => onShortcutChange(event.target.value as SendShortcut)} aria-label="Atalho para enviar mensagem"><MenuItem value="enter">Enter envia</MenuItem><MenuItem value="ctrl-enter">Ctrl+Enter envia</MenuItem></Select>
        </Box>
        <Box className="composer-toolbar-right">
          <Tooltip title="Anexar arquivo (imagens até 5 MB, outros arquivos até 20 MB) — ou cole com Ctrl+V"><IconButton size="small" onClick={attachments.openPicker} disabled={attachments.processing} aria-label="Anexar arquivo"><AttachmentRounded fontSize="small" /></IconButton></Tooltip>
          <Tooltip title={screenshotError ? `Print da tela falhou: ${screenshotError}` : "Tirar print da tela do servidor e anexar à conversa (baixa resolução)"}>
            <IconButton size="small" className="screenshot-button" onClick={() => void captureScreen()} disabled={screenshotBusy || attachments.processing} aria-label="Tirar print da tela">
              {screenshotBusy ? <CircularProgress size={18} thickness={5} /> : <PhotoCameraRounded fontSize="small" />}
            </IconButton>
          </Tooltip>
          {micEnabled && <Tooltip title={sttError ?? (transcribing ? "Transcrevendo no Whisper…" : !dictationSupported() ? "Ditado por voz não suportado neste navegador" : !listening ? 'Ditar por voz — diga "fala comigo, Jarbas" (ou só "ei, console") para começar e "enviar" para eu reler e confirmar; corrija com "apaga tudo" ou "volta duas palavras"; a voz obedece: diga "repita" e, após o bip, emende o pedido (ex.: "a parte final sem resumir")' : speakingPulse ? (wakeRemainingMs !== null ? "Entendi… (transcrevendo a pausa)" : "Ouvindo o gatilho…") : wakeRemainingMs !== null ? `Ouvindo — "enviar" relê e pede seu "ok"; "apaga tudo"/"volta N palavras" corrigem; "repita" + bip + pedido controla a voz (fecha em ${Math.ceil(wakeRemainingMs / 1000)}s)` : 'Ouvindo o gatilho: diga "fala comigo, Jarbas" ou "ei, console"')}><span><Box className="mic-wrap">
          {listening && wakeRemainingMs !== null && <CircularProgress className={wakeRemainingMs <= 10_000 ? "mic-countdown urgent" : "mic-countdown"} variant="determinate" size={46} thickness={3} value={(wakeRemainingMs / WAKE_WINDOW_MS) * 100} />}
          <IconButton type="button" className={listening ? (speakingPulse ? "mic-button listening speaking" : "mic-button listening") : "mic-button"} onClick={toggleListening} disabled={!dictationSupported() || transcribing} aria-label={listening ? "Parar ditado" : "Ditar por voz (fala comigo, Jarbas)"}>{transcribing ? <CircularProgress size={20} /> : listening ? <StopCircleRounded /> : <MicRounded />}</IconButton>
          </Box></span></Tooltip>}
          <IconButton type="submit" className="send-button" disabled={(!draft.trim() && attachments.items.length === 0) || attachments.processing || busy || loading}><SendRounded /></IconButton>
        </Box>
      </Box></Paper></Box></Box></Box>;
}

function SessionDetailsModal({ agent, session, open, onClose }: { agent?: ApiAgent; session?: ApiSession; open: boolean; onClose: () => void }) {
  if (!agent) return null;
  const context = contextPercent(session);
  return <Dialog open={open} onClose={onClose} maxWidth={false}><Box className="details-modal-paper">
    <Box className="details-modal-header"><Box><Typography variant="overline">Contexto</Typography><Typography variant="h6">Detalhes da sessão</Typography></Box>
      <Tooltip title="Fechar"><IconButton size="small" onClick={onClose}><ChevronRightRounded /></IconButton></Tooltip></Box>
    <Paper className="agent-profile-card" elevation={0}><Avatar sx={{ width: 52, height: 52, bgcolor: `${agentColor(agent)}22`, fontSize: 24 }}>{agent.emoji ?? "🤖"}</Avatar><Box><Typography fontWeight={700}>{agent.name}</Typography><Typography variant="caption" color="text.secondary">{agent.role ?? agent.id}</Typography></Box></Paper>
    <Divider sx={{ my: 2.5 }} /><Stack spacing={2.2}><Box><Typography className="detail-label">Modelo</Typography><Typography variant="body2">{displayModel(session, agent)}</Typography></Box>
      <Box><Typography className="detail-label">Session key</Typography><Typography variant="body2" className="monospace">{session?.key ?? "—"}</Typography></Box>
      <Box><Typography className="detail-label">Session id</Typography><Typography variant="body2" className="monospace">{session?.sessionId ?? "—"}</Typography></Box>
      <Box><Typography className="detail-label">Janela de contexto</Typography><Stack direction="row" spacing={1} alignItems="center"><LinearProgress variant="determinate" value={context ?? 0} sx={{ flex: 1 }} /><Typography variant="caption">{context === undefined ? "—" : `${context}% · ${formatTokens(session?.totalTokens)} / ${formatTokens(session?.contextTokens)} tokens`}</Typography></Stack></Box></Stack>
    <Divider sx={{ my: 2.5 }} /><Typography className="detail-label">Linhagem</Typography><LayoutContainer mode="grid" columns={1} gap={1} sx={{ mt: 1 }}>
      {session?.parentSessionKey && <LayoutItem><Paper className="lineage-card" elevation={0}><Box className="lineage-icon amber"><PsychologyRounded /></Box><Box><Typography variant="caption">Origem</Typography><Typography variant="body2" className="monospace">{session.parentSessionKey}</Typography></Box></Paper></LayoutItem>}
      <LayoutItem><Paper className="lineage-card current" elevation={0}><Box className="lineage-icon green"><TerminalRounded /></Box><Box><Typography variant="caption">Sessão atual</Typography><Typography variant="body2">{session?.label ?? "Conversa"}</Typography></Box></Paper></LayoutItem></LayoutContainer>
    <DialogActions><Button onClick={onClose}>Fechar</Button></DialogActions>
  </Box></Dialog>;
}

const shortcutStorageKey = "openclaw-console-send-shortcut";
const chatsVisibleStorageKey = "openclaw-console-chats-visible";
const uiStateStorageKey = "openclaw-console-ui-state";
const micEnabledStorageKey = "openclaw-console-mic-enabled";
function loadSendShortcut(): SendShortcut { return localStorage.getItem(shortcutStorageKey) === "enter" ? "enter" : "ctrl-enter"; }
function loadChatsVisible(): boolean { return localStorage.getItem(chatsVisibleStorageKey) !== "false"; }
function loadMicEnabled(): boolean { return localStorage.getItem(micEnabledStorageKey) !== "false"; }
// Ref efetivo do modelo da sessão (`provedor/id`), enviada em todo /chat/send:
// o BFF usa para (a) preparar modelos locais `lmstudio/*` (carga + evicção de
// ociosos) e (b) aplicar o num_gpu do checkbox VRAM nos `ollama/*`.
function modelRefForVram(session?: ApiSession, agent?: ApiAgent): string | undefined {
  const model = session?.model ?? agent?.model;
  if (!model) return undefined;
  if (model.includes("/")) return model;
  return session?.modelProvider ? `${session.modelProvider}/${model}` : undefined;
}
// Só modelos Ollama conhecem num_gpu; para os demais o checkbox VRAM some.
function ollamaRefForVram(session?: ApiSession, agent?: ApiAgent): string | undefined {
  const ref = modelRefForVram(session, agent);
  return ref?.startsWith("ollama/") ? ref : undefined;
}
function loadSavedUiState(): { agentId: string; sessionKey: string } {
  try {
    const raw = localStorage.getItem(uiStateStorageKey);
    if (!raw) return { agentId: "", sessionKey: "" };
    const parsed = JSON.parse(raw) as Partial<{ agentId: string; sessionKey: string }>;
    return { agentId: typeof parsed.agentId === "string" ? parsed.agentId : "", sessionKey: typeof parsed.sessionKey === "string" ? parsed.sessionKey : "" };
  } catch { return { agentId: "", sessionKey: "" }; }
}
function GatewayOfflinePane({ status }: { status?: GatewayStatus }) {
  return <Box className="gateway-offline"><Box className="gateway-offline-icon"><HubRounded /></Box><Typography variant="h6">Gateway desconectado</Typography><Typography color="text.secondary">Sessões e conversas ficam indisponíveis até a conexão ser restabelecida.</Typography>{status?.error && <Typography variant="caption" color="error">{status.error}</Typography>}</Box>;
}

type AgentForm = { agentId?: string; name: string; workspace: string; model: string; emoji: string; avatar: string; deleteFiles: boolean };
type EditableContextFile = ApiAgentContextFile & { dirty: boolean };
const emptyAgentForm: AgentForm = { name: "", workspace: "", model: "", emoji: "🤖", avatar: "", deleteFiles: false };
function agentWorkspace(name: string, root: string) { const id = name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); return id ? `${root.replace(/\/$/, "")}/workspace-${id}` : ""; }
const contextFileDescriptions: Record<ApiAgentContextFile["name"], string> = { "AGENTS.md": "Instruções operacionais", "SOUL.md": "Personalidade, tom e limites", "TOOLS.md": "Notas sobre ferramentas e ambiente", "IDENTITY.md": "Nome, identidade e avatar", "USER.md": "Perfil e preferências do usuário", "HEARTBEAT.md": "Rotina de verificações periódicas", "BOOTSTRAP.md": "Inicialização de um workspace novo", "MEMORY.md": "Memória durável do agente" };
function AgentManagement({ agents, models, status, loading, onRefresh, onError }: { agents: ApiAgent[]; models: ApiModel[]; status?: GatewayStatus; loading: boolean; onRefresh: () => Promise<void> | void; onError: (message: string) => void }) {
  const [form, setForm] = useState<AgentForm>(); const [saving, setSaving] = useState(false); const [filesLoading, setFilesLoading] = useState(false);
  const [contextFiles, setContextFiles] = useState<EditableContextFile[]>([]); const [selectedContextFile, setSelectedContextFile] = useState<ApiAgentContextFile["name"]>(); const [originalWorkspace, setOriginalWorkspace] = useState("");
  const rows = agents.map((agent) => ({ id: agent.id, nome: agent.name, emoji: agent.emoji ?? "🤖", modelo: agent.model ?? "padrão", workspace: agent.workspace ?? "padrão", principal: agent.id === "main" || agent.isDefault }));
  const defaultWorkspaceRoot = status?.defaultAgentWorkspaceRoot ?? "/data/.openclaw";
  const openCreate = () => { setForm(emptyAgentForm); setContextFiles([]); setSelectedContextFile(undefined); setOriginalWorkspace(""); };
  const openEdit = (row: Record<string, unknown>) => { const agent = agents.find((item) => item.id === row.id); if (!agent) return; const workspace = agent.workspace ?? ""; setForm({ agentId: agent.id, name: agent.name, workspace, model: agent.model ?? "", emoji: agent.emoji ?? "", avatar: agent.avatar ?? "", deleteFiles: false }); setOriginalWorkspace(workspace); setContextFiles([]); setSelectedContextFile(undefined); setFilesLoading(true); void api.agentContextFiles(agent.id).then((result) => { setOriginalWorkspace(result.workspace); setForm((current) => current?.agentId === agent.id ? { ...current, workspace: result.workspace } : current); const files = result.files.map((file) => ({ ...file, content: file.content ?? "", dirty: false })); setContextFiles(files); setSelectedContextFile(files[0]?.name); }).catch((error) => onError(error instanceof Error ? error.message : String(error))).finally(() => setFilesLoading(false)); };
  const save = async () => { if (!form?.name.trim()) return; const workspace = form.workspace.trim() || agentWorkspace(form.name, defaultWorkspaceRoot); if (!workspace) return; setSaving(true); try { if (form.agentId) { await api.updateAgent({ agentId: form.agentId, name: form.name.trim(), workspace, ...(form.model.trim() ? { model: form.model.trim() } : {}), emoji: form.emoji.trim(), ...(form.avatar.trim() ? { avatar: form.avatar.trim() } : {}) }); const workspaceChanged = workspace !== originalWorkspace; const filesToWrite = contextFiles.filter((file) => file.dirty || workspaceChanged && !file.missing).map((file) => ({ name: file.name, content: file.content ?? "" })); if (filesToWrite.length) await api.updateAgentContextFiles(form.agentId, filesToWrite); } else await api.createAgent({ name: form.name.trim(), workspace, ...(form.model.trim() ? { model: form.model.trim() } : {}), emoji: form.emoji.trim(), ...(form.avatar.trim() ? { avatar: form.avatar.trim() } : {}) }); setForm(undefined); await onRefresh(); } catch (error) { onError(error instanceof Error ? error.message : String(error)); } finally { setSaving(false); } };
  const remove = async () => { if (!form?.agentId || form.agentId === "main" || !window.confirm(`Excluir o agente “${form.name}”?${form.deleteFiles ? " O workspace e os arquivos do agente também serão removidos." : " O workspace será preservado."}`)) return; setSaving(true); try { await api.deleteAgent({ agentId: form.agentId, deleteFiles: form.deleteFiles }); setForm(undefined); await onRefresh(); } catch (error) { onError(error instanceof Error ? error.message : String(error)); } finally { setSaving(false); } };
  const activeContextFile = contextFiles.find((file) => file.name === selectedContextFile);
  const modelOptions = [...models]; const currentModelKnown = !form?.model || modelOptions.some((model) => `${model.provider}/${model.id}` === form.model || model.alias === form.model);
  return <Box className="agent-management"><Box className="management-header"><Box><Typography variant="overline">Administração</Typography><Typography variant="h5">Agentes</Typography><Typography variant="body2" color="text.secondary">Identidade, workspace e modelo dos agentes configurados.</Typography></Box><Stack direction="row" spacing={1}><Button variant="outlined" startIcon={<RefreshRounded />} onClick={onRefresh} disabled={loading}>Atualizar</Button><Button variant="contained" startIcon={<AddRounded />} onClick={openCreate} disabled={!status?.canAdmin}>Novo agente</Button></Stack></Box>
    {!status?.canAdmin && <Alert severity="warning">O Console está conectado com leitura e escrita, mas a administração de agentes exige o escopo <code>operator.admin</code>. A listagem continua disponível; inclusão e edição ficam bloqueadas até essa permissão ser aprovada no Gateway.</Alert>}
    <Paper className="agents-grid-card" elevation={0}><JsonGrid data={rows} title="Agentes configurados" loading={loading} emptyMessage="Nenhum agente configurado" searchable sortable pagination initialPageSize={10} pageSizeOptions={[10, 25, 50]} getRowId={(row) => String(row.id)} columns={{ id: { label: "ID" }, nome: { label: "Nome" }, emoji: { label: "Emoji", sortable: false, searchable: false }, modelo: { label: "Modelo" }, workspace: { label: "Workspace" }, principal: { label: "Principal", type: "boolean", searchable: false } }} {...(status?.canAdmin ? { onEdit: openEdit } : {})} /></Paper>
    <Dialog open={Boolean(form)} onClose={() => !saving && setForm(undefined)} fullWidth maxWidth="md"><DialogTitle>{form?.agentId ? `Editar ${form.name}` : "Novo agente"}</DialogTitle><DialogContent><Stack spacing={1.6} sx={{ pt: 1 }}><TextField label="Nome" value={form?.name ?? ""} onChange={(event) => setForm((current) => current && ({ ...current, name: event.target.value, ...(!current.agentId && !current.workspace ? { workspace: agentWorkspace(event.target.value, defaultWorkspaceRoot) } : {}) }))} required /><TextField label="Caminho dos arquivos de contexto" value={form?.workspace ?? ""} onChange={(event) => setForm((current) => current && ({ ...current, workspace: event.target.value }))} required helperText={`Workspace consultado pelo agente. Raiz sugerida: ${defaultWorkspaceRoot}`} /><Stack direction={{ xs: "column", sm: "row" }} spacing={1.4}><TextField label="Emoji" value={form?.emoji ?? ""} onChange={(event) => setForm((current) => current && ({ ...current, emoji: event.target.value }))} sx={{ width: { sm: 110 } }} /><TextField select label="Modelo" value={form?.model ?? ""} onChange={(event) => setForm((current) => current && ({ ...current, model: event.target.value }))} fullWidth SelectProps={{ renderValue: (value) => { const ref = String(value); if (!ref) return "Modelo padrão do Gateway"; const model = modelOptions.find((item) => `${item.provider}/${item.id}` === ref || item.alias === ref); return model ? `${truncateLabel(model.name)}${model.sizeBytes === undefined ? "" : ` (${formatModelSize(model.sizeBytes)})`}` : truncateLabel(ref); }, MenuProps: { PaperProps: { sx: { maxWidth: 620 } } } }}><MenuItem value="">Modelo padrão do Gateway</MenuItem>{!currentModelKnown && form?.model && <MenuItem value={form.model}>{form.model} (configurado atualmente)</MenuItem>}{modelOptions.map((model) => { const ref = `${model.provider}/${model.id}`; const size = formatModelSize(model.sizeBytes); return <MenuItem value={ref} key={ref} title={`${model.name} · ${ref}`}><Box sx={{ minWidth: 0, maxWidth: 560 }}><Typography noWrap>{truncateLabel(model.name)}{size ? ` (${size})` : ""}</Typography><Typography variant="caption" color="text.secondary" noWrap>{ref}{model.contextWindow ? ` · ${formatTokens(model.contextWindow, true)} tokens` : ""}{model.available === false ? " · disponibilidade não confirmada" : ""}</Typography></Box></MenuItem>; })}</TextField></Stack><TextField label="Avatar" value={form?.avatar ?? ""} onChange={(event) => setForm((current) => current && ({ ...current, avatar: event.target.value }))} placeholder="Caminho, URL ou data URI" />
      {form?.agentId && <Box className="context-files-editor"><Stack direction="row" justifyContent="space-between" alignItems="center"><Box><Typography fontWeight={700}>Arquivos de contexto</Typography><Typography variant="caption" color="text.secondary">O conteúdo é lido do workspace e sobrescrito ao salvar.</Typography></Box>{filesLoading && <CircularProgress size={20} />}</Stack>{!filesLoading && contextFiles.length > 0 && <><TextField select size="small" label="Arquivo" value={selectedContextFile ?? ""} onChange={(event) => setSelectedContextFile(event.target.value as ApiAgentContextFile["name"])} fullWidth>{contextFiles.map((file) => <MenuItem value={file.name} key={file.name}>{file.name} · {contextFileDescriptions[file.name]}{file.missing ? " · ausente" : ""}</MenuItem>)}</TextField><TextField className="context-file-content" multiline minRows={10} maxRows={20} value={activeContextFile?.content ?? ""} onChange={(event) => setContextFiles((current) => current.map((file) => file.name === selectedContextFile ? { ...file, content: event.target.value, missing: false, dirty: true } : file))} label={selectedContextFile ?? "Arquivo"} helperText={activeContextFile?.dirty ? "Alterado — será sobrescrito ao salvar" : activeContextFile?.missing ? "Arquivo ainda não existe" : `${formatTokens(activeContextFile?.size)} bytes`} /></>}{!filesLoading && !contextFiles.length && <Alert severity="warning">Nenhum arquivo de contexto foi disponibilizado pelo Gateway.</Alert>}</Box>}
      {form?.agentId && form.agentId !== "main" && <FormControlLabel control={<Switch checked={form.deleteFiles} onChange={(event) => setForm((current) => current && ({ ...current, deleteFiles: event.target.checked }))} />} label="Excluir também workspace e arquivos ao remover o agente" />}{form?.agentId === "main" && <Alert severity="info">O agente principal pode ser editado, mas nunca excluído.</Alert>}</Stack></DialogContent><DialogActions>{form?.agentId && <Button color="error" startIcon={<DeleteOutlineRounded />} disabled={saving || form.agentId === "main"} onClick={() => void remove()}>Excluir</Button>}<Box sx={{ flex: 1 }} /><Button onClick={() => setForm(undefined)} disabled={saving}>Cancelar</Button><Button variant="contained" onClick={() => void save()} disabled={saving || filesLoading || !form?.name.trim() || !form?.workspace.trim()}>{saving ? "Salvando…" : "Salvar"}</Button></DialogActions></Dialog>
  </Box>;
}

function ConsoleApp() {
  const { themeName, setThemeName } = useBibliotecaTheme();
  const [view, setView] = useState<ConsoleView>("conversations");
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [sendShortcut, setSendShortcut] = useState<SendShortcut>(loadSendShortcut); const gatewayConnectedRef = useRef(false); const statusProbeRef = useRef<Promise<boolean> | undefined>(undefined);
  const tts = useTextToSpeech();
  // Ref sempre atualizado para a fala automática: o efeito do stream de eventos
  // NÃO lista `tts` nas dependências (reescreveria o WebSocket a cada toque no
  // toggle). Sem o ref, o handler do evento final capturava um `speak` antigo —
  // com o `enabled` de quando o efeito rodou pela última vez — e a leitura
  // automática era silenciosamente ignorada após ligar o alto-falante.
  const ttsSpeakRef = useRef(tts.speak);
  ttsSpeakRef.current = tts.speak;
  // ---- Vigia global (rail): sessão dedicada do agente `main`, loop em segundo
  // plano independente do chat aberto. A voz é SEMPRE ativa para o vigia (fala a
  // resposta mesmo com o TTS do console desligado) e os comentários também caem
  // nas notificações quando a sessão vigia não está aberta (lógica SSE existente).
  const [monitorMode, setMonitorMode] = useState<MonitorMode>(() => {
    const saved = localStorage.getItem(VIGIA_MODE_STORAGE_KEY);
    return saved === "screen" || saved === "webcam" ? saved : "off";
  });
  const [monitorError, setMonitorError] = useState<string | null>(null);
  useEffect(() => {
    if (!monitorError) return;
    const timer = setTimeout(() => setMonitorError(null), 6_000);
    return () => clearTimeout(timer);
  }, [monitorError]);
  useEffect(() => { localStorage.setItem(VIGIA_MODE_STORAGE_KEY, monitorMode); }, [monitorMode]);
  const ttsSpeakingRef = useRef(tts.speaking);
  // Config do monitor (tela "vigia"): agente executor + prompts. Salvar troca a
  // config de estado -> o efeito do loop (deps) reinicia com o novo agente.
  const [vigiaConfig, setVigiaConfigState] = useState<VigiaConfig>(() => loadVigiaConfig());
  const vigiaAgentId = vigiaConfig.agentId;
  const vigiaSessionKey = vigiaSessionKeyFor(vigiaConfig.agentId);
  const vigiaSessionKeyRef = useRef(vigiaSessionKey);
  vigiaSessionKeyRef.current = vigiaSessionKey;
  const saveVigia = useCallback((next: VigiaConfig) => { saveVigiaConfig(next); setVigiaConfigState(next); }, []);
  ttsSpeakingRef.current = tts.speaking;
  const ttsEnabledRef = useRef(tts.enabled);
  ttsEnabledRef.current = tts.enabled;
  // Memória rolante + assinatura de dedupe vivem FORA do contexto da sessão
  // (o ciclo faz sessions.reset); zeram ao religar o vigia.
  const vigiaMemoryRef = useRef<string[]>([]);
  const vigiaMemorySeenRef = useRef<Set<string>>(new Set());
  const vigiaLastSigRef = useRef<Uint8Array | null>(null);
  // Faces (2026-12-07): cooldown de cumprimento por nome e última entrevista —
  // evita falar "oi Fulano" a cada ciclo e re-entrevistar quem já foi ouvido.
  const vigiaGreetedRef = useRef(new Map<string, number>());
  const vigiaInterviewAtRef = useRef(0);
  // Lease cross-tab: clientId único por aba/instância do console. Só o dono do
  // lease roda o ciclo (várias abas abertas — inclusive em origens diferentes,
  // localhost vs túnel — resetavam o contexto umas das outras).
  // O loop acorda as esperas pelos eventos SSE da sessão vigia (vigiaWakeup):
  // abas ocultas têm timers throttled pelo Chrome (~1/min), mas eventos chegam
  // normally — assim o ciclo continua ágil em segundo plano de verdade.
  const vigiaWakeRef = useRef<{ resolve: (() => void) | null }>({ resolve: null });
  const vigiaWakeup = useCallback(() => { const r = vigiaWakeRef.current.resolve; vigiaWakeRef.current.resolve = null; if (r) r(); }, []);
  // Chip visual: mostra o texto que o vigia falou (prova visual de que a fala
  // aconteceu — distingue "não falou" de "falou e você não ouviu").
  const [vigiaSpeech, setVigiaSpeech] = useState<string | null>(null);
  // sinal visível de "está ouvindo" (entrevista facial com mic aberto) — 2026-12-07
  const [vigiaListening, setVigiaListening] = useState(false);
  const vigiaClientIdRef = useRef("");
  if (!vigiaClientIdRef.current) {
    vigiaClientIdRef.current = typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `vigia-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
  // Botão da rail: off → tela → webcam → off (modos mutuamente exclusivos).
  const cycleMonitorMode = useCallback(() => setMonitorMode((m) => (m === "off" ? "screen" : m === "screen" ? "webcam" : "off")), []);
  // Streaming TTS: a voz lê os blocos já completos ENQUANTO o texto escreve.
  const ttsAppendRef = useRef(tts.appendStream);
  ttsAppendRef.current = tts.appendStream;
  const ttsFlushRef = useRef(tts.flushStream);
  ttsFlushRef.current = tts.flushStream;
  const ttsResetRef = useRef(tts.resetStream);
  ttsResetRef.current = tts.resetStream;
  const ttsGetTextRef = useRef(tts.getStreamText);
  ttsGetTextRef.current = tts.getStreamText;
  // Valor do contexto de fala por mensagem (botão em cada bolha de resposta).
  const speechValue = useMemo(() => ({ activity: tts.activity, speakMessage: tts.speakMessage }), [tts.activity, tts.speakMessage]);
  const [micEnabled, setMicEnabled] = useState<boolean>(loadMicEnabled);
  useEffect(() => { try { localStorage.setItem(micEnabledStorageKey, String(micEnabled)); } catch { /* storage unavailable */ } }, [micEnabled]);
  const toggleMic = () => setMicEnabled((current) => !current);
  const [agents, setAgents] = useState<ApiAgent[]>([]); const [models, setModels] = useState<ApiModel[]>([]); const [sessions, setSessions] = useState<ApiSession[]>([]); const [messages, setMessages] = useState<ApiMessage[]>([]);
  const [status, setStatus] = useState<GatewayStatus>(); const [agentId, setAgentId] = useState(() => loadSavedUiState().agentId); const [sessionKey, setSessionKey] = useState(() => loadSavedUiState().sessionKey); const currentSessionKeyRef = useRef(""); const initialRestoreRef = useRef(true); const [sessionId, setSessionId] = useState<string>();
  const [loading, setLoading] = useState(true); const [sessionsLoading, setSessionsLoading] = useState(false); const [sessionsLoadingMore, setSessionsLoadingMore] = useState(false); const [sessionsHasMore, setSessionsHasMore] = useState(false); const [sessionsNextOffset, setSessionsNextOffset] = useState(0); const [sessionSearchInput, setSessionSearchInput] = useState(""); const [sessionSearch, setSessionSearch] = useState(""); const [historyLoading, setHistoryLoading] = useState(false); const [error, setError] = useState("");
  // Preparação de modelo local em andamento (SSE `model`): banner flutuante de progresso.
  const [modelPrep, setModelPrep] = useState<{ modelId: string; stage: "loading" | "freeing"; detail?: string } | null>(null);
  const [processing, setProcessing] = useState(false); const processingBySessionRef = useRef(new Map<string, boolean>()); const [processingAgentIds, setProcessingAgentIds] = useState<Set<string>>(() => new Set());
  const [detailsModalOpen, setDetailsModalOpen] = useState(false); const [detailsForSession, setDetailsForSession] = useState<ApiSession | undefined>();
  const [notifications, setNotifications] = useState<ApiNotification[]>([]); const [notificationsAnchor, setNotificationsAnchor] = useState<HTMLElement | null>(null);
  const [sessionSummaries, setSessionSummaries] = useState<Record<string, ApiSessionSummary>>({});
  const lastSessionByAgentRef = useRef(new Map<string, string>());
  // (19:16 bug da troca por voz) Seleção "grudada" do openAgentChat: o updater
  // do loadSessions dava prioridade ao lastSessionByAgent (última visita) e
  // amassava o chat mais recente escolhido pela voz.
  const preferredVoiceSessionRef = useRef<{ agentId: string; key: string } | null>(null);
  const sessionLoadsRef = useRef(new Map<string, Promise<void>>()); const sessionLoadVersionRef = useRef(new Map<string, number>());
  const notificationsRef = useRef<ApiNotification[]>([]); const agentsRef = useRef<ApiAgent[]>([]);
  // Notificações aguardando o agente PARAR de processar (hasActiveRun false) para serem exibidas.
  const pendingNotificationsRef = useRef(new Map<string, ApiNotification>());
  const notificationAudioRef = useRef<AudioContext | null>(null); const notificationsInitializedRef = useRef(false);
  // Timestamp da última conversa por agente (max de lastActivityAt/updatedAt das sessões) — ordena o combo de agentes por recência.
  const [agentLastActivity, setAgentLastActivity] = useState<Record<string, number>>({});
  const [chatsVisible, setChatsVisible] = useState<boolean>(loadChatsVisible);
  // Coluna fixa de conversas no modo desktop: estado separado do overlay mobile,
  // sempre inicia visível para nunca produzir uma coluna de largura 0 no grid.
  const [chatsColumnVisible, setChatsColumnVisible] = useState<boolean>(true);
  const optimisticMessagesRef = useRef(new Map<string, ApiMessage[]>());
  const draftsRef = useRef(new Map<string, string>());
  const [runId, setRunId] = useState<string>(); const [streamText, setStreamText] = useState("");
  // Guarda o último texto do stream (fallback) + o flag de terminal para a transição
  // suave: a bolha de streaming permanece visível até o histórico persistido chegar,
  // evitando o frame vazio ("piscadinha") ao terminar a escrita do agente.
  const terminalTextRef = useRef<string | undefined>(undefined);
  const selectedAgent = agents.find((agent) => agent.id === agentId); const selectedSession = sessions.find((session) => session.key === sessionKey); const selectedSessionAgentId = selectedSession ? sessionAgentId(selectedSession) : agentId; const connected = Boolean(status?.connected);
  // Checkbox VRAM: o estado vem da CONFIG ATUAL do Gateway para o modelo em uso
  // (via /api/vram; desmarcado = num_gpu 0 pinado), não de preferência local —
  // assim ele mostra a realidade mesmo depois de reload, troca de sessão ou outro
  // dispositivo ter mexido. Toggle é otimista; só grava no envio da mensagem.
  const vramModelRef = useMemo(() => ollamaRefForVram(selectedSession, selectedAgent), [selectedSession, selectedAgent]);
  const [vramByModel, setVramByModel] = useState<{ ref: string; vram: boolean } | undefined>(undefined);
  useEffect(() => {
    if (!vramModelRef) { setVramByModel(undefined); return; }
    let stale = false;
    void api.vramStatus(vramModelRef)
      .then((value) => { if (!stale) setVramByModel({ ref: vramModelRef, vram: value ?? true }); })
      .catch(() => { if (!stale) setVramByModel({ ref: vramModelRef, vram: true }); });
    return () => { stale = true; };
  }, [vramModelRef]);
  const vramEnabled = vramModelRef && vramByModel?.ref === vramModelRef ? vramByModel.vram : true;
  const toggleVram = () => setVramByModel((current) => current && current.ref === vramModelRef ? { ref: current.ref, vram: !current.vram } : current);
  agentsRef.current = agents; notificationsRef.current = notifications;
  // Combo de agentes: mais recentemente conversados primeiro; empates preservam a ordem original.
  const agentsByRecent = useMemo(() => {
    const sorted = [...agents];
    sorted.sort((a, b) => (agentLastActivity[b.id] ?? 0) - (agentLastActivity[a.id] ?? 0));
    return sorted;
  }, [agents, agentLastActivity]);
  const isNarrow = viewportWidth <= 900;
  const gridColumns = useMemo(() => {
    if (view === "agents") return `${viewportWidth <= 720 ? 58 : 68}px minmax(0, 1fr)`;
    if (view === "providers") return `${viewportWidth <= 720 ? 58 : 68}px minmax(0, 1fr)`;
    if (view === "vigia") return `${viewportWidth <= 720 ? 58 : 68}px minmax(0, 1fr)`;
    if (view === "groups") return `${viewportWidth <= 720 ? 58 : 68}px minmax(240px, 300px) minmax(0, 1fr)`;
    if (isNarrow) return `${viewportWidth <= 720 ? 58 : 68}px minmax(0, 1fr)`;
    return `${viewportWidth <= 720 ? 58 : 68}px ${chatsColumnVisible ? "minmax(240px, 300px)" : "minmax(0, 0px)"} minmax(0, 1fr)`;
  }, [view, viewportWidth, chatsColumnVisible, isNarrow]);

  const refreshProcessingAgents = useCallback(() => { const active = new Set<string>(); for (const [key, running] of processingBySessionRef.current) { const id = agentIdFromSessionKey(key); if (running && id) active.add(id); } setProcessingAgentIds(active); }, []);
  const loadAgentActivity = useCallback(async (nextAgents: ApiAgent[]) => { try { const result = await api.sessionSummaries(nextAgents.map((agent) => agent.id)); const summaries: Record<string, ApiSessionSummary> = {}; const activity: Record<string, number> = {}; for (const summary of result.summaries) { summaries[summary.agentId] = summary; if (summary.latestActivityAt) activity[summary.agentId] = summary.latestActivityAt; } setSessionSummaries((current) => ({ ...current, ...summaries })); setAgentLastActivity((current) => ({ ...current, ...activity })); } catch { /* o cache local e o SSE continuam funcionando */ } }, []);
  const playNotificationSound = useCallback(() => {
    try {
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      if (!notificationAudioRef.current) notificationAudioRef.current = new Ctx();
      const ctx = notificationAudioRef.current;
      if (ctx.state === "suspended") void ctx.resume();
      const now = ctx.currentTime;
      const tone = (frequency: number, startOffset: number, duration: number, volume: number) => {
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.type = "sine";
        oscillator.frequency.value = frequency;
        const start = now + startOffset;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.linearRampToValueAtTime(volume, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
        oscillator.connect(gain);
        gain.connect(ctx.destination);
        oscillator.start(start);
        oscillator.stop(start + duration + 0.05);
      };
      // "ding-dong" curto e agradável: A5 seguido de E6
      tone(880, 0, 0.35, 0.16);
      tone(1318.5, 0.14, 0.5, 0.13);
    } catch { /* áudio indisponível */ }
  }, []);
  // Adiciona/atualiza uma notificação; toca o som apenas quando é uma notificação NOVA (chave não existia).
  const pushNotification = useCallback((item: ApiNotification) => {
    const exists = notificationsRef.current.some((notification) => notification.session.key === item.session.key);
    setNotifications((current) => {
      const index = current.findIndex((notification) => notification.session.key === item.session.key);
      if (index < 0) return [item, ...current];
      const next = [...current];
      next[index] = item;
      return next;
    });
    if (!exists) playNotificationSound();
  }, [playNotificationSound]);
  // Confirma via API (fonte de verdade) que o agente PAROU de processar e então promove a pendência.
  // O SSE de sessions.changed não entrega hasActiveRun=false de forma confiável no terminal
  // (o último broadcast pós-persistência ainda pode chegar com hasActiveRun=true), então
  // consultamos a API em pequenos intervalos até o run terminar de fato.
  const promotePendingWhenStopped = useCallback(async (key: string, owner: string) => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const pending = pendingNotificationsRef.current.get(key);
      if (!pending) return; // já promovida, lida ou descartada
      if (currentSessionKeyRef.current === key) return; // usuário abriu a sessão: não notifica
      try {
        const page = await api.sessions(owner, 0, 200);
        const fresh = page.sessions.find((session) => session.key === key);
        if (fresh && !fresh.hasActiveRun) {
          pendingNotificationsRef.current.delete(key);
          if (fresh.unread && !fresh.archived) {
            pushNotification(pending);
          }
          return;
        }
      } catch { /* tenta novamente no próximo intervalo */ }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  }, [pushNotification]);
  // Aquece o AudioContext no primeiro gesto do usuário (autoplay policy) para o som tocar de fato.
  useEffect(() => {
    const warm = () => {
      try {
        const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctx) return;
        if (!notificationAudioRef.current) notificationAudioRef.current = new Ctx();
        if (notificationAudioRef.current.state === "suspended") void notificationAudioRef.current.resume();
      } catch { /* áudio indisponível */ }
    };
    window.addEventListener("pointerdown", warm, { once: true });
    window.addEventListener("keydown", warm, { once: true });
    return () => { window.removeEventListener("pointerdown", warm); window.removeEventListener("keydown", warm); };
  }, []);
  const loadNotifications = useCallback(async () => {
    try {
      const items = await api.notifications();
      // (d) ignora sessões ainda com run ativo; (c) ignora sessões sem preview de texto real.
      const visible = items.filter((item) => !item.session.hasActiveRun && Boolean((item.session.lastMessagePreview ?? "").trim()));
      const firstLoad = !notificationsInitializedRef.current;
      notificationsInitializedRef.current = true;
      setNotifications((current) => {
        if (current.length === visible.length && current.every((item, index) => item.session.key === visible[index]?.session.key && item.session.unread === visible[index]?.session.unread)) return current;
        return visible;
      });
      for (const item of visible) pendingNotificationsRef.current.delete(item.session.key);
      if (!firstLoad) {
        const known = new Set(notificationsRef.current.map((item) => item.session.key));
        for (const item of visible) if (!known.has(item.session.key)) { playNotificationSound(); break; }
      }
    } catch { /* o refresh periódico reconcilia quando o Gateway voltar */ }
  }, [playNotificationSound]);
  const markNotificationsRead = useCallback(async (sessionsToMark: Array<{ key: string; agentId: string }>) => { if (!sessionsToMark.length) return; const keys = new Set(sessionsToMark.map((session) => session.key)); for (const key of keys) pendingNotificationsRef.current.delete(key); setNotifications((current) => current.filter((item) => !keys.has(item.session.key))); await Promise.allSettled(sessionsToMark.map((session) => api.patchSession({ key: session.key, agentId: session.agentId, unread: false }))); }, []);
  const openNotification = useCallback((session: ApiSession) => { const targetAgentId = sessionAgentId(session) ?? session.agentId; setAgentId(targetAgentId); setSessionKey(session.key); setView("conversations"); setNotificationsAnchor(null); void markNotificationsRead([session]); }, [markNotificationsRead]);
  const loadRoot = useCallback(async () => { setLoading(true); setError(""); try { const nextStatus = await api.status(); gatewayConnectedRef.current = nextStatus.connected; setStatus(nextStatus); if (!nextStatus.connected) return; const [nextAgents, nextModels] = await Promise.all([api.agents(), api.models()]); setAgents(nextAgents); setModels(nextModels); setAgentId((current) => current && nextAgents.some((a) => a.id === current) ? current : nextAgents[0]?.id ?? ""); void loadAgentActivity(nextAgents); void loadNotifications(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setLoading(false); } }, [loadAgentActivity, loadNotifications]);
  const setSessionProcessing = useCallback((key: string, active: boolean) => { processingBySessionRef.current.set(key, active); refreshProcessingAgents(); setSessions((current) => current.map((session) => session.key === key && session.hasActiveRun !== active ? { ...session, hasActiveRun: active } : session)); }, [refreshProcessingAgents]);
  const loadSessions = useCallback(async (nextAgentId: string, offset = 0, append = false) => {
    if (!nextAgentId) return;
    const queryKey = `${nextAgentId}:${sessionSearch}`;
    // (19:16 bug) O dedup vinha DEPOIS do bump de versão: chamador #2 (efeito do
    // agentId) invalidava a tarefa em andamento do chamador #1 (openAgentChat/
    // navigateAgent) e as duas abortavam — barra de cima trocava, chat de baixo
    // ficava no agente antigo. Quem chega numa tarefa rodando só a reutiliza.
    if (!append) {
      const running = sessionLoadsRef.current.get(queryKey);
      if (running) return running;
    }
    const version = append ? (sessionLoadVersionRef.current.get(nextAgentId) ?? 0) : (sessionLoadVersionRef.current.get(nextAgentId) ?? 0) + 1;
    if (!append) sessionLoadVersionRef.current.set(nextAgentId, version);
    const isCurrent = () => sessionLoadVersionRef.current.get(nextAgentId) === version;
    const task = (async () => {
      append ? setSessionsLoadingMore(true) : setSessionsLoading(true);
      setError("");
      if (!append && sessionSearch) {
        setSessions([]);
        setSessionsHasMore(false);
        setSessionsNextOffset(0);
        setSessionKey("");
      }
      if (!append && !sessionSearch) {
        try {
          const cached = await readCachedSessions(nextAgentId);
          if (isCurrent() && cached.length) {
            setSessions(cached); setSessionsNextOffset(cached.length);
            setSessionKey((current) => {
              const pref = preferredVoiceSessionRef.current;
              if (pref && pref.agentId === nextAgentId && cached.some((s) => s.key === pref.key)) { preferredVoiceSessionRef.current = null; return pref.key; }
              return lastSessionByAgentRef.current.get(nextAgentId) ?? (cached.some((s) => s.key === current) ? current : cached[0]?.key ?? "");
            });
          }
        } catch { /* IndexedDB é opcional */ }
      }
      try {
        const page = await api.sessions(nextAgentId, offset, 50, sessionSearch);
        if (!isCurrent()) return;
        const rows = page.sessions.filter((session) => sessionAgentId(session) === nextAgentId);
        await saveSessions(rows);
        for (const row of rows) processingBySessionRef.current.set(row.key, row.hasActiveRun);
        refreshProcessingAgents();
        setSessions((current) => append ? [...current, ...rows.filter((row) => !current.some((existing) => existing.key === row.key))] : rows);
        setSessionsHasMore(page.hasMore ?? offset + page.sessions.length < (page.totalCount ?? offset + page.sessions.length));
        setSessionsNextOffset(page.nextOffset ?? offset + page.sessions.length);
        if (!append) setSessionKey((current) => {
          const pref = preferredVoiceSessionRef.current;
          if (pref && pref.agentId === nextAgentId && !sessionSearch) { if (rows.some((s) => s.key === pref.key)) { preferredVoiceSessionRef.current = null; return pref.key; } preferredVoiceSessionRef.current = null; }
          return sessionSearch ? rows[0]?.key ?? "" : lastSessionByAgentRef.current.get(nextAgentId) ?? (rows.some((s) => s.key === current) ? current : rows[0]?.key ?? "");
        });
      } catch (e) {
        if (isCurrent() && !append) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (isCurrent()) append ? setSessionsLoadingMore(false) : setSessionsLoading(false);
      }
    })();
    if (!append) sessionLoadsRef.current.set(queryKey, task);
    try { await task; } finally { if (!append) sessionLoadsRef.current.delete(queryKey); }
  }, [refreshProcessingAgents, sessionSearch]);
  const refreshSessionMetadata = useCallback(async (key: string, id: string) => { try { const page = await api.sessions(id, 0, 200); const fresh = page.sessions.find((session) => session.key === key); if (!fresh) return; processingBySessionRef.current.set(key, fresh.hasActiveRun); refreshProcessingAgents(); setSessions((current) => current.map((session) => session.key === key ? { ...session, ...fresh } : session)); } catch { /* A próxima atualização SSE ou sondagem reconciliará os metadados. */ } }, [refreshProcessingAgents]);
  const loadHistory = useCallback(async (key: string, id: string, options?: { silent?: boolean }) => { if (!key || !id) return; setHistoryLoading(true); try { const history = await api.history(key, id); const pending = optimisticMessagesRef.current.get(key) ?? []; const unresolved = pending.filter((optimistic) => !history.messages.some((stored) => stored.role === "user" && stored.content === optimistic.content)); if (unresolved.length) optimisticMessagesRef.current.set(key, unresolved); else optimisticMessagesRef.current.delete(key); setMessages(mergePendingMessages(history.messages, unresolved)); setSessionId(history.sessionId); setStreamText(""); terminalTextRef.current = undefined; /* a resposta persistida assume a key fixa "live-stream" no render, reutilizando a mesma bolha do streaming sem remontar */ } catch (e) { const detail = e instanceof Error ? e.message : String(e); console.warn("Falha ao sincronizar o histórico do chat:", detail); if (!options?.silent) setError(detail); } finally { setHistoryLoading(false); } }, []);
  useEffect(() => { void loadRoot(); }, [loadRoot]);
  useEffect(() => { const resize = () => setViewportWidth(window.innerWidth); window.addEventListener("resize", resize); return () => window.removeEventListener("resize", resize); }, []);
  useEffect(() => { const timer = window.setTimeout(() => setSessionSearch(sessionSearchInput.trim()), 300); return () => window.clearTimeout(timer); }, [sessionSearchInput]);
  useEffect(() => { localStorage.setItem(shortcutStorageKey, sendShortcut); }, [sendShortcut]);
  useEffect(() => { localStorage.setItem(chatsVisibleStorageKey, String(chatsVisible)); }, [chatsVisible]);
  useEffect(() => { try { localStorage.setItem(uiStateStorageKey, JSON.stringify({ agentId, sessionKey })); } catch { /* armazenamento indisponível */ } }, [agentId, sessionKey]);
  useEffect(() => { currentSessionKeyRef.current = sessionKey; }, [sessionKey]);
  useEffect(() => {
    const firstLoad = initialRestoreRef.current;
    if (!firstLoad) { setSessionsHasMore(false); setSessionsNextOffset(0); setMessages([]); }
    if (agentId) void loadSessions(agentId);
  }, [agentId, loadSessions]);
  useEffect(() => { initialRestoreRef.current = false; }, []);
  useEffect(() => { if (sessionKey && selectedSessionAgentId) lastSessionByAgentRef.current.set(selectedSessionAgentId, sessionKey); setMessages(optimisticMessagesRef.current.get(sessionKey) ?? []); setSessionId(undefined); setStreamText(""); setRunId(undefined); ttsResetRef.current(); stopRunMonitor(); const active = processingBySessionRef.current.get(sessionKey) ?? Boolean(selectedSession?.hasActiveRun); setProcessing(active); if (sessionKey && selectedSessionAgentId) void loadHistory(sessionKey, selectedSessionAgentId); }, [sessionKey, selectedSessionAgentId, loadHistory]);
  // Ao abrir uma sessão, marcar como lida (o Gateway seta lastReadAt; novas respostas voltam a notificar)
  useEffect(() => { const item = notificationsRef.current.find((n) => n.session.key === sessionKey); if (item) void markNotificationsRead([item.session]); }, [sessionKey, markNotificationsRead]);
  // Reconciliação periódica das notificações (fonte da verdade é o Gateway)
  useEffect(() => { const refresh = () => { if (document.visibilityState === "visible") void loadNotifications(); }; const timer = window.setInterval(refresh, 60_000); document.addEventListener("visibilitychange", refresh); window.addEventListener("focus", refresh); return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); window.removeEventListener("focus", refresh); }; }, [loadNotifications]);
  const recoverGatewayStatus = useCallback(() => { if (statusProbeRef.current) return statusProbeRef.current; const probe = (async () => { try { const nextStatus = await api.status(); const reconnected = !gatewayConnectedRef.current && nextStatus.connected; gatewayConnectedRef.current = nextStatus.connected; setStatus(nextStatus); if (reconnected) await loadRoot(); return nextStatus.connected; } catch { gatewayConnectedRef.current = false; return false; } finally { statusProbeRef.current = undefined; } })(); statusProbeRef.current = probe; return probe; }, [loadRoot]);
  useEffect(() => { let cancelled = false; let timer: ReturnType<typeof setTimeout> | undefined; const probe = async () => { const online = await recoverGatewayStatus(); if (!cancelled) timer = setTimeout(() => void probe(), online ? 30_000 : 4_000); }; timer = setTimeout(() => void probe(), 4_000); const wake = () => { if (document.visibilityState === "visible") void recoverGatewayStatus(); }; window.addEventListener("online", wake); document.addEventListener("visibilitychange", wake); return () => { cancelled = true; if (timer) clearTimeout(timer); window.removeEventListener("online", wake); document.removeEventListener("visibilitychange", wake); }; }, [recoverGatewayStatus]);
  useEffect(() => api.events({ onOpen: () => { void recoverGatewayStatus(); }, onError: () => { void recoverGatewayStatus(); }, onModel: (event) => { setModelPrep(event.stage === "ready" || event.stage === "failed" ? null : { modelId: event.modelId, stage: event.stage, ...(event.detail ? { detail: event.detail } : {}) }); }, onStatus: (nextStatus) => { const reconnected = !gatewayConnectedRef.current && nextStatus.connected; gatewayConnectedRef.current = nextStatus.connected; setStatus(nextStatus); if (reconnected) void loadRoot(); }, onSessions: (event) => { const key = event.sessionKey ?? event.session?.key; if (!key) return; if (key === vigiaSessionKeyRef.current) vigiaWakeup(); if (event.reason === "delete") { pendingNotificationsRef.current.delete(key); setSessions((current) => current.filter((session) => session.key !== key)); processingBySessionRef.current.delete(key); refreshProcessingAgents(); if (currentSessionKeyRef.current === key) { setSessionKey(""); void loadSessions(agentId); } return; } if (!event.session) return; const session = event.session; if (session.hasActiveRun) { /* agente (ainda) processando: esconde a notificação visível, mas NÃO descarta a pendência — o broadcast pós-persistência do Gateway pode chegar com hasActiveRun=true mesmo após o final; a promoção é confirmada via API (promotePendingWhenStopped) */ setNotifications((current) => current.filter((item) => item.session.key !== key)); } else if (session.unread && !session.archived && currentSessionKeyRef.current !== key) { /* (a)(c)(d) parou, não lida, sessão não aberta: promove a pendência (texto final real) ou cria com preview do servidor */ const pending = pendingNotificationsRef.current.get(key); pendingNotificationsRef.current.delete(key); if (pending) { pushNotification(pending); } else { const preview = (session.lastMessagePreview ?? "").trim(); if (preview) { const agent = agentsRef.current.find((a) => a.id === session.agentId); pushNotification({ session: { ...session, unread: true }, agent: agent ?? { id: session.agentId, name: session.agentId, isDefault: false, status: "unknown" as const } }); } } } else { pendingNotificationsRef.current.delete(key); setNotifications((current) => current.filter((item) => item.session.key !== key)); } processingBySessionRef.current.set(key, session.hasActiveRun); refreshProcessingAgents(); const sessionActivity = Math.max(typeof event.session.lastActivityAt === "number" ? event.session.lastActivityAt : 0, typeof event.session.updatedAt === "number" ? event.session.updatedAt : 0); if (sessionActivity > 0) { const activityAgentId = event.session.agentId; setAgentLastActivity((current) => (current[activityAgentId] ?? 0) < sessionActivity ? { ...current, [activityAgentId]: sessionActivity } : current); } if (event.session.agentId !== agentId) return; setSessions((current) => { const index = current.findIndex((session) => session.key === key); if (index < 0) return [event.session!, ...current]; const next = [...current]; next[index] = { ...current[index], ...event.session! }; return next; }); if (currentSessionKeyRef.current === key) setProcessing(event.session.hasActiveRun); }, onActivity: (event) => { if (event.sessionKey !== sessionKey) return; setProcessing(true); const { createdAt, ...rest } = event.message; const live: ApiMessage = { ...rest, ...(createdAt !== undefined ? { timestamp: createdAt } : {}) }; /* fillers: desativados durante a atividade (Alexandre 2026-12-09: "chega de voz tagarelando" — só o filler inicial toca, no armFiller do envio). */ /* Atividade ao vivo (ferramentas/pensamento vindos dos eventos `agent` do Gateway via BFF): upsert por id `live-*` na lista; no terminal o loadHistory substitui tudo pela versão persistida, sem duplicar. */ setMessages((current) => { const index = current.findIndex((item) => item.id === live.id); if (index < 0) return [...current, live]; const previous = current[index]; if (previous && previous.content === live.content && previous.status === live.status && previous.thinking === live.thinking) return current; const next = [...current]; next[index] = live; return next; }); }, onChat: (event) => { if (event.sessionKey === vigiaSessionKeyRef.current) vigiaWakeup(); const isTerminal = event.state === "final" || event.state === "aborted" || event.state === "error"; setSessionProcessing(event.sessionKey, !isTerminal); const chatOwner = agentIdFromSessionKey(event.sessionKey, event.agentId ?? agentId) ?? agentId; if (chatOwner) setAgentLastActivity((current) => (current[chatOwner] ?? 0) < Date.now() ? { ...current, [chatOwner]: Date.now() } : current); if (event.sessionKey !== sessionKey) { if (event.state === "final") { /* (c) só mensagem de texto real do assistant (exclui tool/thinking/system/comando) */ const message = event.message; const content = message && message.role === "assistant" ? (message.content ?? "").trim() : ""; if (content && !isSilentReply(content)) { const owner = agentIdFromSessionKey(event.sessionKey, event.agentId ?? agentId) ?? agentId; const agent = agentsRef.current.find((a) => a.id === owner); const session: ApiSession = { key: event.sessionKey, agentId: owner, title: event.sessionKey, state: "idle", archived: false, pinned: false, unread: true, hasActiveRun: false, lastActivityAt: Date.now(), updatedAt: Date.now(), lastMessagePreview: content }; /* (d) só exibe quando o Gateway confirmar hasActiveRun=false (verificação via API em promotePendingWhenStopped) */ pendingNotificationsRef.current.set(event.sessionKey, { session, agent: agent ?? { id: owner, name: owner, isDefault: false, status: "unknown" as const } }); void promotePendingWhenStopped(event.sessionKey, owner); } } return; } if (event.state === "delta") { setProcessing(true); const nextText = event.replace ? event.deltaText ?? "" : (terminalTextRef.current ?? "") + (event.deltaText ?? ""); terminalTextRef.current = nextText; setStreamText(nextText); if (event.replace) { /* reconexão/redo: reinicia o buffer de fala com o texto completo */ ttsResetRef.current(); } if (event.deltaText && event.sessionKey === vigiaSessionKeyRef.current) { /* vigia fala sozinho pelo loop (force) — evita dupla leitura na tela aberta */ } else if (event.deltaText) ttsAppendRef.current(event.deltaText); }
    if (isTerminal) { stopRunMonitor(); const owner = agentIdFromSessionKey(sessionKey, event.agentId ?? agentId) ?? agentId; setProcessing(false); setRunId(undefined); if (event.state === "final" && terminalTextRef.current) { if (isSilentReply(terminalTextRef.current)) ttsResetRef.current(); else void ttsFlushRef.current(); } void markNotificationsRead([{ key: sessionKey, agentId: owner }]); void Promise.all([loadHistory(sessionKey, owner, { silent: true }), refreshSessionMetadata(sessionKey, owner)]).catch(() => { setStreamText(""); terminalTextRef.current = undefined; }); window.setTimeout(() => void refreshSessionMetadata(sessionKey, owner), 800); if ("errorMessage" in event && event.errorMessage) console.warn("O Gateway encerrou o processamento com aviso:", event.errorMessage); if (event.state === "error" && (event.errorKind === "context_length" || event.errorKind === "rate_limit")) { const errorText = event.errorKind === "context_length" ? "⚠️ A conversa atingiu o limite de tokens do modelo. Crie um novo chat ou troque o modelo para continuar." : "⚠️ Limite de requisições do modelo atingido. Aguarde alguns instantes e tente novamente."; setMessages((current) => [...current, { id: `error-${Date.now()}`, role: "system", content: errorText, timestamp: Date.now() }]); } }
  } }), [sessionKey, agentId, loadHistory, loadRoot, loadSessions, recoverGatewayStatus, refreshProcessingAgents, refreshSessionMetadata, setSessionProcessing, markNotificationsRead, pushNotification, promotePendingWhenStopped, vigiaWakeup]);
  useEffect(() => { if (!processing || !sessionKey || !selectedSessionAgentId) return; let cancelled = false; let inactiveChecks = 0; let timer: ReturnType<typeof setTimeout> | undefined; const reconcile = async () => { try { const page = await api.sessions(selectedSessionAgentId, 0, 200); const current = page.sessions.find((session) => session.key === sessionKey); if (current?.hasActiveRun) inactiveChecks = 0; else if (current && ++inactiveChecks >= 2) { cancelled = true; setSessionProcessing(sessionKey, false); if (currentSessionKeyRef.current === sessionKey) { setProcessing(false); setRunId(undefined); await Promise.all([loadHistory(sessionKey, selectedSessionAgentId), refreshSessionMetadata(sessionKey, selectedSessionAgentId)]); } } } catch { /* SSE remains authoritative while reconciliation is unavailable. */ } finally { if (!cancelled) timer = setTimeout(() => void reconcile(), 5_000); } }; timer = setTimeout(() => void reconcile(), 4_000); return () => { cancelled = true; if (timer) clearTimeout(timer); }; }, [processing, sessionKey, selectedSessionAgentId, loadHistory, refreshSessionMetadata, setSessionProcessing]);
  const loadMoreSessions = useCallback(() => { if (agentId && sessionsHasMore && !sessionsLoading && !sessionsLoadingMore) void loadSessions(agentId, sessionsNextOffset, true); }, [agentId, sessionsHasMore, sessionsLoading, sessionsLoadingMore, sessionsNextOffset, loadSessions]);
  // ---- Ajuda de voz no despacho (Alexandre, 2026-12-09, 22:53) ----
  // (1) enviou → o 4B local confirma NA HORA o que vai fazer (substitui o
  //     filler de 3,5s; via "confirmar por voz" o "enviando a mensagem" já é
  //     a confirmação, então não empilho ack);
  // (2) run com mais de 5 min → a cada 5 min comenta em poucas palavras o que a
  //     saída parcial já mostrou e que segue monitorando;
  // As duas falam pelo hook (respeitam a voz configurada, a trava cross-tab e o
  // botão de parar); monitor nunca fala em sessão que terminou/trocou.
  const runMonitorTimerRef = useRef<number | null>(null);
  const runMonitorLastRef = useRef("");
  const stopRunMonitor = useCallback(() => {
    if (runMonitorTimerRef.current !== null) { window.clearInterval(runMonitorTimerRef.current); runMonitorTimerRef.current = null; }
    runMonitorLastRef.current = "";
  }, []);
  const startRunMonitor = useCallback((key: string) => {
    stopRunMonitor();
    runMonitorTimerRef.current = window.setInterval(() => {
      if (!processingBySessionRef.current.get(key) || currentSessionKeyRef.current !== key) { stopRunMonitor(); return; }
      const ultima = runMonitorLastRef.current;
      void api.voiceQuick("progress", { parcial: ttsGetTextRef.current().slice(0, 12000), ...(ultima ? { ultima } : {}) }).then((phrase) => {
        if (!phrase || phrase === runMonitorLastRef.current) return;
        if (!processingBySessionRef.current.get(key) || currentSessionKeyRef.current !== key) return;
        runMonitorLastRef.current = phrase;
        void ttsSpeakRef.current(phrase);
      });
    }, 300_000);
  }, [stopRunMonitor]);
  useEffect(() => stopRunMonitor, [stopRunMonitor]);
  const voiceAck = async (message: string, key: string): Promise<void> => {
    const phrase = await api.voiceQuick("ack", { texto: message.slice(0, 1200) });
    if (!phrase || currentSessionKeyRef.current !== key) return;
    void ttsSpeakRef.current(phrase);
  };

  const send = async (message: string, pendingAttachments?: AttachmentItem[], opts?: { viaVoiceConfirm?: boolean }) => { if (!selectedAgent || !selectedSession) return; ttsResetRef.current(); const targetSessionKey = selectedSession.key; if (!opts?.viaVoiceConfirm) void voiceAck(message, targetSessionKey); startRunMonitor(targetSessionKey); const targetAgentId = sessionAgentId(selectedSession); const effectiveModelRef = modelRefForVram(selectedSession, selectedAgent); const trimmedMessage = message.trim(); if (/^\/model(?:\s|$)/i.test(trimmedMessage)) { const ref = trimmedMessage.replace(/^\/model\s*/i, "").trim(); const targetModel = models.find((model) => `${model.provider}/${model.id}` === ref || model.alias === ref || model.name === ref); const blockedReason = modelSwitchBlockReason(targetModel, selectedSession); if (blockedReason) { setError(blockedReason); return; } } const wasAutoNamed = /^Chat \d+$/i.test(selectedSession.label ?? selectedSession.title ?? ""); const optimistic = { id: clientId(), role: "user" as const, author: "Alexandre", timestamp: Date.now(), content: message }; optimisticMessagesRef.current.set(targetSessionKey, [...(optimisticMessagesRef.current.get(targetSessionKey) ?? []), optimistic]); terminalTextRef.current = undefined; flushSync(() => { setError(""); setSessionProcessing(targetSessionKey, true); setProcessing(true); setMessages((current) => [...current, optimistic]); }); try { const result = await api.send({ sessionKey: targetSessionKey, agentId: targetAgentId, sessionId, message, ...(pendingAttachments && pendingAttachments.length > 0 ? { attachments: pendingAttachments.map((item) => ({ name: item.name, mimeType: item.mimeType, content: item.base64 })) } : {}), ...(effectiveModelRef ? { modelRef: effectiveModelRef, ...(vramModelRef ? { vram: vramEnabled } : {}) } : {}) }); if (currentSessionKeyRef.current === targetSessionKey && processingBySessionRef.current.get(targetSessionKey)) setRunId(result.runId); if (/^\/model(?:\s|$)/i.test(message.trim())) { window.setTimeout(() => void refreshSessionMetadata(targetSessionKey, targetAgentId), 300); window.setTimeout(() => void refreshSessionMetadata(targetSessionKey, targetAgentId), 1_200); } else if (wasAutoNamed && !/^\/(?:model|new|fork|abort)/i.test(message.trim())) { const suggested = suggestSessionName(message); if (suggested && suggested !== (selectedSession.label ?? selectedSession.title)) { try { await api.patchSession({ key: targetSessionKey, agentId: targetAgentId, label: suggested }); setSessions((current) => current.map((item) => item.key === targetSessionKey ? { ...item, label: suggested, title: suggested } : item)); } catch { /* renomeio não crítico */ } } } } catch (e) { optimisticMessagesRef.current.set(targetSessionKey, (optimisticMessagesRef.current.get(targetSessionKey) ?? []).filter((item) => item.id !== optimistic.id)); setSessionProcessing(targetSessionKey, false); if (currentSessionKeyRef.current === targetSessionKey) { setProcessing(false); setRunId(undefined); setError(e instanceof Error ? e.message : String(e)); await loadHistory(targetSessionKey, targetAgentId); } } };
  const abort = async () => { if (!selectedSession) return; await api.abort({ sessionKey: selectedSession.key, agentId: sessionAgentId(selectedSession), runId }); };
  const nextChatNumber = (targetAgentId: string) => { const existing = sessions.filter((session) => sessionAgentId(session) === targetAgentId && /^Chat \d+$/i.test(session.label ?? session.title ?? "")); const used = new Set(existing.map((session) => Number((session.label ?? session.title ?? "").match(/\d+/)?.[0] ?? 0))); let n = 1; while (used.has(n)) n += 1; return n; };
  const create = async (targetAgentId?: string) => { const target = agents.find((agent) => agent.id === (targetAgentId ?? agentId)); if (!target) return; const label = `Chat ${String(nextChatNumber(target.id)).padStart(2, "0")}`; try { const result = await api.createSession({ agentId: target.id, label }); await loadSessions(target.id); setSessionKey(result.key); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } };
  // Navegação por voz entre agentes (ordem de recência): abre a conversa mais
  // recente do próximo/anterior agente.
  const voiceNavigateAgent = useCallback((direction: "next" | "previous") => {
    const list = agentsByRecent;
    if (list.length === 0) return;
    const currentIndex = list.findIndex((agent) => agent.id === agentId);
    const base = currentIndex < 0 ? 0 : currentIndex;
    const nextIndex = (base + (direction === "next" ? 1 : -1) + list.length) % list.length;
    const target = list[nextIndex];
    if (!target || target.id === agentId) return;
    setAgentId(target.id);
    setView("conversations");
    void loadSessions(target.id);
  }, [agentsByRecent, agentId, loadSessions]);
  // "abrir <nome>" — pula direto para a conversa mais recente do agente.
  const openAgentChat = useCallback(async (name: string) => {
    const normalized = normalizeText(name);
    if (!normalized) return;
    const target = agents.find((agent) => {
      const candidate = normalizeText(agent.name ?? agent.id);
      return candidate.includes(normalized) || normalized.includes(candidate)
        || normalized.split(/\s+/).some((word) => word.length > 2 && candidate.includes(word));
    });
    if (!target) { void tts.speakDetached(`Nao encontrei o agente ${name}`); return; }
    // Regra do Alexandre (2026-12-10): cair na ÚLTIMA sessão de CHAT do agente —
    // nunca em sessão de trabalho do motor (dev-/analysis-/[TAREFA]), grupos,
    // subtarefas ou helpdesk.
    let best: ApiSession | undefined;
    try {
      const page = await api.sessions(target.id, 0, 50, "");
      const isChatName = (session: ApiSession) => { const n = (session.label ?? session.title ?? session.key).trim().toLowerCase(); return !n.startsWith("dev-") && !n.startsWith("analysis-") && !n.startsWith("[tarefa]") && !n.startsWith("helpdesk"); };
      best = page.sessions
        .filter((session) => sessionAgentId(session) === target.id && !session.archived && !isGroupSession(session) && !isSubSession(session) && isChatName(session))
        .sort((a, b) => Math.max(b.lastActivityAt ?? 0, b.updatedAt ?? 0) - Math.max(a.lastActivityAt ?? 0, a.updatedAt ?? 0))[0];
    } catch { /* sem lista: só troca de agente */ }
    const same = target.id === agentId;
    setAgentId(target.id);
    setView("conversations");
    // sticky (19:16): a seleção da voz vence a política de "última visita" do
    // loadSessions; consumida no primeiro updater que a encontrar na lista.
    preferredVoiceSessionRef.current = best ? { agentId: target.id, key: best.key } : null;
    void loadSessions(target.id);
    if (best) setSessionKey(best.key);
    void tts.speakDetached(best ? `Abrindo ${target.name ?? target.id}` : same ? `${target.name ?? target.id} ainda nao tem conversa de chat` : `Abrindo ${target.name ?? target.id}, chat novo`);
  }, [agents, agentId, loadSessions, tts]);
  const renameSession = async (session: ApiSession) => { const label = window.prompt("Novo nome da sessão:", session.label ?? session.title)?.trim(); if (!label || label === (session.label ?? session.title)) return; try { await api.patchSession({ key: session.key, agentId: sessionAgentId(session), label }); setSessions((current) => current.map((item) => item.key === session.key ? { ...item, label, title: label } : item)); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } };
  // Loop do vigia global: captura → envia na sessão dedicada → espera a resposta
  // chegar no HISTÓRICO da sessão (robusto a eventos SSE perdidos e runs longos)
  // → fala (voz sempre ativa) → reset do contexto → repete. Falha de captura/rede
  // desliga o modo (monitorError); toda espera tem timeout — se o busy grudar, o
  // loop força um reset e segue em vez de travar para sempre.
  useEffect(() => {
    if (monitorMode === "off") return;
    let cancelled = false;
    // sleep "acordável": um evento SSE da sessão vigia (vigiaWakeup) resolve a
    // espera antes do timeout — essencial com timers throttled em aba oculta.
    const sleep = (ms: number) => new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> = undefined as unknown as ReturnType<typeof setTimeout>;
      const finish = () => { if (vigiaWakeRef.current.resolve === finish) vigiaWakeRef.current.resolve = null; clearTimeout(timer); resolve(); };
      vigiaWakeRef.current.resolve = finish;
      timer = setTimeout(finish, ms);
    });
    const isBusy = () => Boolean(processingBySessionRef.current.get(vigiaSessionKey));
    // Lease no BFF: só um loop por vez entre TODAS as abas/navegadores (localhost
    // e túnel são origens diferentes — Web Locks não cobriria). Dono renova a
    // cada 20s; TTL de 120s tolera o throttling de timers em abas ocultas sem
    // deixar o lease expirar (e libera para a próxima aba se a dona fechar).
    const clientId = vigiaClientIdRef.current;
    const leaseBody = (release = false) => JSON.stringify(release ? { clientId, release: true } : { clientId });
    let leaseOwner = false;
    const renewLease = async (): Promise<boolean> => {
      try {
        const r = await fetch(`${API_BASE_URL}/vigia/lease`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${getStoredToken() ?? ""}` },
          body: leaseBody(),
        });
        const d = (await r.json()) as { owner?: boolean };
        leaseOwner = Boolean(d.owner);
        return leaseOwner;
      } catch {
        // Blip de rede/túnel: mantém a crença atual — quem era dono continua
        // (não travar sozinho), quem NÃO era nunca assume no escuro (não roubar).
        return leaseOwner;
      }
    };
    const leaseTimer = setInterval(() => { void renewLease(); }, 20_000);
    // Fonte de verdade do busy (fase 8): o flag vem só do SSE e gruda true
    // quando a conexão cai e o evento terminal se perde (túnel instável —
    // 11 reconexões em 30min observadas). O loop reconcilia pela API de
    // sessões a cada ~10s em vez de esperar o deadline de 45/300s.
    let lastTruthSync = 0;
    const syncBusyTruth = async (force = false) => {
      if (!force && Date.now() - lastTruthSync < 10_000) return;
      lastTruthSync = Date.now();
      if (!isBusy()) return;
      try {
        const page = await api.sessions(vigiaAgentId, 0, 200);
        const fresh = page.sessions.find((sess) => sess.key === vigiaSessionKey);
        if (fresh) setSessionProcessing(vigiaSessionKey, fresh.hasActiveRun);
      } catch { /* próxima tentativa de sync reconcilia */ }
    };
    const waitForIdle = async (maxMs: number): Promise<boolean> => {
      const until = Date.now() + maxMs;
      while (Date.now() < until) {
        if (cancelled || !isBusy()) return true;
        await sleep(500);
        void syncBusyTruth();
      }
      return !isBusy();
    };
    const fail = (message: string) => {
      cancelled = true;
      setMonitorError(message);
      setMonitorMode("off");
    };
    // Fase 4 — webcam do PRÓPRIO dispositivo da aba dona do lease: o vigia vê o
    // ambiente de quem está de guarda (notebook, desktop...). Sem permissão ou
    // sem câmera, o ciclo cai para a webcam do ServerIA (fallback).
    let media: MediaStream | null = null;
    let videoEl: HTMLVideoElement | null = null;
    let clientCamDead = false; // tentativa única por vigília: sem câmera, não insiste
    const ensureClientCam = async (): Promise<boolean> => {
      if (clientCamDead) return false;
      if (media && videoEl && videoEl.readyState >= 2) return true;
      try {
        const pending = navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
        const timeout = new Promise<never>((_, rej) => window.setTimeout(() => rej(new Error("permissão não concedida")), 8_000));
        media = await Promise.race([pending, timeout]);
        videoEl = document.createElement("video");
        videoEl.srcObject = media;
        videoEl.muted = true;
        await videoEl.play();
        await new Promise<void>((res) => { const t = window.setTimeout(res, 2_000); videoEl!.addEventListener("loadeddata", () => { window.clearTimeout(t); res(); }); });
        return true;
      } catch {
        clientCamDead = true;
        return false;
      }
    };
    const captureClientCam = async (): Promise<{ base64: string; name: string } | null> => {
      if (!(await ensureClientCam()) || !videoEl) return null;
      try {
        const vw = videoEl.videoWidth || 1280;
        const vh = videoEl.videoHeight || 720;
        const scale = Math.min(1, 1280 / vw);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(vw * scale);
        canvas.height = Math.round(vh * scale);
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
        const base64 = (canvas.toDataURL("image/jpeg", 0.75).split(",")[1] ?? "");
        if (!base64) return null;
        return { base64, name: `webcam-cliente-${Date.now()}.jpg` };
      } catch { return null; }
    };
    // ── Entrevista facial (2026-12-07, pedido do Alexandre) ────────────────
    // Rosto DESCONHECIDO no frame → o agente pergunta quem é, o console abre o
    // microfone SEM gatilho ("ei, console" não vale aqui), transcreve cada fala
    // e leva para a sessão; o agente conduz a conversa e sinaliza cadastro com
    // [[CADASTRAR:nome]] / [[RECADASTRAR:nome]] / [[FIM_CONVERSA]] — o front faz
    // o enroll no sentinel-face e remove os marcadores antes de falar. O loop de
    // prints fica parado durante a entrevista; ao terminar, retoma sozinho.
    const captureFaceFrame = async (fallbackBase64: string): Promise<string> => {
      try {
        const fresh = monitorMode === "webcam" ? await captureClientCam() : null;
        const shot = fresh ?? await fetchCapture("webcam");
        return shot?.base64 || fallbackBase64;
      } catch { return fallbackBase64; }
    };
    const askVigia = async (message: string): Promise<string> => {
      try {
        await api.send({ sessionKey: vigiaSessionKey, agentId: vigiaAgentId, message });
      } catch { return ""; }
      const deadline = Date.now() + 150_000;
      let sawAnswer = false;
      let idleSince = 0;
      let lastCandidate = "";
      let lastPollAt = 0;
      while (Date.now() < deadline) {
        if (cancelled) return "";
        await sleep(1_500);
        if (Date.now() - lastPollAt < 1_100) continue;
        lastPollAt = Date.now();
        if (!(await renewLease())) return "";
        await syncBusyTruth();
        try {
          const history = await api.history(vigiaSessionKey, vigiaAgentId);
          const list = history.messages;
          let anchor = -1;
          const needle = message.slice(0, 140);
          for (let k = list.length - 1; k >= 0; k -= 1) { const m = list[k]; if (m.role === "user" && (m.content ?? "").startsWith(needle)) { anchor = k; break; } }
          const candidate = anchor >= 0
            ? list.slice(anchor + 1).filter((m) => m.role === "assistant" && (m.content ?? "").trim()).pop()?.content.replace(/\s+/g, " ").trim() ?? ""
            : "";
          if (candidate) { sawAnswer = true; lastCandidate = candidate; }
          if (sawAnswer && !isBusy()) return candidate;
          if (!isBusy() && !sawAnswer) {
            if (!idleSince) idleSince = Date.now();
            else if (Date.now() - idleSince >= 8_000) return "";
          } else if (isBusy()) idleSince = 0;
        } catch { /* próximo poll */ }
      }
      return lastCandidate;
    };
    const runFaceInterview = async (frameBase64: string, opening: string) => {
      vigiaInterviewAtRef.current = Date.now();
      const memory = vigiaMemoryRef.current;
      memory.push("[entrevista] pessoa desconhecida no quadro — prints pausados, microfone aberto");
      const subjects = (await api.listFaces().catch(() => null)) ?? [];
      // Dita do próprio: sem wake gate — TUDO que o microfone ouvir vira turno
      // da conversa. (O micro do chat é outro componente; se estiver ligado, o
      // VAD dos dois divide a captura — o anti-eco filtra a fala do TTS.)
      let pendingBlobs: Blob[] = [];
      let micBroken = false;
      const engine = createWhisperDictation({
        onSegmentEnd: (blob) => { if (!micBroken) pendingBlobs.push(blob); },
        onError: () => { micBroken = true; },
      }, { pauseGapMs: 1_200, maxSegmentMs: 20_000 });
      try { await engine.start(); } catch { micBroken = true; }
      setVigiaListening(!micBroken);
      const say = async (text: string) => {
        const chip = text.slice(0, 120);
        setVigiaSpeech(chip);
        window.setTimeout(() => setVigiaSpeech((cur) => (cur === chip ? null : cur)), 10_000);
        try { await ttsSpeakRef.current(text, { force: true }); } catch { /* fala é melhor-esforço */ }
      };
      const enrollNames = async (names: string[], update: boolean): Promise<string> => {
        for (const rawName of names) {
          const name = rawName.slice(0, 48);
          const best = await captureFaceFrame(frameBase64);
          const res = await api.enrollFace(name, best);
          if (res.ok) {
            vigiaGreetedRef.current.set(name, Date.now());
            memory.push(`[entrevista] ${update ? "rosto atualizado" : "rosto cadastrado"}: ${name}`);
            return update ? `Pronto, ${name}! Atualizei seu rosto aqui.` : `Pronto, ${name}! Já te conheço agora.`;
          }
          memory.push(`[entrevista] falha ao cadastrar ${name}: ${res.error ?? "sem rosto na foto"}`);
          return `Hmm, ${name}, não consegui gravar seu rosto agora — fica de frente pra câmera um segundo.`;
        }
        return "";
      };
      await say(opening);
      const startedAt = Date.now();
      let lastHeardAt = Date.now();
      let turns = 0;
      let spokenLast = opening;
      let ending = "fim";
      while (!cancelled) {
        if (Date.now() - startedAt > 300_000) { ending = "tempo máximo de 5min"; break; }
        if (turns >= 10) { ending = "muitos turnos"; break; }
        if (!(await renewLease())) { ending = "outra aba assumiu"; break; }
        if (micBroken) { ending = "microfone indisponível"; break; }
        const blob = pendingBlobs.shift();
        pendingBlobs = [];
        if (!blob) {
          if (Date.now() - lastHeardAt > 75_000) { ending = "silêncio no microfone"; break; }
          await sleep(500);
          continue;
        }
        if (ttsSpeakingRef.current) { await sleep(700); pendingBlobs.unshift(blob); continue; }
        lastHeardAt = Date.now();
        turns += 1;
        let heard = "";
        try { heard = (await api.stt(blob)).trim(); } catch { heard = ""; }
        if (!heard || looksLikeEcho(heard, spokenLast)) { turns -= 1; continue; }
        memory.push(`[entrevista] ouvi: "${heard.slice(0, 160)}"`);
        const raw = await askVigia(`${interviewSpeechMessage(heard)}\n\n${faceInterviewInstructions(subjects)}`);
        const parsed = parseFaceMarkers(raw);
        if (parsed.cadastros.length || parsed.recadastros.length) {
          const confirm = parsed.cadastros.length
            ? await enrollNames(parsed.cadastros, false)
            : await enrollNames(parsed.recadastros, true);
          const finalText = [parsed.text, confirm].filter(Boolean).join(" ").slice(0, 300);
          if (finalText && !isSilentReply(finalText)) { spokenLast = finalText; memory.push(`[entrevista] agente: ${finalText.slice(0, 200)}`); await say(finalText); }
        } else if (parsed.text && !isSilentReply(parsed.text)) {
          spokenLast = parsed.text;
          memory.push(`[entrevista] agente: ${parsed.text.slice(0, 200)}`);
          await say(parsed.text);
        }
        if (parsed.fim) { ending = "despedida [[FIM_CONVERSA]]"; break; }
        lastHeardAt = Date.now();
      }
      try { engine.stop(); } catch { /* ignora */ }
      setVigiaListening(false);
      memory.push(`[entrevista] encerrada (${ending}) — retomando prints`);
      vigiaLastSigRef.current = null; // força reavaliar a cena ao voltar
    };
    const loop = async () => {
      // Uma vigília nova começa com memória zerada; pedidos já vistos não voltam.
      vigiaMemoryRef.current = [];
      vigiaMemorySeenRef.current = new Set();
      vigiaLastSigRef.current = null;
      let cycle = 0;
      // Janela de imagens: o vllm (qwen3.8-27b) aceita no máximo 4 imagens por
      // prompt (400 "At most 4 image(s)") — histórico contínuo puro trava do
      // 5º ciclo em diante e o erro gruda (cada prompt replaya as imagens).
      // Reset a cada 3 imagens: prompt carrega no máx. 4 (3 velhas + 1 nova).
      let imagesInContext = 0;
      await resetSessionContext(vigiaSessionKey); // limpa restos de janela estourada
      try {
        while (!cancelled) {
          // Outra aba é a dona do vigia? Este loop fica dormente (tenta de novo
          // em 10s; assume automaticamente se a aba dona fechar — TTL de 120s).
          if (!(await renewLease())) { await sleep(10_000); continue; }
          // Só captura com a sessão vigia ociosa — nunca interrompe um run. Se o
          // busy grudou (evento terminal perdido no SSE), força reset e segue.
          if (!(await waitForIdle(120_000))) {
            await resetSessionContext(vigiaSessionKey);
            imagesInContext = 0;
            await sleep(1_000);
          }
          if (cancelled) return;
          // Revalida a posse após janelas longas: ciclo em andamento NÃO pode
          // agir se outro tab assumiu o vigia no meio (deploy/blip no BFF).
          if (!(await renewLease())) continue;
          let shot: { base64: string; name: string } | null = monitorMode === "webcam" ? await captureClientCam() : null;
          if (!shot) shot = await fetchCapture(monitorMode === "webcam" ? "webcam" : "screenshot");
          if (cancelled) return;
          // Cena parada → ciclo ECONÔMICO DE VERDADE: não envia nada. Antes,
          // o loop mandava "sem mudança, responda NO_REPLY" — uma inferência
          // inteira do modelo local (3–5s de vllm compartilhado) para receber
          // silêncio, dando a ele chances de errar. Agora o ciclo apenas
          // registra na memória rolante e segue: zero run, zero token.
          const signature = await shotSignature(shot.base64);
          if (cancelled) return;
          const unchanged = signature !== null && signatureUnchanged(signature, vigiaLastSigRef.current, monitorMode === "webcam" ? 0.045 : 0.015);
          if (signature) vigiaLastSigRef.current = signature;
          const memory = vigiaMemoryRef.current;
          if (unchanged) {
            cycle += 1;
            memory.push(`[ciclo ${cycle}] ${monitorMode === "webcam" ? "webcam" : "tela"} inalterada`);
            // Pedidos digitados na sessão do vigia continuam entrando na
            // memória mesmo em ciclos quietos (uma consulta barata ao histórico).
            try {
              const history = await api.history(vigiaSessionKey, vigiaAgentId);
              for (const m of history.messages.slice(-6)) {
                const text = (m.content ?? "").trim();
                if (m.role === "user" && text && !vigiaMemorySeenRef.current.has(text)) {
                  vigiaMemorySeenRef.current.add(text);
                  memory.push(`[pedido do usuário] ${text.replace(/\s+/g, " ").slice(0, 300)}`);
                }
              }
            } catch { /* melhor-esforço */ }
            if (memory.length > 60) memory.splice(0, memory.length - 60);
            if (cancelled) return;
            if (!(await renewLease())) continue;
            await sleep(1_200);
            continue;
          }
          // ── Gate facial determinístico (sentinel-face) — só na webcam ──
          // Conhecida → bloco manda cumprimentar (cooldown 5min anti-spam).
          // Desconhecida → bloco manda perguntar e o ciclo vira ENTREVISTA com
          // microfone. Sem rosto / sem serviço → fluxo original intacto.
          let faceBlock = "";
          let interviewFrame: string | null = null;
          if (monitorMode === "webcam" && vigiaConfig.faceEnabled) {
            const verdict = await api.identifyFace(shot.base64);
            if (cancelled) return;
            if (verdict?.face && verdict.matched) {
              const last = vigiaGreetedRef.current.get(verdict.matched) ?? 0;
              if (Date.now() - last < 5 * 60_000) faceBlock = faceKnownCooldownPrompt(verdict.matched);
              else {
                vigiaGreetedRef.current.set(verdict.matched, Date.now());
                faceBlock = faceKnownPrompt(verdict.matched, verdict.similarity);
              }
            } else if (verdict?.face) {
              const recentInterview = Date.now() - vigiaInterviewAtRef.current < 10 * 60_000;
              faceBlock = faceUnknownPrompt(recentInterview);
              if (!recentInterview) interviewFrame = shot.base64;
            }
          }
          const brief = monitorMode === "webcam" ? vigiaConfig.briefWebcam : vigiaConfig.briefScreen;
          if (imagesInContext >= 3) {
            await resetSessionContext(vigiaSessionKey);
            imagesInContext = 0;
          }
          // Contexto recém-reiniciado → a continuidade viaja no prompt (memória
          // rolante vive FORA da sessão; sem isto o agente esqueceria avisos).
          const carry = (imagesInContext === 0 && memory.length > 0)
            ? `\n\nMEMÓRIA DOS CICLOS ANTERIORES (o contexto acabou de ser reiniciado — use isto como histórico):\n${memory.slice(-10).map((s) => s.slice(0, 200)).join("\n").slice(-1500)}\n`
            : "";
          const janela = imagesInContext === 0 && memory.length > 0;
          const promptBase = `VIGÍLIA — ciclo ${cycle + 1} às ${new Date().toLocaleTimeString("pt-BR")}. ${janela ? "Este ciclo abre uma nova janela de contexto — a MEMÓRIA abaixo é o histórico recente." : "O histórico desta conversa contém os ciclos anteriores (o compactador automático mantém a continuidade)."}\n\n${brief}${carry}${faceBlock ? `\n\n${faceBlock}` : ""}`;
          // Regra fixa do executor: agentes gerais (main) têm instrução global
          // de mandar mensagens por tool  no vigia isso rouba a resposta do
          // loop (tool message + NO_REPLY final = ciclo mudo). Proibir no prompt.
          const prompt = `${promptBase}\n\nREGRA DE EXECUÇÃO: você é a fala do monitor. NÃO use ferramentas (message, exec etc.) nem envie mensagens por outros canais. Responda SOMENTE com o texto curto do comentário (ou NO_REPLY).`
          if (!(await renewLease())) continue;
          cycle += 1;
          await api.send({
            sessionKey: vigiaSessionKey,
            agentId: vigiaAgentId,
            message: prompt,
            attachments: [{ name: shot.name, mimeType: "image/jpeg", content: shot.base64 }],
          });
          imagesInContext += 1;
          if (cancelled) return;
          // Espera a resposta pelo HISTÓRICO (não só pelo busy do SSE): poll até
          // aparecer mensagem do assistente após o prompt-âncora COM o run
          // encerrado (evita ler resposta parcial). Timeout generoso: o modelo é
          // compartilhado e o run pode enfileirar atrás de outras chamadas.
          // Resposta só existe em ciclo com imagem: deadline longo (modelo
          // compartilhado pode enfileirar atrás de outros runs).
          const deadline = Date.now() + 300_000;
          let answer = "";
          let abandoned = false;
          let idleSince = 0;
          let list: ApiMessage[] = [];
          let anchor = -1;
          let sawAnswer = false;
          let lastCandidate = "";
          let lastPollAt = 0;
          while (Date.now() < deadline) {
            if (cancelled) return;
            await sleep(2_000);
            // Wake por evento SSE pode chegar a cada delta: limita o poll a ~1/s
            // (o sleep continua acordável — só não consulta histórico demais).
            if (Date.now() - lastPollAt < 1_100) continue;
            lastPollAt = Date.now();
            if (!(await renewLease())) { abandoned = true; break; }
            await syncBusyTruth();
            try {
              const history = await api.history(vigiaSessionKey, vigiaAgentId);
              list = history.messages;
              anchor = -1;
              for (let k = list.length - 1; k >= 0; k -= 1) { const m = list[k]; if (m.role === "user" && (m.content ?? "") === prompt) { anchor = k; break; } }
              const candidate = anchor >= 0
                ? list.slice(anchor + 1).filter((m) => m.role === "assistant" && (m.content ?? "").trim()).pop()?.content.replace(/\s+/g, " ").trim() ?? ""
                : "";
              if (candidate) { sawAnswer = true; lastCandidate = candidate; }
              if (sawAnswer && !isBusy()) { answer = candidate.slice(0, 400); break; }
              // Run encerrado e nenhuma resposta persistida por +8s = o agente
              // ficou calado (NO_REPLY suprimido pelo Gateway) — silêncio real,
              // não timeout. Encerra o ciclo na hora em vez de esperar o deadline.
              if (!isBusy() && !sawAnswer) {
                if (!idleSince) idleSince = Date.now();
                else if (Date.now() - idleSince >= 8_000) break;
              } else if (isBusy()) idleSince = 0;
            } catch { /* histórico indisponível? próximo poll */ }
          }
          if (cancelled) return;
          if (abandoned) continue; // outra aba assumiu: não falar nem resetar a sessão dela
          // Resposta atrasada (run passou do timeout mas chegou a persistir no
          // histórico): usa assim mesmo — melhor falar tarde do que perder.
          if (!answer && sawAnswer && lastCandidate) answer = lastCandidate.slice(0, 400);
          // Run morto deixa placeholder no histórico: NUNCA vira voz; limpa a
          // janela de imagens (pode ter sido exatamente o estouro do provedor).
          if (answer && /failed before producing a reply/i.test(answer)) {
            answer = "";
            await resetSessionContext(vigiaSessionKey);
            imagesInContext = 0;
            memory.push(`[ciclo ${cycle}] (run falhou no provedor — contexto reiniciado)`);
          }
          const cleanAnswer = parseFaceMarkers(answer || "").text || answer;
          // Registra o ciclo na memória rolante (ela vive fora do contexto).
          if (!sawAnswer) memory.push(`[ciclo ${cycle}] (sem resposta — run demorou demais)`);
          else if (answer && isSilentReply(answer)) memory.push(`[ciclo ${cycle}] (silêncio — nada a acrescentar)`);
          else if (answer) memory.push(`[ciclo ${cycle}] ${cleanAnswer}`);
          // Pedidos digitados direto na sessão vigia também entram na memória.
          const tail = anchor >= 0 ? list.slice(anchor + 1) : [];
          for (const m of tail) {
            const text = (m.content ?? "").trim();
            if (m.role === "user" && text && text !== prompt && !vigiaMemorySeenRef.current.has(text)) {
              vigiaMemorySeenRef.current.add(text);
              memory.push(`[pedido do usuário] ${text.replace(/\s+/g, " ").slice(0, 300)}`);
            }
          }
          if (memory.length > 60) memory.splice(0, memory.length - 60);
          // Voz SEMPRE ativa para o vigia (force). A exceção antiga ("sessão
          // aberta + TTS ligado = streaming cobre") calava o vigia: o streaming
          // não fala os runs disparados pelo loop (visto em produção — 5
          // respostas, 1 voz). O skip saiu e o onChat deixou de alimentar o
          // TTS de stream para a sessão do vigia (evita fala dupla).
          if (interviewFrame) {
            // Rosto desconhecido: pergunta ouvida, microfone sem gatilho, cadastro
            // no banco — os prints retomam quando a conversa terminar.
            await runFaceInterview(interviewFrame, cleanAnswer && !isSilentReply(cleanAnswer)
              ? cleanAnswer
              : "Oi! Você é novo por aqui — quem é você?");
            if (cancelled) return;
            await sleep(1_200);
            continue;
          }
          const chip = cleanAnswer && !isSilentReply(cleanAnswer) ? cleanAnswer.slice(0, 120) : null;
          setVigiaSpeech(chip);
          if (chip) {
            await ttsSpeakRef.current(cleanAnswer, { force: true });
          }
          if (chip) window.setTimeout(() => setVigiaSpeech((cur) => (cur === chip ? null : cur)), 10_000);
          // Dá uma janela para a fala começar e espera terminar (senão o próximo
          // ciclo atropela a leitura no meio).
          const voiceGraceUntil = Date.now() + 3_000;
          while (!ttsSpeakingRef.current && Date.now() < voiceGraceUntil) { if (cancelled) return; await sleep(250); }
          // Espera o fim da fala COM TETO: em aba oculta o Chrome pode pausar o
          // áudio sem disparar o evento de término — sem teto, o flag speaking
          // trava em true e o vigia congela aqui para sempre (visto em produção).
          const voiceCapUntil = Date.now() + 60_000;
          while (ttsSpeakingRef.current && Date.now() < voiceCapUntil) { if (cancelled) return; await sleep(500); }
          // Ciclo completo. O histórico cresce até o teto de imagens do
          // provedor (janela de 3 + reset suave com memória no prompt); entre
          // resets o Gateway compacta sozinho — continuidade real entre ciclos.
          // Ainda revalida a posse antes de seguir (não bagunça aba alheia).
          if (!(await renewLease())) continue;
          if (cancelled) return;
          await sleep(1_200); // deixa o gateway consolidar antes do próximo ciclo
        }
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
      }
    };
    void loop();
    return () => {
      cancelled = true;
      clearInterval(leaseTimer);
      if (media) media.getTracks().forEach((t) => t.stop());
      void fetch(`${API_BASE_URL}/vigia/lease`, {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${getStoredToken() ?? ""}` },
        body: leaseBody(true),
      }).catch(() => {});
    };
  }, [monitorMode, vigiaConfig]);

  const deleteSession = async (session: ApiSession) => { if (session.hasActiveRun) return; if (!window.confirm(`Excluir definitivamente a sessão “${session.label ?? session.title}”? O histórico será arquivado pelo Gateway.`)) return; const key = session.key; try { const result = await api.deleteSession({ key, agentId: sessionAgentId(session) }); if (!result.deleted) throw new Error("O Gateway não excluiu a sessão"); setSessions((current) => current.filter((item) => item.key !== key)); processingBySessionRef.current.delete(key); if (currentSessionKeyRef.current === key) setSessionKey(""); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } };
  // Ocultar/mostrar usa o campo archived do Gateway: a sessão continua existindo com
  // histórico intacto, apenas sai da lista de conversas (e para de gerar notificações).
  const toggleHiddenSession = async (session: ApiSession) => {
    const nextHidden = !session.archived;
    try {
      await api.patchSession({ key: session.key, agentId: sessionAgentId(session), archived: nextHidden });
      setSessions((current) => current.map((item) => item.key === session.key ? { ...item, archived: nextHidden, ...(nextHidden ? { unread: false } : {}) } : item));
      if (nextHidden) setNotifications((current) => current.filter((item) => item.session.key !== session.key));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const changeSessionModel = async (session: ApiSession, modelRef: string) => {
    const blockedReason = modelSwitchBlockReason(models.find((model) => `${model.provider}/${model.id}` === modelRef), session);
    if (blockedReason) { setError(blockedReason); return; }
    try {
      await api.patchSession({ key: session.key, agentId: sessionAgentId(session), model: modelRef });
      const slash = modelRef.indexOf("/");
      const modelProvider = slash > 0 ? modelRef.slice(0, slash) : undefined;
      const model = slash > 0 ? modelRef.slice(slash + 1) : modelRef;
      setSessions((current) => current.map((item) => item.key === session.key ? { ...item, model, ...(modelProvider ? { modelProvider } : {}) } : item));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const fork = async () => { if (!selectedAgent || !selectedSession) return; const label = window.prompt("Nome do fork:", `Fork · ${selectedSession.label ?? selectedSession.title ?? "sessão"}`)?.trim(); if (!label) return; try { const result = await api.forkSession({ parentSessionKey: selectedSession.key, agentId: sessionAgentId(selectedSession), label }); await loadSessions(selectedAgent.id); setSessionKey(result.key); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } };

  const groupState = useAgentGroups(agents);

  return <MessageSpeechContext.Provider value={speechValue}><Box className={`console-shell theme-${themeName} view-${view}${chatsVisible || chatsColumnVisible ? " chats-visible" : ""}`} style={{ gridTemplateColumns: gridColumns }}>{vigiaSpeech && <div className="vigia-speech-chip" role="status">{"🔊 "}{vigiaSpeech}</div>}{vigiaListening && <div className="vigia-listening-chip" role="status">🎙️ Ouvindo — pode falar</div>}
      <BrandRail view={view} onNavigate={setView} monitorMode={monitorMode} monitorError={monitorError} onCycleMonitorMode={cycleMonitorMode} vigiaListening={vigiaListening} notifications={notifications} notificationsAnchor={notificationsAnchor}
    onToggleNotifications={(anchor) => setNotificationsAnchor((current) => current === anchor ? null : anchor)}
    onCloseNotifications={() => setNotificationsAnchor(null)}
    onSelectNotification={openNotification}
    onMarkAllRead={() => void markNotificationsRead(notifications.map((item) => item.session))} />
    {view === "agents" ? <AgentManagement agents={agents} models={models} status={status} loading={loading} onRefresh={loadRoot} onError={setError} />
    : view === "providers" ? <ProvidersPanel onError={setError} onOpenSession={(key) => { const targetAgent = agentIdFromSessionKey(key); if (targetAgent) setAgentId(targetAgent); setSessionKey(key); setView("conversations"); }} />
    : view === "vigia" ? <SettingsView agents={agents} vigiaConfig={vigiaConfig} monitorMode={monitorMode} onSaveVigia={saveVigia} />
    : view === "groups" ? <>
      <GroupsPanel
        groups={groupState.groups}
        selectedGroupId={groupState.selectedGroupId}
        onSelect={(group) => groupState.setSelectedGroupId(group.id)}
        onCreate={() => {
          groupState.setEditingGroup(null);
          groupState.setFormDialogOpen(true);
        }}
        onRename={(group) => {
          groupState.setEditingGroup(group);
          groupState.setFormDialogOpen(true);
        }}
        onDelete={groupState.handleDeleteGroup}
      />
      {groupState.selectedGroup ? (
        <GroupChatPane
          group={groupState.selectedGroup}
          agents={agents}
          messages={groupState.messages}
          onSend={groupState.handleSendMessage}
          onManageAgents={() => groupState.setManageDialogOpen(true)}
          sendingToAgents={groupState.sendingToAgents}
          micEnabled={micEnabled}
        />
      ) : (
        <Box className="agent-empty">
          <Box className="agent-empty-card">
            <GroupRounded sx={{ fontSize: 40 }} />
            <Typography variant="h6">Selecione um grupo</Typography>
            <Typography variant="body2" color="text.secondary" textAlign="center">
              Escolha um grupo na lista ou crie um novo para começar a conversar com múltiplos agentes.
            </Typography>
          </Box>
        </Box>
      )}
      <GroupFormDialog
        open={groupState.formDialogOpen}
        group={groupState.editingGroup}
        onClose={() => {
          groupState.setFormDialogOpen(false);
          groupState.setEditingGroup(null);
        }}
        onSave={groupState.handleSaveGroup}
      />
      <ManageAgentsDialog
        open={groupState.manageDialogOpen}
        group={groupState.selectedGroup}
        agents={agents}
        onClose={() => groupState.setManageDialogOpen(false)}
        onSave={groupState.handleSaveAgents}
      />
    </>
    : <>
      {!connected ? <GatewayOfflinePane status={status} /> : <>
        {isNarrow ? (
          <>
            {chatsVisible && <Box className="chats-overlay" onClick={(event) => { if (event.target === event.currentTarget) setChatsVisible(false); }}><ChatsPanel agents={agentsByRecent} selectedAgentId={agentId} onAgentSelect={setAgentId} sessions={sessions} summary={sessionSummaries[agentId]} selected={selectedSession} search={sessionSearchInput} onSearchChange={setSessionSearchInput} loading={sessionsLoading} loadingMore={sessionsLoadingMore} hasMore={sessionsHasMore}
              onSelect={(s) => { setSessionKey(s.key); setChatsVisible(false); }} onCreate={() => void create(agentId)} onLoadMore={loadMoreSessions}
              onRename={(s) => void renameSession(s)} onDelete={(s) => void deleteSession(s)} onToggleHidden={(s) => void toggleHiddenSession(s)} onShowDetails={(s) => { setDetailsForSession(s); setDetailsModalOpen(true); }} onClose={() => setChatsVisible(false)} /></Box>}
            <ChatPane key={selectedSession?.key ?? "empty-chat"} agent={selectedAgent} session={selectedSession} mobile onToggleChats={() => setChatsVisible((v) => !v)} onVoiceNavigate={voiceNavigateAgent} onVoiceOpenAgent={openAgentChat} onVoiceSpeech={(cmd) => void tts.runSpeechCommand(cmd)} onSpeakText={(t) => tts.speak(t)} onSpeakDetached={(t) => void tts.speakDetached(t)} messages={messages} loading={historyLoading} processing={processing} streamText={streamText} sendShortcut={sendShortcut} models={models} initialDraft={draftsRef.current.get(sessionKey) ?? ""} onDraftChange={(text) => { if (sessionKey) draftsRef.current.set(sessionKey, text); }} onShortcutChange={setSendShortcut} onSend={send} onModelChange={(ref) => selectedSession ? changeSessionModel(selectedSession, ref) : Promise.resolve()} onAbort={abort} onFork={() => void fork()} onShowDetails={() => { setChatsVisible(false); setDetailsModalOpen(true); }} ttsEnabled={tts.enabled} ttsSpeaking={tts.speaking} ttsSupported={tts.supported} onToggleTts={tts.toggle} micEnabled={micEnabled} onToggleMic={toggleMic} vramVisible={Boolean(vramModelRef)} vramEnabled={vramEnabled} onToggleVram={toggleVram} />
          </>
        ) : (
          <>
            {/* A track do meio precisa de um filho SEMPRE: quando colapsada, um placeholder
                vazio ocupa a coluna de 0px e mantém o ChatPane na 3ª track. Sem ele, o grid
                auto-placed joga o ChatPane na track de 0px e quebra o layout inteiro. */}
            {chatsColumnVisible ? <ChatsPanel agents={agentsByRecent} selectedAgentId={agentId} onAgentSelect={setAgentId} sessions={sessions} summary={sessionSummaries[agentId]} selected={selectedSession} search={sessionSearchInput} onSearchChange={setSessionSearchInput} loading={sessionsLoading} loadingMore={sessionsLoadingMore} hasMore={sessionsHasMore}
              onSelect={(s) => setSessionKey(s.key)} onCreate={() => void create(agentId)} onLoadMore={loadMoreSessions}
              onRename={(s) => void renameSession(s)} onDelete={(s) => void deleteSession(s)} onToggleHidden={(s) => void toggleHiddenSession(s)} onShowDetails={(s) => { setDetailsForSession(s); setDetailsModalOpen(true); }} /> : <Box className="chats-panel-placeholder" />}
            <ChatPane key={selectedSession?.key ?? "empty-chat"} agent={selectedAgent} session={selectedSession} messages={messages} loading={historyLoading} processing={processing} streamText={streamText} sendShortcut={sendShortcut} models={models} initialDraft={draftsRef.current.get(sessionKey) ?? ""} onDraftChange={(text) => { if (sessionKey) draftsRef.current.set(sessionKey, text); }} onShortcutChange={setSendShortcut} onSend={send} onModelChange={(ref) => selectedSession ? changeSessionModel(selectedSession, ref) : Promise.resolve()} onAbort={abort} onFork={() => void fork()} onShowDetails={() => setDetailsModalOpen(true)} onToggleChats={() => setChatsColumnVisible((v) => !v)} onVoiceNavigate={voiceNavigateAgent} onVoiceOpenAgent={openAgentChat} onVoiceSpeech={(cmd) => void tts.runSpeechCommand(cmd)} onSpeakText={(t) => tts.speak(t)} onSpeakDetached={(t) => void tts.speakDetached(t)} ttsEnabled={tts.enabled} ttsSpeaking={tts.speaking} ttsSupported={tts.supported} onToggleTts={tts.toggle} micEnabled={micEnabled} onToggleMic={toggleMic} vramVisible={Boolean(vramModelRef)} vramEnabled={vramEnabled} onToggleVram={toggleVram} />
          </>
        )}
        <SessionDetailsModal agent={selectedAgent} session={detailsForSession ?? selectedSession} open={detailsModalOpen} onClose={() => setDetailsModalOpen(false)} />
      </>}
    </>}
    {error && <Alert severity="error" className="floating-error" onClose={() => setError("")}>{error}</Alert>}
    {modelPrep && <Alert severity="info" className="floating-model" icon={<CircularProgress size={16} thickness={5} color="inherit" sx={{ mt: 0.25, ml: 0.5 }} />}>
      {modelPrep.stage === "freeing"
        ? `Liberando memória no servidor local para carregar ${modelPrep.modelId}…${modelPrep.detail ? ` (${modelPrep.detail})` : ""}`
        : `Carregando o modelo ${modelPrep.modelId} no servidor local… isso pode levar alguns minutos.`}
    </Alert>}
    <Bailarina />
    <Tooltip title={themeName === "escuro" ? "Tema claro" : "Tema escuro"}><IconButton className="theme-toggle" onClick={() => setThemeName(themeName === "escuro" ? "claro" : "escuro")}>{themeName === "escuro" ? <LightModeRounded /> : <DarkModeRounded />}</IconButton></Tooltip>
  </Box></MessageSpeechContext.Provider>;
}

export default function App() { return <ConsoleApp />; }
