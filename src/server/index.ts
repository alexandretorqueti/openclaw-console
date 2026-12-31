/**
 * painel-bff — servidor Express do painel (porta 3015).
 *
 * Fase 1 da migracao: serve o front buildado (dist/) e encaminha /api/* para o
 * console antigo (openclaw-api), com as mesmas regras de rewrite/headers que o
 * proxy do Vite em vite.config.ts usava no dev (5173). Assim o painel fica
 * funcional em :3015 (e pelo tunel painel.globaltecnologia.net) sem tocar no
 * console antigo (:6280) nem no motor GerenteAgentes.
 *
 * As rotas /api/channels e /api/openclaw-config JA ESTAO portadas (src/server/routes-openclaw.ts,
 * helpers em src/server/openclaw-config-api.ts): o antigo middleware de dev do Vite foi removido
 * na task-p19-1406 e este BFF é a única fonte de verdade dessas rotas.
 */
import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { installOpenClawRoutes } from './routes-openclaw.ts';
import {
  handleAuthCheck,
  handleLogin,
  handleLogout,
  requireAuth,
} from './auth.ts';
// (Fantasmas E — Desvio 1b, subtarefa 2) Registro/resync em lote das sessões gerenciadas pelo Motor v3.
// Rotas autenticadas por token de serviço próprio (OPENCLAW_CONSOLE_SERVICE_TOKEN), montadas ANTES do
// proxy global para que não sejam engolidas pelo rewrite /api/*. Ver contrato no header de motor-sessions.ts.
import { MotorSessionRegistry, annotateWatchdogManaged, installMotorSessionsRoutes } from './motor-sessions.ts';
// (Fantasmas E — Desvio 1b, subtarefa 3) Criação/fork de sessão com campo opcional `managed` e registro explícito
// da chave canônica no MotorSessionRegistry quando managed===true. Montadas ANTES do proxy /api/* para que as rotas
// POST interceptem a criação/fork antes do rewrite PT→EN; sem o flag o comportamento é idêntico ao proxy existente.
import { installMotorSessionCreateRoutes } from './motor-session-create.ts';

const app = express();

const PORT = Number(process.env.PORT) || 3015;
const UPSTREAM = (process.env.PAINEL_UPSTREAM_URL || 'https://openclaw-api.webconnect.com.br').replace(/\/+$/, '');
const CONSOLE_TOKEN = process.env.OPENCLAW_CONSOLE_TOKEN?.trim() ?? '';

// --- health local (nunca vai pro upstream) -----------------------------------
app.get('/api/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'painel-bff',
    mode: 'proxy-old-console',
    upstream: UPSTREAM,
    port: PORT,
    timestamp: new Date().toISOString(),
  });
});

// --- autenticação (token compartilhado PAINEL_AUTH_TOKEN) --------------------
// Falha fechada: sem token no .env, tudo (menos health/check) é recusado.
if (!process.env.PAINEL_AUTH_TOKEN?.trim()) {
  console.error(
    '[painel-bff] ⚠ PAINEL_AUTH_TOKEN ausente — o painel vai RECUSAR todas as requisições (exceto /api/health e /api/auth/check). Configure o .env.',
  );
}
app.post(
  '/api/auth/login',
  express.json({ limit: '16kb' }),
  express.urlencoded({ extended: false, limit: '16kb' }),
  handleLogin,
);
app.post('/api/auth/logout', handleLogout);

// --- registro de sessões do motor-v3 (/api/watchdog/motor-sessions) ----------
// Montado ANTES do requireAuth humano: quem chama é o Motor v3 com token próprio
// OPENCLAW_CONSOLE_SERVICE_TOKEN (Authorization: Bearer), não a sessão humana.
// Também precisa vir antes do proxy /api/*. Sem a env configurada → 503 (feature desligada).
const motorRegistry = new MotorSessionRegistry();
motorRegistry.loadFromDisk(); // resync no boot: sobrevive a restart via data/motor-sessions.json
installMotorSessionsRoutes(app, { registry: motorRegistry });

app.get('/api/auth/check', handleAuthCheck);
app.use(requireAuth);

// --- criação/fork de sessões gerenciadas (/api/sessoes + /api/sessoes/fork) -----------------------
// Rotas humanas como o resto do painel: ficam DEPOIS do requireAuth e ANTES do proxy /api/* (senão o rewrite
// engoliria). Usam o MESMO motorRegistry das rotas de serviço — registro na criação quando managed===true.
installMotorSessionCreateRoutes(app, { registry: motorRegistry });

// --- rotas openclaw (únicos fontes; precisam vir ANTES do proxy genérico) -----
// O middleware equivalente no dev-server do Vite foi REMOVIDO (task-p19-1406);
// não existe mais cópia morta — este BFF responde por si.
installOpenClawRoutes(app);

