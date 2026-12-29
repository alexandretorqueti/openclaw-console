/**
 * auth.ts — autenticação do painel-bff.
 *
 * Contexto: o BFF é exposto publicamente via túnel (painel.globaltecnologia.net)
 * e injeta o OPENCLAW_CONSOLE_TOKEN no upstream; sem auth própria, qualquer
 * pessoa na internet usaria o console antigo (e as rotas docker-exec de config)
 * com as credenciais do servidor.
 *
 * Modelo: token compartilhado (PAINEL_AUTH_TOKEN no .env). Aceito via:
 *   - header  Authorization: Bearer <token>
 *   - cookie  painel_auth (HttpOnly, setado pelo login)
 *   - query   ?token=<token>  (fallback prático p/ EventSource/links)
 * Falha fechada: sem PAINEL_AUTH_TOKEN configurado, tudo (menos /api/health e
 * /api/auth/check) é recusado.
 */
import { timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';

const COOKIE_NAME = 'painel_auth';
const MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 dias

function expectedToken(): string {
  return process.env.PAINEL_AUTH_TOKEN?.trim() ?? '';
}

function tokensEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

export function isAuthenticated(req: Request): boolean {
  const expected = expectedToken();
  if (!expected) return false; // falha fechada

  const header = req.headers.authorization;
  if (typeof header === 'string' && tokensEqual(header, `Bearer ${expected}`)) {
    return true;
  }
  if (tokensEqual(parseCookies(req.headers.cookie)[COOKIE_NAME] ?? '', expected)) {
    return true;
  }
  const queryToken = req.query?.token;
  if (typeof queryToken === 'string' && tokensEqual(queryToken, expected)) {
    return true;
  }
  return false;
}

const LOGIN_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Painel — login</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#0b1220; color:#e2e8f0; font-family:system-ui,-apple-system,sans-serif; }
  .card { background:#111a2e; border:1px solid #1e293b; border-radius:12px; padding:32px;
          width:min(360px,90vw); }
  h1 { font-size:18px; margin:0 0 4px; color:#38bdf8; }
  p { font-size:13px; color:#94a3b8; margin:0 0 20px; }
  input { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px;
          border:1px solid #334155; background:#0b1220; color:#e2e8f0; font-size:14px; }
  input:focus { outline:none; border-color:#38bdf8; }
  button { margin-top:14px; width:100%; padding:10px; border:0; border-radius:8px;
           background:#0ea5e9; color:#04121f; font-weight:600; font-size:14px; cursor:pointer; }
  button:hover { background:#38bdf8; }
  .erro { color:#f87171; font-size:13px; margin:10px 0 0; }
</style>
</head>
<body>
  <form class="card" method="POST" action="/api/auth/login">
    <h1>Painel</h1>
    <p>Informe o token de acesso do painel.</p>
    <input type="password" name="token" placeholder="Token" autofocus autocomplete="current-password" />
    <button type="submit">Entrar</button>
    <p class="erro">__ERROR__</p>
  </form>
</body>
</html>`;

function loginPage(error = ''): string {
  return LOGIN_HTML.replace('__ERROR__', error);
}

export const requireAuth: RequestHandler = (req, res, next) => {
  if (isAuthenticated(req)) {
    next();
    return;
  }
  const accept = String(req.headers.accept ?? '');
  if (req.method === 'GET' && accept.includes('text/html')) {
    res.status(401).set('Content-Type', 'text/html; charset=utf-8').send(loginPage());
    return;
  }
  res.status(401).json({ error: 'Não autenticado. Informe o token do painel (PAINEL_AUTH_TOKEN).' });
};

export function handleLogin(req: Request, res: Response): void {
  const expected = expectedToken();
  const provided = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  if (!expected || !tokensEqual(provided, expected)) {
    res.status(401).set('Content-Type', 'text/html; charset=utf-8').send(loginPage('Token incorreto.'));
    return;
  }
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${expected}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_SECONDS}`,
  );
  res.redirect(302, '/');
}

export function handleLogout(_req: Request, res: Response): void {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.redirect(302, '/');
}

export function handleAuthCheck(req: Request, res: Response): void {
  res.json({ authenticated: isAuthenticated(req) });
}
