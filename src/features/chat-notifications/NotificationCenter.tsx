import { useEffect, useRef, useState } from 'react';
import { Bell, MessageSquare, X } from 'lucide-react';
import { formatRelativeTime, type ChatNotificationItem } from './schema';

interface NotificationBellProps {
  notifications: ChatNotificationItem[];
  onSelectNotification: (item: ChatNotificationItem) => void;
  onMarkAllRead: () => void;
}

export function NotificationBell({
  notifications,
  onSelectNotification,
  onMarkAllRead,
}: NotificationBellProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={wrapRef} style={styles.bellWrap}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          ...styles.bellBtn,
          ...(open ? styles.bellBtnActive : {}),
        }}
        title="Notificações de chat"
        aria-label={`Notificações (${notifications.length})`}
      >
        <Bell size={16} color={notifications.length > 0 ? '#38bdf8' : '#a1a1aa'} />
        {notifications.length > 0 && (
          <span style={styles.badge}>
            {notifications.length > 99 ? '99+' : notifications.length}
          </span>
        )}
      </button>

      {open && (
        <div style={styles.popover} role="dialog" aria-label="Notificações">
          <div style={styles.popoverHeader}>
            <span style={styles.popoverTitle}>Notificações</span>
            {notifications.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  onMarkAllRead();
                  setOpen(false);
                }}
                style={styles.clearBtn}
              >
                Limpar tudo
              </button>
            )}
          </div>

          {notifications.length === 0 ? (
            <div style={styles.empty}>
              Nenhuma notificação. Quando um agente responder em uma conversa que
              você não está vendo, ela aparece aqui.
            </div>
          ) : (
            <div style={styles.list}>
              {notifications.map((item) => {
                const title =
                  item.session.label ?? item.session.title ?? item.session.key;
                return (
                  <button
                    key={item.session.key}
                    type="button"
                    onClick={() => {
                      onSelectNotification(item);
                      setOpen(false);
                    }}
                    style={styles.item}
                  >
                    <div style={styles.avatar}>{item.agent.emoji ?? '🤖'}</div>
                    <div style={styles.itemBody}>
                      <div style={styles.itemTop}>
                        <span style={styles.itemTitle} title={title}>
                          {title}
                        </span>
                        <span style={styles.itemTime}>
                          {formatRelativeTime(
                            item.session.lastActivityAt ??
                              item.session.updatedAt,
                          )}
                        </span>
                      </div>
                      <div style={styles.itemPreview}>
                        {item.agent.name} ·{' '}
                        {item.session.lastMessagePreview ??
                          'Nova mensagem na conversa'}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface NotificationToastProps {
  item: ChatNotificationItem | null;
  onOpen: (item: ChatNotificationItem) => void;
  onDismiss: () => void;
}

export function NotificationToast({
  item,
  onOpen,
  onDismiss,
}: NotificationToastProps) {
  if (!item) return null;
  const title = item.session.label ?? item.session.title ?? item.session.key;

  return (
    <div style={styles.toastWrap} role="status" aria-live="polite">
      <div
        role="button"
        tabIndex={0}
        onClick={() => onOpen(item)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpen(item);
          }
        }}
        style={styles.toastCard}
        title="Clique para abrir esta sessão"
      >
        <div style={styles.toastAvatar}>{item.agent.emoji ?? '🤖'}</div>
        <div style={styles.toastBody}>
          <div style={styles.toastHeader}>
            <span style={styles.toastAgent}>{item.agent.name}</span>
            <span style={styles.toastSession} title={title}>
              · {title}
            </span>
          </div>
          <div style={styles.toastPreview}>
            {item.session.lastMessagePreview ?? 'Nova mensagem no chat'}
          </div>
          <div style={styles.toastHint}>
            <MessageSquare size={11} color="#38bdf8" />
            <span>Clique para abrir a conversa</span>
          </div>
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDismiss();
          }}
          style={styles.toastClose}
          aria-label="Dispensar notificação"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  bellWrap: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
  },
  bellBtn: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '34px',
    height: '34px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    cursor: 'pointer',
  },
  bellBtnActive: {
    borderColor: '#0284c7',
    backgroundColor: '#082f49',
  },
  badge: {
    position: 'absolute',
    top: '-5px',
    right: '-5px',
    minWidth: '18px',
    height: '18px',
    padding: '0 5px',
    borderRadius: '999px',
    backgroundColor: '#dc2626',
    color: '#ffffff',
    fontSize: '10px',
    fontWeight: 700,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: '2px solid #0c0c0f',
  },
  popover: {
    position: 'absolute',
    top: 'calc(100% + 8px)',
    right: 0,
    zIndex: 70,
    width: '360px',
    maxWidth: 'calc(100vw - 24px)',
    backgroundColor: '#111114',
    border: '1px solid #27272a',
    borderRadius: '12px',
    boxShadow: '0 18px 48px rgba(0, 0, 0, 0.65)',
    overflow: 'hidden',
  },
  popoverHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '10px 14px',
    borderBottom: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  popoverTitle: {
    fontSize: '13px',
    fontWeight: 700,
    color: '#f4f4f5',
  },
  clearBtn: {
    padding: '3px 8px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#a1a1aa',
    fontSize: '11px',
    cursor: 'pointer',
  },
  empty: {
    padding: '18px 14px',
    fontSize: '12px',
    lineHeight: 1.5,
    color: '#71717a',
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '360px',
    overflowY: 'auto',
  },
  item: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
    padding: '10px 14px',
    border: 'none',
    borderBottom: '1px solid #18181b',
    backgroundColor: 'transparent',
    color: '#f4f4f5',
    textAlign: 'left',
    cursor: 'pointer',
    width: '100%',
  },
  avatar: {
    width: '30px',
    height: '30px',
    borderRadius: '8px',
    backgroundColor: '#18181b',
    border: '1px solid #27272a',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '15px',
    flexShrink: 0,
  },
  itemBody: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
  },
  itemTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
  },
  itemTitle: {
    fontSize: '12.5px',
    fontWeight: 600,
    color: '#f4f4f5',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  itemTime: {
    fontSize: '10.5px',
    color: '#71717a',
    flexShrink: 0,
  },
  itemPreview: {
    fontSize: '11.5px',
    color: '#a1a1aa',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  toastWrap: {
    position: 'fixed',
    right: '18px',
    bottom: '18px',
    zIndex: 80,
    maxWidth: '380px',
    width: 'calc(100vw - 36px)',
  },
  toastCard: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
    padding: '12px 14px',
    borderRadius: '12px',
    border: '1px solid #0284c7',
    backgroundColor: '#0c1926',
    boxShadow: '0 14px 40px rgba(0, 0, 0, 0.65)',
    cursor: 'pointer',
  },
  toastAvatar: {
    width: '32px',
    height: '32px',
    borderRadius: '9px',
    backgroundColor: '#082f49',
    border: '1px solid #0369a1',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '16px',
    flexShrink: 0,
  },
  toastBody: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
  },
  toastHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    minWidth: 0,
  },
  toastAgent: {
    fontSize: '12.5px',
    fontWeight: 700,
    color: '#f4f4f5',
    flexShrink: 0,
  },
  toastSession: {
    fontSize: '12px',
    color: '#7dd3fc',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  toastPreview: {
    fontSize: '12px',
    color: '#e4e4e7',
    lineHeight: 1.4,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  toastHint: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    fontSize: '11px',
    color: '#7dd3fc',
    marginTop: '2px',
  },
  toastClose: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    borderRadius: '6px',
    border: 'none',
    backgroundColor: 'transparent',
    color: '#94a3b8',
    cursor: 'pointer',
    flexShrink: 0,
  },
};
