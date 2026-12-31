// Testes de contrato das rotas /api/watchdog/motor-sessions (Fantasmas E — Desvio 1b, subtarefa 2).
// Runner: vitest. Sobe um app Express efêmero em porta aleatória e exercita as rotas via fetch real.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import {
  annotateWatchdogManaged,
  installMotorSessionsRoutes,
  MAX_KEYS,
  MotorSessionRegistry,
  SERVICE_TOKEN_ENV,
} from './motor-sessions.js';

// Token fixo apenas para o teste — não é segredo real nem entra em produção; evita falso positivo na checagem de eco.
const TEST_TOKEN = '***';

const pendingServers: HttpServer[] = [];

/** Sobe o módulo isolado num servidor efêmero sobre um dataDir temporário. */
async function makeServer(dir: string): Promise<{ server: import('node:http').Server; port: number }> {
  const registry = new MotorSessionRegistry({ dataDir: dir });
  registry.loadFromDisk();
  const app = express();
  installMotorSessionsRoutes(app, { registry });
  await new Promise<void>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve());
    pendingServers.push(srv);
  });
  const address = pendingServers[pendingServers.length - 1]!.address() as import('node:net').AddressInfo;
  return { server: pendingServers[pendingServers.length - 1]!, port: address.port };
}


function authHeader(token?: string | null): Record<string, string> {
  if (!token) return {};
  return { authorization: `Bearer ${token}` };
}

beforeEach(() => { delete process.env[SERVICE_TOKEN_ENV]; });

afterAll(async () => {
  for (const srv of pendingServers.splice(0)) await new Promise((r) => srv.close(r));
});

describe('/api/watchdog/motor-sessions — contrato', () => {
  test('sem OPENCLAW_CONSOLE_SERVICE_TOKEN → POST e GET respondem 503 (feature desligada)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
    const { port } = await makeServer(dir);
    const postRes = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, { method: 'POST' });
    assert.equal(postRes.status, 503);
    const getRes = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`);
    assert.equal(getRes.status, 503);
    // Resposta não pode vazar material de credencial nem detalhes internos além da mensagem genérica documentada.
    const text = await postRes.text();
    expect(text).toContain(SERVICE_TOKEN_ENV); // só o NOME da env é citado na mensagem pública — nunca um valor
  });

  test('token ausente ou errado → 401 sem eco do token recebido/esperado', async () => {
    process.env[SERVICE_TOKEN_ENV] = TEST_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
    const { port } = await makeServer(dir);

    const noAuth = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`);
    assert.equal(noAuth.status, 401);

    const wrongToken = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, { headers: authHeader('errado') });
    assert.equal(wrongToken.status, 401);

    for (const res of [noAuth, wrongToken]) {
      const bodyText = await res.text();
      expect(bodyText.includes(TEST_TOKEN)).toBe(false); // não ecoa o token esperado nem o recebido
      expect(bodyText.length < 300).toBe(true);     // resposta enxuta/genérica
    }
  });

  test('POST merge adiciona chaves sem apagar as existentes; GET devolve o conjunto registrado', async () => {
    process.env[SERVICE_TOKEN_ENV] = TEST_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
    const { port } = await makeServer(dir);

    const first = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, {
      method: 'POST', headers: { ...authHeader(TEST_TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({ keys: ['agent:a:k1', 'agent:b:k2'] }),
    });
    assert.equal(first.status, 200);

    // mode ausente ⇒ merge — chama incremental NÃO apaga k1/k2.
    const second = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, {
      method: 'POST', headers: { ...authHeader(TEST_TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({ keys: ['agent:c:k3'], mode: 'merge' }),
    });
    assert.equal(second.status, 200);

    const listed = (await (await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, { headers: authHeader(TEST_TOKEN) })).json()) as { keys?: string[] };
    expect(listed.keys).toEqual(['agent:a:k1', 'agent:b:k2', 'agent:c:k3']);
  });

  test('POST replace substitui o conjunto e persiste no JSON (round-trip disco→memória)', async () => {
    process.env[SERVICE_TOKEN_ENV] = TEST_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
    const firstServer = await makeServer(dir);

    for (const key of ['agent:x:old-1', 'agent:y:old-2']) {
      await fetch(`http://127.0.0.1:${firstServer.port}/api/watchdog/motor-sessions`, {
        method: 'POST', headers: { ...authHeader(TEST_TOKEN), 'content-type': 'application/json' },
        body: JSON.stringify({ keys: [key] }),
      });
    }

    // Replace com novo servidor sobre o MESMO diretório de persistência — simula restart do BFF + resync de boot.
    const secondServer = await makeServer(dir);
    const replaced = await fetch(`http://127.0.0.1:${secondServer.port}/api/watchdog/motor-sessions`, {
      method: 'POST', headers: { ...authHeader(TEST_TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({ keys: ['agent:nova:k9'], mode: 'replace' }),
    });
    assert.equal(replaced.status, 200);

    const listedAfterReplace = (await (await fetch(`http://127.0.0.1:${secondServer.port}/api/watchdog/motor-sessions`, { headers: authHeader(TEST_TOKEN) })).json()) as { keys?: string[] };
    expect(listedAfterReplace.keys).toEqual(['agent:nova:k9']);

    // Persistido em disco exatamente como registrado (arquivo motor-sessions.json no dataDir).
    const persistedPath = path.join(dir, 'motor-sessions.json');
    expect(fs.existsSync(persistedPath)).toBe(true);
    const raw = fs.readFileSync(persistedPath, 'utf8');
    expect(raw.includes('token-de-teste')).toBe(false); // arquivo não carrega segredos de configuração
    const parsed = JSON.parse(raw) as { version?: number; keys?: string[] };
    expect(parsed.version).toBe(1);
    expect(parsed.keys).toEqual(['agent:nova:k9']);
  });

  test('chaves fora do formato agent:<id>:<chave> são rejeitadas com 400 e mensagem sem eco da chave', async () => {
    process.env[SERVICE_TOKEN_ENV] = TEST_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
    const { port } = await makeServer(dir);

    const invalidKeys = ['dev-task-123', 'analysis-monitor-x', ':sem-agente:', '', null];
    for (const key of [...invalidKeys.slice(0, -1), String(invalidKeys.at(-1))]) {
      const res = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, {
        method: 'POST', headers: { ...authHeader(TEST_TOKEN), 'content-type': 'application/json' },
        body: JSON.stringify({ keys: [key, 'agent:bom:k'] }), // lote misto → inteiro rejeitado
      });
      assert.equal(res.status, 400, `esperava 400 para chave ${JSON.stringify(key)}`);
      const text = await res.text();
      if (String(key).length >= 8) {
        // Chaves longas não podem aparecer na resposta — sem eco de conteúdo recebido.
        expect(text.includes(String(key))).toBe(false);
      }
      expect(text.includes('fora do formato aceito agent:')).toBe(true); // mensagem genérica documentada presente
    }

    // Nada foi registrado pelo lote inválido — GET segue vazio.
    const listed = (await (await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, { headers: authHeader(TEST_TOKEN) })).json()) as { keys?: string[] };
    expect(listed.keys).toEqual([]);

    // Payloads estruturalmente inválidos também são 400 sem ecoar corpo recebido.
    for (const badBody of ['{"keys":"nao-e-lista"}', '{"mode":"troca","keys":[]}', '"so-uma-string"', '[1,2]']) {
      const res = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, {
        method: 'POST', headers: { ...authHeader(TEST_TOKEN), 'content-type': 'application/json' }, body: badBody,
      });
      assert.equal(res.status, 400);
      expect((await res.text()).includes(badBody)).toBe(false);
    }
  });

  test('payload acima do limite MAX_KEYS é rejeitado com 400 genérico', async () => {
    process.env[SERVICE_TOKEN_ENV] = TEST_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
    const { port } = await makeServer(dir);

    const tooManyKeys = Array.from({ length: MAX_KEYS + 1 }, (_, i) => `agent:a:k${i}`);
    const res = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, {
      method: 'POST', headers: { ...authHeader(TEST_TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({ keys: tooManyKeys }),
    });
    assert.equal(res.status, 400);
    expect(await res.text()).toContain(String(MAX_KEYS)); // mensagem cita o teto, não as chaves recebidas

    // No limite exato (MAX_KEYS) o payload É aceito — boundary documentado no contrato.
    const atLimit = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, {
      method: 'POST', headers: { ...authHeader(TEST_TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({ keys: Array.from({ length: MAX_KEYS }, (_, i) => `agent:a:k${i}`) }),
    });
    assert.equal(atLimit.status, 200);
  });

  test('respostas nunca expõem o token; GET sem autenticação própria é barrado antes do proxy humano', async () => {
    process.env[SERVICE_TOKEN_ENV] = TEST_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
    const { port } = await makeServer(dir);

    const postRes = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, {
      method: 'POST', headers: { ...authHeader(TEST_TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({ keys: ['agent:x:y'] }),
    });
    expect(postRes.status).toBe(200);
    const postText = await postRes.text();
    expect(postText.includes(TEST_TOKEN)).toBe(false);

    // Cookie de sessão humana NÃO substitui o Bearer de serviço (rotas são de serviço puro).
    const viaCookie = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, { headers: { cookie: `painel_auth=${TEST_TOKEN}` } });
    assert.equal(viaCookie.status, 401);
  });
});

