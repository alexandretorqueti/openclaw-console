/**
 * motor-sessions.ts — registro/resync em lote das sessões gerenciadas pelo Motor v3. (Fantasmas E — Desvio 1b, subtarefa 2)
 *
 * MOTIVAÇÃO: o watchdog do BFF nunca deve reanimar/nudjar sessões criadas e supervisionadas pelo
 * Motor v3 (desvios de retomada automática viram corrida/takeover no Gateway). A guarda preferencial é REGISTRO EXPLÍCITO: quem sabe quais chaves são automatizadas é o próprio motor-v3, que cria prefixos novos o tempo todo — qualquer lista fixa de regex escaparia silenciosamente. Este módulo implementa a fonte desse registro; a aplicação da guarda em noteActivity()/noteChat() vive no RunWatchdog do console antigo (repo openclaw-console), não neste BFF — o arquivo de watchdog órfão aqui criado (sob apps/) nunca era compilado/importado e foi removido.
 *
 * ROTAS montadas por installMotorSessionsRoutes(app):
 *   POST /api/watchdog/motor-sessions  { keys: string[], mode?: "replace" | "merge" } → upsert + persistência JSON atômica
 *   GET  /api/watchdog/motor-sessions                                                → conjunto atual (diagnóstico p/ o motor-v3)
 *
 * AUTENTICAÇÃO (convenção de segredos do projeto: só env var, nunca literal em código/repo/logs):
 *   - Token esperado na env OPENCLAW_CONSOLE_SERVICE_TOKEN, comparado EM TEMPO CONSTANTE (timingSafeEqual sobre SHA-256 dos dois lados — sem length-oracle).
 *   - Header obrigatório: `Authorization: Bearer <token>`. Cookie/query NÃO são aceitos (rotas de serviço, não UI).
 *   - Env ausente/vazia            → 503 ("feature desligada") SEM verificar token. Padrão fail-closed existente no código. A ordem é sempre feature-check ANTES de auth para que um servidor com a feature desligada não revele nada sobre credenciais.
 *   - Token ausente ou inválido    → 401 genérico; as respostas NUNCA ecoam o token recebido nem expõem o valor esperado em logs/corpos.
 *   Estas rotas usam autenticação PRÓPRIA e devem ser montadas antes do requireAuth humano do painel-bff (que exigiria PAINEL_AUTH_TOKEN), pois quem chama é o Motor v3 com seu próprio token de serviço.
 *
 * CONTRATO DE CHAMADA PARA O RESYNC DE BOOT DO MOTOR-V3 (formato que ele deve usar):
 *   1. Chaves reportadas EXATAMENTE como usadas internamente pelo motor, no formato canônico
 *      `agent:<agentId>:<chave>` (ex.: "agent:tecnico-universal:dev-2574-task-p19-1443-s2").
 *      Qualquer chave fora desse formato rejeita o lote INTEIRO com 400 e mensagem genérica — sem eco da chave recebida (pode conter material sensível).
 *   2. Resync completo após restart do BFF/console:
 *        POST /api/watchdog/motor-sessions
 *        Authorization: Bearer $OPENCLAW_CONSOLE_SERVICE_TOKEN   ← mesma env compartilhada; nunca logar/imprimir o valor
 *        Content-Type: application/json
 *        { "keys": ["agent:a:k1", "agent:b:k2"], "mode": "replace" }
 *      - mode ausente ⇒ "merge" (adiciona ao conjunto existente sem apagar nada) — seguro para chamadas incrementais durante a operação.
 *      - mode "replace" substitui o conjunto inteiro pelo enviado (usar SOMENTE no resync de boot, quando o motor tem a lista completa).
 *   3. Payload limitado: até MAX_KEYS (5000) chaves por requisição; acima disso → 400 genérico ("muitas chaves"). Body JSON limitado a 1 MB.
 *   4. Respostas esperadas:
 *        POST 200 { ok:true, count:<total registrado> } | GET 200 { keys:[...] }
 *        400 payload/chave inválidos · 401 credencial ausente/inválida · 503 feature desligada · 500 falha de persistência.
 *      Nenhuma resposta inclui o token ou qualquer campo derivado dele.
 *   5. Persistência: JSON em <dataDir>/motor-sessions.json (default ./data), gravado atomicamente (tmp + rename); sobrevive a restart do processo e é recarregado no boot via loadFromDisk(). Em falha de disco a resposta é 500 genérica sem detalhes internos.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';

/** Env que carrega o token de serviço compartilhado entre BFF e Motor v3. */
export const SERVICE_TOKEN_ENV = 'OPENCLAW_CONSOLE_SERVICE_TOKEN';

