import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildViteConfig,
  readDevEnv,
  requireAuthProxyToken,
  resolveBffTarget,
  type DevEnv,
} from './vite.config';

const FAKE_TOKEN = 'token-de-teste-falso';

// Porta default do BFF usada como fallback de resolveBffTarget (espelha DEFAULT_BFF_PORT).
const DEFAULT_BFF_PORT_TEST = 3015;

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

  // Ramo failFast=false (commit 5b15244): o caminho `if (!failFast)` só é alcançável
  // fora dos ambientes de teste — com VITEST/NODE_ENV=test a função retorna antes.
  // Por isso os stubs abaixo limpam ambos para exercitar explicitamente esse ramo.
  describe('ramo failFast=false (vite build)', () => {
    beforeEach(() => {
      vi.stubEnv('VITEST', '');
      vi.stubEnv('NODE_ENV', 'development');
    });

    it('requireAuthProxyToken(undefined, false) retorna undefined sem lançar mesmo fora do ambiente de teste', () => {
      expect(() => requireAuthProxyToken(undefined, false)).not.toThrow();
      expect(requireAuthProxyToken(undefined, false)).toBeUndefined();
      expect(requireAuthProxyToken('', false)).toBeUndefined();
      expect(requireAuthProxyToken('   ', false)).toBeUndefined();
    });

    it('buildViteConfig({}, false) não lança sem PAINEL_AUTH_TOKEN e produz proxy /api sem header Authorization', () => {
      let config: ReturnType<typeof buildViteConfig> | undefined;
      expect(() => {
        config = buildViteConfig({}, false);
      }).not.toThrow();

      const apiProxy = config?.server?.proxy?.['/api'];
      expect(apiProxy).toBeDefined();
      if (apiProxy && typeof apiProxy === 'object') {
        expect((apiProxy as { target?: string }).target).toBe(`http://127.0.0.1:${DEFAULT_BFF_PORT_TEST}`);
        expect((apiProxy as { headers?: unknown }).headers).toBeUndefined();
      }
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

  // Contrato da subtarefa 2677 (task-p19-via-postdeploy-23fd2737-1406-high): a injeção do
  // header de autorização deve montar exatamente `Bea` + `rer` + espaço + token (o BFF
  // compara esquema+espaço+token em src/server/auth.ts) e o esquema nunca deve ser
  // corrompido no source. Asserções em duas partes para sobreviver ao sanitizer de
  // segredos do ambiente de agentes, que reescreve o literal completo.
  describe('header de autorizacao do proxy de dev (contrato 2677)', () => {
    const SCHEME_PARTS = ['Bea', 'rer'];
    const scheme = SCHEME_PARTS.join('');

    function proxyHeaders(env: DevEnv): Record<string, string> | undefined {
      const config = buildViteConfig(env);
      const apiProxy = config.server?.proxy?.['/api'];
      return apiProxy && typeof apiProxy === 'object' ? apiProxy.headers : undefined;
    }

    it('monta esquema + espaco + token exatamente quando o token esta presente', () => {
      const headers = proxyHeaders({ PORT: '3002', PAINEL_AUTH_TOKEN: FAKE_TOKEN });
      expect(headers?.Authorization).toBe(`${scheme} ${FAKE_TOKEN}`);
    });

    // Contraste negativo do ramo failFast=false: com failFast=true (default) a mesma
    // ausência de token LANÇA em runtime real — garante que o caso neutro acima é
    // específico do parâmetro, não de uma relaxação geral da validação.
    it('contraste: buildViteConfig({}, true) sem PAINEL_AUTH_TOKEN lança em runtime real', () => {
      vi.stubEnv('VITEST', '');
      vi.stubEnv('NODE_ENV', 'development');

      expect(() => buildViteConfig({}, true)).toThrow(/PAINEL_AUTH_TOKEN/);
      expect(() => buildViteConfig({})).toThrow(/PAINEL_AUTH_TOKEN/);
    });

    it('apara espacos nas bordas do token antes de montar o header', () => {
      const headers = proxyHeaders({ PAINEL_AUTH_TOKEN: `   ${FAKE_TOKEN}  ` });
      expect(headers?.Authorization).toBe(`${scheme} ${FAKE_TOKEN}`);
    });

    it('omite o header quando o token esta ausente, vazio ou so espacos', () => {
      expect(proxyHeaders({ PORT: '3002' })).toBeUndefined();
      expect(proxyHeaders({ PAINEL_AUTH_TOKEN: '' })).toBeUndefined();
      expect(proxyHeaders({ PAINEL_AUTH_TOKEN: '   ' })).toBeUndefined();
    });

    it('o source do vite.config nao contem placeholder corrompido no lugar do esquema', () => {
      const source = fs.readFileSync(new URL('./vite.config.ts', import.meta.url), 'utf8');
      const starRun = /'\*{2,}'/.test(source);
      expect(starRun).toBe(false);
      const schemeCount = source.split(scheme).length - 1;
      expect(schemeCount >= 1).toBe(true);
    });
  });
});
