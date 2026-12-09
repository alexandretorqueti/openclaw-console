import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { stripConsoleMarkers } from "./vigiaFaces";
import { getTtsConfig, ttsSpeechOpts } from "./ttsConfig";
import { condenseForSpeech, createCondenseState, flushCondenseState } from "./speechCondense";
import { API_BASE_URL, getStoredToken } from "./auth";

const STORAGE_KEY = "***";
export type SpeechPhase = "preparing" | "playing";
export type SpeechActivity = { id: string; phase: SpeechPhase };

// Regra de leitura (decisão 2026-11-24, Alexandre; modo resumida 2026-12-09):
// - Leitura AUTOMÁTICA (alto-falante global ligado): STREAMING — a voz lê os
//   blocos já completos ENQUANTO o texto ainda está sendo escrito
//   (appendStream); no final, o resto do buffer é falado.
//   Modo "resumida" (novo padrão): além de pular código/tabelas/comandos, o
//   heurístico local (speechCondense) corta o descartável — caminhos/hashes,
//   listas longas além de 6 itens, cortesia de rodapé e sentença repetida —
//   falando todas as informações relevantes. Modo "completa": comportamento
//   antigo. Escolha na tela de Voz (readMode no ttsConfig).
// - Leitura MANUAL (botão de alto-falante na bolha): RESUMO por modelo (residente),
//   com fallback heurístico local se o resumo falhar.

function loadEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

