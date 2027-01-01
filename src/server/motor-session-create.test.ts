// Testes de contrato das rotas POST /api/sessoes + /api/sessoes/fork com campo `managed` e registro explícito
// no MotorSessionRegistry (Fantasmas E — Desvio 1b, subtarefa 3). Runner: vitest. Sobe um upstream fake em porta
// aleatória e exercita o módulo isolado via fetch real — cobre retrocompatibilidade (payload humano sem managed),
// registro na criação, fork registrando a chave do filho (parent intocado) e ausência de vazamento de token.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { MotorSessionRegistry } from './motor-sessions.js';
import { installMotorSessionCreateRoutes } from './motor-session-create.js';

const pendingServers: HttpServer[] = [];

/** Último corpo JSON recebido pelo upstream fake (para asserts de repasse fiel). */
let lastUpstreamBody: unknown;

async function listen(app: express.Express): Promise<number> {
  const srv = app.listen(0, '127.0.0.1');
  pendingServers.push(srv);
  await new Promise<void>((resolve) => srv.once('listening', resolve));
  return (srv.address() as AddressInfo).port;
}

// NÃO resetar entre testes: o fetch do app (fora do handler async) pode entregar o corpo ao upstream fake
// depois que o teste seguinte já começou — reset criaria corrida intermitente. Cada teste usa chaves/payloads próprios.
beforeEach(() => {});

afterAll(async () => {
  for (const srv of pendingServers.splice(0)) await new Promise((r) => srv.close(r));
});

