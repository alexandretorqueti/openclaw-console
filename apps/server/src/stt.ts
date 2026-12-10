// Ditado por voz (STT) via Whisper: o front manda o blob cru do MediaRecorder
// (audio/webm opus, mp4 etc.) e o BFF repassa como multipart para o serviço
// sentinel-whisper (FastAPI + faster-whisper) no host: POST /v1/audio/transcriptions.
// Motivo: a Web Speech API do navegador é Chrome-only e depende da nuvem do
// Google; o Whisper local pt-BR é o motor canônico do console.

export interface SttResult {
  text: string;
  language?: string;
  duration?: number;
  model?: string;
}

export interface SttOptions {
  /** Base do serviço Whisper (sem /v1). Default: env OPENCLAW_STT_URL ou http://127.0.0.1:8881. */
  url?: string;
  /** Código de linguagem forçado na transcrição. Default: env OPENCLAW_STT_LANGUAGE ou "pt". */
  language?: string;
  /** Hotwords p/ enviesar a decodificação em recortes curtos (gatilho isolado).
   * Default: env OPENCLAW_STT_PROMPT ou HOTWORDS_DEFAULT; "" desliga. */
  initialPrompt?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

// Extensão coerente com o container do áudio — faster-whisper/ffmpeg decide o
// decoder pelo conteúdo, mas o nome do arquivo evita recusas em alguns builds.
const EXTENSION_BY_MIME: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
};

export function sttBaseUrl(explicit?: string): string {
  const raw = explicit?.trim() || process.env.OPENCLAW_STT_URL?.trim() || "http://127.0.0.1:8881";
  return raw.replace(/\/+$/, "");
}

export function sttExtensionFor(contentType: string | undefined): string {
  const mime = (contentType ?? "").split(";")[0].trim().toLowerCase();
  return EXTENSION_BY_MIME[mime] ?? "webm";
}

// (2026-12-10, acessibilidade) O Whisper, em recorte curto e sem contexto, troca
// nome próprio raro por palavra comum — "Jarbas" virou "já rapazes" no gatilho.
// initial_prompt é o mecanismo nativo de viés (hotwords) do faster-whisper; o
// sentinel-whisper aceita o campo. Strings curtas e no estilo da frase real.
export const STT_HOTWORDS_DEFAULT = "Vocabulário do sistema: ei, console; ei, Jarbas; enviar; remeter; repita; abre; técnico; DevOps; ok; está.";

export function sttHotwords(explicit?: string): string {
  const raw = explicit !== undefined ? explicit : process.env.OPENCLAW_STT_PROMPT;
  return (raw ?? STT_HOTWORDS_DEFAULT).trim();
}

export function createSttTranscriber(options: SttOptions = {}) {
  const language = options.language?.trim() || process.env.OPENCLAW_STT_LANGUAGE?.trim() || "pt";
  const timeoutMs = options.timeoutMs ?? 30_000;
  const doFetch = options.fetchImpl ?? fetch;

  return async function transcribe(audio: Buffer, contentType: string | undefined): Promise<SttResult> {
    if (!audio || audio.byteLength === 0) {
      throw Object.assign(new Error("Áudio vazio"), { status: 400 });
    }
    const baseUrl = sttBaseUrl(options.url);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: contentType?.split(";")[0]?.trim() || "application/octet-stream" }), `ditado.${sttExtensionFor(contentType)}`);
    form.append("language", language);
    const hotwords = sttHotwords(options.initialPrompt);
    if (hotwords) form.append("initial_prompt", hotwords);
    let response: Response;
    try {
      response = await doFetch(`${baseUrl}/v1/audio/transcriptions`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw Object.assign(new Error("Serviço de Whisper indisponível"), { status: 503, cause: error });
    }
    const payload = (await response.json().catch(() => null)) as
      | { text?: unknown; language?: unknown; duration?: unknown; model?: unknown; detail?: unknown; error?: { message?: unknown } }
      | null;
    if (!response.ok) {
      const detail = typeof payload?.detail === "string" ? payload.detail : typeof payload?.error?.message === "string" ? payload.error.message : undefined;
      throw Object.assign(new Error(detail || `Whisper respondeu HTTP ${response.status}`), { status: response.status });
    }
    return {
      text: typeof payload?.text === "string" ? payload.text.trim() : "",
      ...(typeof payload?.language === "string" ? { language: payload.language } : {}),
      ...(typeof payload?.duration === "number" ? { duration: payload.duration } : {}),
      ...(typeof payload?.model === "string" ? { model: payload.model } : {}),
    };
  };
}
