// Suíte INTEGRADA registry+guarda+managed na criação (Fantasmas E — Desvio 1b, subtarefa 5; tarefa postdeploy task-p19-1443).
// Runner: vitest (descoberta padrão **/*.test.ts — nenhum test.ts órfão). Diferente dos arquivos irmãos, que exercitam cada
// módulo isoladamente, este arquivo cobre o FLUXO COMPLETO sobre um MESMO MotorSessionRegistry compartilhado entre os dois
// instaladores de rotas, adaptando ao runtime real do painel-bff o que os testes órfãos antigos apenas simulavam:
//   (a) resync boot mode "replace" via endpoint + persistência sobrevivendo a restart simulado (loadFromDisk);
//   (b) criação com managed:true → chave registrada → sinal de supressão derivado (annotateWatchdogManaged/reg.has);
//       noteActivity/noteChat em si vivem no RunWatchdog do console antigo — fora deste repo/runtime; aqui a fonte
//       preferencial exposta pelo BFF é o registro explícito consultado por has()/annotate.
//   (c) merge incremental não apaga histórico;
//   (d) rejeição INTEGRAL de lote com qualquer chave fora do formato canônico agent:<agentId>:<chave>, sem eco da chave;
//   (e) duplicidade não inflaciona contagem e MAX_KEYS é respeitado nas entradas integradas.
// Topologia espelha o painel-bff: rotas de serviço (auth própria OPENCLAW_CONSOLE_SERVICE_TOKEN) num listener e as rotas
// humanas de criação/fork (com parser bruto prévio, como exige readJsonBody em motor-session-create.ts) noutro listener —
// estado compartilhado = MESMA instância MotorSessionRegistry e MESMO dataDir, equivalente funcional ao processo único.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { annotateWatchdogManaged, installMotorSessionsRoutes, MAX_KEYS, MotorSessionRegistry, SERVICE_TOKEN_ENV } from './motor-sessions.js';
import { installMotorSessionCreateRoutes } from './motor-session-create.js';

// Token fixo apenas para o teste — não é segredo real nem entra em produção; evita falso positivo na checagem de eco.
const TEST_TOKEN_INTEGRADO = '***';

const pendingServers: HttpServer[] = [];

async function listen(app: express.Express): Promise<number> {
  const srv = app.listen(0, '127.0.0.1');
  pendingServers.push(srv);
  await new Promise<void>((resolve) => srv.once('listening', resolve));
  return (srv.address() as AddressInfo).port;
}

/** Listener só com as rotas de serviço (/api/watchdog/motor-sessions), auth própria por Bearer de serviço. */
async function makeServiceServer(registry: MotorSessionRegistry): Promise<number> {
  const app = express();
  installMotorSessionsRoutes(app, { registry });
  return listen(app);
}

/** Listener com parser bruto + rotas humanas de criação/fork apontando para um upstream fake que ecoa a key criada. */
async function makeCreateServer(options: { registry?: MotorSessionRegistry; echoKeyFor?: (body: unknown) => string }): Promise<{ port: number; lastBody: unknown }> {
  let lastBody: unknown;
  const upstream = express();
  upstream.use(express.json());
  upstream.post('/api/sessions', (req, res) => {
    lastBody = req.body;
    res.status(201).json({ ok: true, key: options.echoKeyFor ? options.echoKeyFor(req.body) : String((req.body as Record<string, unknown>)['key'] ?? '') });
  });
  const upstreamPort = await listen(upstream);

  const app = express();
  app.use('/api', express.raw({ type: () => true })); // corpo bruto como no index.ts real antes das rotas de criação
  installMotorSessionCreateRoutes(app, { registry: options.registry, upstreamUrl: `http://127.0.0.1:${upstreamPort}` });
  return { port: await listen(app), get lastBody() { return lastBody; } };
}

function authHeader(token?: string | null): Record<string, string> {
  if (!token) return {};
  return { authorization: `Bearer ${token}` };
}

