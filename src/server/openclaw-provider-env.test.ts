import { describe, expect, it } from 'vitest';
import type { UpdateOpenClawConfigRequest } from '../features/configuracoes/schema.ts';
import { parseOpenClawConfigFromRoot } from './openclaw-config-api.ts';
import {
  applyBatchUpdatesToObject,
  parseProviderEnvFile,
  patchProviderEnvForChannel,
  patchProviderEnvForOpenClawConfig,
} from './openclaw-provider-env.ts';

const SAMPLE_JSON = {
  gateway: { port: 18789 },
  agents: {
    defaults: {
      maxConcurrent: 3,
      timeoutSeconds: 10800,
      model: {
        primary: 'llama-gpu-qwen4/qwen4-35b-a3b',
        fallbacks: ['alibaba/qwen3.8-flash'],
      },
      imageModel: 'llama-gpu-qwen4/qwen4-35b-a3b',
      contextLimits: {
        toolResultMaxChars: 100000,
      },
      userTimezone: 'America/Sao_Paulo',
      compaction: {
        model: 'llama-gpu-qwen4/qwen4-35b-a3b',
        timeoutSeconds: 900,
        reserveTokensFloor: 45000,
        maxActiveTranscriptBytes: '12mb',
        midTurnPrecheck: { enabled: true },
        notifyUser: true,
        truncateAfterCompaction: true,
      },
      models: {
        'llama-gpu-qwen4/qwen4-35b-a3b': { alias: 'Qwen4 GPU' },
        'alibaba/qwen3.8-flash': { alias: 'Qwen3.8 Flash' },
      },
    },
  },
  models: {
    providers: {
      'llama-gpu-qwen4': {
        api: 'openai-completions',
        baseUrl: 'http://vllm:8000/v1',
        timeoutSeconds: 1200,
        contextWindow: 262144,
        maxTokens: 8192,
        models: [
          {
            id: 'qwen4-35b-a3b',
            name: 'Qwen4 GPU',
            contextWindow: 262144,
            maxTokens: 8192,
          },
        ],
      },
      alibaba: {
        api: 'openai-completions',
        timeoutSeconds: 1800,
        models: [
          { id: 'qwen4-max', contextWindow: 262144, maxTokens: 16384 },
          { id: 'qwen3.8-flash', contextWindow: 262144, maxTokens: 16384 },
        ],
      },
    },
  },
  channels: {
    whatsapp: {
      enabled: true,
      dmPolicy: 'allowlist',
      allowFrom: ['+5511999999999'],
    },
  },
  bindings: [
    {
      match: { channel: 'whatsapp', accountId: '*' },
      agentId: 'admin-global',
    },
  ],
};

function makeEnvFile(json: unknown, prefix = '', suffix = '\n'): string {
  return `${prefix}OPENCLAW_CONFIG_JSON='${JSON.stringify(json, null, 2)}'${suffix}`;
}

