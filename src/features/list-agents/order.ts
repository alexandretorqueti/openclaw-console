import type { AgentItem } from './schema';

function toMs(ts?: number): number {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts < 10_000_000_000 ? ts * 1000 : ts;
}

/**
 * Ordena agentes pela última atividade mais recente primeiro;
 * empates preservam a ordem original retornada pela API.
 */
export function sortAgentsByRecent(
  agents: AgentItem[],
  agentLastActivity: Record<string, number>,
): AgentItem[] {
  const sorted = [...agents];
  sorted.sort(
    (a, b) => toMs(agentLastActivity[b.id]) - toMs(agentLastActivity[a.id]),
  );
  return sorted;
}
