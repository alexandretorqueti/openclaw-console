import { describe, it, expect } from 'vitest';
import {
  OpenClawConfigResponseSchema,
  WatchdogStateSchema,
  buildOpenClawBatchUpdates,
  formatSecondsHuman,
  formatTokensHuman,
  type OpenClawConfigResponse,
  type UpdateOpenClawConfigRequest,
} from './schema';

const sampleConfig: OpenClawConfigResponse = {
  maxConcurrent: 8,
  timeoutSeconds: 10800,
  primaryModel: 'llama-gpu-qwen4/qwen4-35b-a3b',
  fallbackModels: ['alibaba/qwen3.8-flash'],
  imageModel: 'llama-gpu-qwen4/qwen4-35b-a3b',
  toolResultMaxChars: 100000,
  userTimezone: 'America/Sao_Paulo',
  compaction: {
    model: 'llama-gpu-qwen4/qwen4-35b-a3b',
    timeoutSeconds: 900,
    reserveTokensFloor: 45000,
    maxActiveTranscriptBytes: '12mb',
    midTurnPrecheckEnabled: true,
    notifyUser: true,
    truncateAfterCompaction: true,
  },
  providers: [
    {
      id: 'llama-gpu-qwen4',
      api: 'openai-completions',
      baseUrl: 'http://vllm:8000/v1',
      timeoutSeconds: 10800,
      contextWindow: 262144,
      maxTokens: 8192,
      modelCount: 1,
      models: [
        {
          index: 0,
          id: 'qwen4-35b-a3b',
          name: 'Qwen4 GPU',
          contextWindow: 262144,
          maxTokens: 8192,
        },
      ],
    },
    {
      id: 'alibaba',
      api: 'openai-completions',
      timeoutSeconds: 1800,
      modelCount: 2,
      models: [
        {
          index: 0,
          id: 'qwen4-max',
          contextWindow: 262144,
          maxTokens: 16384,
        },
        {
          index: 1,
          id: 'qwen3.8-flash',
          contextWindow: 262144,
          maxTokens: 16384,
        },
      ],
    },
  ],
  models: [
    { ref: 'llama-gpu-qwen4/qwen4-35b-a3b', alias: 'Qwen4 GPU' },
    { ref: 'alibaba/qwen3.8-flash', alias: 'Qwen3.8 Flash' },
  ],
};