async function postBatch(port: number, payload: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, {
    method: 'POST', headers: { ...authHeader(TEST_TOKEN_INTEGRADO), 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function listKeys(port: number): Promise<string[]> {
  const res = await fetch(`http://127.0.0.1:${port}/api/watchdog/motor-sessions`, { headers: authHeader(TEST_TOKEN_INTEGRADO) });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { keys?: string[] };
  return json.keys ?? [];
}

beforeEach(() => { delete process.env[SERVICE_TOKEN_ENV]; });

afterAll(async () => {
  for (const srv of pendingServers.splice(0)) await new Promise((r) => srv.close(r));
});

describe('suíte integrada — registry explícito + managed na criação + resync de boot', () => {
  test('(b)+(canais serviço e criação convergem para o MESMO registro; anotação derivada marca só chaves gerenciadas)', async () => {
    process.env[SERVICE_TOKEN_ENV] = `${TEST_TOKEN_INTEGRADO}`
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msi-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });

    // Canal 1 — POST de serviço (Motor v3 informando lote).
    const svcPort = await makeServiceServer(registry);
    const batchRes = await postBatch(svcPort, { keys: ['agent:motor:tarefa-a'] });
    assert.equal(batchRes.status, 200);

    // Canal 2 — criação humana/fork com managed:true passando pelo upstream fake.
    const createdKey = 'agent:motor:tarefa-b';
    const create = await makeCreateServer({ registry });
    const createdRes = await fetch(`http://127.0.0.1:${create.port}/api/sessoes`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: createdKey, agentId: 'motor', managed: true }),
    });
    assert.equal(createdRes.status, 201);

    // Ambos os canais alimentaram o MESMO registro; GET do endpoint de serviço reflete a união ordenada.
    expect(await listKeys(svcPort)).toEqual(['agent:motor:tarefa-a', 'agent:motor:tarefa-b']);
    assert.ok(registry.has(createdKey));

    // Sinal de supressão derivado (o que o middleware /api/watchdog usa): só chaves registradas viram managed=true.
    const recentRaw = [
      { sessionKey: 'agent:motor:tarefa-a', action: 'loop-detected', reason: 'r1', at: 1 },
      { sessionKey: createdKey, action: 'error-resume', reason: 'r2', at: 2 },
      { sessionKey: 'agent:huma:sessao-comum', action: 'error-resume', reason: 'r3', at: 3 },
      { reason: 'sem chave' } as { sessionKey?: unknown },
    ];
    const annotated = annotateWatchdogManaged(recentRaw, (k) => registry.has(k));
    expect(annotated.map((e) => e.managed)).toEqual([true, true, false, false]);
    // Função pura/defensiva: entradas originais não são mutadas nem perdem campos.
    expect('managed' in recentRaw[0]).toBe(false);
    expect(annotated[0]).toMatchObject({ action: 'loop-detected', reason: 'r1' });

    // Retrocompatibilidade no MESMO registro compartilhado: payload humano sem managed nada registra.
    const humanRes = await fetch(`http://127.0.0.1:${create.port}/api/sessoes`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'agent:huma:no-registro-aqui', agentId: 'huma', label: 'sessao humana' }),
    });
    assert.equal(humanRes.status, 201);
    expect(await listKeys(svcPort)).not.toContain('agent:huma:no-registro-aqui');
  });

  test('(a) resync boot replace via endpoint substitui o conjunto; persistência sobrevive a restart simulado (loadFromDisk)', async () => {
    process.env[SERVICE_TOKEN_ENV] = `${TEST_TOKEN_INTEGRADO}`
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msi-boot-'));

    // Fase 1 — operação normal acumula chaves por merge em dois "momentos" do mesmo processo/dataDir.
    const registryVivo = new MotorSessionRegistry({ dataDir: dir });
    const svcPortA = await makeServiceServer(registryVivo);
    assert.equal((await postBatch(svcPortA, { keys: ['agent:x:old-1'] })).status, 200);
    assert.equal((await postBatch(svcPortA, { keys: ['agent:y:old-2'], mode: 'merge' })).status, 200);

    // Restart simulado ANTES de qualquer requisição HTTP no novo processo: loadFromDisk() recarrega o estado vivo.
    const registryBoot = new MotorSessionRegistry({ dataDir: dir });
    registryBoot.loadFromDisk();
    expect(registryBoot.list()).toEqual(['agent:x:old-1', 'agent:y:old-2']);

    // Resync completo pós-restart com mode=replace (contrato documentado no header de motor-sessions.ts).
    const svcPortB = await makeServiceServer(registryBoot);
    const replaced = await postBatch(svcPortB, { keys: ['agent:nova:k9'], mode: 'replace' });
    assert.equal(replaced.status, 200);
    expect(await listKeys(svcPortB)).toEqual(['agent:nova:k9']);

    // O replace também foi persistido: um TERCEIRO boot reload enxerga exatamente o conjunto final.
    const registryReload = new MotorSessionRegistry({ dataDir: dir });
    registryReload.loadFromDisk();
    expect(registryReload.list()).toEqual(['agent:nova:k9']);

    // Shape mínimo do JSON persistido sem dump do conteúdo inteiro; nenhum segredo de configuração no arquivo.
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'motor-sessions.json'), 'utf8')) as { version?: number; keys?: string[] };
    expect(parsed.version).toBe(1);
    expect(parsed.keys).toEqual(['agent:nova:k9']);

    // Flag derivado acompanha o resync dinamicamente: antiga some da supressão, nova entra.
    const flags = annotateWatchdogManaged(
      [{ sessionKey: 'agent:x:old-1' }, { sessionKey: 'agent:y:old-2' }, { sessionKey: 'agent:nova:k9' }],
      (k) => registryBoot.has(k),
    );
    expect(flags.map((e) => e.managed)).toEqual([false, false, true]);
  });

  test('(c)+(d) merge incremental preserva histórico; lote misto com chave fora do formato é rejeitado integralmente sem eco', async () => {
    process.env[SERVICE_TOKEN_ENV] = `${TEST_TOKEN_INTEGRADO}`
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msi-mixed-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    const port = await makeServiceServer(registry);

    assert.equal((await postBatch(port, { keys: ['agent:a:k1'] })).status, 200);
    assert.equal((await postBatch(port, { keys: ['agent:b:k2'], mode: 'merge' })).status, 200); // default merge também preserva k1
    expect(await listKeys(port)).toEqual(['agent:a:k1', 'agent:b:k2']);

    // Lote MISTO → inteiro rejeitado com 400 genérico citando a regra de formato, SEM ecoar a chave ofensora longa.
    const offendingKey = 'dev-solta-fora-do-formato-canoni';
    const mixed = await postBatch(port, { keys: [offendingKey, 'agent:bom:k3'] });
    assert.equal(mixed.status, 400);
    const mixedText = await mixed.text();
    expect(mixedText).toContain('fora do formato aceito agent:');
    expect(mixedText.includes(offendingKey)).toBe(false);

    // Nada aplicado parcialmente: registro segue EXATAMENTE o conjunto anterior ao lote rejeitado.
    expect(await listKeys(port)).toEqual(['agent:a:k1', 'agent:b:k2']);

    // Recuperabilidade imediata: novo lote somente-válido após a rejeição funciona normalmente.
    assert.equal((await postBatch(port, { keys: ['agent:c:k3'] })).status, 200);
    expect(await listKeys(port)).toEqual(['agent:a:k1', 'agent:b:k2', 'agent:c:k3']);
  });

  test('(e) duplicidade não inflaciona contagem (entre chamadas e dentro do mesmo lote) e MAX_KEYS é respeitado nas entradas integradas', async () => {
    process.env[SERVICE_TOKEN_ENV] = `${TEST_TOKEN_INTEGRADO}`
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msi-max-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    const port = await makeServiceServer(registry);

    // Mesma chave em duas chamadas distintas → tamanho permanece 1 (Set semantics + count estável).
    const firstPost = await postBatch(port, { keys: ['agent:dup:k'] });
    assert.equal(firstPost.status, 200);
    const secondPost = await postBatch(port, { keys: ['agent:dup:k'], mode: 'merge' });
    assert.equal(secondPost.status, 200);
    for (const res of [firstPost, secondPost]) {
      const json = (await res.clone().json()) as { ok?: boolean; count?: number };
      expect(json.ok).toBe(true);
      expect(json.count).toBe(1); // resposta reporta o total ÚNICO registrado, nunca a soma bruta dos envios
    }
    expect(await listKeys(port)).toEqual(['agent:dup:k']);

    // Duplicatas DENTRO do mesmo lote também colapsam para valores únicos no conjunto final.
    const dupWithinBatch = await postBatch(port, { keys: ['agent:d:k', 'agent:d:k', 'agent:e:k2'] });
    assert.equal(dupWithinBatch.status, 200);
    expect((await dupWithinBatch.json() as { count?: number }).count).toBe(3); // k + k2 novos... cuidado: já existia agent:dup:k → totais únicos = dup:k,d:k,e:k2 = 3
    expect(await listKeys(port)).toEqual(['agent:d:k', 'agent:dup:k', 'agent:e:k2']);

    // Acima do teto → 400 genérico citando o limite numérico (sem listar as chaves recebidas).
    const tooManyRes = await postBatch(port, { keys: Array.from({ length: MAX_KEYS + 1 }, (_, i) => `agent:a:k${i}`) });
    assert.equal(tooManyRes.status, 400);
    expect(await tooManyRes.text()).toContain(String(MAX_KEYS));

    // No limite exato o payload É aceito — boundary documentado no contrato integrado.
    const atLimitRes = await postBatch(port, { keys: Array.from({ length: MAX_KEYS }, (_, i) => `agent:b:m${i}`), mode: 'replace' });
    assert.equal(atLimitRes.status, 200);
    expect(((await atLimitRes.json()) as { count?: number }).count).toBe(MAX_KEYS);
  });
});
