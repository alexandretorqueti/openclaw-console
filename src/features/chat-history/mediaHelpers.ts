import type { ChatMessage } from './schema';

export interface PendingBackgroundMediaTask {
  kind: 'image' | 'video' | 'audio' | 'media';
  label: string;
  taskId?: string;
  startedAt?: number;
}

const BACKGROUND_MEDIA_RE =
  /Background task started for\s+(image|video|audio|media)\s+generation(?:\s*\(([^)]+)\))?/i;

const INTERNAL_WAKE_PREFIX =
  'A background task completed. Use this result to reply to the user';

const OVERSIZED_PLACEHOLDER = '[chat.history omitted: message too large]';

const MEDIA_PATH_LINE_RE =
  /^\s*MEDIA:\s*(?:\/data\/\.openclaw\/media\/|media:\/\/)?([^\s]+)\s*$/gim;

/**
 * Identifica mensagens internas de wake de tarefa em segundo plano que o Gateway
 * grava como `role: "user"` (muitas vezes omitidas por >256 KB devido à imagem
 * em base64) e que não devem aparecer como se o usuário as tivesse enviado.
 */
export function isInternalBackgroundWakeMessage(msg: ChatMessage): boolean {
  if (msg.role !== 'user') return false;
  const trimmed = msg.content.trim();
  const hasAttachments = (msg.attachments?.length ?? 0) > 0;
  if (trimmed === OVERSIZED_PLACEHOLDER && !hasAttachments) {
    return true;
  }
  if (trimmed.startsWith(INTERNAL_WAKE_PREFIX)) {
    return true;
  }
  return false;
}

/**
 * Extrai referências `MEDIA:/data/.openclaw/media/...` que eventualmente ainda
 * estejam no texto do assistente (ex.: fallback caso o BFF não tenha extraído)
 * e devolve o texto limpo + attachments prontos para `<AttachmentImage />`.
 */
export function extractInlineMediaAttachments(msg: ChatMessage): {
  content: string;
  attachments: NonNullable<ChatMessage['attachments']>;
} {
  const existing = msg.attachments ?? [];
  if (msg.role !== 'assistant' || !msg.content.includes('MEDIA:')) {
    return { content: msg.content, attachments: existing };
  }

  const seenUrls = new Set(existing.map((att) => att.url));
  const added: NonNullable<ChatMessage['attachments']> = [];

  const cleaned = msg.content
    .replace(MEDIA_PATH_LINE_RE, (_full, rawRel: string) => {
      const normalized = rawRel.replace(/^\/+/, '');
      if (!normalized || normalized.includes('..')) return '';
      const url = `/api/media/file/${normalized}`;
      if (!seenUrls.has(url)) {
        seenUrls.add(url);
        added.push({
          kind: 'image',
          url,
          source: normalized,
        });
      }
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    content: cleaned,
    attachments: added.length > 0 ? [...existing, ...added] : existing,
  };
}

/**
 * Detecta se a sessão disparou uma geração de mídia em segundo plano (ex.:
 * `image_generate` com `sessions_yield`) e ainda está aguardando a entrega da
 * resposta final com o arquivo pronto.
 */
export function detectPendingBackgroundMediaTask(
  messages: ChatMessage[],
): PendingBackgroundMediaTask | null {
  let lastRealUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role === 'user' && !isInternalBackgroundWakeMessage(msg)) {
      lastRealUserIdx = i;
      break;
    }
  }

  const trailing = messages.slice(lastRealUserIdx + 1);
  let pending: PendingBackgroundMediaTask | null = null;
  let pendingIndex = -1;

  for (let i = 0; i < trailing.length; i += 1) {
    const msg = trailing[i];
    if (msg.role !== 'tool') continue;
    const match = BACKGROUND_MEDIA_RE.exec(msg.content);
    if (!match) continue;

    const kindRaw = match[1].toLowerCase();
    const kind: PendingBackgroundMediaTask['kind'] =
      kindRaw === 'image' || kindRaw === 'video' || kindRaw === 'audio'
        ? kindRaw
        : 'media';
    const labelMap: Record<PendingBackgroundMediaTask['kind'], string> = {
      image: 'Gerando imagem em segundo plano…',
      video: 'Gerando vídeo em segundo plano…',
      audio: 'Gerando áudio em segundo plano…',
      media: 'Gerando mídia em segundo plano…',
    };
    pending = {
      kind,
      label: labelMap[kind],
      taskId: match[2]?.trim() || undefined,
      startedAt: msg.createdAt,
    };
    pendingIndex = i;
  }

  if (!pending) return null;

  // Se já houve resposta do assistente DEPOIS do início da tarefa em background, ela já foi entregue.
  for (let i = pendingIndex + 1; i < trailing.length; i += 1) {
    const msg = trailing[i];
    if (
      msg.role === 'assistant' &&
      (msg.content.trim().length > 0 || (msg.attachments?.length ?? 0) > 0)
    ) {
      return null;
    }
  }

  return pending;
}
