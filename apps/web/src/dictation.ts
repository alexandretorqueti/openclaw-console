// ------------------------- Ditado por voz (Whisper) -------------------------
// Substitui a Web Speech API (Chrome-only, nuvem do Google) por captura local
// com MediaRecorder + VAD por RMS: o blob de cada segmento vai ao BFF
// (POST /api/stt), que o repassa ao sentinel-whisper (faster-whisper) no host.
// UX preservada: fala rearma o timer de silêncio do composer, tempo máximo de
// ciclo não deixa perder fala longa, e transformações de pontuação/comandos
// continuam as mesmas.
import { getTtsConfig } from "./ttsConfig";
import { matchWakeCustom } from "./presenceConfig";

export type DictationOutcome = "command" | "appended" | "empty";

export type SegmentReason = "max" | "pause";

export interface DictationEvents {
  /** Todo frame de polling com fala detectada (o composer rearma o countdown). */
  onSpeechActivity?: () => void;
  /** Ciclo de gravação atingiu o tempo máximo tendo fala: hora de finalizar. */
  onSegmentEnd?: (blob: Blob, reason: SegmentReason) => void;
  /** Calibração de ruído terminou: o VAD está ao vivo (fim do bip de espera). */
  onReady?: () => void;
  /** Permissão negada, microfone desconectado ou gravador indisponível. */
  onError?: (message: string) => void;
}

export interface WhisperDictation {
  start(): Promise<void>;
  /** Encerra o ciclo atual e resolve com o áudio capturado (null se vazio). */
  finalizeSegment(): Promise<Blob | null>;
  /** Desliga tudo (microfone, VAD, gravador), descartando o ciclo pendente. */
  stop(): void;
  isActive(): boolean;
  isRecording(): boolean;
}

export function dictationSupported(): boolean {
  return typeof window !== "undefined"
    && Boolean(navigator.mediaDevices?.getUserMedia)
    && typeof MediaRecorder !== "undefined";
}

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  for (const candidate of candidates) {
    try {
      if (MediaRecorder.isTypeSupported?.(candidate)) return candidate;
    } catch {
      /* alguns navegadores lançam em vez de devolver false */
    }
  }
  return undefined;
}

// Comandos de pontuação falados (pt-BR) + capitalização — os mesmos que a
// Web Speech API aplicava no onresult, agora sobre o texto final do Whisper.
export function applyDictationTextTransforms(transcript: string): string {
  let out = transcript
    // Primeiro, remove espaços antes das palavras de pontuação
    .replace(/\s+\bpar[áa]grafo\b/gi, "\n\n")
    .replace(/\s+\bdois pontos\b/gi, ":")
    .replace(/\s+\bponto e v[íi]rgula\b/gi, ";")
    .replace(/\s+\binterroga[çc][ãa]o\b/gi, "?")
    .replace(/\s+\bexclama[çc][ãa]o\b/gi, "!")
    .replace(/\s+\bv[íi]rgula\b/gi, ",")
    .replace(/\s+\bponto\b/gi, ".")
    // Depois, substitui as palavras que estão no início
    .replace(/^par[áa]grafo\b/gi, "\n\n")
    .replace(/^dois pontos\b/gi, ":")
    .replace(/^ponto e v[íi]rgula\b/gi, ";")
    .replace(/^interroga[çc][ãa]o\b/gi, "?")
    .replace(/^exclama[çc][ãa]o\b/gi, "!")
    .replace(/^v[íi]rgula\b/gi, ",")
    .replace(/^ponto\b/gi, ".");
  // Capitaliza letra após pontuação final (. ? !) e após parágrafo
  out = out
    .replace(/([.?!])\s+([a-zà-ÿ])/g, (_match, punct: string, letter: string) => `${punct} ${letter.toUpperCase()}`)
    .replace(/\n\n\s*([a-zà-ÿ])/g, (_match, letter: string) => `\n\n${letter.toUpperCase()}`);
  return out;
}

