import { useEffect, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  Download,
  Pause,
  Play,
  Trash2,
  X,
} from 'lucide-react';
import { streamProviderLogs, type ProviderLogLine } from './api';
import { parseRunSession, type ProviderInfo } from './schema';

const THROUGHPUT_RE = /Avg generation throughput:\s*([\d.]+)/;
const MAX_LOG_LINES = 1_500;
const MAX_SPARK_POINTS = 90;

interface ProviderLogsDrawerProps {
  provider: ProviderInfo;
  initialRunKey?: string;
  onClose: () => void;
}

function fmtClock(ts?: number): string {
  return ts ? new Date(ts).toLocaleTimeString('pt-BR', { hour12: false }) : '';
}

function Sparkline({ points }: { points: number[] }) {
  if (points.length < 2) return null;
  const width = 132;
  const height = 28;
  const max = Math.max(...points);
  const min = Math.min(...points);
  const span = max - min || 1;
  const path = points
    .map((value, index) => {
      const x = (index / (points.length - 1)) * width;
      const y = height - 3 - ((value - min) / span) * (height - 6);
      return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width={width} height={height} role="img" aria-label="throughput (tok/s)">
      <path d={path} fill="none" stroke="#34d399" strokeWidth={1.6} />
    </svg>
  );
}

export function ProviderLogsDrawer({
  provider,
  initialRunKey,
  onClose,
}: ProviderLogsDrawerProps) {
  const [lines, setLines] = useState<ProviderLogLine[]>([]);
  const [containerName, setContainerName] = useState<string | undefined>(
    provider.container?.name,
  );
  const [status, setStatus] = useState<
    'conectando' | 'ao vivo' | 'encerrado' | 'erro'
  >('conectando');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [follow, setFollow] = useState(true);
  const [points, setPoints] = useState<number[]>([]);
  const [selectedRunKey, setSelectedRunKey] = useState<string | null>(
    initialRunKey ?? null,
  );

  const pausedRef = useRef(paused);
  const followRef = useRef(follow);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    pausedRef.current = paused;
    followRef.current = follow;
  }, [paused, follow]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    void streamProviderLogs(
      provider.id,
      {
        onMeta: (meta) => {
          if (cancelled) return;
          setStatus('ao vivo');
          if (meta.container) setContainerName(meta.container);
        },
        onLine: (line) => {
          if (cancelled || pausedRef.current) return;
          setLines((curr) =>
            curr.length >= MAX_LOG_LINES
              ? [...curr.slice(curr.length - MAX_LOG_LINES + 1), line]
              : [...curr, line],
          );
          const match = THROUGHPUT_RE.exec(line.text);
          if (match) {
            setPoints((curr) =>
              [...curr, Number.parseFloat(match[1])].slice(-MAX_SPARK_POINTS),
            );
          }
        },
        onError: (message) => {
          if (cancelled) return;
          setStatus('erro');
          setErrorText(message);
        },
        onEnd: () => {
          if (cancelled) return;
          setStatus((curr) => (curr === 'erro' ? curr : 'encerrado'));
        },
      },
      controller.signal,
    ).catch((err: unknown) => {
      if (cancelled || controller.signal.aborted) return;
      setStatus('erro');
      setErrorText(err instanceof Error ? err.message : String(err));
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [provider.id]);

  useEffect(() => {
    if (followRef.current && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [lines]);

  const runs = provider.runs ?? [];
  const selectedRun =
    runs.find((run) => run.sessionKey === selectedRunKey) ?? null;

  const [fallbackNow] = useState(() => Date.now());
  const logWindow = selectedRun
    ? {
        start:
          (selectedRun.startedAt ??
            (selectedRun.lastActivityAt ?? fallbackNow) - 60_000) - 2_000,
        end:
          selectedRun.state === 'finished' && selectedRun.endedAt
            ? selectedRun.endedAt + 2_000
            : null,
      }
    : null;

  const shownLines = logWindow
    ? lines.filter(
        (line) =>
          line.ts !== undefined &&
          line.ts >= logWindow.start &&
          (logWindow.end === null || line.ts <= logWindow.end),
      )
    : lines;

  function handleDownload() {
    const text = shownLines
      .map((line) => `${fmtClock(line.ts)} [${line.stream}] ${line.text}`)
      .join('\n');
    const url = URL.createObjectURL(
      new Blob([text], { type: 'text/plain;charset=utf-8' }),
    );
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${provider.id}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
  }

  const lastPoint = points[points.length - 1];

  return (
    <div
      style={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside style={styles.drawer}>
        <div style={styles.header}>
          <div style={styles.titleRow}>
            <span style={styles.title}>Logs · {provider.id}</span>
            {containerName && (
              <span style={styles.containerTag}>{containerName}</span>
            )}
            <span
              style={{
                ...styles.statusBadge,
                ...(status === 'ao vivo'
                  ? styles.statusLive
                  : status === 'erro'
                    ? styles.statusErr
                    : styles.statusIdle),
              }}
            >
              {status === 'conectando' ? 'conectando…' : status}
            </span>
            {paused && <span style={styles.pausedBadge}>congelado</span>}
          </div>

          <div style={styles.actions}>
            {points.length > 1 && (
              <div
                style={styles.sparkWrap}
                title="Throughput reportado pelo log do vLLM"
              >
                <Sparkline points={points} />
                <span style={styles.sparkVal}>{lastPoint?.toFixed(1)} tok/s</span>
              </div>
            )}

            <button
              type="button"
              onClick={() => setPaused((v) => !v)}
              style={styles.iconBtn}
              title={paused ? 'Retomar captura' : 'Congelar tela'}
            >
              {paused ? <Play size={14} /> : <Pause size={14} />}
            </button>
            <button
              type="button"
              onClick={() => setFollow((v) => !v)}
              style={{
                ...styles.iconBtn,
                color: follow ? '#34d399' : '#a1a1aa',
                borderColor: follow ? '#065f46' : '#27272a',
              }}
              title={follow ? 'Rolagem automática ligada' : 'Rolagem livre'}
            >
              <ArrowDownToLine size={14} />
            </button>
            <button
              type="button"
              onClick={() => {
                setLines([]);
                setPoints([]);
                setErrorText(null);
              }}
              style={styles.iconBtn}
              title="Limpar terminal"
            >
              <Trash2 size={14} />
            </button>
            <button
              type="button"
              onClick={handleDownload}
              style={styles.iconBtn}
              title="Baixar .log"
            >
              <Download size={14} />
            </button>
            <button
              type="button"
              onClick={onClose}
              style={styles.iconBtn}
              title="Fechar"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {errorText && <div style={styles.errorBanner}>{errorText}</div>}

        {runs.length > 0 && (
          <div style={styles.runFilterBar}>
            <span style={styles.filterLabel}>Janela:</span>
            <button
              type="button"
              onClick={() => setSelectedRunKey(null)}
              style={{
                ...styles.filterChip,
                ...(selectedRunKey === null ? styles.filterChipActive : {}),
              }}
            >
              Tudo
            </button>
            {runs.slice(0, 8).map((run) => {
              const { agent, label } = parseRunSession(run.sessionKey, run.agentId);
              const active = run.sessionKey === selectedRunKey;
              const shortLabel =
                label.length > 24 ? `${label.slice(0, 24)}…` : label;
              return (
                <button
                  key={run.sessionKey}
                  type="button"
                  onClick={() => setSelectedRunKey(run.sessionKey)}
                  style={{
                    ...styles.filterChip,
                    ...(active
                      ? styles.filterChipActive
                      : run.state === 'running'
                        ? styles.filterChipRunning
                        : {}),
                  }}
                >
                  {run.state === 'running' ? '● ' : ''}
                  {agent ? `${agent} · ` : ''}
                  {shortLabel}
                </button>
              );
            })}
            {logWindow && (
              <span style={styles.lineCount}>
                {shownLines.length} linha(s) na janela
              </span>
            )}
          </div>
        )}

        <div ref={bodyRef} style={styles.terminal}>
          {shownLines.length === 0 ? (
            <div style={styles.empty}>
              {logWindow
                ? 'Nenhuma linha do container registrada na janela desta chamada.'
                : status === 'erro'
                  ? 'Sem linhas (stream indisponível).'
                  : 'Aguardando saída do container…'}
            </div>
          ) : (
            shownLines.map((line, idx) => (
              <div
                key={idx}
                style={{
                  ...styles.logLine,
                  color: line.stream === 'stderr' ? '#fca5a5' : '#d4d4d8',
                }}
              >
                {line.ts !== undefined && (
                  <span style={styles.logTs}>{fmtClock(line.ts)} </span>
                )}
                <span>{line.text}</span>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  backdrop: {
    position: 'fixed',
    inset: 0,
    zIndex: 60,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    display: 'flex',
    justifyContent: 'flex-end',
  },
  drawer: {
    width: 'min(780px, 100vw)',
    height: '100%',
    backgroundColor: '#09090b',
    borderLeft: '1px solid #27272a',
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    flexWrap: 'wrap',
    padding: '12px 16px',
    borderBottom: '1px solid #27272a',
    backgroundColor: '#111114',
    flexShrink: 0,
  },
  titleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  title: {
    fontSize: '14px',
    fontWeight: 600,
    color: '#f4f4f5',
  },
  containerTag: {
    fontSize: '11px',
    padding: '2px 7px',
    borderRadius: '6px',
    backgroundColor: '#18181b',
    border: '1px solid #27272a',
    color: '#a1a1aa',
    fontFamily: 'monospace',
  },
  statusBadge: {
    fontSize: '11px',
    fontWeight: 600,
    padding: '2px 8px',
    borderRadius: '999px',
  },
  statusLive: {
    backgroundColor: '#052e16',
    border: '1px solid #15803d',
    color: '#86efac',
  },
  statusErr: {
    backgroundColor: '#2a1215',
    border: '1px solid #991b1b',
    color: '#fca5a5',
  },
  statusIdle: {
    backgroundColor: '#18181b',
    border: '1px solid #27272a',
    color: '#a1a1aa',
  },
  pausedBadge: {
    fontSize: '11px',
    padding: '2px 7px',
    borderRadius: '999px',
    backgroundColor: '#422006',
    border: '1px solid #a16207',
    color: '#fde047',
  },
  actions: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
  },
  sparkWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '2px 8px',
    borderRadius: '8px',
    backgroundColor: '#0c0c0f',
    border: '1px solid #27272a',
    marginRight: '4px',
  },
  sparkVal: {
    fontSize: '11px',
    fontWeight: 600,
    color: '#34d399',
    fontVariantNumeric: 'tabular-nums',
  },
  iconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '30px',
    height: '30px',
    borderRadius: '7px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    cursor: 'pointer',
  },
  errorBanner: {
    padding: '8px 16px',
    backgroundColor: '#2a1215',
    borderBottom: '1px solid #7f1d1d',
    color: '#fca5a5',
    fontSize: '12px',
  },
  runFilterBar: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
    padding: '8px 16px',
    borderBottom: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
    flexShrink: 0,
  },
  filterLabel: {
    fontSize: '11px',
    color: '#71717a',
    marginRight: '2px',
  },
  filterChip: {
    padding: '3px 9px',
    borderRadius: '999px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    fontSize: '11px',
    cursor: 'pointer',
  },
  filterChipActive: {
    borderColor: '#0284c7',
    backgroundColor: '#082f49',
    color: '#bae6fd',
  },
  filterChipRunning: {
    borderColor: '#15803d',
    color: '#86efac',
  },
  lineCount: {
    fontSize: '11px',
    color: '#71717a',
    marginLeft: 'auto',
  },
  terminal: {
    flex: 1,
    overflowY: 'auto',
    padding: '12px 16px',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '12px',
    lineHeight: 1.5,
    backgroundColor: '#070709',
  },
  empty: {
    color: '#71717a',
    fontSize: '12px',
  },
  logLine: {
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  logTs: {
    color: '#52525b',
    userSelect: 'none',
  },
};
