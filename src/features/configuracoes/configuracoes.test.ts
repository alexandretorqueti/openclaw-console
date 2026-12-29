import { describe, it, expect } from 'vitest';
import {
  OpenClawConfigResponseSchema,
  WatchdogStateSchema,
  buildOpenClawBatchUpdates,
  formatSecondsHuman,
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
      modelCount: 1,
    },
    {
      id: 'alibaba',
      api: 'openai-completions',
      timeoutSeconds: 1800,
      modelCount: 2,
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
});