const SPEECH_START_RMS = 0.03; // teto do limiar (microfones mais altos)
const SPEECH_STOP_RMS = 0.015; // histerese: abaixo disso: silêncio
// Os limiares reais são calibrados nos primeiros ~2s de captura (ruído de
// fundo do mic): start = média + 3·desvio, clampada em [0,008 .. 0,03].
// Sem isso, microfone baixo nunca "fala" e o ditado não começa nunca.
const CALIB_FRAMES = 12; // ~1,2s de ruído de fundo (20→12 em 2026-12-10: menos gap
// entre religar o mic e ouvir fala; média+3·desvio continua robusto na prática)
const POLL_INTERVAL_MS = 100;
const MIN_SEGMENT_BYTES = 1_000; // header + nada útil ≈ descarta
const DEFAULT_MAX_SEGMENT_MS = 120_000; // 2 min: Whisper ficaria lento além disso

export function createWhisperDictation(
  events: DictationEvents = {},
  options: { maxSegmentMs?: number; pauseGapMs?: number } = {},
): WhisperDictation {
  const maxSegmentMs = options.maxSegmentMs ?? DEFAULT_MAX_SEGMENT_MS;
  // Pausa (ms) que fecha o segmento em ditado contínuo ("fala, para, o texto
  // aparece na caixa"). 0 = só o tempo máximo fecha o ciclo.
  const pauseGapMs = options.pauseGapMs ?? 0;
  const pauseFrames = Math.max(1, Math.ceil(pauseGapMs / POLL_INTERVAL_MS));
  const mimeType = pickRecorderMimeType();
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let samples: Float32Array<ArrayBuffer> | null = null;
  let pollTimer: number | undefined;
  let cycleTimer: number | undefined;
  let recorder: MediaRecorder | null = null;
  let cycle: { chunks: Blob[]; spoke: boolean } | null = null;
  let pendingBlob: Blob | null = null; // segmento "max" aguardando o chamador
  let finalizeResolve: ((blob: Blob | null) => void) | null = null;
  let active = false;
  let speaking = false;
  let startThr = SPEECH_START_RMS;
  let stopThr = SPEECH_STOP_RMS;
  let calibN = 0;
  let calibSum = 0;
  let calibSq = 0;
  let quietFrames = 0; // frames consecutivos de silêncio desde a última fala
  let pendingReason: SegmentReason = "max";
  let hasVad = false; // Analyser ativo; sem ele, todo "max" é entregue

  const clearCycleTimer = () => {
    if (cycleTimer !== undefined) { window.clearTimeout(cycleTimer); cycleTimer = undefined; }
  };

  const startCycle = () => {
    if (!active || !stream || recorder) return;
    const current: { chunks: Blob[]; spoke: boolean } = { chunks: [], spoke: false };
    cycle = current;
    let instance: MediaRecorder;
    try {
      instance = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch {
      events.onError?.("Não foi possível gravar o áudio neste navegador.");
      stop();
      return;
    }
    recorder = instance;
    quietFrames = 0;
    pendingReason = "max";
    instance.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) current.chunks.push(event.data);
    };
    instance.onstop = () => {
      if (recorder === instance) recorder = null;
      clearCycleTimer();
      const blob = new Blob(current.chunks, { type: instance.mimeType || mimeType || "audio/webm" });
      if (!active) return; // stop() pediu descarte
      const resolve = finalizeResolve;
      finalizeResolve = null;
      if (resolve) {
        resolve(blob.size >= MIN_SEGMENT_BYTES ? blob : null);
        startCycle(); // escuta continua para o próximo segmento
        return;
      }
      // Sem VAD não há como saber se houve fala: assume áudio e entrega o ciclo.
      if ((current.spoke || !hasVad) && blob.size >= MIN_SEGMENT_BYTES) {
        // pausa longa ou tempo máximo com fala: guarda o segmento e avisa; a escuta continua
        const reason = pendingReason;
        pendingReason = "max";
        pendingBlob = blob;
        startCycle();
        events.onSegmentEnd?.(blob, reason);
      } else {
        startCycle(); // ciclo só com ruído: recomeça em silêncio
      }
    };
    try {
      instance.start();
    } catch {
      recorder = null;
      events.onError?.("Não foi possível iniciar a gravação.");
      stop();
      return;
    }
    clearCycleTimer();
    cycleTimer = window.setTimeout(() => endCycle("max"), maxSegmentMs);
  };

  // Fecha o ciclo atual; o onstop decide entregar (houve fala) ou reiniciar em silêncio.
  const endCycle = (reason: SegmentReason) => {
    const currentRecorder = recorder;
    if (!currentRecorder) return;
    recorder = null; // onstop não deve resolver finalize pendente deste ciclo
    pendingReason = reason;
    try { currentRecorder.stop(); } catch { /* já parado */ }
  };

  const poll = () => {
    if (!active) return;
    if (context?.state === "suspended") { void context.resume().catch(() => undefined); }
    if (!analyser || !samples || !cycle) return;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (let index = 0; index < samples.length; index += 1) sum += samples[index] * samples[index];
    const rms = Math.sqrt(sum / samples.length);
    if (calibN < CALIB_FRAMES) {
      // calibrando o limiar com o ruído de fundo; ainda não detecta fala
      calibN += 1;
      calibSum += rms;
      calibSq += rms * rms;
      if (calibN === CALIB_FRAMES) {
        const mean = calibSum / CALIB_FRAMES;
        const sd = Math.sqrt(Math.max(0, calibSq / CALIB_FRAMES - mean * mean));
        startThr = Math.min(SPEECH_START_RMS, Math.max(0.008, mean + 3 * sd + 0.004));
        stopThr = Math.max(0.004, startThr * 0.5);
        // Mic ao vivo: o chamador encerra aqui o bip longo de "esquentando".
        events.onReady?.();
      }
      return;
    }
    if (!speaking && rms >= startThr) speaking = true;
    else if (speaking && rms < stopThr) speaking = false;
    if (speaking) {
      cycle.spoke = true;
      quietFrames = 0;
      events.onSpeechActivity?.();
      return;
    }
    // Pausa longa depois de fala: fecha o segmento para transcrever já — o texto
    // aparece na caixa quase ao vivo, sem esperar o ciclo de 2min.
    if (pauseGapMs > 0 && cycle.spoke) {
      quietFrames += 1;
      if (quietFrames >= pauseFrames) endCycle("pause");
    }
  };

  const stop = () => {
    active = false;
    speaking = false;
    if (pollTimer !== undefined) { window.clearInterval(pollTimer); pollTimer = undefined; }
    clearCycleTimer();
    const resolve = finalizeResolve;
    finalizeResolve = null;
    const currentRecorder = recorder;
    recorder = null;
    if (currentRecorder) { try { currentRecorder.stop(); } catch { /* já parado */ } }
    pendingBlob = null;
    cycle = null;
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    if (context && context.state !== "closed") { void context.close().catch(() => undefined); }
    context = null;
    analyser = null;
    samples = null;
    resolve?.(null);
  };

  return {
    start: async () => {
      if (active) return;
      if (!dictationSupported()) {
        events.onError?.("Ditado por voz não suportado neste navegador.");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (error) {
        const name = error instanceof DOMException ? error.name : "";
        events.onError?.(
          name === "NotAllowedError" ? "Permissão do microfone negada no navegador."
            : name === "NotFoundError" ? "Nenhum microfone encontrado."
              : "Não foi possível acessar o microfone.",
        );
        stream = null;
        return;
      }
      active = true;
      speaking = false;
      pendingBlob = null;
      calibN = 0;
      calibSum = 0;
      calibSq = 0;
      startThr = SPEECH_START_RMS;
      stopThr = SPEECH_STOP_RMS;
      try {
        context = new AudioContext();
        analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        context.createMediaStreamSource(stream).connect(analyser);
        samples = new Float32Array(analyser.fftSize);
        hasVad = true;
      } catch {
        // Sem AudioContext: grava sem detecção de fala — só o tempo máximo finaliza.
        analyser = null;
        samples = null;
        hasVad = false;
      }
      stream.getAudioTracks()[0]?.addEventListener("ended", () => {
        if (!active) return;
        events.onError?.("O microfone foi desconectado.");
        stop();
      });
      startCycle();
      if (pollTimer !== undefined) window.clearInterval(pollTimer);
      pollTimer = window.setInterval(poll, POLL_INTERVAL_MS);
    },
    finalizeSegment: async () => {
      if (!active) return null;
      if (pendingBlob) {
        const blob = pendingBlob;
        pendingBlob = null;
        return blob.size >= MIN_SEGMENT_BYTES ? blob : null;
      }
      const currentRecorder = recorder;
      if (!currentRecorder) return null;
      return new Promise<Blob | null>((resolve) => {
        finalizeResolve = resolve;
        clearCycleTimer();
        try {
          currentRecorder.stop();
        } catch {
          finalizeResolve = null;
          resolve(null);
          if (active) startCycle();
        }
      });
    },
    stop,
    isActive: () => active,
    isRecording: () => recorder !== null,
  };
}