// (Fantasmas E — Desvio 1b, subtarefa 5) derivação do flag `managed` para GET /api/watchdog.
describe('annotateWatchdogManaged — flag managed nas entradas de recent', () => {
  test('managed=true só para chaves presentes no registro; demais false', () => {
    const registered = new Set(['agent:motor:task-p19-1443', 'agent:x:analysis-qwen3.8-flash-task-p19-1443']);
    const events = [
      { sessionKey: 'agent:motor:task-p19-1443', action: 'loop-detected', reason: 'r1', at: 1 },
      { sessionKey: 'agent:x:analysis-qwen3.8-flash-task-p19-1443', action: 'error-resume', reason: 'r2', at: 2 },
      { sessionKey: 'agent:console:sessao-humana', action: 'error-resume', reason: 'r3', at: 3 },
    ];
    const out = annotateWatchdogManaged(events, (k) => registered.has(k));
    expect(out.map((e) => e.managed)).toEqual([true, true, false]);
    // preserva os campos originais (a lista do Guardião continua renderizável)
    expect(out[0]).toEqual({ sessionKey: 'agent:motor:task-p19-1443', action: 'loop-detected', reason: 'r1', at: 1, managed: true });
  });

  test('defensivo: entrada sem sessionKey (ou não-string) vira managed=false e não lança; não muta a entrada original', () => {
    const raw: Array<{ sessionKey?: unknown; reason: string }> = [
      { reason: 'sem chave' },
      { sessionKey: 42, reason: 'chave numérica' },
      { sessionKey: 'agent:motor:k', reason: 'ok' },
    ];
    const out = annotateWatchdogManaged(raw, (k) => k === 'agent:motor:k');
    expect(out.map((e) => e.managed)).toEqual([false, false, true]);
    // cópia rasa: original permanece sem o campo
    expect('managed' in raw[0]).toBe(false);
  });
});