describe('openclaw-provider-env sync', () => {
  it('atualiza maxConcurrent, compaction, timeouts, limites de modelo e unsetPaths preservando prefixo/sufixo', () => {
    const rawEnv = makeEnvFile(
      SAMPLE_JSON,
      '# comentario\nOUTRA_VAR=123\n',
      '\nEXTRA_VAR=ok\n',
    );

    const nextInput: UpdateOpenClawConfigRequest = {
      maxConcurrent: 12,
      timeoutSeconds: 7200,
      primaryModel: 'alibaba/qwen3.8-flash',
      fallbackModels: ['llama-gpu-qwen4/qwen4-35b-a3b'],
      imageModel: '',
      toolResultMaxChars: 120000,
      userTimezone: 'America/Sao_Paulo',
      compaction: {
        model: 'alibaba/qwen3.8-flash',
        timeoutSeconds: 1200,
        reserveTokensFloor: 60000,
        maxActiveTranscriptBytes: '16mb',
        midTurnPrecheckEnabled: false,
        notifyUser: false,
        truncateAfterCompaction: true,
      },
      providerTimeouts: {
        'llama-gpu-qwen4': 1200,
        alibaba: null,
      },
      modelLimits: {
        'llama-gpu-qwen4/qwen4-35b-a3b': {
          contextWindow: 131072,
          maxTokens: 16384,
        },
        'alibaba/qwen3.8-flash': {
          contextWindow: 262144,
          maxTokens: null,
        },
      },
    };

    const { content, changed } = patchProviderEnvForOpenClawConfig(
      rawEnv,
      parseOpenClawConfigFromRoot,
      nextInput,
    );

    expect(changed).toBe(true);
    expect(content.startsWith('# comentario\nOUTRA_VAR=123\nOPENCLAW_CONFIG_JSON=\'')).toBe(
      true,
    );
    expect(content.endsWith("'\nEXTRA_VAR=ok\n")).toBe(true);

    const reparsed = parseProviderEnvFile(content);
    const parsedConfig = parseOpenClawConfigFromRoot(reparsed.json);

    expect(parsedConfig.maxConcurrent).toBe(12);
    expect(parsedConfig.timeoutSeconds).toBe(7200);
    expect(parsedConfig.primaryModel).toBe('alibaba/qwen3.8-flash');
    expect(parsedConfig.fallbackModels).toEqual(['llama-gpu-qwen4/qwen4-35b-a3b']);
    expect(parsedConfig.imageModel).toBe('');
    expect(parsedConfig.toolResultMaxChars).toBe(120000);
    expect(parsedConfig.compaction.model).toBe('alibaba/qwen3.8-flash');
    expect(parsedConfig.compaction.timeoutSeconds).toBe(1200);
    expect(parsedConfig.compaction.reserveTokensFloor).toBe(60000);
    expect(parsedConfig.compaction.maxActiveTranscriptBytes).toBe('16mb');
    expect(parsedConfig.compaction.midTurnPrecheckEnabled).toBe(false);
    expect(parsedConfig.compaction.notifyUser).toBe(false);

    const alibaba = parsedConfig.providers.find((p) => p.id === 'alibaba');
    expect(alibaba?.timeoutSeconds).toBeNull();
    expect(alibaba?.models.find((m) => m.id === 'qwen3.8-flash')?.maxTokens).toBeNull();
    expect(alibaba?.models.find((m) => m.id === 'qwen4-max')?.maxTokens).toBe(16384);

    const gpu = parsedConfig.providers.find((p) => p.id === 'llama-gpu-qwen4');
    expect(gpu?.contextWindow).toBe(131072);
    expect(gpu?.maxTokens).toBe(16384);
    expect(gpu?.models[0]?.contextWindow).toBe(131072);
    expect(gpu?.models[0]?.maxTokens).toBe(16384);

    // Gateway e campos não tocados permanecem intactos
    expect((reparsed.json.gateway as { port: number }).port).toBe(18789);
  });

  it('retorna changed=false quando openclaw-provider.env já está sincronizado', () => {
    const rawEnv = makeEnvFile(SAMPLE_JSON);
    const sameInput: UpdateOpenClawConfigRequest = {
      maxConcurrent: 3,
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
      providerTimeouts: {
        'llama-gpu-qwen4': 1200,
        alibaba: 1800,
      },
    };

    const { content, changed } = patchProviderEnvForOpenClawConfig(
      rawEnv,
      parseOpenClawConfigFromRoot,
      sameInput,
    );

    expect(changed).toBe(false);
    expect(content).toBe(rawEnv);
  });

  it('escapa aspa simples como \\u0027 sem quebrar o formato single-quoted do Docker Compose', () => {
    const rawEnv = makeEnvFile(SAMPLE_JSON);
    const { content, changed } = patchProviderEnvForChannel(rawEnv, 'whatsapp', {
      defaultTo: "grupo'teste",
    });

    expect(changed).toBe(true);
    // Só devem existir as duas aspas simples delimitadoras do OPENCLAW_CONFIG_JSON='...'
    const quoteCount = [...content].filter((ch) => ch === "'").length;
    expect(quoteCount).toBe(2);
    expect(content).toContain('\\u0027');

    const reparsed = parseProviderEnvFile(content);
    const whatsapp = (reparsed.json.channels as Record<string, Record<string, unknown>>).whatsapp;
    expect(whatsapp.defaultTo).toBe("grupo'teste");
  });

  it('sincroniza alterações de canal e bindings em openclaw-provider.env', () => {
    const rawEnv = makeEnvFile(SAMPLE_JSON);
    const { content, changed } = patchProviderEnvForChannel(rawEnv, 'whatsapp', {
      enabled: false,
      agentId: 'tecnico-universal',
    });

    expect(changed).toBe(true);
    const reparsed = parseProviderEnvFile(content);
    const whatsapp = (reparsed.json.channels as Record<string, Record<string, unknown>>).whatsapp;
    expect(whatsapp.enabled).toBe(false);
    expect(reparsed.json.bindings).toEqual([
      {
        match: { channel: 'whatsapp', accountId: '*' },
        agentId: 'tecnico-universal',
      },
    ]);
  });

  it('ignora chaves perigosas de prototype pollution em applyBatchUpdatesToObject', () => {
    const result = applyBatchUpdatesToObject(
      { ok: true },
      [{ path: '__proto__.polluted', value: true }],
      ['constructor.prototype'],
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(result).toEqual({ ok: true });
  });

  it('falha com erro claro se OPENCLAW_CONFIG_JSON não existir no arquivo', () => {
    expect(() => parseProviderEnvFile('FOO=bar\n')).toThrow(
      /OPENCLAW_CONFIG_JSON/,
    );
  });
});