// ----------------------------- Gate de wake word -----------------------------
// Ditado intencional: com a janela fechada, segmentos transcritos são descartados;
// ela abre quando a fala traz o gatilho ("ei, console" e variantes que o Whisper
// produz: "aí consola", "e aí cola"...) e fecha por expiração (sem falar),
// envio ("enviar") ou mic desligado.
// Bip de reconhecimento (Alexandre, 2026-12-09): feedback sonoro imediato quando
// o microfone entende um gatilho — "ei console" (agudo crescente, "pode falar")
// ou comando de leitura tipo "repita" (grave duplo, "estou pronto"). WebAudio
// puro (sem asset); falha de áudio nunca interrompe o ditado.
let beepCtx: AudioContext | undefined;

// Tom de "esquentando o microfone" (pedido do Alexandre, 2026-12-10 10:11): ao LIGAR
// o mic toca um bip contínuo e baixinho com tremolo lento; quando ele ACABA (no
// evento onReady, fim da calibração de ruído) o microfone já está ouvindo fala de
// verdade — o pip agudo final fecha o aviso. Devolve um stop(): fade de ~80ms e,
// se não for silenciado, o "pip" de "pode falar". Ganho baixo (0,022) para não
// inflar a própria calibração do VAD que roda em paralelo.
export function playMicWarmupTone(): (opts?: { silent?: boolean }) => void {
  try {
    beepCtx = beepCtx ?? new AudioContext();
    const ctx = beepCtx;
    if (ctx.state === "suspended") void ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 294;
    lfo.type = "sine";
    lfo.frequency.value = 1.6;
    lfoGain.gain.value = 0.008;
    lfo.connect(lfoGain).connect(gain.gain);
    osc.connect(gain).connect(ctx.destination);
    let stopped = false;
    // (19:21) Com o AudioContext SUSPENSO (sem gesto ainda), start/stop agendam
    // num relógio congelado e o tom explode depois, quando alguém clica — uma das
    // fontes da "frequênciazinha" fantasma. Só ligamos o tom com o relógio rodando.
    const fire = () => {
      if (stopped || ctx.state !== "running") return;
      const t0 = ctx.currentTime;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(Math.min(0.09, getTtsConfig().alertVolume * 0.3), t0 + 0.15);
      osc.start(t0);
      lfo.start(t0);
    };
    if (ctx.state === "running") fire();
    else void ctx.resume().then(fire).catch(() => {});
    return (opts) => {
      if (stopped) return;
      stopped = true;
      try {
        const t = ctx.currentTime;
        gain.gain.cancelScheduledValues(t);
        gain.gain.setTargetAtTime(0.0001, t, 0.03);
        osc.stop(t + 0.12);
        lfo.stop(t + 0.12);
      } catch { /* tom já encerrado */ }
      if (opts?.silent) return;
      try {
        const t = ctx.currentTime + 0.1;
        const pip = ctx.createOscillator();
        const pipGain = ctx.createGain();
        pip.type = "sine";
        pip.frequency.value = 990;
        pipGain.gain.setValueAtTime(0.0001, t);
        pipGain.gain.exponentialRampToValueAtTime(Math.min(0.28, getTtsConfig().alertVolume * 0.8), t + 0.02);
        pipGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
        pip.connect(pipGain).connect(ctx.destination);
        pip.start(t);
        pip.stop(t + 0.16);
      } catch { /* pip é opcional */ }
    };
  } catch {
    return () => {};
  }
}

