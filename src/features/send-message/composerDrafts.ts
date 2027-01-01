/**
 * composerDrafts.ts — persistência de rascunho de mensagem por sessão.
 *
 * Regra de produto (igual ao console antigo): o que o usuário está digitando
 * deve permanecer na caixa de texto ao clicar/navegar para outro lugar e
 * voltar. Rascunho é best-effort: storage indisponível/corrompido nunca
 * quebra o composer.
 *
 * Puro e testável: o storage é injetável (default: window.localStorage).
 */

const STORAGE_KEY = 'painel:composer-drafts:v1';
const MAX_DRAFTS = 100;

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function defaultStorage(): DraftStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readAll(storage: DraftStorage | null): Record<string, string> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(storage: DraftStorage | null, drafts: Record<string, string>): void {
  if (!storage) return;
  try {
    const entries = Object.entries(drafts);
    const bounded =
      entries.length > MAX_DRAFTS ? entries.slice(entries.length - MAX_DRAFTS) : entries;
    storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(bounded)));
  } catch {
    // Storage indisponível ou cheio — rascunho é best-effort, nunca lança.
  }
}

export function loadDraft(
  sessionKey: string,
  storage: DraftStorage | null = defaultStorage(),
): string {
  return readAll(storage)[sessionKey] ?? '';
}

export function saveDraft(
  sessionKey: string,
  text: string,
  storage: DraftStorage | null = defaultStorage(),
): void {
  const drafts = readAll(storage);
  if (text) {
    drafts[sessionKey] = text;
  } else {
    delete drafts[sessionKey];
  }
  writeAll(storage, drafts);
}

export function clearDraft(
  sessionKey: string,
  storage: DraftStorage | null = defaultStorage(),
): void {
  saveDraft(sessionKey, '', storage);
}
