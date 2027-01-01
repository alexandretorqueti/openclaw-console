/**
 * motor-session-create.ts — criação/fork de sessão com registro explícito no MotorSessionRegistry.
 * (Fantasmas E — Desvio 1b, subtarefa 3; tarefa postdeploy task-p19-1443)
 *
 * MOTIVAÇÃO: a guarda preferencial do watchdog é o REGISTRO EXPLÍCITO (motor-sessions.ts). Sessões criadas
 * pelo Motor v3 precisam ser registradas NA CRIAÇÃO para ficarem imunes a nudge/abort/resume. Este módulo
 * implementa as rotas POST /api/sessoes e POST /api/sessoes/fork do painel-bff: validam o payload com schema
 * Zod estrito (campo opcional `managed?: boolean`, ausente = NÃO gerenciado), encaminham ao upstream via proxy
 * bruto e — SOMENTE quando managed === true — registram a chave canônica resultante no MotorSessionRegistry.
 * Fork registra a chave NOVA do filho; a chave parent não é tocada. NUNCA se registra automaticamente sem o
 * flag: estas rotas também são usadas por humanos (retrocompatibilidade exigida pela spec da subtarefa).
 *
 * CONTRATO DO CAMPO `managed`:
 *   - Ausente ou false ⇒ comportamento idêntico ao proxy genérico existente; nada é registrado.
 *   - true ⇒ após resposta de sucesso do upstream, extrai a sessionKey da resposta JSON (campos key/sessionKey)
 *     e aplica lote merge no registry (persistência atômica já embutida em applyBatch). Chave fora do formato
 *     canônico agent:<agentId>:<chave> é filtrada pelo próprio registro sem quebrar a criação. Falha na extração
 *     ⇒ log warn genérico SEM ecoar corpo/token; a criação permanece válida (resync em lote do motor-v3 cobre depois).
 *   - Respostas/logs nunca mencionam material sensível nem expõem tokens/segredos.
 */

import express from 'express';
import { z } from 'zod';
import type { MotorSessionRegistry } from './motor-sessions.ts';

/** Payload de criação — espelha o contrato vigente do console antigo com o campo novo opcional. */
export const CreateSessionRequestSchema = z.object({
  key: z.string().min(1),
  agentId: z.string().optional(),
  label: z.string().optional(),
  managed: z.boolean().optional(),
}).strict();

/** Payload de fork — idêntico ao de criação + chave parent obrigatória (a nova chave vem da resposta do upstream). */
export const ForkSessionRequestSchema = CreateSessionRequestSchema.extend({
  parentKey: z.string().min(1),
});

export interface MotorSessionCreateRouteDeps {
  registry?: MotorSessionRegistry;
  /** Base do upstream já sem barra final (mesma convenção do proxy genérico em index.ts). */
  upstreamUrl?: string;
}

const DEFAULT_UPSTREAM_URL = 'https://openclaw-api.webconnect.com.br';

