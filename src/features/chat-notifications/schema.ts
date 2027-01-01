import { z } from 'zod';

export const NotificationSessionSchema = z.object({
  key: z.string().min(1),
  agentId: z.string().min(1),
  title: z.string().optional(),
  label: z.string().optional(),
  archived: z.boolean().optional(),
  unread: z.boolean().optional(),
  hasActiveRun: z.boolean().optional(),
  lastActivityAt: z.number().optional(),
  updatedAt: z.number().optional(),
  lastMessagePreview: z.string().optional(),
});
export type NotificationSession = z.infer<typeof NotificationSessionSchema>;

export const NotificationAgentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  emoji: z.string().optional(),
});
export type NotificationAgent = z.infer<typeof NotificationAgentSchema>;

export const ChatNotificationItemSchema = z.object({
  session: NotificationSessionSchema,
  agent: NotificationAgentSchema,
});
export type ChatNotificationItem = z.infer<typeof ChatNotificationItemSchema>;

export const NotificationsResponseSchema = z.object({
  notifications: z.array(ChatNotificationItemSchema),
});

export function isSilentReply(content?: string): boolean {
  if (!content) return true;
  return /^NO_REPLY[.!?\s]*$/i.test(content.trim());
}

export function shouldNotifyChatMessage(params: {
  sessionKey: string;
  activeNav: string;
  activeSessionKey: string | null;
  hasActiveRun?: boolean;
  archived?: boolean;
  preview?: string;
}): boolean {
  if (params.archived) return false;
  if (params.hasActiveRun) return false;
  if (!params.preview || !params.preview.trim() || isSilentReply(params.preview)) {
    return false;
  }
  const isThatChatOpen =
    params.activeNav === 'sessions' &&
    params.activeSessionKey === params.sessionKey;
  return !isThatChatOpen;
}

export function formatRelativeTime(ts?: number, now = Date.now()): string {
  if (!ts) return '';
  const ms = ts < 10_000_000_000 ? ts * 1000 : ts;
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 10) return 'agora';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}min`;
  if (s < 86_400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}