// --- enriquecimento GET /api/watchdog com flag `managed` ----------------------
// (Fantasmas E — Desvio 1b, subtarefa 5) O estado do watchdog vem do console ANTIGO via proxy;
// este middleware acrescenta um booleano `managed` derivado apenas do registro explícito local
// (MotorSessionRegistry) — sem payload novo e sem regex. Fica DEPOIS do requireAuth (o estado do
// Guardião é rota humana autenticada, como o resto do /api) e ANTES do proxy genérico. As
// sub-rotas de serviço '/api/watchdog/motor-sessions' são montadas antes e respondem sozinhas;
// qualquer outro caminho sob /api/watchdog cai no `next()` e segue o proxy normalmente.
// Falha interna ⇒ next() (proxy inalterado, tela Guardião não quebra); resposta 200 do upstream
// que não seja o estado esperado ⇒ 502 genérico, coerente com o resto da camada HTTP deste BFF.
app.use('/api/watchdog', express.raw({ type: () => true, limit: '8mb' }), async (req, res, next) => {
  // Só o estado do Guardião (GET/PUT exatos em /api/watchdog); subpaths seguem o proxy.
  const isWatchdogStateRoute =
    (req.method === 'GET' || req.method === 'PUT') && (req.path === '/' || req.path === '');
  if (!isWatchdogStateRoute) return next();

  try {
    const headers: Record<string, string> = {};
    if (CONSOLE_TOKEN) headers.authorization = `Bearer ${CONSOLE_TOKEN}`;
    const accept = req.headers['accept'];
    if (typeof accept === 'string' && accept) headers.accept = accept;

    // Corpo bruto repassado ao upstream (PUT config). Inline como no proxy genérico: o tipo
    // inferido de new Uint8Array(Buffer) é Uint8Array<ArrayBuffer>, aceito como BodyInit.
    const hasBody = Buffer.isBuffer(req.body) && req.body.length > 0;

    const targetUrl = `${UPSTREAM}/api/watchdog`;
    const upstreamRes = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: hasBody ? new Uint8Array(req.body) : undefined,
      redirect: 'manual',
    });

    const rawText = await upstreamRes.text();
    if (!upstreamRes.ok) {
      // Repassa status/corpo do upstream sem inventar erro próprio.
      res.status(upstreamRes.status);
      upstreamRes.headers.forEach((value, key) => {
        if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) return;
        res.setHeader(key, value);
      });
      res.end(rawText);
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      // Não é o estado esperado; devolve cru para não mascarar outra coisa na rota.
      res.status(502).json({ error: 'painel-bff: resposta inesperada de /api/watchdog.' });
      return;
    }

    const record = parsedJson as Record<string, unknown>;
    const recentValue = record['recent'];
    if (!Array.isArray(recentValue)) {
      res.status(502).json({ error: 'painel-bff: resposta inesperada de /api/watchdog.' });
      return;
    }

    const enrichedRecent = annotateWatchdogManaged(
      recentValue.filter((item): item is { sessionKey?: unknown } => !!item && typeof item === 'object'),
      (key) => motorRegistry.has(key),
    );

    res.status(upstreamRes.status);
    upstreamRes.headers.forEach((value, key) => {
      if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) return;
      res.setHeader(key, value);
    });
    res.json({ ...record, recent: enrichedRecent });
  } catch {
    // Qualquer falha interna ⇒ cai no proxy padrão em vez de quebrar a tela Guardião.
    next();
  }
});

// --- proxy /api/* -> console antigo -------------------------------------------
// Precisa vir ANTES de qualquer body parser para preservar o stream (SSE, uploads).
app.use('/api', express.raw({ type: () => true, limit: '32mb' }), async (req, res) => {
  const rewrittenPath = req.originalUrl
    .replace(/^\/api\/agentes/, '/api/agents')
    .replace(/^\/api\/sessoes/, '/api/sessions');
  const targetUrl = `${UPSTREAM}${rewrittenPath}`;

  const headers: Record<string, string> = {};
  if (CONSOLE_TOKEN) headers.authorization = `Bearer ${CONSOLE_TOKEN}`;
  const ct = req.headers['content-type'];
  if (typeof ct === 'string' && ct) headers['content-type'] = ct;
  const accept = req.headers['accept'];
  if (typeof accept === 'string' && accept) headers.accept = accept;

  const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && Buffer.isBuffer(req.body) && req.body.length > 0;

  try {
    const upstreamRes = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: hasBody ? new Uint8Array(req.body) : undefined,
      redirect: 'manual',
    });

    res.status(upstreamRes.status);
    upstreamRes.headers.forEach((value, key) => {
      if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) return;
      res.setHeader(key, value);
    });
    if (!upstreamRes.body) {
      res.end();
      return;
    }
    // Stream direto (SSE / respostas longas), sem bufferizar.
    const reader = upstreamRes.body.getReader();
    res.flushHeaders?.();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: `painel-bff: falha ao falar com upstream ${UPSTREAM}: ${msg}` });
  }
});

// --- frontend estatico (dist/) ------------------------------------------------
const distDir = path.join(process.cwd(), 'dist');
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir, { index: false }));
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else {
  console.warn('[painel-bff] dist/index.html nao encontrado — rodando so como API.');
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[painel-bff] ouvindo em 0.0.0.0:${PORT} (upstream ${UPSTREAM})`);
});