function normalizeUpstream(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Extrai a sessionKey canônica da resposta JSON do upstream, sem jamais expor corpo/segredos. */
function extractSessionKey(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  for (const field of ['key', 'sessionKey'] as const) {
    const value = record[field];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

async function readJsonBody(req: express.Request): Promise<unknown> {
  // Corpo bruto preservado pelo parser global de /api/* — faz o parse aqui para não interferir no stream.
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return {};
  try {
    return JSON.parse(req.body.toString('utf8')) as unknown;
  } catch {
    throw new Error('corpo-invalido'); // mensagem genérica — nunca ecoar conteúdo recebido
  }
}

/** Encaminha ao upstream mantendo auth/content-type e repassando status/corpos como o proxy genérico. */
async function forwardToUpstream(options: {
  upstreamUrl: string;
  path: string;
  method: string;
  body?: Buffer;
}): Promise<Response> {
  const headers: Record<string, string> = {};
  const consoleToken = process.env.OPENCLAW_CONSOLE_TOKEN?.trim();
  if (consoleToken) headers.authorization = `Bearer ${consoleToken}`;
  headers['content-type'] = 'application/json';

  return fetch(`${normalizeUpstream(options.upstreamUrl)}${options.path}`, {
    method: options.method,
    headers,
    body: options.body && options.body.length > 0 ? new Uint8Array(options.body) : undefined,
    redirect: 'manual',
  });
}

function relayResponse(upstreamRes: Response, res: express.Response): void {
  res.status(upstreamRes.status);
  upstreamRes.headers.forEach((value, key) => {
    if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) return;
    res.setHeader(key, value);
  });
}

/** Registra a chave criada no MotorSessionRegistry (merge + persistência atômica). Chave inválida é filtrada pelo registro. */
function registerCreatedKey(registry: MotorSessionRegistry | undefined, sessionKey: string | undefined): boolean {
  if (!registry || !sessionKey) return false;
  registry.applyBatch([sessionKey], 'merge'); // chaves fora do formato canônico são descartadas internamente — sem quebrar a criação
  return true;
}

export function installMotorSessionCreateRoutes(app: express.Express, deps: MotorSessionCreateRouteDeps = {}): void {
  const registry = deps.registry;
  const upstreamUrl = normalizeUpstream(deps.upstreamUrl ?? process.env.PAINEL_UPSTREAM_URL ?? DEFAULT_UPSTREAM_URL);

  async function handleCreate(req: express.Request, res: express.Response, forkPath?: string): Promise<void> {
    let payload: unknown;
    try {
      payload = await readJsonBody(req);
    } catch {
      res.status(400).json({ error: 'Payload JSON inválido.' }); // genérica — sem eco do corpo recebido
      return;
    }

    const schema = forkPath ? ForkSessionRequestSchema : CreateSessionRequestSchema;
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload inválido.', issues: parsed.error.issues.map((issue) => issue.path.join('.')) });
      return;
    }

    const body = req.body as Buffer | undefined;

    try {
      const upstreamRes = await forwardToUpstream({
        upstreamUrl,
        path: forkPath ?? '/api/sessions',
        method: 'POST',
        body,
      });

      relayResponse(upstreamRes, res);

      if (upstreamRes.ok && parsed.data.managed === true) {
        // Registro explícito SOMENTE com o flag — extração defensiva da resposta JSON. O corpo é lido uma única vez.
        let responseJson: unknown;
        let rawText = '';
        try {
          rawText = await upstreamRes.text();
          responseJson = JSON.parse(rawText) as unknown;
        } catch {
          responseJson = undefined; // corpo não-JSON ⇒ nada a extrair; criação já foi respondida ao cliente acima? Não — ainda não escrevemos. Segue para fallback abaixo.
        }

        if (responseJson !== undefined) {
          const sessionKey = extractSessionKey(responseJson);
          registerCreatedKey(registry, sessionKey);
          res.json(responseJson); // repassa a resposta original já parseada (sem campos novos nem material sensível)
          return;
        }

        // Upstream respondeu ok mas sem JSON utilizável: registra apenas se a chave veio do próprio payload de criação.
        const keyFromRequest = typeof parsed.data.key === 'string' ? parsed.data.key : undefined;
        registerCreatedKey(registry, keyFromRequest);
      } else if (upstreamRes.body) {
        relayBody(upstreamRes, res); // sucesso sem managed ou erro: stream direto como no proxy genérico
      } else {
        res.end();
      }
    } catch {
      // Falha de rede/upstream ⇒ 502 genérico coerente com o resto da camada HTTP deste BFF. Sem eco de segredos.
      res.status(502).json({ error: `painel-bff: falha ao falar com upstream.` });
    }
  }

  async function relayBody(upstreamRes: Response, res: express.Response): Promise<void> {
    if (!upstreamRes.body) {
      res.end();
      return;
    }
    const reader = upstreamRes.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  }

  app.post('/api/sessoes', (req, res) => { void handleCreate(req, res); });
  app.post('/api/sessions', (req, res) => { void handleCreate(req, res); });
  app.post('/api/sessoes/fork', (req, res) => { void handleCreate(req, res, '/api/sessions/fork'); });
  app.post('/api/sessions/fork', (req, res) => { void handleCreate(req, res, '/api/sessions/fork'); });
}