// Vocabulário de alertas sonoros (acessibilidade, 2026-12-10): cada etapa do
// fluxo de voz tem UM som próprio e inconfundível — quem não vê a tela sabe em
// que fase está só de ouvir. Volume segue alertVolume da tela de Voz.
export type VoiceEarcon =
  | "wake"      // gatilho reconhecido, janela de ditado aberta
  | "cmd"       // comando de voz aceito (repetir/ler…)
  | "await"     // "Está OK?" terminou de falar — espera a resposta
  | "sent"      // mensagem enviada
  | "arrived"   // resposta chegou (antes da leitura)
  | "reject"    // ouviu fala SEM o gatilho (sutil: "não pegou")
  | "error";    // falha (rota/mic/gateway)
export function playVoiceBeep(kind: VoiceEarcon = "wake") {
  try {
    beepCtx = beepCtx ?? new AudioContext();
    if (beepCtx.state === "suspended") void beepCtx.resume();
    const vol = getTtsConfig().alertVolume;
    const t0 = beepCtx.currentTime + 0.02;
    const blip = (freq: number, start: number, dur: number, scale: number) => {
      const osc = beepCtx!.createOscillator();
      const gain = beepCtx!.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.015, Math.min(0.6, vol * scale)), start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
      osc.connect(gain).connect(beepCtx!.destination);
      osc.start(start);
      osc.stop(start + dur + 0.02);
    };
    if (kind === "wake") { blip(880, t0, 0.09, 1); blip(1320, t0 + 0.11, 0.10, 1); }
    else if (kind === "cmd") { blip(660, t0, 0.08, 1); blip(660, t0 + 0.13, 0.10, 1); }
    else if (kind === "await") { blip(740, t0, 0.10, 0.9); blip(560, t0 + 0.14, 0.13, 0.9); } // pergunta: desce
    else if (kind === "sent") { blip(620, t0, 0.07, 0.9); blip(830, t0 + 0.09, 0.07, 0.9); blip(1040, t0 + 0.18, 0.11, 1); } // sobe em tríade
    else if (kind === "arrived") { blip(1180, t0, 0.06, 0.8); blip(1180, t0 + 0.10, 0.06, 0.8); blip(1180, t0 + 0.20, 0.08, 0.9); } // tuc-tuc-tuc
    else if (kind === "reject") { blip(320, t0, 0.14, 0.85); blip(240, t0 + 0.05, 0.12, 0.5); } // thunk gordo: grave + sub-harmônica (queixa 11:34: inaudível)
    else { blip(240, t0, 0.13, 1); blip(200, t0 + 0.16, 0.15, 1); }
  } catch { /* feedback audível é opcional */ }
}

