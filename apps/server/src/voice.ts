// Ordenador de voz do console (migração Ollama → LM Studio, 2026-11-26;
// cascata de resumo 2026-11-28):
// - Resumo (cascata): (1) modelo configurado no OpenClaw para compactação
//   (agents.defaults.compaction.model, resolvido via baseUrl do provider na
//   config do Gateway — pode ser remoto, ex.: LM Studio do Mac via túnel; se o
//   snapshot trouxer a chave redigida e o host for remoto, a preferência é
//   ignorada — 2026-12-15);
//   (2) maior modelo JÁ CARREGADO no server local — zero carga, zero evicção;
//   (2b) providers locais da config do Gateway que respondem /v1/models agora
//   (vllm na GPU, llama-cpu...) — ordem: maior modelo primeiro;
//   (3) nada carregado → modelo pequeno configurado (fallback,
//   OPENCLAW_SPEECH_SUMMARY_MODEL, default qwen3.5-4b);
// - TTS (fala): backend configurável — padrão o container phonon-tts
//   (gradium ptts-openai-server, porta 8880): POST /v1/audio/speech, WAV
//   16-bit mono 24 kHz, vozes pt do catálogo oficial. Para outro backend,
//   aponte OPENCLAW_TTS_URL para qualquer server OpenAI-compatível com
//   /v1/audio/speech.
// - fila serial: um trabalho de voz por vez (resumo/fala/aquecimento), evitando
//   que cliques simultâneos disputem o server local entre si;
// - aquecimento: o Ollama expira o modelo em ~5 min (keep_alive do endpoint de
//   áudio é ignorado) → reaquecer a cada 4 min.

export type LocalModelInfo = { id: string; state?: string; type?: string; quantization?: string | null };

// Candidato a endpoint de resumo por voz: OpenAI-compatível (/v1/chat/completions).
// `local` = roda no próprio ServerIA (rede host) — usado p/ decisão de espera de GPU.
export type SummaryEndpoint = {
  baseUrl: string;
  apiKey?: string;
  model: string;
  source: "compaction" | "loaded" | "fallback";
  local: boolean;
};

/** Completa a URL de chat/completions para um baseUrl de provider (que já pode terminar em /v1). */
export function completionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return /\/v\d+$/.test(trimmed) ? `${trimmed}/chat/completions` : `${trimmed}/v1/chat/completions`;
}

// A config do Gateway usa hostname interno do Docker (o Gateway roda em bridge);
// o console roda em network_mode: host, onde o equivalente é o loopback do host.
export function rewriteDockerHost(baseUrl: string): string {
  return baseUrl.replace(/\/\/(?:host|gateway)\.docker\.internal(?=[:/]|$)/, "//127.0.0.1");
}

function isLocalBaseUrl(baseUrl: string): boolean {
  try { return ["127.0.0.1", "localhost", "::1"].includes(new URL(baseUrl).hostname); } catch { return false; }
}

// Hosts que apontam para a própria máquina do console (rede host): loopback e o
// gateway da bridge Docker (172.17.0.1) — os providers do Gateway usam as duas
// formas para serviços locais (ex.: llama-cpu em http://172.17.0.1:1237/v1).
export function isLocalHostUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || host === "172.17.0.1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch { return false; }
}

// Chaves que o snapshot do Gateway entrega redigidas ("__OPENCLAW_REDACTED__")
// não servem para chamada alguma — tratar como ausente.
export function usableApiKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || /REDACTED/i.test(trimmed)) return undefined;
  return trimmed;
}

// Tamanho em bilhões de parâmetros extraído do id (exportado p/ ordenar
// candidatos locais: maior modelo residente primeiro).
export function modelSizeBillion(id: string): number { return sizeHintBillion(id); }

/**
 * Lista ordenada de candidatos ao resumo por voz (pedido do Alexandre,
 * 2026-11-28): (1) modelo configurado no OpenClaw para COMPACTAÇÃO
 * (agents.defaults.compaction.model, resolvido via baseUrl do provider na
 * config do Gateway); (2) lógica normal — maior modelo já carregado no server
 * local; (3) nada carregado → modelo pequeno de fallback. Duplicatas
 * (mesmo endpoint+modelo) são removidas mantendo a primeira origem.
 */
