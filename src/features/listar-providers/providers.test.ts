import { describe, it, expect } from 'vitest';
import {
  ProvidersResponseSchema,
  formatBytes,
  formatCompactTokens,
  parseParamValue,
  parseRunSession,
  resolveRunTokPerSec,
  sortProviders,
  type ProviderInfo,
} from './schema';

describe('contrato e helpers listar-providers', () => {
  it('valida uma resposta completa de /api/providers', () => {
    const sample = {
      providers: [
        {
          id: 'vllm',
          api: 'openai-completions',
          baseUrl: 'http://vllm:8000/v1',
          kind: 'container',
          reachable: true,
          container: {
            name: 'openclaw-vllm',
            image: 'vllm/vllm-openai:latest',
            state: 'running',
            status: 'Up 14 minutes',
            health: 'healthy',
          },
          activity: {
            activeRuns: 1,
            sessionsUsing: 3,
            usedTokens: 12000,
            windowTokens: 65536,
            approxTokPerSec: 42.5,
            kvPct: 38.2,
          },
          runs: [
            {
              sessionKey: 'agent:main:dashboard:chat-1',
              agentId: 'main',
              modelRef: 'vllm/gpt-oss-20b',
              state: 'running',
              startedAt: 1735240000000,
              approxTokPerSec: 42.5,
              usedTokens: 12000,
              windowTokens: 65536,
            },
          ],
          models: [
            {
              id: 'gpt-oss-20b',
              alias: 'GPT OSS 20B',
              loaded: true,
              location: 'vram',
              sizeBytes: 12_884_901_888,
              contextWindow: 65536,
              params: { temperature: 0.7, max_tokens: 4096 },
              busy: true,
            },
          ],
        },
      ],
      docker: { available: true },
      checkedAt: 1735240010000,
    };

    expect(ProvidersResponseSchema.safeParse(sample).success).toBe(true);
  });

  it('ordena providers com sessões rodando primeiro, depois ativos e por fim alfabético', () => {
    const list: ProviderInfo[] = [
      { id: 'zeta', kind: 'container', reachable: false, models: [] },
      { id: 'beta', kind: 'cloud', reachable: true, models: [] },
      {
        id: 'gamma',
        kind: 'container',
        reachable: true,
        models: [],
        runs: [
          { sessionKey: 'agent:main:chat:1', state: 'running' },
        ],
      },
      { id: 'alfa', kind: 'host-process', reachable: true, models: [] },
    ];

    expect(sortProviders(list).map((p) => p.id)).toEqual([
      'gamma',
      'alfa',
      'beta',
      'zeta',
    ]);
  });

  it('converte valores de parâmetros de runtime corretamente', () => {
    expect(parseParamValue('null')).toBe(null);
    expect(parseParamValue('true')).toBe(true);
    expect(parseParamValue('false')).toBe(false);
    expect(parseParamValue('0.7')).toBe(0.7);
    expect(parseParamValue('4096')).toBe(4096);
    expect(parseParamValue('auto')).toBe('auto');
  });

  it('extrai agente/label da sessionKey e formata bytes e tokens', () => {
    expect(parseRunSession('agent:jarbas:dashboard:chat-01')).toEqual({
      agent: 'jarbas',
      label: 'dashboard:chat-01',
    });
    expect(formatBytes(2 * 1024 ** 3)).toBe('2.0 GB');
    expect(formatCompactTokens(65536)).toBe('64k');
  });

  it('calcula exibição de t/s por sessão com fallback para throughput do provider', () => {
    const provider: ProviderInfo = {
      id: 'llama-gpu-qwen4',
      kind: 'container',
      reachable: true,
      models: [],
      activity: {
        activeRuns: 2,
        sessionsUsing: 5,
        usedTokens: 1000,
        windowTokens: 65536,
        approxTokPerSec: 40,
      },
      runs: [
        { sessionKey: 'agent:main:chat:1', state: 'running', approxTokPerSec: 23.4 },
        { sessionKey: 'agent:jarbas:chat:2', state: 'running', approxTokPerSec: null },
      ],
    };

    const direct = resolveRunTokPerSec(provider.runs![0], provider);
    expect(direct.value).toBe(23.4);
    expect(direct.label).toBe('23.4 t/s');
    expect(direct.estimated).toBe(false);

    const estimated = resolveRunTokPerSec(provider.runs![1], provider);
    expect(estimated.value).toBe(20);
    expect(estimated.label).toBe('≈20 t/s');
    expect(estimated.estimated).toBe(true);

    const idle = resolveRunTokPerSec(
      { sessionKey: 'agent:main:chat:3', state: 'finished', approxTokPerSec: null },
      provider,
    );
    expect(idle.value).toBeNull();
    expect(idle.label).toBe('— t/s');
  });
});