export interface WakeGate {
  /** null = descarta o texto; string (mesmo vazia) = fala aceita na janela. */
  filter(text: string): string | null;
  /** Abre a janela sem gatilho (pós-fala: "pode falar direto"). */
  openFor(ms: number): void;
  /** "wake" = janela do gatilho; "direct" = janela direta pós-fala; null = fechada. */
  mode(): "wake" | "direct" | null;
  close(): void;
  readonly open: boolean;
  remainingMs(): number;
}

export function createWakeGate(options: { windowMs?: number; directMs?: number; onState?: (open: boolean) => void } = {}): WakeGate {
  const windowMs = options.windowMs ?? 45_000;
  let expiresAt = 0;
  let mode: "wake" | "direct" | null = null;
  return {
    get open() { return Date.now() < expiresAt; },
    remainingMs() { return Math.max(0, expiresAt - Date.now()); },
    mode() { return Date.now() < expiresAt ? mode : null; },
    filter(text) {
      const trimmed = text.trim();
      const stripped = stripWakeKeyword(trimmed);
      const now = Date.now();
      if (now < expiresAt) {
        // janela aberta: renova e aceita (gatilho repetido no meio é removido);
        // qualquer fala aceita converte a janela direta em janela normal.
        expiresAt = now + windowMs;
        mode = "wake";
        options.onState?.(true);
        return stripped ?? trimmed;
      }
      if (stripped === null) return null;
      expiresAt = now + windowMs;
      mode = "wake";
      options.onState?.(true);
      return stripped;
    },
    openFor(ms) {
      expiresAt = Date.now() + Math.max(0, ms);
      mode = "direct";
      options.onState?.(true);
    },
    close() {
      expiresAt = 0;
      mode = null;
      options.onState?.(false);
    },
  };
}

