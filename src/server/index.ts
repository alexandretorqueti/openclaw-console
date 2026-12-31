/**
 * painel-bff — servidor Express do painel (porta 3015).
 *
 * Fase 1 da migracao: serve o front buildado (dist/) e encaminha /api/* para o
 * console antigo (openclaw-api), com as mesmas regras de rewrite/headers que o
 * proxy do Vite em vite.config.ts usava no dev (5173). Assim o painel fica
 * funcional em :3015 (e pelo tunel painel.globaltecnologia.net) sem tocar no
 * console antigo (:6280) nem no motor GerenteAgentes.
 *
 * Rotas /api/channels e /api/openclaw-config serao portadas para ca nas
 * proximas fatias (helpers em src/openclaw-config-api.ts).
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
import { installMotorSessionsRoutes } from './motor-sessions.ts';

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
installMotorSessionsRoutes(app);

app.get('/api/auth/check', handleAuthCheck);
app.use(requireAuth);

// --- rotas portadas do dev middleware (precisam vir ANTES do proxy) ---------
installOpenClawRoutes(app);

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
