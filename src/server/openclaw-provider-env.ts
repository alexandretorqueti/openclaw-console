import {
  buildOpenClawBatchUpdates,
  type ConfigBatchOp,
  type OpenClawConfigResponse,
  type UpdateOpenClawConfigRequest,
} from '../features/configuracoes/schema.ts';
import {
  buildChannelBatchUpdates,
  type UpdateChannelRequest,
} from '../features/gerenciar-conexoes/schema.ts';

export const DEFAULT_PROVIDER_ENV_PATH =
  '/data/workspace/docker/openclaw/openclaw-provider.env';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ARRAY_INDEX_RE = /^\d+$/;

export interface ParsedProviderEnv {
  prefix: string;
  keyDecl: string;
  quote: "'" | '"' | '';
  json: Record<string, unknown>;
  suffix: string;
}

export function resolveProviderEnvPath(
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env.OPENCLAW_PROVIDER_ENV_PATH?.trim();
  return configured || DEFAULT_PROVIDER_ENV_PATH;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/**
 * Localiza e faz parse de `OPENCLAW_CONFIG_JSON=...` em um arquivo `.env`
 * (ex.: `openclaw-provider.env`), preservando qualquer conteúdo antes/depois.
 */
export function parseProviderEnvFile(rawEnv: string): ParsedProviderEnv {
  const match = /(^|\r?\n)([ \t]*(?:export[ \t]+)?OPENCLAW_CONFIG_JSON=)/.exec(
    rawEnv,
  );
  if (!match || match.index === undefined) {
    throw new Error(
      'Variável OPENCLAW_CONFIG_JSON não encontrada em openclaw-provider.env',
    );
  }

  const leadingNewline = match[1];
  const keyDecl = match[2];
  const prefix = rawEnv.slice(0, match.index + leadingNewline.length);
  const valueStart = match.index + match[0].length;
  const firstChar = rawEnv[valueStart];

  let quote: "'" | '"' | '' = '';
  let jsonRaw = '';
  let afterValueIndex = valueStart;

  if (firstChar === "'") {
    quote = "'";
    const closingQuote = rawEnv.indexOf("'", valueStart + 1);
    if (closingQuote === -1) {
      throw new Error(
        'OPENCLAW_CONFIG_JSON sem aspa simples de fechamento em openclaw-provider.env',
      );
    }
    jsonRaw = rawEnv.slice(valueStart + 1, closingQuote);
    afterValueIndex = closingQuote + 1;
  } else if (firstChar === '"') {
    quote = '"';
    let closingQuote = -1;
    let escaped = false;
    for (let i = valueStart + 1; i < rawEnv.length; i += 1) {
      const ch = rawEnv[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        closingQuote = i;
        break;
      }
    }
    if (closingQuote === -1) {
      throw new Error(
        'OPENCLAW_CONFIG_JSON sem aspa dupla de fechamento em openclaw-provider.env',
      );
    }
    const inner = rawEnv.slice(valueStart + 1, closingQuote);
    jsonRaw = inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    afterValueIndex = closingQuote + 1;
  } else {
    const rest = rawEnv.slice(valueStart);
    const nlRel = rest.search(/\r?\n/);
    if (nlRel === -1) {
      jsonRaw = rest.trim();
      afterValueIndex = rawEnv.length;
    } else {
      jsonRaw = rest.slice(0, nlRel).trim();
      afterValueIndex = valueStart + nlRel;
    }
  }

  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(jsonRaw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `OPENCLAW_CONFIG_JSON inválido em openclaw-provider.env: ${msg}`,
    );
  }

  const obj = asPlainObject(parsedValue);
  if (!obj) {
    throw new Error(
      'OPENCLAW_CONFIG_JSON em openclaw-provider.env precisa ser um objeto JSON',
    );
  }

  return {
    prefix,
    keyDecl,
    quote,
    json: obj,
    suffix: rawEnv.slice(afterValueIndex),
  };
}

/**
 * Aplica operações de `set` (updates) e `unset` (unsetPaths) em notação de ponto
 * (incluindo índices numéricos de array) retornando um clone atualizado do objeto.
 */
