import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type UserConfig } from 'vite';
import react from '@vitejs/plugin-react';

const DEFAULT_BFF_PORT = 3015;

export interface DevEnv {
  PORT?: string;
  PAINEL_AUTH_TOKEN?: string;
}

/**
 * Lê PORT e PAINEL_AUTH_TOKEN do arquivo `.env` na raiz do diretório informado,
 * com suporte a prefixo `export` e valores entre aspas simples ou duplas.
 * Variáveis já definidas em `process.env` têm precedência sobre o arquivo.
 * O valor do token nunca é logado.
 */
export function readDevEnv(dir: string = process.cwd()): DevEnv {
  const fileValues: DevEnv = {};
  const envPath = path.join(dir, '.env');

  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;

      const normalized = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
      const eqIndex = normalized.indexOf('=');
      if (eqIndex <= 0) continue;

      const key = normalized.slice(0, eqIndex).trim();
      if (key !== 'PORT' && key !== 'PAINEL_AUTH_TOKEN') continue;

      let value = normalized.slice(eqIndex + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
      ) {
        value = value.slice(1, -1);
      }

      if (value.length > 0) {
        fileValues[key] = value;
      }
    }
  }

  return {
    PORT: process.env.PORT ?? fileValues.PORT,
    PAINEL_AUTH_TOKEN: process.env.PAINEL_AUTH_TOKEN ?? fileValues.PAINEL_AUTH_TOKEN,
  };
}

/**
 * Resolve o destino do proxy `/api` a partir de `PORT`.
 * Porta inteira válida (1..65535) → `http://127.0.0.1:<PORT>`.
 * Ausente ou inválida → fallback para a porta padrão do BFF (`3015`),
 * seguindo a mesma semântica de `src/server/index.ts`.
 */
export function resolveBffTarget(env: DevEnv = readDevEnv()): string {
  const raw = env.PORT?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return `http://127.0.0.1:${parsed}`;
    }
  }
  return `http://127.0.0.1:${DEFAULT_BFF_PORT}`;
}

/**
 * Garante fail-fast em runtime real quando `PAINEL_AUTH_TOKEN` não está definido
 * nem no ambiente nem no `.env`. Em testes (`VITEST` ou `NODE_ENV=test`), é neutro.
 *
 * `failFast=false` (usado no `vite build`, ou seja, `command !== 'serve'`) também é
 * neutro: o header `Authorization` do proxy `/api` só existe no dev server; num
 * build de produção não há servidor Vite e o token legitimo do runtime é o do BFF.
 * Ambientes limpos (worktrees de gate, CI) sem `.env` não devem morrer no build.
 */
export function requireAuthProxyToken(token?: string, failFast = true): string | undefined {
  const normalized = token?.trim();
  if (normalized) return normalized;

  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    return undefined;
  }

  if (!failFast) {
    return undefined;
  }

  throw new Error(
    'PAINEL_AUTH_TOKEN não definido. Configure PAINEL_AUTH_TOKEN no arquivo .env ou no ambiente para autenticar o proxy /api em desenvolvimento.',
  );
}

export function buildViteConfig(env: DevEnv = readDevEnv(), failFastOnMissingToken = true): UserConfig {
  const token = requireAuthProxyToken(env.PAINEL_AUTH_TOKEN, failFastOnMissingToken);

  return {
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        // O BFF local (src/server/index.ts, fallback padrão 3015) é a única fonte de verdade:
        // ele aplica os rewrites PT→EN (/api/agentes→/api/agents, /api/sessoes→/api/sessions),
        // injeta o token ao fazer upstream e monta as rotas /api/channels + /api/openclaw-config.
        '/api': {
          target: resolveBffTarget(env),
          changeOrigin: true,
          ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        },
      },
    },
  };
}

// Fail-fast do token apenas no dev server (`vite`/`vite dev`). No `vite build`
// (gate de baseline do motor, CI) o proxy não é usado e a ausência do token não
// pode quebrar o bundle.
export default defineConfig(({ command }) => buildViteConfig(undefined, command === 'serve'));