/** Limite de chaves por requisição POST (payload limitado — ver header). */
export const MAX_KEYS = 5_000;

/** Nome default do arquivo de persistência dentro do dataDir. */
const DEFAULT_FILE_NAME = 'motor-sessions.json';

/** Formato canônico das sessionKeys gerenciadas pelo motor-v3: agent:<agentId>:<chave>. */
const SESSION_KEY_PATTERN = /^agent:[^:\s]+:.+$/u;

function isValidSessionKey(key: unknown): key is string {
  return typeof key === 'string' && !key.includes('\n') && !key.includes('\r') && SESSION_KEY_PATTERN.test(key);
}

/** Comparação em tempo constante com proteção contra length-oracle (SHA-256 dos dois lados). */
function tokensEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function bearerToken(headerValue: unknown): string | null {
  if (typeof headerValue !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/iu.exec(headerValue.trim());
  return match ? match[1]! : null;
}

export interface MotorSessionsStoreOptions {
  /** Diretório do arquivo JSON de persistência. Default: <cwd>/data */
  dataDir?: string;
  /** Nome do arquivo dentro de dataDir. Default: motor-sessions.json */
  fileName?: string;
}

interface PersistedShape { version: number; updatedAt: string; keys: string[] }

export class MotorSessionRegistry {
  private readonly options: MotorSessionsStoreOptions;
  private keys = new Set<string>();

  constructor(options: MotorSessionsStoreOptions = {}) {
    this.options = options;
  }

  get filePath(): string {
    const dir = this.options.dataDir ?? path.join(process.cwd(), 'data');
    return path.join(dir, this.options.fileName ?? DEFAULT_FILE_NAME);
  }

  size(): number { return this.keys.size; }

  list(): string[] { return [...this.keys].sort((a, b) => a.localeCompare(b)); }

  has(key: string): boolean { return this.keys.has(key); }

  /** Carrega o conjunto persistido no boot (best-effort: ausente/corrompido ⇒ vazio). */
  loadFromDisk(): void {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.keys = new Set(parsed.filter(isValidSessionKey));
        return;
      }
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Partial<PersistedShape>).keys)) {
        this.keys = new Set(((parsed as PersistedShape).keys).filter(isValidSessionKey));
      }
    } catch {
      // Arquivo inexistente na primeira execução é estado normal — registry começa vazio.
    }
  }

  private persistSync(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload: PersistedShape = { version: 1, updatedAt: new Date().toISOString(), keys: this.list() };
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath); // rename atômico no mesmo filesystem
  }

  /** Aplica um lote já validado e persiste. merge adiciona sem apagar; replace substitui o conjunto. */
  applyBatch(keysIn: readonly string[], mode: 'merge' | 'replace'): { added: number; removed: number; total: number } {
    const before = new Set(this.keys);
    const next = mode === 'replace' ? new Set<string>() : new Set(before);
    for (const key of keysIn) next.add(key);

    let added = 0;
    for (const key of keysIn) if (!before.has(key)) added += 1;
    let removed = 0;
    if (mode === 'replace') {
      for (const existing of before) if (!next.has(existing)) removed += 1;
    }

    this.keys = next;
    this.persistSync();
    return { added, removed, total: next.size };
  }

  /** Substitui o conjunto inteiro em memória e persiste (uso interno/testes). */
  replaceAll(keysIn: Iterable<string>): void {
    this.keys = new Set(keysIn);
    this.persistSync();
  }

  clear(): void { this.keys.clear(); }

  /** Persiste o estado atual sem alterar a memória (round-trip disco→memória em testes). */
  save(): void { this.persistSync(); }
}

export interface MotorSessionsRouteDeps {
  registry?: MotorSessionRegistry;
}

