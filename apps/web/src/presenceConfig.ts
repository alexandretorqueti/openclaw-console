// Presença (2026-12-14): fonte ÚNICA de verdade das frases de chamada e das
// regex de resposta de presença, com tela de configuração (VoicePanel).
// Cada padrão é comparado com a fala NORMALIZADA (minúscula, sem acento/
// pontuação) e ANCORADA pelo console — na tela você escreve só o miolo,
// ex.: "cheg(ei|ou)". Persistido em localStorage por navegador (mesmo padrão
// do ttsConfig); o gate lê a config AO VIVO a cada checagem.

/** Intervalo entre as chamadas de presença enquanto ele não aparece. */
export const PRESENCE_CALL_MS = 5 * 60_000;

/** Frases de chamada padrão (o gate sorteia sem repetir a última). */
export const DEFAULT_CALL_PHRASES = [
  "Alexandre, preciso falar uma coisa.",
  "Alexandre, você está aí?",
  "Alexandreeee!",
  "Alexandre, posso te contar uma coisa?",
  "Alexandre, tenho uma resposta pra você.",
  "Alexandre, tá me ouvindo?",
];

/** Respostas de presença padrão — cada linha é um regex ancorado na fala normalizada. */
export const DEFAULT_PRESENCE_PATTERNS = [
  "e (ai|a|ca)|ca",
  "t(o|a|ou)? aqui",
  "estou aqui|estou",
  "aqui",
  "oi|ola|opa",
  "presente",
  "cheg(uei|ou)( mais)?|ja cheguei",
  "estou de volta|voltei",
  "ja estou",
  "estou sim|sim estou|to sim",
  "estamos aqui|nos aqui",
  "sou eu",
];

/** Gatilhos de wake extras padrão: vazio — os nativos ("fala comigo, Jarbas"/"ei
 * console" + tolerância a garbo) vivem no código (matchWakePhrase); aqui o usuário
 * cadastra NOVOS gatilhos, ex.: "abre o jarbas|acorda jarbas". */
export const DEFAULT_WAKE_PATTERNS: string[] = [];

/** Checagem facial antes da leitura automática ligada por default (2026-12-14);
 * desligável na tela de Voz desde 2026-10-18 (pedido do Alexandre via Jarbas).
 * OFF → flushStream lê direto, sem câmera nem espera (o gate fica inerte). */
const DEFAULT_FACE_CHECK_ENABLED = true;

export interface PresenceConfig {
  /** Fontes de regex (sem âncoras — o console ancora ^...$ na fala normalizada). */
  patterns: string[];
  /** Frases que o console fala enquanto espera a presença. */
  calls: string[];
  /** Gatilhos de wake cadastráveis — prefixo da fala; o resto vira ditado. */
  wake: string[];
  /** Checar a câmera antes de ler respostas em voz alta automaticamente? */
  faceCheckEnabled: boolean;
}

const STORAGE_KEY = "openclaw-console.presence-v1";
const MAX_ENTRIES = 60;
const MAX_PATTERN_LEN = 200;

export const defaultPresenceConfig = (): PresenceConfig => ({
  patterns: [...DEFAULT_PRESENCE_PATTERNS],
  calls: [...DEFAULT_CALL_PHRASES],
  wake: [...DEFAULT_WAKE_PATTERNS],
  faceCheckEnabled: DEFAULT_FACE_CHECK_ENABLED,
});

