import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildViteConfig,
  readDevEnv,
  requireAuthProxyToken,
  resolveBffTarget,
} from './vite.config';

const FAKE_TOKEN = 'token-de-teste-falso';

describe('vite.config', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempEnvDir(envContent?: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'painel-vite-config-'));
    tempDirs.push(dir);
    if (envContent !== undefined) {
      fs.writeFileSync(path.join(dir, '.env'), envContent, 'utf8');
    }
    return dir;
  }

  describe('resolveBffTarget', () => {
    it('usa http://127.0.0.1:3002 quando PORT=3002', () => {
      expect(resolveBffTarget({ PORT: '3002' })).toBe('http://127.0.0.1:3002');
    });

    it('faz fallback para http://127.0.0.1:3015 quando PORT está ausente', () => {
      expect(resolveBffTarget({})).toBe('http://127.0.0.1:3015');
      expect(resolveBffTarget({ PORT: '' })).toBe('http://127.0.0.1:3015');
    });

    it('faz fallback para http://127.0.0.1:3015 quando PORT é inválida', () => {
      expect(resolveBffTarget({ PORT: 'abc' })).toBe('http://127.0.0.1:3015');
      expect(resolveBffTarget({ PORT: '0' })).toBe('http://127.0.0.1:3015');
      expect(resolveBffTarget({ PORT: '70000' })).toBe('http://127.0.0.1:3015');
      expect(resolveBffTarget({ PORT: '3002.5' })).toBe('http://127.0.0.1:3015');
    });
  });

  describe('buildViteConfig', () => {
    it('configura proxy /api com target e header Authorization quando token está presente', () => {
      const config = buildViteConfig({ PORT: '3002', PAINEL_AUTH_TOKEN: FAKE_TOKEN });
      const apiProxy = config.server?.proxy?.['/api'];

      expect(apiProxy).toBeDefined();
      expect(typeof apiProxy).toBe('object');
      if (apiProxy && typeof apiProxy === 'object') {
        expect(apiProxy.target).toBe('http://127.0.0.1:3002');
        expect(apiProxy.changeOrigin).toBe(true);
        expect(apiProxy.headers).toEqual({
          Authorization: `Bearer ${FAKE_TOKEN}`,
        });
      }
    });

    it('usa target padrão 3015 e omite Authorization quando sem token em ambiente de teste', () => {
      const config = buildViteConfig({});
      const apiProxy = config.server?.proxy?.['/api'];

      expect(apiProxy).toBeDefined();
      expect(typeof apiProxy).toBe('object');
      if (apiProxy && typeof apiProxy === 'object') {
        expect(apiProxy.target).toBe('http://127.0.0.1:3015');
        expect(apiProxy.headers).toBeUndefined();
      }
    });
  });

  describe('requireAuthProxyToken', () => {
    it('lança erro em runtime real quando token está ausente', () => {
      vi.stubEnv('VITEST', '');
      vi.stubEnv('NODE_ENV', 'development');

      expect(() => requireAuthProxyToken(undefined)).toThrow(/PAINEL_AUTH_TOKEN/);
      expect(() => requireAuthProxyToken('   ')).toThrow(/PAINEL_AUTH_TOKEN/);
    });

    it('não lança erro em runtime de teste (VITEST ou NODE_ENV=test) quando token está ausente', () => {
      vi.stubEnv('VITEST', 'true');
      vi.stubEnv('NODE_ENV', 'development');
      expect(requireAuthProxyToken(undefined)).toBeUndefined();

      vi.stubEnv('VITEST', '');
      vi.stubEnv('NODE_ENV', 'test');
      expect(requireAuthProxyToken(undefined)).toBeUndefined();
    });

    it('retorna token normalizado quando informado', () => {
      expect(requireAuthProxyToken(`  ${FAKE_TOKEN}  `)).toBe(FAKE_TOKEN);
    });
  });

  describe('readDevEnv', () => {
    it('parseia PORT e PAINEL_AUTH_TOKEN com aspas e prefixo export', () => {
      vi.stubEnv('PORT', '');
      vi.stubEnv('PAINEL_AUTH_TOKEN', '');
      delete process.env.PORT;
      delete process.env.PAINEL_AUTH_TOKEN;

      const dir = makeTempEnvDir(
        [
          '# comentário',
          '',
          'export PORT="3002"',
          `export PAINEL_AUTH_TOKEN='${FAKE_TOKEN}'`,
          'OUTRA_VAR=ignorar',
        ].join('\n'),
      );

      expect(readDevEnv(dir)).toEqual({
        PORT: '3002',
        PAINEL_AUTH_TOKEN: FAKE_TOKEN,
      });
    });

    it('dá precedência a process.env sobre o arquivo .env', () => {
      vi.stubEnv('PORT', '4000');
      vi.stubEnv('PAINEL_AUTH_TOKEN', 'token-do-process-env');

      const dir = makeTempEnvDir(
        [
          'PORT="3002"',
          `PAINEL_AUTH_TOKEN="${FAKE_TOKEN}"`,
        ].join('\n'),
      );

      expect(readDevEnv(dir)).toEqual({
        PORT: '4000',
        PAINEL_AUTH_TOKEN: 'token-do-process-env',
      });
    });
  });
});
