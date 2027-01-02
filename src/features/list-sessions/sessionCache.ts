// Cache local das listas de sessões por agente (IndexedDB) — fatia list-sessions.
// Nenhum método público lança: erros viram null/no-op + console.warn.
import { SessionItemSchema } from './schema';
import type { SessionItem } from './schema';

export const CACHE_DB_NAME = 'openclaw-painel';
// Legado-migracao: nome PT antigo do object store, removido no upgrade v1→v2.
// Perda de dados aceitável por design (cache TTL curto — ver CACHE_TTL_MS_PADRAO).
const LEGACY_STORE_NAME_PT = 'sessoes-list'; // legado-migracao: só usado para deletar o store antigo no onupgradeneeded
export const CACHE_STORE_NAME = 'sessions-list'; // keyed by agentId via put(valor, chave)
/** Versão atual do schema IndexedDB. Bump dispara o onupgradeneeded que migra o store legado. */
export const CACHE_DB_VERSION = 2;
export const CACHE_TTL_MS_PADRAO = 60_000;

/** Registro persistido da list de sessões de um agente. */
export interface AgentSessionCacheEntry {
  sessions: SessionItem[];
  nextOffset?: number | undefined;
  hasMore?: boolean | undefined;
  savedAt: number;
}

// Selo temporal que marca um registro como deliberadamente expirado (isCacheFresh sempre false).
// Usado em escritas parciais sem registro válido anterior: o próximo loadAgentCache força fetch remoto.
const SAVED_AT_EXPIRADO = 0;

/** Store injetável atrás da camada IndexedDB (implementação real ou memória nos testes). */
export interface SessionCacheStore {
  read(agentId: string): Promise<unknown>;
  write(agentId: string, entry: unknown): Promise<boolean>;
}

// Override usado pelos testes com store em memória; null restaura o padrão.
let storeOverride: SessionCacheStore | null = null;

/** Substitui o store (usado pelos testes com store em memória). Passar null restaura o padrão. */
export function setSessionCacheStore(store: SessionCacheStore | null): void {
  storeOverride = store;
}

// --- Lógica pura (espelha mergeSessions/sortByRecency da View desta fatia) ---

function sessionVersion(session: SessionItem): number {
  return Math.max(session.lastActivityAt ?? 0, session.updatedAt ?? 0); // mesma regra de recência usada na fatia
}

/** Ordena por recência (maior versão primeiro). */
export function sortByRecency(list: readonly SessionItem[]): SessionItem[] {
  return [...list].sort((a, b) => sessionVersion(b) - sessionVersion(a));
}

/** Merge por key: sessão nova substitui a anterior com a mesma key; resultado reordenado. */
export function mergeSessions(
  existentes: readonly SessionItem[],
  novas: readonly SessionItem[],
): SessionItem[] {
  const mapa = new Map<string, SessionItem>();
  for (const s of existentes) mapa.set(s.key, s);
  for (const s of novas) mapa.set(s.key, s); // versão mais recente vence na mesma key (upsert pontual e merge de páginas remotas)
  return sortByRecency(Array.from(mapa.values()));
}

/** Remove a sessão de , preservando a ordem do restante. */
export function removeSessionByKey(
  list: readonly SessionItem[],
  key: string,
): SessionItem[] {
  return list.filter((s) => s.key !== key);
}

/** Decisão de TTL pura: fresh quando salvo dentro da janela informada. */
export function isCacheFresh(
  entry: AgentSessionCacheEntry | null,
  ttlMs = CACHE_TTL_MS_PADRAO,
): boolean {
  if (!entry) return false; // sem entrada nunca está fresh
  return Date.now() - entry.savedAt <= ttlMs;
}

// --- Validação Zod: payload inválido é cache perdido (null), fail-closed por inteiro ---

