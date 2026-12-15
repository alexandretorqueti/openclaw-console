// Voz fixa nas chamadas de presença (2026-12-15, pedido do Alexandre): em vez de
// deixar o TTS inventar a entonação do "Alexandreeee, você está aí?", ele GRAVA a
// frase com a própria voz na tela de Voz e o gate toca o clip nas esperas.
// Persistência: IndexedDB (chave = frase exata; valor = Blob webm/opus). Sem backend,
// sem infra — o clip vive no navegador; o fallback sem clip é o TTS normal.
// Editar o texto de uma frase solta o clip (a chave é o texto).

const DB_NAME = "openclaw-console-presence";
const DB_VERSION = 1;
const STORE = "clips";

export interface PresenceClip {
  blob: Blob;
  mime: string;
  createdAt: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

function tx(db: IDBDatabase, mode: IDBTransactionMode): IDBTransaction {
  return db.transaction(STORE, mode);
}

export async function getPresenceClip(phrase: string): Promise<PresenceClip | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = tx(db, "readonly").objectStore(STORE).get(phrase);
      req.onsuccess = () => resolve((req.result as PresenceClip | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putPresenceClip(phrase: string, blob: Blob): Promise<void> {
  const db = await openDb();
  if (!db) throw new Error("IndexedDB indisponível");
  const value: PresenceClip = { blob, mime: blob.type || "audio/webm", createdAt: Date.now() };
  await new Promise<void>((resolve, reject) => {
    try {
      const t = tx(db, "readwrite");
      t.objectStore(STORE).put(value, phrase);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error ?? new Error("falha ao gravar clip"));
    } catch (err) {
      reject(err instanceof Error ? err : new Error("falha ao gravar clip"));
    }
  });
}

export async function deletePresenceClip(phrase: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const t = tx(db, "readwrite");
      t.objectStore(STORE).delete(phrase);
      t.oncomplete = () => resolve();
      t.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Mapa frase→createdAt dos clips gravados (para a UI marcar o que já tem voz fixa). */
export async function listPresenceClips(): Promise<Record<string, number>> {
  const db = await openDb();
  if (!db) return {};
  return new Promise((resolve) => {
    try {
      const out: Record<string, number> = {};
      const req = tx(db, "readonly").objectStore(STORE).openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return resolve(out);
        out[String(cur.key)] = (cur.value as PresenceClip)?.createdAt ?? 0;
        cur.continue();
      };
      req.onerror = () => resolve(out);
    } catch {
      resolve({});
    }
  });
}

// ---------------------------------------------------------------- playback

let clipStop: (() => void) | null = null;

/**
 * Toca um clip e resolve quando termina (fim natural, erro ou stopPresenceClip).
 * Usado pelo gate (deps.speak) e pela prévia da tela de Voz. Autoplay bloqueado
 * → resolve logo (fail-open; a espera continua e o próximo round tenta de novo).
 */
export function playPresenceClip(blob: Blob): Promise<void> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const el = new Audio(url);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (clipStop && stopCurrent === clipStop) clipStop = null;
      URL.revokeObjectURL(url);
      resolve();
    };
    const stopCurrent = () => {
      try { el.pause(); } catch { /* já dead */ }
      finish();
    };
    clipStop = stopCurrent;
    el.onended = finish;
    el.onerror = finish;
    void el.play().catch(finish);
  });
}

/** Interrompe o clip em reprodução (ex.: espera cancelada). */
export function stopPresenceClip(): void {
  clipStop?.();
}