// (12:00, acessibilidade) Garbo REAL relatado pelo Alexandre: "Jarbas" isolado
// saiu do Whisper como "Já, rapazes". Em recorte curto e sem contexto, o modelo
// de linguagem troca nome próprio raro por palavra comum. Aliases de início de
// frase cobrem os garbos conhecidos; interjeições opcionais ("ei") primeiro.
const JARBAS_ALIAS_RE = /^\s*(?:(?:ei+|eh+|hey|oi|a[ií]+|j[aá])[\s,.:;!?]*)?(?:ra(?:p|b)[ae](?:z|s)e?s?|jar(?:b|v)[ae]s?)\b[\s,.:;!?]*/iu;

// Gatilho por frase longa (2026-12-11, pedido do Alexandre): "fala comigo,
// Jarbas" é muito mais fácil de pronunciar e de reconhecer que os gatilhos
// curtos — o Whisper tem três palavras comuns para casar, e a cadeia continua
// válida mesmo quando erra uma delas. Tolerâncias: até 1 token de lixo entre
// slots, tokens partidos ("fa la", "co migo"), até 2 tokens antes da cadeia
// (interjeições) e ordem invertida ("Jarbas, fala comigo"). Os gatilhos
// curtos antigos continuam valendo como aliases.
function wakePhraseNorm(token: string): string {
  return token
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z]/g, "");
}

// "fala"/"falou"/"falar"/"frala": tolerância maior que a usual porque o preço
// de um falso positivo aqui é minúsculo — a cadeia inteira (verbo + "comigo" +
// nome) precisaria aparecer junta numa fala comum.
function wakeSlotFala(s: string): boolean {
  return s.length >= 3 && editDistanceUpTo(s, "fala", 2) <= 2;
}

function wakeSlotComigo(s: string): boolean {
  return s.length >= 4 && editDistanceUpTo(s, "comigo", 2) <= 2;
}

function wakeSlotNome(s: string): boolean {
  // "Jarbas" (ou "console") no fim da frase: reaproveita o fuzzy dos gatilhos
  // curtos, mais o "rapazes" (garbo real do Whisper para "Jarbas").
  if (!s) return false;
  if (wakeTokenKind(s) !== null) return true;
  return editDistanceUpTo(s, "rapazes", 1) <= 1;
}

type WakeSlotMatcher = (s: string) => boolean;