function validatePayload(payload: unknown): AgentSessionCacheEntry | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const raw = payload as Record<string, unknown>;

  if (!Array.isArray(raw.sessions)) return null;
  const sessions: SessionItem[] = [];
  for (const item of raw.sessions) {
    const parsed = SessionItemSchema.safeParse(item); // qualquer item inválido ⇒ descarta o registro inteiro
    if (!parsed.success) return null;
    sessions.push(parsed.data);
  }

  let nextOffset: number | undefined;
  if (raw.nextOffset != null) {
    if (typeof raw.nextOffset !== 'number') return null;
    nextOffset = raw.nextOffset;
  }

  let hasMore: boolean | undefined;
  if (raw.hasMore != null) {
    if (typeof raw.hasMore !== 'boolean') return null;
    hasMore = raw.hasMore;
  }

  if (typeof raw.savedAt !== 'number') return null;

  return { sessions, nextOffset, hasMore, savedAt: raw.savedAt };
}

// --- Camada IndexedDB real + fallback no-op ---

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION); // resolvido em tempo de chamada — seguro sob Node/vitest
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) {
        db.createObjectStore(CACHE_STORE_NAME); // chave out-of-line: agentId via put(valor, agentId)
      }
      if (db.objectStoreNames.contains(LEGACY_STORE_NAME_PT)) {
        db.deleteObjectStore(LEGACY_STORE_NAME_PT); // legado-migracao: remove o store PT antigo; dados perdidos são aceitáveis (cache TTL curto)
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('falha ao abrir IndexedDB'));
  });
}

/** Store real sobre IndexedDB. Lança apenas internamente; o chamador converte em null/no-op. */
export function createIndexedDbSessionCacheStore(
  obterBanco: () => Promise<IDBDatabase> = openDatabase,
): SessionCacheStore {
  let dbPromise: Promise<IDBDatabase> | null = null;

  async function withStore<T>(operacao: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    dbPromise ??= obterBanco(); // conexão lazy e reutilizada entre operações
    const db = await dbPromise;
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(CACHE_STORE_NAME, 'readwrite');
      const request = operacao(transaction.objectStore(CACHE_STORE_NAME));
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => reject(request.error ?? new Error('transação IndexedDB falhou'));
    });
  }

  return {
    read(agentId: string): Promise<unknown> {
      return withStore((store) => store.get(agentId)).catch(() => undefined); // ausente/corrompido ⇒ undefined → validatePayload devolve null
    },
    write(agentId: string, entry: unknown): Promise<boolean> {
      return withStore((store) => store.put(entry, agentId))
        .then(() => true)
        .catch(() => false); // falha silenciosa para o chamador público
    },
  };
}

/** Store no-op usado quando não há indexedDB (Node/testes sem DOM ou abertura do db falhou). */
export function createSessionCacheStoreNoOp(): SessionCacheStore {
  return {
    async read() {
      return null; // cache sempre perdido — comportamento degradado mas seguro
    },
    async write() {
      console.warn('[session-cache] store indisponível; gravação ignorada'); // nunca lança; apenas avisa que nada foi persistido
      return false; // sinaliza ao chamador que a escrita não aconteceu, sem interromper fluxo algum
    },
  };
}

// --- Resolução do store em tempo de chamada (import seguro sob Node/vitest) ---

interface IndexedDbLike {
  open(name: string, version?: number): IDBOpenDBRequest;
}

function resolveStore(): SessionCacheStore {
  if (storeOverride) return storeOverride; // teste injetou store em memória? usa ele.
  const index = (globalThis as Record<string, unknown>).indexedDB as IndexedDbLike | undefined; // resolvido em tempo de chamada — import é seguro sob Node/vitest
  if (!index || typeof index.open !== 'function') return createSessionCacheStoreNoOp(); // ambiente sem IDB ⇒ fallback silencioso
  return createIndexedDbSessionCacheStore();
}

// --- API pública (nunca lança na superfície exposta ao consumidor da fatia) ---

/** Lê o registro do agente validado contra os schemas da fatia. */
export async function loadAgentCache(
  agentId: string,
): Promise<CachedAgentSessions | null> {
  try {
    const raw = await resolveStore().read(agentId); // ausente ou corrompido ⇒ validatePayload devolve null (cache perdido)
    return validatePayload(raw);
  } catch (err) {
    console.warn('[session-cache] falha ao ler cache de sessões', err);
    return null;
  }
}