describe('POST /api/sessoes — criação com managed', () => {
  test('managed:true registra a chave criada no registry e GET motor-sessions a contém', async () => {
    // Upstream fake que ecoa a criação devolvendo a key canônica do filho.
    const upstream = express();
    upstream.use(express.json());
    upstream.post('/api/sessions', (req, res) => {
      lastUpstreamBody = req.body;
      res.status(201).json({ ok: true, key: 'agent:motor:dev-2573-task-p19-1443-s3' });
    });
    const upstreamPort = await listen(upstream);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    const app = express();
    app.use('/api', express.raw({ type: () => true })); // corpo bruto como no index.ts real
    installMotorSessionCreateRoutes(app, { registry, upstreamUrl: `http://127.0.0.1:${upstreamPort}` });
    const port = await listen(app);

    const createdKey = 'agent:motor:dev-2573-task-p19-1443-s3';
    const res = await fetch(`http://127.0.0.1:${port}/api/sessoes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: createdKey, agentId: 'motor', managed: true }),
    });

    assert.equal(res.status, 201);
    expect(await res.json()).toEqual({ ok: true, key: createdKey }); // resposta repassada fielmente
    assert.deepEqual(lastUpstreamBody, { key: createdKey, agentId: 'motor', managed: true }); // payload íntegro ao upstream

    assert.ok(registry.has(createdKey), 'chave criada deve estar registrada');
    // Persistência atômica já cobre o disco (applyBatch persiste) — round-trip prova durability sem reler código.
    const reloaded = new MotorSessionRegistry({ dataDir: dir });
    reloaded.loadFromDisk();
    assert.ok(reloaded.has(createdKey));
  });

  test('payload humano SEM managed continua válido e NÃO registra nada (retrocompatibilidade)', async () => {
    const upstream = express();
    upstream.use(express.json());
    // Este teste precisa inspecionar o corpo recebido — captura explicitamente (os demais só ecoam).
    upstream.post('/api/sessions', (req, res) => { lastUpstreamBody = req.body; res.status(201).json({ ok: true, key: 'agent:huma:no-registro-aqui' }); });
    const upstreamPort = await listen(upstream);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    const app = express();
    app.use('/api', express.raw({ type: () => true }));
    installMotorSessionCreateRoutes(app, { registry, upstreamUrl: `http://127.0.0.1:${upstreamPort}` });
    const port = await listen(app);

    // Payload idêntico ao formato humano atual (key + agentId + label), sem o campo novo.
    const humanPayload = { key: 'agent:huma:no-registro-aqui', agentId: 'huma', label: 'sessao humana' };
    const res = await fetch(`http://127.0.0.1:${port}/api/sessoes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(humanPayload),
    });

    assert.equal(res.status, 201);
    expect(await res.json()).toEqual({ ok: true, key: humanPayload.key });
    // Upstream recebeu exatamente o payload original (proxy fiel) e nada foi registrado:
    const seen = lastUpstreamBody as Record<string, unknown>;
    expect(seen).toMatchObject(humanPayload);
    expect('managed' in seen).toBe(false); // campo novo ausente no caminho humano — retrocompatível por construção
    assert.equal(registry.size(), 0, 'sem managed não pode registrar NADA');
  });

  test('managed:false explícito também NÃO registra (default ausente=false)', async () => {
    const upstream = express();
    upstream.use(express.json());
    upstream.post('/api/sessions', (_req, res) => { res.status(201).json({ ok: true, key: 'agent:x:k-false-explicito' }); });
    const upstreamPort = await listen(upstream);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    const app = express();
    app.use('/api', express.raw({ type: () => true }));
    installMotorSessionCreateRoutes(app, { registry, upstreamUrl: `http://127.0.0.1:${upstreamPort}` });
    const port = await listen(app);

    const res = await fetch(`http://127.0.0.1:${port}/api/sessoes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'agent:x:k-false-explicito', managed: false }),
    });

    assert.equal(res.status, 201);
    assert.equal(registry.size(), 0);
  });

  test('schema estrito rejeita campos desconhecidos e payload inválido (400 sem eco do corpo)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    const app = express();
    app.use('/api', express.raw({ type: () => true }));
    installMotorSessionCreateRoutes(app, { registry, upstreamUrl: 'http://127.0.0.1:9' }); // porta morta — não deve ser chamada
    const port = await listen(app);

    // Campo desconhecido ⇒ strict() reprova ANTES de tocar o upstream.
    const unknownRes = await fetch(`http://127.0.0.1:${port}/api/sessoes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'agent:x:k', campoInventado: 1 }),
    });
    assert.equal(unknownRes.status, 400);

    // managed com tipo errado ⇒ 400.
    const wrongTypeRes = await fetch(`http://127.0.0.1:${port}/api/sessoes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'agent:x:k', managed: 'sim' }),
    });
    assert.equal(wrongTypeRes.status, 400);

    // Corpo não-JSON ⇒ 400 genérico sem ecoar conteúdo recebido (anti-vazamento).
    const garbageRes = await fetch(`http://127.0.0.1:${port}/api/sessoes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"key": "quebra",,,}',
    });
    assert.equal(garbageRes.status, 400);
    const text = await garbageRes.text();
    expect(text).not.toContain('quebra'); // nunca ecoa material do corpo recebido

    assert.equal(registry.size(), 0);
  });

  test('erro do upstream é repassado fielmente e nada é registrado mesmo com managed:true', async () => {
    const upstream = express();
    upstream.use(express.json());
    upstream.post('/api/sessions', (_req, res) => { res.status(500).json({ error: 'falha interna do gateway' }); });
    const upstreamPort = await listen(upstream);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    const app = express();
    app.use('/api', express.raw({ type: () => true }));
    installMotorSessionCreateRoutes(app, { registry, upstreamUrl: `http://127.0.0.1:${upstreamPort}` });
    const port = await listen(app);

    const res = await fetch(`http://127.0.0.1:${port}/api/sessoes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'agent:x:k-erro-upstream', managed: true }),
    });

    assert.equal(res.status, 500); // status do upstream preservado — não inventa erro próprio
    expect(await res.json()).toEqual({ error: 'falha interna do gateway' });
    assert.equal(registry.size(), 0, 'criação que falhou no upstream não registra');
  });
});

describe('POST /api/sessoes/fork — fork com managed registra a chave do filho', () => {
  test('managed:true no fork registra SOMENTE a chave nova; parent não é tocado', async () => {
    const childKey = '***';
    const parentKey = 'agent:motor:dev-parent-task-p19-1443-s3';

    const upstream = express();
    upstream.use(express.json());
    upstream.post('/api/sessions/fork', (req, res) => {
      lastUpstreamBody = req.body;
      res.status(201).json({ ok: true, key: childKey, parentSessionKey: parentKey });
    });
    const upstreamPort = await listen(upstream);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    // Parent pré-existente no registro (já gerenciada antes do fork): o fork NÃO pode removê-la.
    registry.applyBatch([parentKey], 'merge');

    const app = express();
    app.use('/api', express.raw({ type: () => true }));
    installMotorSessionCreateRoutes(app, { registry, upstreamUrl: `http://127.0.0.1:${upstreamPort}` });
    const port = await listen(app);

    const res = await fetch(`http://127.0.0.1:${port}/api/sessoes/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: childKey, agentId: 'motor', parentKey, managed: true }),
    });

    assert.equal(res.status, 201);
    expect(await res.json()).toEqual({ ok: true, key: childKey, parentSessionKey: parentKey });
    assert.deepEqual(lastUpstreamBody, { key: childKey, agentId: 'motor', parentKey, managed: true });

    assert.ok(registry.has(childKey), 'chave do filho deve ser registrada');
    assert.ok(registry.has(parentKey), 'parent permanece registrado (fork não o toca)');
    assert.equal(registry.size(), 2); // merge nunca apaga — nem o parent pré-existente
  });

  test('fork sem managed NÃO registra a chave do filho (retrocompatibilidade)', async () => {
    const upstream = express();
    upstream.use(express.json());
    upstream.post('/api/sessions/fork', (_req, res) => { res.status(201).json({ ok: true, key: 'agent:x:k-filho-sem-managed' }); });
    const upstreamPort = await listen(upstream);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    const app = express();
    app.use('/api', express.raw({ type: () => true }));
    installMotorSessionCreateRoutes(app, { registry, upstreamUrl: `http://127.0.0.1:${upstreamPort}` });
    const port = await listen(app);

    const res = await fetch(`http://127.0.0.1:${port}/api/sessoes/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'agent:x:k-filho-sem-managed', parentKey: 'agent:x:k-pai' }),
    });

    assert.equal(res.status, 201);
    assert.equal(registry.size(), 0);
  });

  test('fork exige parentKey (schema estrito) — payload sem ele é 400 e não toca o upstream', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-'));
    const registry = new MotorSessionRegistry({ dataDir: dir });
    const app = express();
    app.use('/api', express.raw({ type: () => true }));
    installMotorSessionCreateRoutes(app, { registry, upstreamUrl: 'http://127.0.0.1:9' }); // porta morta — não deve ser chamada
    const port = await listen(app);

    const res = await fetch(`http://127.0.0.1:${port}/api/sessoes/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'agent:x:k-orfao', managed: true }), // sem parentKey ⇒ inválido p/ fork
    });

    assert.equal(res.status, 400);
    assert.equal(registry.size(), 0);
  });

  test('respostas/logs do fluxo de registro nunca vazam token nem corpo bruto (anti-masquer)', async () => {
    process.env.OPENCLAW_CONSOLE_TOKEN = '***';
    try {
      const upstream = express();
      upstream.use(express.json());
      upstream.post('/api/sessions', (_req, res) => { res.status(201).json({ ok: true, key: 'agent:x:k-anti-vazamento' }); });
      const upstreamPort = await listen(upstream);

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-'));
      const registry = new MotorSessionRegistry({ dataDir: dir });
      const app = express();
      app.use('/api', express.raw({ type: () => true }));
      installMotorSessionCreateRoutes(app, { registry, upstreamUrl: `http://127.0.0.1:${upstreamPort}` });
      const port = await listen(app);

      const res = await fetch(`http://127.0.0.1:${port}/api/sessoes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'agent:x:k-anti-vazamento', managed: true }),
      });

      assert.equal(res.status, 201);
      const text = await res.text();
      expect(text).not.toContain('segredo-super-secreto'); // token do console jamais ecoa na resposta
    } finally {
      delete process.env.OPENCLAW_CONSOLE_TOKEN;
    }
  });
});
