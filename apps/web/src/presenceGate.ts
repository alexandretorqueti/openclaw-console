// Presença física antes da LEITURA AUTOMÁTICA (2026-12-14, pedido do Alexandre).
// Quando o agente termina de processar e o console quer ler a resposta sozinho
// (flushStream), antes de falar ele abre a câmera e confirma pela cara se o
// Alexandre está visível — se clicou no botão de ler, ele com certeza está lá,
// então o gate vale só para a leitura automática.
//
// Fluxo: câmera → frame → /api/face/identify (sentinel-face) → matched "alexandre"?
//   • presente     → lê normalmente (cancelável durante a espera).
//   • ausente      → entra em ESPERA: a cada PRESENCE_CALL_MS pergunta
//     "Alexandre, preciso falar uma coisa" / "você está aí?" / "Alexandreeee"
//     (frases sorteadas sem repetir a última), re-checa a câmera a cada
//     chamada e também aceita a resposta por VOZ ("estou aqui", "to aqui",
//     "oi", "tô aqui", "cheguei"…) — o useConsoleVoice intercepta a fala
//     enquanto o gate está aberto (handleUtterance).
//   • câmera negada/indisponível/sentinel-face fora → NÃO segura a leitura:
//     resolve true e fala direto (fail-open — nunca fica mudo por causa disso).
// Sem rosto no frame (face:false) não há a quem perguntar: assume presente e lê.

import { api } from "./api";
import { playVoiceBeep } from "./dictation";

/** Nome cadastrado no sentinel-face que conta como "o Alexandre está visível". */
export const PRESENCE_SUBJECT = "alexandre";
/** Intervalo entre as chamadas de presença enquanto ele não aparece. */
export const PRESENCE_CALL_MS = 5 * 60_000;
/** Fallback de cadência se o identify travar (não fica esperando 75s). */
const IDENTIFY_TIMEOUT_MS = 20_000;

/** Frases de chamada — sorteadas sem repetir a última dicha. */
const CALL_PHRASES = [
  "Alexandre, preciso falar uma coisa.",
  "Alexandre, você está aí?",
  "Alexandreeee!",
  "Alexandre, posso te contar uma coisa?",
  "Alexandre, tenho uma resposta pra você.",
  "Alexandre, tá me ouvindo?",
];

/** Respostas de presença aceitas por VOZ (normalizadas, sem pontuação). */
const PRESENCE_RE = /^(?:e [aeií] [ac][áaí]|t(?:ô|o|a|á)? aqui|estou aqui|to aqui|estou|t[áa] aqui|aqui[ée]?|oi|ola|olá|opa|presente|ja estou|já estou|chegou|chegou mais|sim|sou eu|estamos aqui|nos aqui|to aqui|estou sim|sim estou|to sim)[\s!.?,]*$/i;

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

let camVideo: HTMLVideoElement | null = null;
let camDead = false; // tentativa única por sessão: sem câmera/permissão, não insiste

/** Abre (e mantém) a câmera do próprio dispositivo para os frames de presença. */
async function ensureCam(): Promise<HTMLVideoElement | null> {
  if (camDead) return null;
  if (camVideo && camVideo.readyState >= 2) return camVideo;
  try {
    const pending = navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
    const timeout = new Promise<never>((_, rej) => window.setTimeout(() => rej(new Error("permissão não concedida")), 8_000));
    const media = await Promise.race([pending, timeout]);
    camVideo = document.createElement("video");
    camVideo.srcObject = media;
    camVideo.muted = true;
    await camVideo.play();
    await new Promise<void>((res) => { const t = window.setTimeout(res, 2_000); camVideo!.addEventListener("loadeddata", () => { window.clearTimeout(t); res(); }); });
    return camVideo;
  } catch {
    camDead = true;
    return null;
  }
}

/** Frame JPEG (base64) da câmera de presença; null se indisponível. */
async function capturePresenceFrame(): Promise<string | null> {
  const video = await ensureCam();
  if (!video) return null;
  try {
    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 480;
    const scale = Math.min(1, 640 / vw);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(vw * scale);
    canvas.height = Math.round(vh * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.75).split(",")[1] ?? null;
  } catch {
    return null;
  }
}

