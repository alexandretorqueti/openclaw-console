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

// --- proxy pass-through /api/watchdog/motor-sessions* -> upstream ------------
// Montado ANTES do requireAuth humano: quem chama é o Motor v3 com Authorization: Bearer
// próprio. O painel-bff não mantém registro local — repassa header Authorization do chamador
// (sem logar token) e deixa o upstream decidir 200/401/503.
app.use('/api/watchdog/motor-sessions', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
  const targetUrl = `${UPSTREAM}${req.originalUrl}`;
  const headers: Record<string, string> = {};
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth) headers.authorization = auth;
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
    const rawBody = await upstreamRes.arrayBuffer();
    res.end(Buffer.from(rawBody));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: `painel-bff: falha ao falar com upstream ${UPSTREAM}: ${msg}` });
  }
});

app.get('/api/auth/check', handleAuthCheck);
app.use(requireAuth);

// --- rotas openclaw (únicos fontes; precisam vir ANTES do proxy genérico) -----
// O middleware equivalente no dev-server do Vite foi REMOVIDO (task-p19-1406);
// não existe mais cópia morta — este BFF responde por si.
installOpenClawRoutes(app);

// --- proxy /api/* -> console antigo -------------------------------------------
// Precisa vir ANTES de qualquer body parser para preservar o stream (SSE, uploads).
app.use('/api', express.raw({ type: () => true, limit: '32mb' }), async (req, res) => {
  // Alias de retrocompatibilidade: rotas antigas em PT-BR (/api/agentes, /api/sessoes)
  // são reescritas para as canônicas em EN (/api/agents, /api/sessions). O frontend
  // já fala só EN; isto permanece para URLs antigas salvas em favoritos/docs do console.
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
