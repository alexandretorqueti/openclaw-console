// Configuração de voz (TTS) do console — motor, voz, velocidade, seed/idioma.
// Persistida em localStorage por navegador (mesmo padrão do vigia); ao vivo via
// watchTtsConfig para o useTextToSpeech. Tela: VoicePanel (view "vigia"/config).
// (2026-12-06, pedido do Alexandre)

export type TtsEngine = "phonon" | "chatterbox";

// Modo da leitura AUTOMÁTICA (streaming/fala de resposta): "resumida" condensa
// via heurística local (speechCondense) — fala as informações relevantes e corta
// código/caminhos/hashes/listas repetitivas/cortesia/repetição; "completa" é o
// comportamento antigo (lê o texto inteiro pulando só código/tabelas/comandos).
// O botão de ouvir da mensagem sempre usou resumo por modelo — não muda aqui.
// (pedido do Alexandre, 2026-12-09)
export type SpeechReadMode = "completa" | "resumida";

export interface TtsConfig {
  engine: TtsEngine;
  voice: string;
  speed: number; // aplicado no player (playbackRate) — vale para qualquer motor
  seed?: number; // chatterbox: reproduz a mesma entonação
  language?: string; // chatterbox: código ISO 2 letras ("pt")
  readMode: SpeechReadMode; // leitura automática (2026-12-09)
}

const STORAGE_KEY = "openclaw-console.tts-config-v1";

export const defaultTtsConfig = (): TtsConfig => ({ engine: "chatterbox", voice: "kaua.wav", speed: 1, readMode: "resumida" });

export const clampSpeed = (value: number): number =>
  Number.isFinite(value) ? Math.min(2, Math.max(0.5, value)) : 1;

function normalize(raw: unknown): TtsConfig {
  const base = defaultTtsConfig();
  if (typeof raw !== "object" || raw === null) return base;
  const r = raw as Partial<TtsConfig>;
  const engine: TtsEngine = r.engine === "chatterbox" ? "chatterbox" : "phonon";
  const voice = typeof r.voice === "string" && r.voice.trim() ? r.voice.trim() : base.voice;
  const seed = typeof r.seed === "number" && Number.isInteger(r.seed) && r.seed >= 0 ? r.seed : undefined;
  const language = typeof r.language === "string" && /^[a-z]{2}$/i.test(r.language.trim()) ? r.language.trim().toLowerCase() : undefined;
  const readMode: SpeechReadMode = r.readMode === "completa" ? "completa" : "resumida";
  return { engine, voice, speed: clampSpeed(typeof r.speed === "number" ? r.speed : 1), readMode, ...(seed !== undefined ? { seed } : {}), ...(language ? { language } : {}) };
}

// Voz padrão por motor quando a config não define (Débora só existe no Phonon).
export const engineDefaultVoice = (engine: TtsEngine): string => (engine === "chatterbox" ? "kaua.wav" : "Débora");

function read(): TtsConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? normalize(JSON.parse(raw)) : defaultTtsConfig();
  } catch {
    return defaultTtsConfig();
  }
}

let current: TtsConfig = typeof window === "undefined" ? defaultTtsConfig() : read();
const listeners = new Set<() => void>();

export function getTtsConfig(): TtsConfig {
  return current;
}

/** Corpo extra para POST /api/tts (speed fica no player, não vai ao backend). */
export function ttsSpeechOpts(cfg: TtsConfig = current): { engine: TtsEngine; voice: string; seed?: number; language?: string } {
  return { engine: cfg.engine, voice: cfg.voice, ...(cfg.seed !== undefined ? { seed: cfg.seed } : {}), ...(cfg.language ? { language: cfg.language } : {}) };
}

export function saveTtsConfig(config: TtsConfig): void {
  current = normalize(config);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(current)); } catch { /* cota? só não persiste */ }
  listeners.forEach((fn) => fn());
}

export function watchTtsConfig(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Outra aba salvou → recarrega e notifica (anel/amostras seguem junto).
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    current = read();
    listeners.forEach((fn) => fn());
  });
}