/** Veredito do sentinel-face para o frame; null = serviço indisponível. */
async function identifyFace(base64: string): Promise<{ face: boolean; matched: string | null } | null> {
  try {
    const timeout = new Promise<null>((res) => window.setTimeout(() => res(null), IDENTIFY_TIMEOUT_MS));
    return await Promise.race([api.identifyFace(base64), timeout]);
  } catch {
    return null;
  }
}

export interface PresenceGateDeps {
  /** Fala o texto de chamada e resolve quando terminar (ou null se cancelado). */
  speak: (text: string) => Promise<void> | void;
  /** O Alexandre apareceu/respondeu — dispara a leitura segura. */
  onPresent?: () => void;
}

export interface PresenceGateHandle {
  /** A espera está ativa (frases chamando + mic de presença aberto)? */
  isOpen(): boolean;
  /** Fala dita durante a espera: "estou aqui" encerra; resto é ditado normal. */
  handleUtterance(text: string): boolean;
  /** Cancela a espera (reset do stream, novo envio, desligar voz). */
  cancel(): void;
  /**
   * Interação no site durante a espera (mouse/clique/tecla/toque): encerra a
   * espera e dispara a leitura pendente — mexer no console é sinal de que o
   * Alexandre voltou, sem precisar da câmera nem de resposta por voz.
   */
  notifyInteraction(): void;
  /**
   * Checa a câmera: presente → resolve true na hora. Ausente → dispara o loop
   * de chamadas (resolve false; a leitura segura acontece via onPresent).
   * Câmera/sentinel-face indisponíveis → resolve true (fail-open).
   */
  checkPending(): Promise<boolean>;
}

/**
 * Cria o gate de presença para o flushStream da leitura automática.
 * Uso: const ok = await gate.checkPending(); if (!ok) return;
 */
export function createPresenceGate(deps: PresenceGateDeps): PresenceGateHandle {
  let cancelled = false;
  let open = false;
  let lastPhrase = "";

  const cancel = () => { cancelled = true; open = false; };

  /** Tenta identificar o Alexandre no frame atual; null = indeterminado. */
  const checkCamera = async (): Promise<boolean | null> => {
    const base64 = await capturePresenceFrame();
    if (!base64) return null; // câmera negada/sem permissão — fail-open
    const verdict = await identifyFace(base64);
    if (!verdict) return null; // sentinel-face fora — fail-open
    if (!verdict.face) return true; // sem rosto no frame: não há a quem perguntar
    return verdict.matched?.trim().toLowerCase() === PRESENCE_SUBJECT;
  };

  /** Loop de espera: chama a cada PRESENCE_CALL_MS até ele aparecer/responder. */
  const waitLoop = (): void => {
    open = true;
    void (async () => {
      while (!cancelled) {
        lastPhrase = pickCallPhrase(lastPhrase);
        playVoiceBeep("await");
        await deps.speak(lastPhrase);
        if (cancelled) return;
        const seen = await checkCamera();
        if (cancelled) return;
        if (seen === true) {
          open = false;
          deps.onPresent?.();
          return;
        }
        // Ausente (ou indeterminado): próxima chamada em PRESENCE_CALL_MS.
        await new Promise<void>((res) => window.setTimeout(res, PRESENCE_CALL_MS));
        if (cancelled) return;
      }
      open = false;
    })();
  };

  return {
    isOpen: () => open,
    handleUtterance: (text: string): boolean => {
      if (!open || cancelled) return false;
      if (!isPresenceUtterance(text)) return false;
      cancelled = true; // encerra o loop de espera
      open = false;
      deps.onPresent?.();
      return true;
    },
    cancel,
    notifyInteraction: (): void => {
      if (!open || cancelled) return;
      cancelled = true; // encerra o loop de espera
      open = false;
      deps.onPresent?.(); // dispara a leitura pendente (resumo já pré-gerado)
    },
    checkPending: async (): Promise<boolean> => {
      cancelled = false;
      const seen = await checkCamera();
      if (cancelled) return false; // cancelado durante a checagem (novo envio etc.)
      if (seen !== false) return true; // presente ou indeterminado: não segura a leitura
      waitLoop();
      return false;
    },
  };
}