export function applyBatchUpdatesToObject(
  root: Record<string, unknown>,
  updates: readonly ConfigBatchOp[],
  unsetPaths: readonly string[],
): Record<string, unknown> {
  const next = structuredClone(root);

  for (const op of updates) {
    const segments = op.path.split('.').filter(Boolean);
    if (segments.length === 0) continue;
    if (segments.some((seg) => UNSAFE_KEYS.has(seg))) continue;

    let current: unknown = next;
    let valid = true;

    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (Array.isArray(current)) {
        if (!ARRAY_INDEX_RE.test(seg)) {
          valid = false;
          break;
        }
        const idx = Number(seg);
        if (idx < 0 || idx >= current.length) {
          valid = false;
          break;
        }
        if (
          current[idx] === null ||
          typeof current[idx] !== 'object'
        ) {
          current[idx] = {};
        }
        current = current[idx];
      } else {
        const rec = asPlainObject(current);
        if (!rec) {
          valid = false;
          break;
        }
        const existing = rec[seg];
        if (existing === null || typeof existing !== 'object') {
          rec[seg] = {};
        }
        current = rec[seg];
      }
    }

    if (!valid) continue;

    const leaf = segments[segments.length - 1];
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX_RE.test(leaf)) continue;
      const idx = Number(leaf);
      if (idx >= 0 && idx < current.length) {
        current[idx] = structuredClone(op.value);
      }
    } else {
      const rec = asPlainObject(current);
      if (rec) {
        rec[leaf] = structuredClone(op.value);
      }
    }
  }

  for (const unsetPath of unsetPaths) {
    const segments = unsetPath.split('.').filter(Boolean);
    if (segments.length === 0) continue;
    if (segments.some((seg) => UNSAFE_KEYS.has(seg))) continue;

    let current: unknown = next;
    let valid = true;

    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (Array.isArray(current)) {
        if (!ARRAY_INDEX_RE.test(seg)) {
          valid = false;
          break;
        }
        const idx = Number(seg);
        if (idx < 0 || idx >= current.length) {
          valid = false;
          break;
        }
        current = current[idx];
      } else {
        const rec = asPlainObject(current);
        if (!rec || !(seg in rec)) {
          valid = false;
          break;
        }
        current = rec[seg];
      }
    }

    if (!valid) continue;

    const leaf = segments[segments.length - 1];
    const rec = asPlainObject(current);
    if (rec && leaf in rec) {
      delete rec[leaf];
    }
  }

  return next;
}

/**
 * Serializa de volta o arquivo `.env` preservando prefixo, sufixo e estilo de aspas.
 * Em aspas simples, qualquer `'` dentro do JSON é escapado como `\u0027` (JSON válido
 * que evita quebrar o parser de `env_file` do Docker Compose).
 */
export function serializeProviderEnvFile(
  parsed: ParsedProviderEnv,
  nextJson: Record<string, unknown>,
): string {
  if (parsed.quote === "'") {
    const formatted = JSON.stringify(nextJson, null, 2).replace(
      /'/g,
      '\\u0027',
    );
    return `${parsed.prefix}${parsed.keyDecl}'${formatted}'${parsed.suffix}`;
  }

  if (parsed.quote === '"') {
    const formatted = JSON.stringify(nextJson)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"');
    return `${parsed.prefix}${parsed.keyDecl}"${formatted}"${parsed.suffix}`;
  }

  const formatted = JSON.stringify(nextJson);
  return `${parsed.prefix}${parsed.keyDecl}${formatted}${parsed.suffix}`;
}

export function patchProviderEnvForOpenClawConfig(
  rawEnv: string,
  parseRoot: (root: Record<string, unknown>) => OpenClawConfigResponse,
  nextInput: UpdateOpenClawConfigRequest,
): { content: string; changed: boolean } {
  const parsed = parseProviderEnvFile(rawEnv);
  const envCurrent = parseRoot(parsed.json);
  const { updates, unsetPaths } = buildOpenClawBatchUpdates(
    envCurrent,
    nextInput,
  );

  if (updates.length === 0 && unsetPaths.length === 0) {
    return { content: rawEnv, changed: false };
  }

  const nextJson = applyBatchUpdatesToObject(parsed.json, updates, unsetPaths);
  const content = serializeProviderEnvFile(parsed, nextJson);
  return { content, changed: content !== rawEnv };
}

export function patchProviderEnvForChannel(
  rawEnv: string,
  channelId: string,
  nextInput: UpdateChannelRequest,
): { content: string; changed: boolean } {
  const parsed = parseProviderEnvFile(rawEnv);
  const { updates, unsetPaths } = buildChannelBatchUpdates(
    parsed.json,
    channelId,
    nextInput,
  );

  if (updates.length === 0 && unsetPaths.length === 0) {
    return { content: rawEnv, changed: false };
  }

  const nextJson = applyBatchUpdatesToObject(parsed.json, updates, unsetPaths);
  const content = serializeProviderEnvFile(parsed, nextJson);
  return { content, changed: content !== rawEnv };
}