function wakeSlotAt(parts: string[], from: number, matcher: WakeSlotMatcher): number | null {
  if (from < 0 || from >= parts.length) return null;
  const a = wakePhraseNorm(parts[from]);
  if (a && matcher(a)) return from + 1;
  if (from + 1 < parts.length) {
    const b = wakePhraseNorm(parts[from + 1]);
    if (a && b && a.length >= 2 && matcher(a + b)) return from + 2; // "co migo", "fa la"
  }
  return null;
}

/** Devolve o texto restante após o gatilho-frase ("" = só o gatilho) ou null. */
export function matchWakePhrase(text: string): string | null {
  const parts = text.split(/\s+/).filter(Boolean);
  const orders: WakeSlotMatcher[][] = [
    [wakeSlotFala, wakeSlotComigo, wakeSlotNome], // "fala comigo, Jarbas"
    [wakeSlotNome, wakeSlotFala, wakeSlotComigo], // "Jarbas, fala comigo"
  ];
  for (const matchers of orders) {
    for (let start = 0; start < Math.min(3, parts.length); start += 1) {
      let cursor = start;
      let matched = true;
      for (const matcher of matchers) {
        // slot pode começar no token atual ou pular 1 token de lixo
        const hit = wakeSlotAt(parts, cursor, matcher) ?? wakeSlotAt(parts, cursor + 1, matcher);
        if (hit === null) {
          matched = false;
          break;
        }
        cursor = hit;
      }
      if (matched) {
        return parts.slice(cursor).join(" ").replace(/^\s*[,.;:!?]+/, "").trim();
      }
    }
  }
  return null;
}

