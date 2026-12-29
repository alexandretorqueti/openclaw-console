import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot } from 'lucide-react';
import {
  AgentSessionSummariesResponseSchema,
  ListarAgentesResponseSchema,
  type AgenteItem,
} from './schema';
import { sortAgentsByRecent } from './order';

interface AgenteSelectProps {
  value: string;
  onChange: (agentId: string) => void;
  recentActivity?: Record<string, number>;
}

export function AgenteSelect({
  value,
  onChange,
  recentActivity,
}: AgenteSelectProps) {
  const [agentes, setAgentes] = useState<AgenteItem[]>([]);
  const [summaryActivity, setSummaryActivity] = useState<Record<string, number>>(
    {},
  );
  const [erro, setErro] = useState<string | null>(null);

  const valueRef = useRef(value);
  const onChangeRef = useRef(onChange);
  const recentActivityRef = useRef(recentActivity);
  useEffect(() => {
    valueRef.current = value;
    onChangeRef.current = onChange;
    recentActivityRef.current = recentActivity;
  }, [value, onChange, recentActivity]);

  useEffect(() => {
    let ativo = true;
    const controller = new AbortController();

    async function carregar() {
      try {
        const res = await fetch('/api/agentes', { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = ListarAgentesResponseSchema.parse(await res.json());
        if (!ativo) return;

        setAgentes(data.agents);

        const activity: Record<string, number> = {};
        if (data.agents.length > 0) {
          try {
            const query = data.agents
              .map((ag) => encodeURIComponent(ag.id))
              .join(',');
            const summaryRes = await fetch(
              `/api/sessions/summary?agentId=${query}`,
              { signal: controller.signal },
            );
            if (summaryRes.ok) {
              const parsedSummary = AgentSessionSummariesResponseSchema.safeParse(
                await summaryRes.json(),
              );
              if (ativo && parsedSummary.success) {
                for (const item of parsedSummary.data.summaries) {
                  if (item.latestActivityAt) {
                    activity[item.agentId] = item.latestActivityAt;
                  }
                }
                setSummaryActivity((current) => ({ ...current, ...activity }));
              }
            }
          } catch (summaryErr: unknown) {
            if ((summaryErr as { name?: string })?.name === 'AbortError') return;
          }
        }

        if (!ativo) return;

        const merged: Record<string, number> = { ...activity };
        const live = recentActivityRef.current;
        if (live) {
          for (const [id, ts] of Object.entries(live)) {
            if (ts > (merged[id] ?? 0)) merged[id] = ts;
          }
        }

        const ordered = sortAgentsByRecent(data.agents, merged);
        if (!valueRef.current && ordered.length > 0) {
          onChangeRef.current(ordered[0].id);
        }
      } catch (err: unknown) {
        if (ativo && (err as { name?: string })?.name !== 'AbortError') {
          console.error('[AgenteSelect]', err);
          setErro('Erro ao carregar agentes');
        }
      }
    }

    void carregar();
    return () => {
      ativo = false;
      controller.abort();
    };
  }, []);

  const orderedAgents = useMemo(() => {
    const merged: Record<string, number> = { ...summaryActivity };
    if (recentActivity) {
      for (const [id, ts] of Object.entries(recentActivity)) {
        if (ts > (merged[id] ?? 0)) {
          merged[id] = ts;
        }
      }
    }
    return sortAgentsByRecent(agentes, merged);
  }, [agentes, summaryActivity, recentActivity]);

  return (
    <div style={styles.box}>
      <Bot size={16} color="#38bdf8" />
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={styles.select}
        aria-label="Selecionar agente"
      >
        {erro && <option value="">{erro}</option>}
        {orderedAgents.map((ag) => (
          <option key={ag.id} value={ag.id} style={styles.option}>
            {ag.emoji ? `${ag.emoji} ` : ''}
            {ag.name}
          </option>
        ))}
      </select>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  box: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid #38bdf844',
    backgroundColor: '#18181b',
    width: '100%',
    minWidth: 0,
    overflow: 'hidden',
  },
  select: {
    flex: 1,
    minWidth: 0,
    width: '100%',
    background: 'transparent',
    border: 'none',
    outline: 'none',
    color: '#f4f4f5',
    fontSize: '14px',
    fontWeight: 500,
    cursor: 'pointer',
  },
  option: {
    backgroundColor: '#18181b',
    color: '#f4f4f5',
  },
};