export function summaryCandidates(options: {
  compaction?: { baseUrl: string; apiKey?: string; model: string } | null;
  lmstudioUrl: string;
  lmstudioApiKey?: string;
  loadedPick?: string;
  fallbackModel: string;
  // Servers OpenAI-compatíveis da própria máquina, resolvidos da config do
  // Gateway (vllm, llama-cpu...) — entram depois do residente do LM Studio e
  // antes do carregamento de fallback, no lugar de um 12360 morto.
  localProviders?: { baseUrl: string; apiKey?: string; model: string }[];
}): SummaryEndpoint[] {
  const out: SummaryEndpoint[] = [];
  const seen = new Set<string>();
  const push = (endpoint: SummaryEndpoint): void => {
    const key = `${completionsUrl(endpoint.baseUrl)}|${endpoint.model.trim().toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(endpoint);
  };
  const local = (model: string, source: SummaryEndpoint["source"]): SummaryEndpoint => ({
    baseUrl: options.lmstudioUrl,
    ...(options.lmstudioApiKey ? { apiKey: options.lmstudioApiKey } : {}),
    model,
    source,
    local: isLocalBaseUrl(options.lmstudioUrl),
  });
  if (options.compaction) {
    const baseUrl = rewriteDockerHost(options.compaction.baseUrl);
    push({
      baseUrl,
      ...(options.compaction.apiKey ? { apiKey: options.compaction.apiKey } : {}),
      model: options.compaction.model,
      source: "compaction",
      local: isLocalBaseUrl(baseUrl),
    });
  }
  // pickSummaryModel já devolve o fallback quando nada está carregado — o
  // source distingue os dois casos (espera de GPU só vale p/ fallback).
  if (options.loadedPick) {
    push(local(options.loadedPick, options.loadedPick === options.fallbackModel ? "fallback" : "loaded"));
  }
  for (const provider of options.localProviders ?? []) {
    const baseUrl = rewriteDockerHost(provider.baseUrl);
    push({
      baseUrl,
      ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
      model: provider.model,
      source: "loaded",
      local: isLocalHostUrl(baseUrl),
    });
  }
  push(local(options.fallbackModel, "fallback"));
  return out;
}

export function isPhononModel(name: string): boolean {
  return name.toLowerCase().includes("phonon");
}

function quantizationBits(quant: string | null | undefined): number {
  if (!quant) return 0;
  const match = /^q(\d+)/i.exec(quant.trim());
  return match ? Number(match[1]) : 0;
}

// Tamanho em bilhões de parâmetros extraído do id quando está no nome
// ("qwen/qwen3.8-27b" → 27; "qwen3.8-flash-next@q8_0" → 0 quando não há).
function sizeHintBillion(id: string): number {
  const match = /(\d+(?:\.\d+)?)b/i.exec(id);
  return match ? Number(match[1]) : 0;
}

// Resumo: prefere o maior modelo já CARREGADO (state=loaded; llm/vlm; não-phonon,
// não-embedding) — ordem: tipo (vlm>llm), tamanho (dígito "Nb" no id),
// quantização (mais bits = mais capacidade). Sem state, assume carregado
// (endpoints que só listam o que está ativo). Se nada aplicável, usa o fallback.
export function pickSummaryModel(loaded: LocalModelInfo[], fallback: string): string {
  const candidates = loaded
    .filter((model) => (model.state ?? "loaded") === "loaded"
      && !isPhononModel(model.id)
      && (model.type === undefined || model.type === "llm" || model.type === "vlm"))
    .sort((a, b) => {
      const rank = (model: LocalModelInfo) => (model.type === "vlm" ? 2 : model.type === "llm" ? 1 : 0);
      return rank(b) - rank(a)
        || sizeHintBillion(b.id) - sizeHintBillion(a.id)
        || quantizationBits(b.quantization) - quantizationBits(a.quantization)
        || a.id.localeCompare(b.id);
    });
  return candidates[0]?.id ?? fallback;
}

// Fila serial: um trabalho de voz por vez (resumo/fala/aquecimento), evitando que
// cliques simultâneos disputem o server local entre si.
// Higiene de fala: modelos locais (qwen3.8-27b) às vezes emendam o token de
// silêncio (NO_REPLY / <no_reply> / **NO_REPLY**) numa resposta que tem texto
// útil — o TTS nunca deve ler esse token em voz alta. Remove o token; linhas que
// ficam sem letras/dígitos (só pontuação/sobra) caem. Vazio = ciclo silencioso.
export function sanitizeSpeechText(text: string): string {
  return text
    // marcadores de console do vigia facial ([[CADASTRAR…]]/[[RECADASTRAR…]]/[[FIM…]])
    // são ordens para o front — nunca fala
    .replace(/\[?\[?\s*(?<!\p{L})CADASTRAR\s*[:\-][^\]\n]*\]?\s*\]/giu, "")
    .replace(/\[?\[?\s*RECADASTRAR\s*[:\-][^\]\n]*\]?\s*\]/giu, "")
    .replace(/\[+\s*FIM(?:[\s_]*CONVERSA)?\s*\]+/gi, "")
    .replace(/\[\s*\]/g, "")
    .replace(/<?\bno[\s_-]?reply\b>?/gi, "")
    .split("\n")
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .join("\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function createVoiceQueue(): { enqueue: <T>(task: () => Promise<T>) => Promise<T> } {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      const result = tail.then(task, task);
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}

// Reaquecimento do modelo de TTS: o Ollama expira o modelo em ~5 min, então o
// timer roda a cada intervalo (default 4 min) e se autodeativa após o período de
// validade (default 30 min) — rearme a cada novo pedido de aquecimento.
export function createVoiceWarmer(options: {
  warm: () => Promise<void>;
  intervalMs?: number;
  validityMs?: number;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void;
  now?: () => number;
}) {
  const intervalMs = options.intervalMs ?? 4 * 60_000;
  const validityMs = options.validityMs ?? 30 * 60_000;
  const setIntervalFn = options.setIntervalFn ?? setInterval;
  const clearIntervalFn = options.clearIntervalFn ?? clearInterval;
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | undefined;
  let expiresAt = 0;
  let running = false;

  async function tick() {
    if (running) return;
    if (now() >= expiresAt) { if (timer) clearIntervalFn(timer); timer = undefined; return; }
    running = true;
    try { await options.warm(); } catch { /* server local ocupado/fora: próximo tick tenta de novo */ }
    finally { running = false; }
  }

  return {
    async start() {
      expiresAt = now() + validityMs;
      if (!timer) timer = setIntervalFn(() => void tick(), intervalMs);
      await tick();
    },
    stop() { if (timer) clearIntervalFn(timer); timer = undefined; expiresAt = 0; },
  };
}

// ─── Chunking de fala (BFF /api/tts) ─────────────────────────────────────────
// Limite conservador aceito pelos backends de TTS (Chatterbox/Phonon).
export const TTS_CHUNK_GAP_MS = 80; // respiro entre chunks para a junção não soar "amassada"

const MIN_FRAGMENT = 25;

export function splitForSpeech(text: string, maxInput: number): string[] {
  if (text.length <= maxInput) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxInput) {
    const slice = remaining.slice(0, maxInput);
    const breakAt = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "), slice.lastIndexOf("\n"), slice.lastIndexOf(", "));
    // Sem pontuação no segundo half: nunca cortar no meio de uma palavra — o
    // TTS pronuncia o par de sílabas partidas com prosódia de fim de frase
    // (artefato tipo "créd…encial"). Cai para o último espaço de palavra; só
    // em último caso (texto sem espaços) o corte é bruto.
    const spaceAt = slice.lastIndexOf(" ");
    const cut = breakAt > maxInput / 2 ? breakAt + 1 : spaceAt > maxInput / 2 ? spaceAt + 1 : maxInput;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  // Fragmentos curtos demais (<25 chars) soam como frase isolada (entonação de
  // ponto no meio do fluxo): emendar ao chunk seguinte; se estourar o limite do
  // backend, soltar na ordem e seguir. Pendente do fim → emendar no anterior.
  const merged: string[] = [];
  let pending = "";
  for (const chunk of chunks) {
    if (pending) {
      const combined = `${pending} ${chunk}`.trim();
      if (combined.length > maxInput) { merged.push(pending); pending = chunk; }
      else if (combined.length < 25) pending = combined;
      else { merged.push(combined); pending = ""; }
    } else if (chunk.length < 25) pending = chunk;
    else merged.push(chunk);
  }
  if (pending) {
    const prev = merged[merged.length - 1];
    if (prev === undefined) merged.push(pending);
    else if (prev.length + pending.length + 1 <= maxInput) merged[merged.length - 1] = `${prev} ${pending}`.trim();
    else {
      // Não coube: em vez de falar a cauda sozinha (vira "frase" de 6 chars com
      // entonação de ponto), rebalanceia a costura — corta o combined num espaço
      // que deixe os dois lados com tamanho de fala real.
      const combined = `${prev} ${pending}`;
      const target = Math.min(combined.length - MIN_FRAGMENT, maxInput);
      const back = combined.lastIndexOf(" ", target);
      const cut = back > MIN_FRAGMENT ? back : target;
      merged[merged.length - 1] = combined.slice(0, cut).trim();
      const tail = combined.slice(cut).trim();
      if (tail) merged.push(tail);
    }
  }
  return merged.filter(Boolean);
}
