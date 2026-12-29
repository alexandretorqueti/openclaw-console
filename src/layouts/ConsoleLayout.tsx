import { useState, type ReactNode } from 'react';
import {
  Activity,
  Bot,
  CalendarClock,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Server,
  Settings,
  Terminal,
} from 'lucide-react';

interface ConsoleLayoutProps {
  activeNav: string;
  onSelectNav: (nav: string) => void;
  title: string;
  headerRight?: ReactNode;
  children: ReactNode;
}

const NAV_ITEMS = [
  { id: 'sessoes', label: 'Sessões', icon: MessageSquare },
  { id: 'providers', label: 'Providers', icon: Server },
  { id: 'conexoes', label: 'Conexões', icon: Plug },
  { id: 'agentes', label: 'Agentes', icon: Bot },
  { id: 'agendamentos', label: 'Agendamentos', icon: CalendarClock },
  { id: 'atividade', label: 'Atividade', icon: Activity },
  { id: 'configuracoes', label: 'Configurações', icon: Settings },
];

export function ConsoleLayout({
  activeNav,
  onSelectNav,
  title,
  headerRight,
  children,
}: ConsoleLayoutProps) {
  const [collapsed, setCollapsed] = useState(true);

  return (
    <div
      style={{
        ...styles.shell,
        gridTemplateColumns: collapsed
          ? '60px minmax(0, 1fr)'
          : '180px minmax(0, 1fr)',
      }}
    >
      <aside
        style={{
          ...styles.sidebar,
          padding: collapsed ? '12px 8px' : '14px 10px',
        }}
      >
        <div
          style={{
            ...styles.brandRow,
            justifyContent: collapsed ? 'center' : 'space-between',
          }}
        >
          <div style={styles.brand} title="painel">
            <Terminal size={18} color="#38bdf8" />
            {!collapsed && <span style={styles.brandText}>painel</span>}
          </div>

          {!collapsed && (
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              style={styles.toggleBtn}
              title="Minimizar menu"
              aria-label="Minimizar menu"
            >
              <PanelLeftClose size={15} />
            </button>
          )}
        </div>

        <nav style={styles.nav} aria-label="Menu principal">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectNav(item.id)}
                title={item.label}
                aria-label={item.label}
                aria-current={active ? 'page' : undefined}
                style={{
                  ...styles.navItem,
                  ...(collapsed ? styles.navItemCollapsed : {}),
                  ...(active ? styles.navItemActive : {}),
                }}
              >
                <Icon size={17} color={active ? '#38bdf8' : 'currentColor'} />
                {!collapsed && <span>{item.label}</span>}
              </button>
            );
          })}
        </nav>

        {collapsed && (
          <div style={styles.footerCollapsed}>
            <button
              type="button"
              onClick={() => setCollapsed(false)}
              style={styles.toggleBtn}
              title="Expandir menu"
              aria-label="Expandir menu"
            >
              <PanelLeftOpen size={16} />
            </button>
          </div>
        )}
      </aside>

      <div style={styles.main}>
        <header style={styles.header}>
          <h1 style={styles.title} title={title}>
            {title}
          </h1>
          {headerRight && <div style={styles.headerRight}>{headerRight}</div>}
        </header>

        <section style={styles.content}>{children}</section>
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  shell: {
    display: 'grid',
    width: '100vw',
    height: '100vh',
    overflow: 'hidden',
    backgroundColor: '#09090b',
    color: '#f4f4f5',
  },
  sidebar: {
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
    borderRight: '1px solid #27272a',
    backgroundColor: '#111114',
    minWidth: 0,
    overflowY: 'auto',
  },
  brandRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    minHeight: '28px',
  },
  brand: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '4px 6px',
  },
  brandText: {
    fontSize: '15px',
    fontWeight: 700,
    color: '#f4f4f5',
  },
  toggleBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '30px',
    height: '30px',
    borderRadius: '8px',
    border: '1px solid transparent',
    backgroundColor: 'transparent',
    color: '#a1a1aa',
    cursor: 'pointer',
    flexShrink: 0,
  },
  nav: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    flex: 1,
  },
  navItem: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid transparent',
    backgroundColor: 'transparent',
    color: '#a1a1aa',
    fontSize: '13px',
    fontWeight: 500,
    cursor: 'pointer',
    textAlign: 'left',
  },
  navItemCollapsed: {
    justifyContent: 'center',
    padding: '9px 0',
  },
  navItemActive: {
    backgroundColor: '#18181b',
    borderColor: '#0369a166',
    color: '#f4f4f5',
  },
  footerCollapsed: {
    display: 'flex',
    justifyContent: 'center',
    paddingTop: '8px',
    borderTop: '1px solid #27272a',
  },
  main: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    minHeight: 0,
    height: '100%',
    overflow: 'hidden',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    height: '52px',
    padding: '0 16px',
    borderBottom: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
    flexShrink: 0,
    minWidth: 0,
  },
  headerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexShrink: 0,
  },
  title: {
    margin: 0,
    fontSize: '15px',
    fontWeight: 600,
    color: '#f4f4f5',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  content: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    padding: '12px 16px',
    overflow: 'hidden',
  },
};
