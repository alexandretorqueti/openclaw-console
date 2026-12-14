// Funções PURAS do gate de presença (2026-12-14) — separadas de presenceGate.ts
// (que importa api/dictation e só roda no browser) para serem testáveis em node.

/** Nome cadastrado no sentinel-face que conta como "o Alexandre está visível". */
export const PRESENCE_SUBJECT = "alexandre";

/** Frases de chamada — sorteadas sem repetir a última dicha. */
export const CALL_PHRASES = [
  "Alexandre, preciso falar uma coisa.",
  "Alexandre, você está aí?",
  "Alexandreeee!",
  "Alexandre, posso te contar uma coisa?",
  "Alexandre, tenho uma resposta pra você.",
  "Alexandre, tá me ouvindo?",
];

/** Respostas de presença aceitas por VOZ — casa com a forma NORMALIZADA
 * (minúsculas, sem acentos/pontuação). Só frases que sejam inequivocamente
 * presença: palavras soltas genéricas ("sim", "oi" sozinho) NÃO bastam se
 * puderem ser o fim de um ditado qualquer. */
const PRESENCE_RE = /^(?:e (?:ai|a|ca)|ca|t(?:o|a)? aqui|estou aqui|to aqui|estou|ta aqui|aqui|oi|ola|opa|presente|ja estou|chegou|chegou mais|estou sim|sim estou|to sim|estamos aqui|nos aqui|sou eu)[\s]*$/i;

/** Normaliza a fala para casar com PRESENCE_RE (minúsculas, sem acentos/pontuação). */
export function normalizePresenceUtterance(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "estou aqui" / "to aqui" / "oi" / "tô aqui" / "cheguei" → true. */
export function isPresenceUtterance(text: string): boolean {
  const t = normalizePresenceUtterance(text);
  if (!t) return false;
  return PRESENCE_RE.test(t);
}

/** Sorteia uma frase de chamada sem repetir a última dicha. */
export function pickCallPhrase(last: string): string {
  const pool = CALL_PHRASES.filter((p) => p !== last);
  const list = pool.length > 0 ? pool : CALL_PHRASES;
  return list[Math.floor(Math.random() * list.length)] ?? CALL_PHRASES[0] ?? "Alexandre, você está aí?";
}