export function stripWakeKeyword(text: string): string | null {
  // Gatilhos cadastrados pelo usuário (tela de Voz → "Gatilhos de wake"): casa no
  // prefixo da fala normalizada; o resto segue como ditado ("" = só o gatilho).
  const custom = matchWakeCustom(text);
  if (custom !== null) return custom;
  // Frase longa primeiro: "fala comigo, Jarbas" (e variantes) abre a janela.
  const phrase = matchWakePhrase(text);
  if (phrase !== null) return phrase;
  // Casamento por tokens nos 3 primeiros: "console" (e variantes fonéticas) é
  // gatilho se as palavras antes forem interjeições curtas. O Whisper costuma
  // ouvir "ei console" como "e aí console", "aí consola", "e aí cola" etc.
  const am = JARBAS_ALIAS_RE.exec(text);
  if (am && am[0].trim()) {
    const rest = text.slice(am[0].length).trim();
    return rest; // alias consumido = gatilho reconhecido
  }
  const parts = text.split(/\s+/).filter(Boolean);
  let consumed = 0;
  for (let index = 0; index < Math.min(3, parts.length); index += 1) {
    const token = parts[index];
    const bare = token.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
    const kind = wakeTokenKind(bare);
    if (!kind && index + 1 < parts.length) {
      // "Jarbas" partido pelo Whisper em "jar bas": junta o token atual com o
      // próximo e re-testa; consumindo os dois quando bate.
      const next = parts[index + 1].replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
      if (next && wakeTokenKind(bare + next)) {
        const prefixes = parts.slice(0, index).map((p) => p.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").length);
        if (prefixes.every((l) => l <= 4)) {
          const at = text.indexOf(parts[index + 1]) + parts[index + 1].length;
          return text.slice(at).replace(/^\s*|^[\s,.:;!?]+/, "").replace(/^[\s,.:;!?]+/, "");
        }
      }
    }
    if (kind) {
      const prefixes = parts.slice(0, index).map((p) => p.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").length);
      if (prefixes.length === 2 && prefixes.some((l) => l > 3)) return embeddedFallback(text);
      if (prefixes.length === 1) {
        const limit = kind === "short" ? 3 : 4;
        if (prefixes[0] > limit) return embeddedFallback(text);
      }
      const at = text.indexOf(token) + token.length;
      return text.slice(at).replace(/^[\s,.:;!?]+/, "");
    }
    consumed += 1;
  }
  return embeddedFallback(text);
}

function embeddedFallback(text: string): string | null {
  const m = WAKE_EMBEDDED_RE.exec(text);
  if (!m) return null;
  return text.slice(m.index + m[0].length).replace(/^[\s,.:;!?]+/, "");
}

// "long" = forma com "con-"; "short" = redução ("cola", "cula").

// Distância de edição limitada (fuzzy fonético p/ gatilhos). Retorna max+1 se
// passar do teto — chamadores usam teto 2.
function editDistanceUpTo(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// (11:54) "Jarbas" vago: o Whisper corta a palavra em dois tokens ("jar bas") ou
// troca vogal/consoante que a regex não cobre (iarbas, yarbas, darvas, jorbas...).
// Fuzzy até distância 2, com lista negra de palavras reais próximas (barras,
// barbas, ervas...) para não acordar com conteúdo legítimo.
const JARBAS_CANONS = ["jarbas", "jalbas", "xarbas"];
const WAKE_NEAR_DENY = new Set(["barbas", "barras", "barra", "ervas", "erva", "verbas", "verba", "cervas", "reservas", "obras", "orbais", "corais", "gerais", "janelas"]);

function wakeTokenKind(token: string): "long" | "short" | null {
  const s = token
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z]/g, "");
  if (!s) return null;
  // Garbos reais do Whisper p/ "console": concel/consel/consolle/cosole/concole...
  if (/^conso[lnr][aeoiu]?$/.test(s) || /^con[scz][oei]?ll?[aeiou]?e?$/.test(s) || /^c[ou]n[scz][oei]?ll?[aeiou]?e?$/.test(s) || /^c[o]s[oei]?ll?[aeiou]?e?$/.test(s) || /^conco?l[aeo]?e?$/.test(s) || /^ko?nso?l[aeo]?$/.test(s)) return "long";
  if (/^(cola|cula|colhe|concha|conca|quola)$/.test(s)) return "short";
  // "Jarbas" (2026-12-10, acessibilidade): segundo gatilho. Garbos plausíveis do
  // Whisper: jarbas/jalbas/xarbas/djarbas + "jarba" sem s final.
  if (/^(?:j|x|dj|tch)[i]?ar[bvfh]?as?$/.test(s) && s.length >= 4) return "long";
  if (/^(?:j|x)a?l[bv]?as$/.test(s) && s.length >= 5) return "long";
  const t = s.replace(/tch/g, "tx").replace(/dj/g, "j").replace(/y/g, "i").replace(/^ch/, "x");
  if (t.length >= 5 && t.length <= 9 && !WAKE_NEAR_DENY.has(t) && /[rbv]/.test(t)) {
    for (const canon of JARBAS_CANONS) {
      if (editDistanceUpTo(t, canon, 2) <= (t.length >= 7 ? 2 : 1) || (t.length >= 6 && editDistanceUpTo(t, canon, 2) === 2 && /rb|rv|lb|lv|rbas?/.test(t + canon.slice(0, 0)))) return "long";
    }
    for (const canon of JARBAS_CANONS) {
      if (t.length >= 6 && editDistanceUpTo(t, canon, 2) <= 2 && /[jbvfl][aeo]?s?$/.test(t)) return "long";
    }
  }
  return null;
}

const WAKE_EMBEDDED_RE = /\b(?:ei+|a[ií]+|ê|eh+|oi|ol[aá]|opa|hey|hai|tchau|ent[aã]o)\s*[,.:!?]*\s*(?:(?:o|a|os|as)\s*[,.:!?]*\s*)?(?:console|conso[ln][aeo]?|con[scz][oei]?ll?[aeo]?e?|c[oa]s[oei]?ll?[aeo]?e?|conco?l[aeo]?|cola|jar(?:b|v)[aeo]s?|xarbas|jalbas|j[aá]\s*ra(?:p|b)[ae]z?s|rapazes)\b/iu;