describe('configuracoes (OpenClaw + Guardião)', () => {
  it('valida resposta de /api/openclaw-config', () => {
    expect(OpenClawConfigResponseSchema.safeParse(sampleConfig).success).toBe(
      true,
    );
  });

  it('gera apenas o diff mínimo em buildOpenClawBatchUpdates e ignora providers desconhecidos', () => {
    const next: UpdateOpenClawConfigRequest = {
      maxConcurrent: 10,
      timeoutSeconds: 10800,
      primaryModel: 'llama-gpu-qwen4/qwen4-35b-a3b',
      fallbackModels: ['alibaba/qwen3.8-flash'],
      imageModel: 'llama-gpu-qwen4/qwen4-35b-a3b',
      toolResultMaxChars: 100000,
      userTimezone: 'America/Sao_Paulo',
      compaction: { ...sampleConfig.compaction, timeoutSeconds: 1200 },
      providerTimeouts: {
        'llama-gpu-qwen4': 10800,
        alibaba: 3600,
        inexistente: 999,
      },
    };

    const { updates, unsetPaths } = buildOpenClawBatchUpdates(
      sampleConfig,
      next,
    );
    expect(unsetPaths).toEqual([]);
    expect(updates).toEqual([
      { path: 'agents.defaults.maxConcurrent', value: 10 },
      { path: 'agents.defaults.compaction.timeoutSeconds', value: 1200 },
      { path: 'models.providers.alibaba.timeoutSeconds', value: 3600 },
    ]);
  });

  it('gera unsetPath quando timeout de provider é limpo', () => {
    const next: UpdateOpenClawConfigRequest = {
      maxConcurrent: 8,
      timeoutSeconds: 10800,
      primaryModel: 'llama-gpu-qwen4/qwen4-35b-a3b',
      fallbackModels: ['alibaba/qwen3.8-flash'],
      imageModel: 'llama-gpu-qwen4/qwen4-35b-a3b',
      toolResultMaxChars: 100000,
      userTimezone: 'America/Sao_Paulo',
      compaction: { ...sampleConfig.compaction },
      providerTimeouts: {
        'llama-gpu-qwen4': 10800,
        alibaba: null,
      },
    };

    const { updates, unsetPaths } = buildOpenClawBatchUpdates(
      sampleConfig,
      next,
    );
    expect(updates).toEqual([]);
    expect(unsetPaths).toEqual(['models.providers.alibaba.timeoutSeconds']);
  });

  it('formata segundos em formato humano legível e valida WatchdogState', () => {
    expect(formatSecondsHuman(45)).toBe('45s');
    expect(formatSecondsHuman(600)).toBe('10min');
    expect(formatSecondsHuman(1800)).toBe('30min');
    expect(formatSecondsHuman(10800)).toBe('3h');
    expect(formatSecondsHuman(null)).toBe('padrão');
    expect(formatTokensHuman(8192)).toBe('8k');
    expect(formatTokensHuman(262144)).toBe('256k');
    expect(formatTokensHuman(1_000_000)).toBe('1M');
    expect(formatTokensHuman(null)).toBe('padrão');

    const withLimits: UpdateOpenClawConfigRequest = {
      maxConcurrent: 8,
      timeoutSeconds: 10800,
      primaryModel: 'llama-gpu-qwen4/qwen4-35b-a3b',
      fallbackModels: ['alibaba/qwen3.8-flash'],
      imageModel: 'llama-gpu-qwen4/qwen4-35b-a3b',
      toolResultMaxChars: 100000,
      userTimezone: 'America/Sao_Paulo',
      compaction: { ...sampleConfig.compaction },
      providerTimeouts: { 'llama-gpu-qwen4': 10800, alibaba: 1800 },
      modelLimits: {
        'llama-gpu-qwen4/qwen4-35b-a3b': {
          contextWindow: 262144,
          maxTokens: 32768,
        },
        'alibaba/qwen3.8-flash': {
          contextWindow: 131072,
          maxTokens: null,
        },
      },
    };
    const limitsDiff = buildOpenClawBatchUpdates(sampleConfig, withLimits);
    expect(limitsDiff.updates).toEqual([
      {
        path: 'models.providers.llama-gpu-qwen4.models.0.maxTokens',
        value: 32768,
      },
      {
        path: 'models.providers.llama-gpu-qwen4.maxTokens',
        value: 32768,
      },
      {
        path: 'models.providers.alibaba.models.1.contextWindow',
        value: 131072,
      },
    ]);
    expect(limitsDiff.unsetPaths).toEqual([
      'models.providers.alibaba.models.1.maxTokens',
    ]);

    expect(
      WatchdogStateSchema.safeParse({
        config: {
          loopControlEnabled: true,
          loopRepeats: 3,
          errorResumeEnabled: true,
          contextGuardEnabled: true,
          contextMaxResultChars: 20000,
        },
        recent: [],
      }).success,
    ).toBe(true);
  });

  // (Fantasmas E — Desvio 1b, subtarefa 5) campo `managed` no contrato do estado do Guardião.
  it('WatchdogEvent exige managed booleano; só true exibe badge na UI', () => {
    const config = {
      loopControlEnabled: true,
      loopRepeats: 3,
      errorResumeEnabled: true,
      contextGuardEnabled: true,
      contextMaxResultChars: 20000,
    };
    const baseEvent = {
      sessionKey: 'agent:motor:task-p19-1443',
      action: 'loop-detected',
      reason: 'sessão criada pelo Motor v3 — ação suprimida',
      at: 1_767_000_000_000,
    };

    // managed presente (true/false) → parse OK; é o que o BFF devolve após enriquecimento.
    for (const managed of [true, false]) {
      expect(
        WatchdogStateSchema.safeParse({ config, recent: [{ ...baseEvent, managed }] }).success,
      ).toBe(true);
    }

    // managed ausente / não booleano → recusa (contrato explícito, payload sem o campo é rejeitado
    // e a camada HTTP da fatia normaliza antes de chegar aqui).
    expect(
      WatchdogStateSchema.safeParse({ config, recent: [{ ...baseEvent }] }).success,
    ).toBe(false);
    expect(
      WatchdogStateSchema.safeParse({ config, recent: [{ ...baseEvent, managed: 'sim' }] }).success,
    ).toBe(false);
  });
});