/** Normaliza a fala para casar com os padrões (minúsculas, sem acentos/pontuação). */
export function normalizePresenceUtterance(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** O regex ainda compila ancorado? (validação para a tela de config) */
export function isValidPresencePattern(src: string): boolean {
  const s = src.trim();
  if (!s || s.length > MAX_PATTERN_LEN) return false;
  try {
    new RegExp(`^(?:${s})\\s*$`, "i");
    return true;
  } catch {
    return false;
  }
}

/** true se a fala inteira (normalizada) casa com algum dos padrões. */export function matchesPresenceUtterance(text: string, patterns: string[]): boolean {
  const t = normalizePresenceUtterance(text);
  if (!t) return false;
  for (const src of patterns) {
    const s = src.trim();
    if (!s) continue; // linha vazia nunca casa (e não derruba as demais)
    let re: RegExp | null = null;
    try {
      re = new RegExp(`^(?:${s})\\s*$`, "i");
    } catch {
      continue; // padrão inválido cadastrado antes do validador: ignora com segurança
    }
    if (re.test(t)) return true;
  }
  return false;
}

/** Wake cadastrável: o padrão casa no PREFIXO da fala normalizada (na fronteira
 * de palavra) e devolve o RESTO como ditado ("" = só o gatilho). null = não é wake. */
export function matchWakeCustom(text: string, wake: string[] = current.wake): string | null {
  const t = normalizePresenceUtterance(text);
  if (!t) return null;
  for (const src of wake) {
    const s = src.trim();
    if (!s) continue;
    let re: RegExp | null = null;
    try {
      re = new RegExp(`^(?:${s})(?=\\s|$)\\s*(.*)$`, "i");
    } catch {
      continue; // padrão inválido: ignora com segurança
    }
    const m = re.exec(t);
    if (m) return (m[1] ?? "").trim();
  }
  return null;
}

/** true se a checagem facial antes da leitura automática está ligada (config ao
 * vivo — o gate lê isto a cada flushStream, então vale imediatamente). */
export function isFaceCheckEnabled(): boolean {
  return current.faceCheckEnabled !== false;
}

/** Versão "ao vivo": usa os padrões salvos na tela de voz. */
export function isPresenceUtterance(text: string): boolean {
  return matchesPresenceUtterance(text, current.patterns);
}

/** Sorteia uma frase de chamada sem repetir a última dicha. */
export function pickCallPhrase(last: string, calls: string[] = current.calls): string {
  const pool = calls.filter((p) => p && p !== last);
  const list = pool.length > 0 ? pool : calls.filter(Boolean);
  if (list.length === 0) return DEFAULT_CALL_PHRASES[0];
  return list[Math.floor(Math.random() * list.length)] ?? DEFAULT_CALL_PHRASES[0];
}

function sanitizeConfig(raw: unknown): PresenceConfig {
  const base = defaultPresenceConfig();
  if (typeof raw !== "object" || raw === null) return base;
  const r = raw as Partial<PresenceConfig>;
  const strings = (list: unknown, fallback: string[]): string[] =>
    Array.isArray(list)
      ? list.filter((x): x is string => typeof x === "string" && x.trim().length > 0 && x.length <= MAX_PATTERN_LEN).map((x) => x.trim()).slice(0, MAX_ENTRIES)
      : [...fallback];
  // ausente → mantém o default; qualquer valor não-falso mantém ligado.
  const faceCheckEnabled = r.faceCheckEnabled === undefined ? base.faceCheckEnabled : r.faceCheckEnabled !== false;
  return { patterns: strings(r.patterns, base.patterns), calls: strings(r.calls, base.calls), wake: strings(r.wake, base.wake), faceCheckEnabled };
}

function read(): PresenceConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? sanitizeConfig(JSON.parse(raw)) : defaultPresenceConfig();
  } catch {
    return defaultPresenceConfig();
  }
}

let current: PresenceConfig = typeof window === "undefined" ? defaultPresenceConfig() : read();
const listeners = new Set<() => void>();

export function getPresenceConfig(): PresenceConfig {
  return current;
}

export function savePresenceConfig(config: PresenceConfig): void {
  current = sanitizeConfig(config);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(current)); } catch { /* cota? só não persiste */ }
  listeners.forEach((fn) => fn());
}

export function watchPresenceConfig(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Outra aba salvou → recarrega e notifica (o gate lê ao vivo).
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    current = read();
    listeners.forEach((fn) => fn());
  });
}