/** Grava a list completa do agente (usado após fetch remoto bem-sucedido). */
export async function saveAgentCache(
  agentId: string,
  data: Omit<AgentSessionCacheEntry, 'savedAt'> & { savedAt?: number },
): Promise<boolean> {
  try {
    const entry: AgentSessionCacheEntry = { ...data, savedAt: Date.now() }; // selo temporal fresco no momento da escrita
    return await resolveStore().write(agentId, entry);
  } catch (err) {
    console.warn('[session-cache] falha ao gravar cache de sessões', err);
    return false;
  }
}

/** Insere ou substitui uma sessão no registro do agente (upsert pontual). */
export async function upsertCachedSession(
  agentId: string,
  session: SessionItem,
): Promise<boolean> {
  try {
    const current = validatePayload(await resolveStore().read(agentId)); // lê-modifica-grava sempre sobre o registro persistido
    // Escrita parcial NUNCA re-fresca o snapshot: com registro válido, preserva o savedAt original;
    // sem registro válido, grava marcado como expirado (fetch remoto no próximo load, mesmo que o
    // upsert conclua antes do remount — evita esconder as demais sessões do agente pelo TTL).
    const entry: AgentSessionCacheEntry = current
      ? { ...current, sessions: mergeSessions(current.sessions, [session]) } // mergeSessions reordena por recência
      : { sessions: [session], savedAt: SAVED_AT_EXPIRADO };
    return await resolveStore().write(agentId, entry);
  } catch (err) {
    console.warn('[session-cache] falha ao upsert de sessão no cache', err);
    return false;
  }
}

/**
 * Aplica um patch parcial à sessão de `key` no registro do agente (edições fora de rename/upsert completo).
 * Key inexistente, registro ausente ou inválido ⇒ no-op (retorna false) sem lançar.
 * A entry resultante é revalidada (fail-closed) antes de gravar; como escrita parcial que é,
 * preserva o savedAt do snapshot (mesma regra promovida para upsert/remove — nunca re-fresca o TTL).
 */
export async function patchCachedSession(
  agentId: string,
  key: string,
  patch: Partial<SessionItem>,
): Promise<boolean> {
  try {
    const current = validatePayload(await resolveStore().read(agentId)); // lê-modifica-grava sempre sobre o registro persistido
    if (!current) return false; // registro ausente/inválido ⇒ no-op
    const index = current.sessions.findIndex((s) => s.key === key);
    if (index < 0) return false; // key inexistente ⇒ no-op (patch não cria sessão)
    const sessions = [...current.sessions];
    sessions[index] = { ...sessions[index], ...patch }; // merge do patch preservando a ordem do restante
    const entry: AgentSessionCacheEntry = { ...current, sessions }; // escrita parcial: mesma regra do upsert/remove — nunca re-fresca o snapshot
    const validatedEntry = validatePayload(entry); // fail-closed: patch que invalide a entry não é gravado
    if (!validatedEntry) return false;
    return await resolveStore().write(agentId, validatedEntry);
  } catch (err) {
    console.warn('[session-cache] falha ao aplicar patch de sessão no cache', err);
    return false;
  }
}

/** Remove uma sessão do registro do agente, preservando nextOffset/hasMore/savedAt originais. */
export async function removeCachedSession(
  agentId: string,
  key: string,
): Promise<boolean> {
  try {
    const current = validatePayload(await resolveStore().read(agentId)); // lê-modifica-grava sempre sobre o registro persistido
    if (!current) return true; // sem registro válido ⇒ nada a escrever (no-op; mantém comportamento current)
    // Escrita parcial: preserva o savedAt original (não re-fresca o snapshot ao remover uma sessão).
    const entry: AgentSessionCacheEntry = {
      ...current,
      sessions: removeSessionByKey(current.sessions, key), // remove preservando nextOffset/hasMore/savedAt originais
    };
    return await resolveStore().write(agentId, entry);
  } catch (err) {
    console.warn('[session-cache] falha ao remover sessão do cache', err);
    return false;
  }
}

// Alias de compatibilidade para o tipo de retorno público.
export type CachedAgentSessions = AgentSessionCacheEntry;