// Limpa o que não serve para leitura: blocos de código, código inline, tabelas,
// linhas de comando/terminal, URLs e lixo de markdown — mantendo o resto.
export function cleanForFullSpeech(text: string): string {
  // marcadores de console ([[CADASTRAR…]] / [[FIM…]]) jamais são lidos em voz alta
  const cleaned = stripConsoleMarkers(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/^[ \t]*\|[\s\S]*?(?=\n[^\n|]*$|$)/gm, " ")
    .replace(/^[ \t]*(\$( |$)|% |npm |yarn |pnpm |npx |git |docker |kubectl |curl |make |uvicorn|pytest |pip3? |brew |apt(-get)? |ssh |scp |crontab )/gm, " ")
    .replace(/!?(\[[^\]]*\])\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[#*_~>|]/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  // Se a limpeza esvaziou o texto (resposta 100% código/tabela), cai no fallback
  // heurístico para a leitura não ficar vazia.
  return cleaned || summaryForSpeech(text);
}

// Fallback heurístico (sem modelo): primeiras frases coerentes do texto.
function summaryForSpeech(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^(\$|>|npm |yarn |pnpm |git |docker |traceback|error:|at\s)/i.test(line))
    .filter((line) => !/(\/|\\|\.[a-z0-9]{1,8}\b|node_modules|stack trace|sha256|uuid)/i.test(line) || line.length < 90);
  const cleaned = lines.join(". ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/!?(\[[^\]]*\])\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[#*_~>|]/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned) return "A resposta contém apenas detalhes técnicos ou código.";

  // Mantém as primeiras ideias completas e evita transformar uma resposta longa
  // em uma leitura igualmente longa. O texto integral continua disponível na tela.
  const sentences = cleaned.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [cleaned];
  const selected: string[] = [];
  let length = 0;
  for (const sentence of sentences) {
    const next = sentence.trim();
    if (!next || selected.length >= 5 || length + next.length > 650) break;
    selected.push(next);
    length += next.length;
  }
  return selected.join(" ") || cleaned.slice(0, 650);
}

// `kind`: "auto" = leitura automática (texto completo com pulos);
//        "message" = botão da bolha (resumo por modelo, fallback heurístico).
export async function prepareSpeechText(text: string, kind: "auto" | "message"): Promise<string> {
  if (kind === "message") {
    try {
      return (await api.speechSummary(text)).trim();
    } catch {
      return summaryForSpeech(text);
    }
  }
  return cleanForFullSpeech(text);
}

// Corta uma sentença completa do buffer do stream. Só corta em fronteira segura:
// ponto/!/? seguido de espaço + maiúscula, ou quebra de parágrafo CUJA linha
// anterior fecha frase (termina em . ! ? … aspas de fechamento). Parágrafo que
// termina em dois-pontos/vírgula/sem pontuação (ex.: "- Validar credencial:" +
// bloco de código) NÃO é fronteira: virar chunk isolado faz o TTS dar prosódia
// de fim-de-frase a uma palavra no meio do fluxo (artefato "créd…encial", diagnosed
// pelo técnico-universal em 2026-12-07 — o chunk de 11 chars sintetizado sozinho).
// Nesses casos o texto continua acumulado até a próxima fronteira real, o teto de
// buffer ou o flushStream (fim da resposta).
const TERMINAL_PUNCT = /[.!?"”…]\s*$/;
function firstTerminalParagraphCut(buffer: string): number | null {
  for (const match of buffer.matchAll(/\n{2,}/g)) {
    const head = buffer.slice(0, match.index ?? 0).trimEnd();
    if (head && TERMINAL_PUNCT.test(head)) return (match.index ?? 0) + match[0].length;
    // Parágrafo aberto (rótulo/code block): ignora esta quebra e procura a seguinte.
  }
  return null;
}

function popSentence(buffer: string, minLen: number): string | null {
  const para = firstTerminalParagraphCut(buffer);
  const sent = buffer.match(/[.!?](?:\s|$)/);
  const sentCut = sent ? (sent.index ?? 0) + 1 : null;
  // Candidatos: sentença (respeita o mínimo de chars) e parágrafo terminal
  // (sempre elegível — a frase fechou e o parágrafo acabou). O mais à frente
  // no buffer vence; sentença curta com parágrafo terminal logo atrás usa o
  // parágrafo (ex.: "Oi!\n\n..." fala "Oi!" sem travar o buffer).
  const sentEligible = sentCut !== null && buffer.slice(0, sentCut).trim().length >= minLen;
  const useSent = sentEligible && (para === null || sentCut! <= para);
  const cut = useSent ? sentCut : para;
  if (cut !== null) {
    const head = buffer.slice(0, cut).trim();
    if (head) return head;
  }
  // Sem fronteira ainda: aguarda o próximo ponto/parágrafo-terminal (decisão do
  // Alexandre, 2026-12-04: nunca falar em bruto no meio da frase). O resto sem
  // fronteira é falado apenas no flushStream (fim da resposta).
  return null;
}

const STREAM_MIN_SENTENCE = 24;
const STREAM_FLUSH_MS = 3_000;
const STREAM_MAX_BUFFER = 6_000;

// Fillers pré-gravados (Alexandre, 2026-12-04): WAVs estáticos com a voz do
// Kauã servidos em /fillers/ (BFF e Pages). Tocam quando a resposta demora a
// chegar (ou trava no meio do stream) — zero latência de geração, e nunca
// sobrepõem a leitura real (o tick verifica áudio principal/sentença pronta).
const FILLER_FILES = ["espera.wav", "ja-te-respondo.wav", "deixa-eu-ver.wav", "um-instante.wav", "pensando.wav", "ja-ta-saindo.wav"];
const FILLER_FIRST_MS = 3_500;   // 1º filler: silêncio após enviar a mensagem
const FILLER_REPEAT_MS = 25_000; // seguintes: silêncio contínuo (ex.: tool call longa)
const FILLER_TICK_MS = 1_000;

// API_BASE_URL termina em /api (rotas do BFF) — os fillers são estáticos na raiz.
const FILLER_BASE_URL = API_BASE_URL.replace(/\/api$/, "");
let fillerBlobCache: (string | null)[] | null = null;
let fillerPrefetch: Promise<void> | null = null;
function prefetchFillers(): void {
  if (fillerBlobCache || fillerPrefetch) return;
  fillerPrefetch = (async () => {
    const results = await Promise.all(FILLER_FILES.map(async (file) => {
      try {
        const response = await fetch(`${FILLER_BASE_URL}/fillers/${file}`, { cache: "force-cache" });
        return response.ok ? URL.createObjectURL(await response.blob()) : null;
      } catch { return null; }
    }));
    fillerBlobCache = results;
  })();
}

export function useTextToSpeech() {
  const [enabled, setEnabled] = useState(loadEnabled);
  const [speaking, setSpeaking] = useState(false);
  const [supported, setSupported] = useState(false);
  // Fala em andamento iniciada pelo botão de uma mensagem (id + fase).
  const [activity, setActivity] = useState<SpeechActivity | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const requestIdRef = useRef(0);
  const activityRef = useRef<SpeechActivity | null>(null);
  activityRef.current = activity;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  // Streaming: buffer de texto não-falado da resposta em curso + timer de flush
  // (fala o que tiver se o modelo parar de gerar sem fechar sentença).
  const streamPendingRef = useRef("");
  const streamFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Estado da condensação do stream atual (listas longas + dedupe de sentença);
  // zerado a cada resposta nova (resetStream/stop). (2026-12-09)
  const condenseRef = useRef(createCondenseState());
  // Fences de código abertas (```) — o que estiver dentro NUNCA entra no buffer
  // de fala (evita ler código no meio do bloco ou ler meio-bloco sem a cerca).
  const streamInFenceRef = useRef(false);
  // Garante um único streamLoop por vez (evita dois loops disputando o buffer
  // e audios saindo fora de ordem).
  const streamLoopRunningRef = useRef(false);
  // Stream chegou ao fim (evento final) → o loop fala o resto sem exigir sentença.
  const streamEndedRef = useRef(false);
  // Resolve pendente do playAndWait (stop() usa para destravar o loop).
  const playResolveRef = useRef<(() => void) | null>(null);
  // Fillers: armados no envio da mensagem (armFiller); um tick de 1s decide se
  // toca (silêncio > limiar, sem voz principal, sem sentença pronta no buffer).
  const fillerArmedRef = useRef(false);
  const fillerTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const fillerAudioRef = useRef<HTMLAudioElement | null>(null);
  const fillerIdleSinceRef = useRef(0);
  const fillerLastIndexRef = useRef(-1);
  const fillerCountRef = useRef(0);
  // Filler dinâmico (2º fluxo): áudio contextual gerado sob demanda pelo BFF
  // (/api/filler) em paralelo à espera — entra no 1º slot disponível; os
  // pré-gravados seguem como fallback imediato e para os slots seguintes.
  const fillerDynamicRef = useRef<string | null>(null);
  const fillerContextRef = useRef("");
  const fillerGenInFlightRef = useRef(false);
  const fillerLastGenAtRef = useRef(0);

  useEffect(() => {
    setSupported(typeof window !== "undefined" && typeof Audio !== "undefined");
  }, []);

  // Voz ligada → mantém o Phonon residente no Ollama (o BFF segura o keep-alive
  // por ~30 min; reacender a cada 20 min cobre sessões longas sem custo real).
  useEffect(() => {
    if (!enabled) return;
    void api.warmVoice();
    const timer = setInterval(() => void api.warmVoice(), 20 * 60_000);
    return () => clearInterval(timer);
  }, [enabled]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, String(enabled));
    } catch { /* storage unavailable */ }
  }, [enabled]);

  const stop = useCallback(() => {
    requestIdRef.current += 1; // cancela o loop de stream e falas antigas
    if (streamFlushTimerRef.current) { clearTimeout(streamFlushTimerRef.current); streamFlushTimerRef.current = null; }
    streamPendingRef.current = "";
    streamInFenceRef.current = false;
    streamEndedRef.current = false;
    condenseRef.current = createCondenseState();
    fillerArmedRef.current = false;
    if (fillerTimerRef.current) { clearInterval(fillerTimerRef.current); fillerTimerRef.current = null; }
    if (fillerAudioRef.current) { fillerAudioRef.current.pause(); fillerAudioRef.current = null; }
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (playResolveRef.current) {
      // destrava o await de reprodução do streamLoop (pause não dispara onended)
      const resolve = playResolveRef.current;
      playResolveRef.current = null;
      resolve();
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    setSpeaking(false);
    setActivity(null);
  }, []);

  // Toca e espera o áudio TERMINAR (onended/onerror/falha de play). O antigo
  // playChunk encadeava promises mas retornava já — audio.play() resolve no
  // INÍCIO da reprodução, então o loop seguia e os blocos tocavam sobrepostos.
  const playAndWait = useCallback((audio: HTMLAudioElement): Promise<void> => new Promise<void>((resolve) => {
    playResolveRef.current = resolve;
    const done = () => {
      if (playResolveRef.current === resolve) playResolveRef.current = null;
      resolve();
    };
    audio.onended = done;
    audio.onerror = () => {
      console.error("Erro ao reproduzir áudio do TTS local (Phonon/Ollama)");
      done();
    };
    audio.play().catch((err) => {
      console.error("Falha ao iniciar reprodução do TTS:", err);
      done();
    });
  }), []);

  // Limpeza da fala automática: modo "completa" = só o filtro clássico; modo
  // "resumida" (padrão 2026-12-09) aplica também o heurístico local com estado
  // do stream (listas capped + dedupe). dedupe=false em falas one-shot (vigia/
  // Jarbas), onde repetir a mesma frase de antes é intencional (alerta novo).
  const autoClean = useCallback((text: string, opts?: { dedupe?: boolean }) => {
    const full = cleanForFullSpeech(text);
    if (getTtsConfig().readMode !== "resumida") return full;
    return condenseForSpeech(full, condenseRef.current, { dedupe: opts?.dedupe !== false });
  }, []);

  // Loop do streaming: enquanto houver buffer, corta sentenças, gera áudio no
  // Phonon (fila serial do BFF) e toca EM ORDEM, esperando cada bloco terminar
  // (playAndWait). A geração do próximo só começa após o anterior tocar.
  const streamLoop = useCallback(async (requestId: number) => {
    if (streamLoopRunningRef.current) return;
    streamLoopRunningRef.current = true;
    try {
      while (requestId === requestIdRef.current) {
        let sentence: string | null;
        if (streamEndedRef.current) {
          // Resposta finalizada: fala o resto do buffer mesmo sem sentença fechada.
          const rest = streamPendingRef.current;
          streamPendingRef.current = "";
          sentence = rest.trim() || null;
        } else {
          sentence = popSentence(streamPendingRef.current, STREAM_MIN_SENTENCE);
          if (sentence) streamPendingRef.current = streamPendingRef.current.slice(sentence.length).trimStart();
        }
        if (!sentence) break;
        const clean = autoClean(sentence);
        if (!clean) continue;
        try {
          const blob = await api.speechAudio(clean, ttsSpeechOpts());
          if (requestId !== requestIdRef.current) return;
          const url = URL.createObjectURL(blob);
          objectUrlRef.current = url;
          const audio = new Audio(url);
          audio.playbackRate = getTtsConfig().speed;
          audioRef.current = audio;
          setSpeaking(true);
          await playAndWait(audio);
          fillerIdleSinceRef.current = Date.now();
        } catch (err) {
          console.error(err);
        }
      }
      if (requestId === requestIdRef.current && !streamPendingRef.current.trim()) {
        setSpeaking(false);
        setActivity(null);
      }
    } finally {
      streamLoopRunningRef.current = false;
      // Retomada assíncrona (setTimeout) — recursão síncrona aqui estourava a
      // pilha (RangeError) quando o buffer tinha texto sem sentença falável.
      // Só reagenda se há algo realmente falável (sentença completa ou fim).
      if (requestId === requestIdRef.current) {
        const speakable = streamEndedRef.current
          ? Boolean(streamPendingRef.current.trim())
          : popSentence(streamPendingRef.current, STREAM_MIN_SENTENCE) !== null;
        if (speakable) setTimeout(() => { if (requestId === requestIdRef.current) void streamLoop(requestId); }, 0);
      }
    }
  }, [playAndWait, autoClean]);

  // Gera o próximo filler dinâmico (BFF: modelo rápido → frase → TTS). Usado
  // no arm (contexto = pedido do usuário) e a cada evento de atividade ao vivo
  // (contexto = thinking/ferramenta — o modelo rápido resume o que o agente
  // está fazendo agora). Guards: sem geração em voo, sem filler pronto não
  // tocado, rate limit 6s — nunca compete com a fala principal.
  const requestDynamicFiller = useCallback((context: string) => {
    const trimmed = context.trim().slice(0, 800);
    if (!trimmed || !fillerArmedRef.current) return;
    if (fillerGenInFlightRef.current || fillerDynamicRef.current) return;
    const now = Date.now();
    if (now - fillerLastGenAtRef.current < 6_000) return;
    fillerGenInFlightRef.current = true;
    fillerLastGenAtRef.current = now;
    const token = getStoredToken();
    void (async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/filler`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ context: trimmed }),
        });
        if (!response.ok || !fillerArmedRef.current) return;
        fillerDynamicRef.current = URL.createObjectURL(await response.blob());
      } catch { /* melhor-esforço: pré-gravados cobrem a lacuna */ }
      fillerGenInFlightRef.current = false;
    })();
  }, []);

  // v2 (Alexandre 2026-12-04): contexto ao vivo — App.tsx chama a cada evento
  // de atividade (thinking/ferramenta) durante o processamento; gera o próximo
  // filler dinâmico resumindo o que o agente está fazendo.
  const setFillerContext = useCallback((context: string) => {
    if (!context) return;
    fillerContextRef.current = context.slice(0, 800);
    requestDynamicFiller(fillerContextRef.current);
  }, [requestDynamicFiller]);

  // Arma os fillers (chamado pelo App.tsx no envio da mensagem). Tick de 1s:
  // toca um WAV aleatório (sem repetir o último) quando o silêncio passa do
  // limiar — 3,5s para o primeiro, 25s para os seguintes. Nunca toca com a
  // voz principal no ar ou com sentença pronta para falar.
  const armFiller = useCallback((context?: string) => {
    if (!enabledRef.current) return;
    prefetchFillers();
    fillerArmedRef.current = true;
    fillerCountRef.current = 0;
    fillerIdleSinceRef.current = Date.now();
    if (fillerDynamicRef.current) { URL.revokeObjectURL(fillerDynamicRef.current); fillerDynamicRef.current = null; }
    fillerContextRef.current = (context ?? "").trim().slice(0, 800);
    fillerLastGenAtRef.current = 0; // envio novo: sem rate limit para o 1º dinâmico
    requestDynamicFiller(fillerContextRef.current);
    if (fillerTimerRef.current) clearInterval(fillerTimerRef.current);
    fillerTimerRef.current = setInterval(() => {
      if (!fillerArmedRef.current || streamEndedRef.current) {
        if (fillerTimerRef.current) { clearInterval(fillerTimerRef.current); fillerTimerRef.current = null; }
        fillerArmedRef.current = false;
        return;
      }
      const main = audioRef.current;
      if (main && !main.paused) return;
      const current = fillerAudioRef.current;
      if (current && !current.paused) return;
      if (streamPendingRef.current && popSentence(streamPendingRef.current, STREAM_MIN_SENTENCE) !== null) return;
      const idleFor = Date.now() - fillerIdleSinceRef.current;
      if (idleFor < (fillerCountRef.current === 0 ? FILLER_FIRST_MS : FILLER_REPEAT_MS)) return;
      const dynamic = fillerDynamicRef.current;
      if (dynamic) {
        fillerDynamicRef.current = null; // consome; a próxima atividade ao vivo gera outro
        fillerCountRef.current += 1;
        fillerIdleSinceRef.current = Date.now();
        const dynamicAudio = new Audio(dynamic);
        fillerAudioRef.current = dynamicAudio;
        dynamicAudio.play().catch(() => { /* autoplay bloqueado pelo navegador: ignora */ });
        return;
      }
      const cache = fillerBlobCache;
      if (!cache) return;
      const ready = cache.flatMap((url, index) => (url ? [{ url, index }] : []));
      if (ready.length === 0) return;
      const fresh = ready.filter((item) => item.index !== fillerLastIndexRef.current);
      const choices = fresh.length > 0 ? fresh : ready;
      const pick = choices[Math.floor(Math.random() * choices.length)];
      fillerLastIndexRef.current = pick.index;
      fillerCountRef.current += 1;
      fillerIdleSinceRef.current = Date.now();
      const audio = new Audio(pick.url);
      fillerAudioRef.current = audio;
      audio.play().catch(() => { /* autoplay bloqueado pelo navegador: ignora */ });
    }, FILLER_TICK_MS);
  }, []);

  // Stream do chat: appende texto novo (pular conteúdo de cerca de código) e
  // dispara o loop assim que houver uma sentença falável (ou via timer, se o
  // modelo não fechar sentença).
  const appendStream = useCallback((text: string) => {
    if (!enabledRef.current) return;
    // Remove o que estiver entre cercas de código (```) — inclusive a cerca,
    // pois o buffer de fala não precisa saber que existiu um bloco de código.
    let out = "";
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (/^```/.test(trimmed)) {
        streamInFenceRef.current = !streamInFenceRef.current;
        continue;
      }
      if (streamInFenceRef.current) continue;
      out += line + "\n";
    }
    if (!out) return;
    streamPendingRef.current += out;
    if (streamPendingRef.current.length > STREAM_MAX_BUFFER) {
      // segurança: não deixar o buffer crescer sem fim
      streamPendingRef.current = streamPendingRef.current.slice(-STREAM_MAX_BUFFER);
    }
    if (streamPendingRef.current.length < STREAM_MIN_SENTENCE) return;
    const requestId = requestIdRef.current;
    setSpeaking(true);
    // Dispara imediatamente se já há sentença completa; senão, timer de flush.
    const hasSentence = popSentence(streamPendingRef.current, STREAM_MIN_SENTENCE) !== null;
    if (hasSentence) {
      if (streamFlushTimerRef.current) { clearTimeout(streamFlushTimerRef.current); streamFlushTimerRef.current = null; }
      if (fillerAudioRef.current) { fillerAudioRef.current.pause(); fillerAudioRef.current = null; }
      void streamLoop(requestId);
    } else if (!streamFlushTimerRef.current) {
      streamFlushTimerRef.current = setTimeout(() => {
        streamFlushTimerRef.current = null;
        if (requestId === requestIdRef.current && streamPendingRef.current.trim()) void streamLoop(requestId);
      }, STREAM_FLUSH_MS);
    }
  }, [streamLoop]);

  // Fim do stream: marca encerrado — o loop fala o resto do buffer mesmo sem
  // sentença fechada (sem isso, um rabo curto nunca seria falado).
  const flushStream = useCallback(() => {
    if (!enabledRef.current) return;
    streamEndedRef.current = true;
    fillerArmedRef.current = false;
    if (fillerTimerRef.current) { clearInterval(fillerTimerRef.current); fillerTimerRef.current = null; }
    if (fillerAudioRef.current) { fillerAudioRef.current.pause(); fillerAudioRef.current = null; }
    if (streamFlushTimerRef.current) { clearTimeout(streamFlushTimerRef.current); streamFlushTimerRef.current = null; }
    if (!streamPendingRef.current.trim() && !streamLoopRunningRef.current) {
      setSpeaking(false);
      return;
    }
    // Modo resumida: se a resposta terminou no meio de uma lista truncada, o
    // marcador "e mais N itens." pendente entra no buffer antes do flush final.
    if (getTtsConfig().readMode === "resumida") {
      const tail = flushCondenseState(condenseRef.current);
      if (tail) streamPendingRef.current += (streamPendingRef.current.trim() ? "\n" : "") + tail;
    }
    void streamLoop(requestIdRef.current);
  }, [streamLoop]);

  // Nova mensagem do usuário / troca de sessão: descarta resto de fala antigo.
  const resetStream = useCallback(() => {
    if (streamFlushTimerRef.current) { clearTimeout(streamFlushTimerRef.current); streamFlushTimerRef.current = null; }
    streamPendingRef.current = "";
    streamInFenceRef.current = false;
    streamEndedRef.current = false;
    condenseRef.current = createCondenseState(); // resposta nova: dedupe/listas zerados
    fillerArmedRef.current = false;
    if (fillerTimerRef.current) { clearInterval(fillerTimerRef.current); fillerTimerRef.current = null; }
    if (fillerAudioRef.current) { fillerAudioRef.current.pause(); fillerAudioRef.current = null; }
  }, []);

  // Fala automática de uma vez (texto já completo — ex.: legado/fallback).
  const speak = useCallback(async (text: string, opts?: { force?: boolean }) => {
    // force: usado pelo vigia global — a voz do vigia é sempre ativa, mesmo com
    // o TTS do console desligado (opts.force ignora o enabledRef).
    if (!enabledRef.current && !opts?.force) return;
    stop();
    const requestId = requestIdRef.current;
    setSpeaking(true);
    const clean = autoClean(text, { dedupe: false });
    if (requestId !== requestIdRef.current || !clean) {
      if (requestId === requestIdRef.current) stop();
      return;
    }    try {
      const blob = await api.speechAudio(clean, ttsSpeechOpts());
      if (requestId !== requestIdRef.current) return;
      const url = URL.createObjectURL(blob);
      objectUrlRef.current = url;
      const audio = new Audio(url);
      audio.playbackRate = getTtsConfig().speed;
      audioRef.current = audio;
      const finish = () => { if (requestId === requestIdRef.current) stop(); };
      audio.onended = finish;
      audio.onerror = () => {
        console.error("Erro ao reproduzir áudio do TTS local (Phonon/Ollama)");
        finish();
      };
      await audio.play();
    } catch (err) {
      console.error(err);
      if (requestId === requestIdRef.current) stop();
    }
  }, [stop, autoClean]);

  // Fala manual pelo botão da mensagem: resumo por modelo (residente), fallback
  // heurístico local. Clique na mesma fala = parar.
  const speakMessage = useCallback((id: string, text: string) => {
    if (activityRef.current?.id === id) { stop(); return; }
    stop(); // cancela o streaming em andamento (uma fala ativa por vez)
    const requestId = requestIdRef.current;
    setSpeaking(true);
    setActivity({ id, phase: "preparing" });
    void (async () => {
      const clean = await prepareSpeechText(text, "message");
      if (requestId !== requestIdRef.current || !clean) {
        if (requestId === requestIdRef.current) stop();
        return;
      }
      try {
        const blob = await api.speechAudio(clean, ttsSpeechOpts());
        if (requestId !== requestIdRef.current) return;
        const url = URL.createObjectURL(blob);
        objectUrlRef.current = url;
        const audio = new Audio(url);
        audio.playbackRate = getTtsConfig().speed;
        audioRef.current = audio;
        const finish = () => { if (requestId === requestIdRef.current) stop(); };
        audio.onended = finish;
        audio.onerror = () => {
          console.error("Erro ao reproduzir áudio do TTS local (Phonon/Ollama)");
          finish();
        };
        await audio.play();
        if (requestId !== requestIdRef.current) return;
        setActivity({ id, phase: "playing" });
      } catch (err) {
        console.error(err);
        if (requestId === requestIdRef.current) stop();
      }
    })();
  }, [stop]);

  const toggle = useCallback(() => {
    setEnabled((prev) => {
      if (prev) { stop(); } else { streamPendingRef.current = ""; }
      return !prev;
    });
  }, [stop]);

  useEffect(() => () => stop(), [stop]);

  return {
    enabled, speaking, supported, activity,
    speak, appendStream, flushStream, resetStream, armFiller, setFillerContext,
    speakMessage, stop, toggle,
  };
}