/** Monta as rotas autenticadas /api/watchdog/motor-sessions no app Express. Uma única instalação por processo. */
export function installMotorSessionsRoutes(app: express.Express, deps: MotorSessionsRouteDeps = {}): void {
  const registry = deps.registry ?? new MotorSessionRegistry();

  // Guards na ordem correta: feature-check (503) ANTES de auth (401). Sem a env configurada o servidor não revela nada sobre credenciais.
  function guard(req: express.Request, res: express.Response): boolean {
    const expected = process.env[SERVICE_TOKEN_ENV]?.trim() ?? '';
    if (!expected) {
      res.status(503).json({ error: 'Registro de sessões do motor desligado (OPENCLAW_CONSOLE_SERVICE_TOKEN não configurado).' });
      return false;
    }
    const provided = bearerToken(req.headers['authorization']);
    if (!provided || !tokensEqual(provided, expected)) {
      res.status(401).json({ error: 'Não autenticado.' }); // genérica — sem eco do token recebido/esperado
      return false;
    }
    return true;
  }

  app.post('/api/watchdog/motor-sessions', express.json({ limit: '1mb' }), (req, res) => {
    if (!guard(req, res)) return;

    const body: unknown = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Payload inválido: esperado objeto JSON.' });
      return;
    }
    const record = body as Record<string, unknown>;

    let modeRaw = record['mode'];
    if (modeRaw === undefined) modeRaw = 'merge'; // default seguro p/ chamadas incrementais
    if (typeof modeRaw !== 'string' || (modeRaw !== 'replace' && modeRaw !== 'merge')) {
      res.status(400).json({ error: "Campo 'mode' deve ser \"replace\" ou \"merge\"." });
      return;
    }

    const keysValue = record['keys'];
    if (!Array.isArray(keysValue)) {
      res.status(400).json({ error: "Campo obrigatório ausente ou inválido: 'keys' deve ser uma lista de chaves no formato agent:<agentId>:<chave>." });
      return;
    }
    if (keysValue.length > MAX_KEYS) {
      res.status(400).json({ error: `Muitas chaves por requisição (máximo ${MAX_KEYS}).` });
      return;
    }

    const invalidCount = keysValue.filter((k) => !isValidSessionKey(k)).length;
    if (invalidCount > 0) {
      res.status(400).json({ error: `${invalidCount} chave(s) fora do formato aceito agent:<agentId>:<chave>. Lote rejeitado integralmente.` }); // sem eco das chaves recebidas
      return;
    }

    try {
      registry.applyBatch(keysValue, modeRaw);
      res.status(200).json({ ok: true, count: registry.size() });
    } catch {
      res.status(500).json({ error: 'Falha ao registrar sessões do motor.' }); // genérica — sem detalhes internos/token
    }
  });

  app.get('/api/watchdog/motor-sessions', (_req, res) => {
    if (!guard(_req, res)) return;
    try {
      res.status(200).json({ keys: registry.list() });
    } catch {
      res.status(500).json({ error: 'Falha ao consultar sessões registradas.' });
    }
  });
}

/**
 * (Fantasmas E — Desvio 1b, subtarefa 5) Deriva o flag booleano `managed` para as entradas do
 * estado do watchdog exposto em GET/PUT /api/watchdog. Fonte: registro explícito local
 * (`MotorSessionRegistry.has`) — as mesmas chaves que o Motor v3 informou ao criar as sessões.
 * A regex transitória do RunWatchdog (`cfg.managedSessionKeyPattern`) NÃO é
 * aplicada nesta camada: ela só
 * existe no estado vivo do RunWatchdog (console antigo) e vale para a guarda de noteActivity/noteChat
 * (subtarefa 4), não para o registro local deste BFF — aqui a fonte preferencial é o registro
 * explícito reportado pelo Motor.
 *
 * Função pura e defensiva: eventos sem sessionKey string recebem managed=false; nunca lança nem
 * muta os objetos recebidos (retorna cópias rasas com o campo acrescentado).
 */
export function annotateWatchdogManaged<T extends { sessionKey?: unknown }>(
  events: readonly T[],
  hasKey: (key: string) => boolean,
): Array<T & { managed: boolean }> {
  return events.map((event) => ({
    ...event,
    managed: typeof event.sessionKey === 'string' && hasKey(event.sessionKey),
  }));
}
