import { z } from 'zod';
import type { SessionItem } from './schema';

export const SearchableHistoryMessageSchema = z.object({
  id: z.string().optional(),
  role: z.string(),
  content: z.string().default(''),
  thinking: z.string().optional(),
  toolName: z.string().optional(),
});

export const SearchableHistoryResponseSchema = z.object({
  messages: z.array(SearchableHistoryMessageSchema).default([]),
});

export type SearchableHistoryMessage = z.infer<
  typeof SearchableHistoryMessageSchema
>;

export interface IndexedSessionTranscript {
  version: number;
  messages: SearchableHistoryMessage[];
}

export interface SessionSearchMatch {
  source: 'title' | 'preview' | 'command' | 'message';
  snippet?: string;
  toolName?: string;
}

export function normalizeForSearch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function buildSnippet(text: string, rawQuery: string, maxLen = 76): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return '';

  const normText = normalizeForSearch(compact);
  const normQuery = normalizeForSearch(rawQuery.trim());
  const idx = normQuery ? normText.indexOf(normQuery) : -1;

  if (idx < 0 || compact.length <= maxLen) {
    return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
  }

  const half = Math.floor((maxLen - normQuery.length) / 2);
  const start = Math.max(0, idx - Math.max(12, half));
  const end = Math.min(compact.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < compact.length ? '…' : '';
  return `${prefix}${compact.slice(start, end).trim()}${suffix}`;
}

export function isCommandLikeMessage(msg: SearchableHistoryMessage): boolean {
  if (msg.role === 'tool' || Boolean(msg.toolName)) return true;
  return /^\s*\/[a-z0-9_-]+/i.test(msg.content);
}

export function matchSessionMetadata(
  session: SessionItem,
  rawQuery: string,
): SessionSearchMatch | null {
  const normQuery = normalizeForSearch(rawQuery.trim());
  if (!normQuery) return null;

  const titleFields = [session.label, session.title, session.key].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
  if (titleFields.some((f) => normalizeForSearch(f).includes(normQuery))) {
    return { source: 'title' };
  }

  if (
    session.lastMessagePreview &&
    normalizeForSearch(session.lastMessagePreview).includes(normQuery)
  ) {
    return {
      source: 'preview',
      snippet: buildSnippet(session.lastMessagePreview, rawQuery),
    };
  }

  return null;
}

export function matchSessionTranscript(
  messages: SearchableHistoryMessage[],
  rawQuery: string,
): SessionSearchMatch | null {
  const normQuery = normalizeForSearch(rawQuery.trim());
  if (!normQuery) return null;

  // Percorre das mais recentes para as mais antigas para exibir o trecho mais atual
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    const toolMatch =
      msg.toolName && normalizeForSearch(msg.toolName).includes(normQuery);
    const contentMatch =
      msg.content && normalizeForSearch(msg.content).includes(normQuery);
    const thinkingMatch =
      msg.thinking && normalizeForSearch(msg.thinking).includes(normQuery);

    if (toolMatch || contentMatch || thinkingMatch) {
      const command = isCommandLikeMessage(msg);
      const rawText = contentMatch
        ? msg.content
        : toolMatch
          ? `${msg.toolName}${msg.content ? `: ${msg.content}` : ''}`
          : (msg.thinking ?? '');

      return {
        source: command ? 'command' : 'message',
        snippet: buildSnippet(rawText, rawQuery),
        ...(msg.toolName ? { toolName: msg.toolName } : {}),
      };
    }
  }

  return null;
}

export function getSessionVersion(session: SessionItem): number {
  return Math.max(session.lastActivityAt ?? 0, session.updatedAt ?? 0);
}

export async function fetchSessionTranscript(
  session: SessionItem,
  signal: AbortSignal,
): Promise<SearchableHistoryMessage[]> {
  const params = new URLSearchParams({
    sessionKey: session.key,
    ...(session.agentId ? { agentId: session.agentId } : {}),
    limit: '200',
    offset: '0',
  });
  const res = await fetch(`/api/chat/history?${params.toString()}`, { signal });
  if (!res.ok) return [];
  const parsed = SearchableHistoryResponseSchema.safeParse(await res.json());
  if (!parsed.success) return [];
  return parsed.data.messages;
}
