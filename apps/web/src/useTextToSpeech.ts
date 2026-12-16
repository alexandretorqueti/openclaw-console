import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { stripConsoleMarkers } from "./vigiaFaces";
import { getTtsConfig, ttsSpeechOpts } from "./ttsConfig";
import { normalizeText } from "./voiceCommands";
import { createPresenceGate, type PresenceGateHandle } from "./presenceGate";
import { getPresenceClip, playPresenceClip, stopPresenceClip } from "./presenceClips";
import { API_BASE_URL, getStoredToken } from "./auth";

const STORAGE_KEY = "***";
export type SpeechPhase = "preparing" | "playing";
export type SpeechActivity = { id: string; phase: SpeechPhase };

// Regra de leitura (decisão 2026-11-24, revisada por Alexandre em 2026-12-09):
// - Leitura AUTOMÁTICA (alto-falante global ligado): NÃO fala durante o stream.
//   A resposta termina → resumo POR IA (/api/speech-summary, prompt de tópicos
//   curtos que cobre toda a informação relevante sem perder perguntas) → a voz
//   lê o resumo. Mesmo caminho do botão da bolha (antigamente só o botão).
// - Leitura MANUAL (botão da bolha): o mesmo resumo por modelo.
// - Fillers de espera: SÓ no começo — uma frase única ~3,5s após o envio,
//   sintetizada na VOZ CONFIGURADA na tela de Voz (nunca a voz pré-gravada
//   fixa; nunca repetindo enquanto a resposta processa/escreve).
// - speak() one-shot (vigia/Jarbas/notificações): texto completo com o filtro
//   clássico, sem resumo por IA (alertas curtos, intenção de fala integral).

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

// Fala "a parte final/inicial": fatia sentenças do texto limpo sem chamar IA
// (as partes são sempre literais — foi o pedido "de novo sem resumir").
function sliceSpeechPart(text: string, side: "inicio" | "final"): string {
  const sentences = (text.match(/[^.!?:\n]+[.!?:]?/g) ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
  if (sentences.length <= 3) return text;
  const picked: string[] = [];
  let total = 0;
  const order = side === "inicio" ? sentences : [...sentences].reverse();
  for (const s of order) {
    if (picked.length >= 3 && total >= 400) break;
    if (total + s.length > 900) break;
    picked.push(s);
    total += s.length;
  }
  return (side === "inicio" ? picked : picked.reverse()).join(" ");
}

// Fallback local do modo "trecho" sem IA: frases que citam palavras do alvo.
function sliceTrechoLocal(text: string, alvo: string): string {
  const words = alvo.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
  const sentences = (text.match(/[^.!?:\n]+[.!?:]?/g) ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
  const hits = sentences.filter((s) => words.some((w) => s.toLowerCase().includes(w)));
  return hits.join(" ").slice(0, 1200);
}

// `kind`: "auto" = fala integral com pulos (vigia/legado);
//        "message" = resumo por modelo (leitura automática e botão), fallback
//        heurístico local se o resumo falhar.
// Fallback local do pedido de leitura sem IA (container velho/offline):
// mapeia o que a fala pede para as fatias que já existem no front.
function localSpeechFallback(full: string, pedido: string): string {
  const p = normalizeText(pedido);
  if (/(?:sem resum|na integra|por extenso|inteir|complet|texto todo)/.test(p)) return cleanForFullSpeech(full);
  if (/(?:final|ultim|fechamento|\bfim\b)/.test(p)) return sliceSpeechPart(cleanForFullSpeech(full), "final");
  if (/(?:comec|inici|primeir|abertura)/.test(p)) return sliceSpeechPart(cleanForFullSpeech(full), "inicio");
  if (/(?:curt|rapid|concis|simples|essencial|sintetiz|menor)/.test(p)) return summaryForSpeech(full);
  return sliceTrechoLocal(cleanForFullSpeech(full), p) || summaryForSpeech(full);
}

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

// Buffer de stream: o /api/speech-summary aceita até 20k chars; acumular com
// folga limitada (respostas absurdamente grandes são cortadas na hora do resumo).
const STREAM_MAX_ACCUM = 60_000;
const SPEECH_SUMMARY_MAX = 20_000;

// Filler de espera (único, no começo): tempo de silêncio após enviar antes de tocar.
const FILLER_FIRST_MS = 3_500;
const FILLER_TICK_MS = 500;

export interface TextToSpeechDeps {
  /** Chamada de presença tocada → App garante o mic (voice.ensureListening). */
  onPresenceCall?: () => void;
}

export function useTextToSpeech(deps: TextToSpeechDeps = {}) {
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
  // Streaming: texto completo da resposta em curso (acumulado em appendStream,
  // falado como resumo por IA no flushStream). Cercas de código ficam de fora.
  const streamPendingRef = useRef("");
  // "manda sem ler" (Alexandre, 2026-12-16): o run atual tem a resposta
  // silenciada — appendStream não acumula fala e flushStream não fala (só
  // escrita na tela). Vive do envio até o próximo resetStream/send.
  const mutedRef = useRef(false);
  const [responseMuted, setResponseMutedState] = useState(false);
  const detachedAudioRef = useRef<HTMLAudioElement | null>(null); // fala de cortesia fora do stream
  const streamInFenceRef = useRef(false);
  // Fillers: um único áudio dinâmico (voz configurada) armado no envio; o tick
  // toca quando o silêncio passa do limiar e desarma (nunca repete).
  const fillerArmedRef = useRef(false);
  const fillerTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const fillerAudioRef = useRef<HTMLAudioElement | null>(null);
  const fillerIdleSinceRef = useRef(0);
  const fillerDynamicRef = useRef<string | null>(null);
  // Última fala de resposta (leitura automática ou botão): base dos comandos de
  // voz "repita / sem resumir / a parte final / mais detalhado" (2026-12-09).
  const lastFullRef = useRef("");
  const lastBlobRef = useRef<Blob | null>(null);
  const lastSummaryRef = useRef("");
  // Final duplicado do Gateway → flushes próximos; o debounce mescla em uma fala só.
  const flushTimerRef = useRef<number | null>(null);
  // Trava de voz global (entre abas do mesmo navegador): só uma aba fala por vez.
  const releaseVoiceLockRef = useRef<(() => void) | null>(null);
  // Presença física antes da leitura automática (2026-12-14): o flushStream
  // confere pela câmera se o Alexandre está visível antes de falar sozinho;
  // ausente, o gate entra em espera chamando a cada 5 min (see presenceGate.ts).
  // O deps.speak usa speakDetached (imune ao reset do stream) — a fala segura
  // acontece no onPresent, depois que o gate libera.
  const presenceGateRef = useRef<PresenceGateHandle | null>(null);
  const speakDetachedRef = useRef<(text: string) => Promise<void>>(async () => {});
  const ttsDepsRef = useRef(deps);
  ttsDepsRef.current = deps;
  if (!presenceGateRef.current) {
    presenceGateRef.current = createPresenceGate({
      // Voz fixa (2026-12-15): se há gravação da frase, toca o clip; senão, TTS.
      speak: async (text) => {
        try {
          const clip = await getPresenceClip(text);
          if (clip) return playPresenceClip(clip.blob);
        } catch { /* IDB indisponível → cai no motor */ }
        return speakDetachedRef.current(text);
      },
      // Depois de cada chamada falada, abre o microfone p/ a resposta (15:54).
      onCalled: () => ttsDepsRef.current.onPresenceCall?.(),
      onPresent: () => {
        const pending = pendingAutoReadRef.current;
        if (!pending) return;
        pendingAutoReadRef.current = null;
        // A espera terminou: lê o resumo que ficou pendente (mesmo pipeline do
        // flushStream — prepareSpeechText já foi feito, só falta o áudio).
        void (async () => {
          const requestId = requestIdRef.current;
          setSpeaking(true);
          try {
            const blob = await api.speechAudio(pending.summary, ttsSpeechOpts());
            lastBlobRef.current = blob;
            await playBlob(requestId, blob);
          } catch (err) {
            console.error(err);
            if (requestId === requestIdRef.current) stopAudio();
          }
        })();
      },
    });
  }
  const presenceGate = presenceGateRef.current;
  const pendingAutoReadRef = useRef<{ summary: string } | null>(null);
  // Texto do último flush efetivo: final duplicado com MESMO texto não relê.
  const lastFlushTextRef = useRef("");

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

  // Para só o AUDIO (falas em andamento, trava cross-tab, timers de flush) —
  // diferente do stop() completo, que também zera o buffer do stream. O
  // monitor de progresso (2026-12-09) fala por cima da resposta sem poder
  // apagar o texto parcial acumulado, então quase toda fala interna usa esta.
  const stopAudio = useCallback(() => {
    requestIdRef.current += 1; // invalida falas e resumos em andamento
    if (flushTimerRef.current !== null) { window.clearTimeout(flushTimerRef.current); flushTimerRef.current = null; }
    if (releaseVoiceLockRef.current) { releaseVoiceLockRef.current(); releaseVoiceLockRef.current = null; }
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    setSpeaking(false);
    setActivity(null);
  }, []);

  const stop = useCallback(() => {
    stopAudio();
    presenceGateRef.current?.cancel(); // desligar a voz derruba a espera de presença
    stopPresenceClip();
    pendingAutoReadRef.current = null;
    streamPendingRef.current = "";
    streamInFenceRef.current = false;
    fillerArmedRef.current = false;
    if (fillerTimerRef.current) { clearInterval(fillerTimerRef.current); fillerTimerRef.current = null; }
    if (fillerAudioRef.current) { fillerAudioRef.current.pause(); fillerAudioRef.current = null; }
    if (fillerDynamicRef.current) { URL.revokeObjectURL(fillerDynamicRef.current); fillerDynamicRef.current = null; }
  }, [stopAudio]);

  const disarmFiller = useCallback(() => {
    fillerArmedRef.current = false;
    if (fillerTimerRef.current) { clearInterval(fillerTimerRef.current); fillerTimerRef.current = null; }
    if (fillerDynamicRef.current) { URL.revokeObjectURL(fillerDynamicRef.current); fillerDynamicRef.current = null; }
    if (fillerAudioRef.current) { fillerAudioRef.current.pause(); fillerAudioRef.current = null; }
  }, []);

  // Reproduz um blob de áudio e resolve quando terminar (padrão único para as
  // falas com requestId de cancelamento).
  const playBlob = useCallback(async (requestId: number, blob: Blob): Promise<void> => {
    if (requestId !== requestIdRef.current) return;
    // Invariante "uma voz ativa" (bug 2026-12-09: duas falas ao mesmo tempo):
    // nenhuma fala nova começa com áudio anterior/filler tocando por cima.
    if (audioRef.current) audioRef.current.pause();
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    if (fillerAudioRef.current) { fillerAudioRef.current.pause(); fillerAudioRef.current = null; }
    // Trava de voz entre abas (Web Locks): com duas abas do console abertas, cada
    // uma recebia o "final" pelo seu próprio SSE e falava — duas vozes simultâneas
    // (queixa 2026-12-09: "lendo 2x, 3x"). A aba que estiver falando segura a trava;
    // as outras simplesmente não falam. Sem suporte no navegador: segue normal.
    if (typeof navigator !== "undefined" && navigator.locks) {
      const gate = new Promise<boolean>((resolve) => {
        void navigator.locks.request("openclaw-console-voice", { ifAvailable: true }, (lock) => {
          if (!lock) { resolve(false); return undefined; }
          resolve(true);
          return new Promise<void>((res) => { releaseVoiceLockRef.current = () => { releaseVoiceLockRef.current = null; res(); }; });
        });
      });
      if (!(await gate)) {
        // Outra aba já está falando isto: não duplica, e não deixa o estado preso.
        if (requestId === requestIdRef.current) stopAudio();
        return;
      }
      if (requestId !== requestIdRef.current) { releaseVoiceLockRef.current?.(); return; }
    }
    const url = URL.createObjectURL(blob);
    objectUrlRef.current = url;
    const audio = new Audio(url);
    audio.playbackRate = getTtsConfig().speed;
    audioRef.current = audio;
    const finish = () => { if (requestId === requestIdRef.current) stopAudio(); };
    audio.onended = finish;
    audio.onerror = () => {
      console.error("Erro ao reproduzir áudio do TTS local (Phonon/Chatterbox)");
      finish();
    };
    // Teto de liberação da trava (aba em sleep pode não disparar onended):
    // nunca segura a voz do navegador por mais de 3 min.
    window.setTimeout(() => { if (audioRef.current === audio) releaseVoiceLockRef.current?.(); }, 180_000);
    await audio.play();
  }, [stopAudio]);

  // Arma o ÚNICO filler da mensagem (chamado no envio). Gera a frase contextual
  // no BFF (/api/filler) sintetizada na voz configurada (ttsSpeechOpts viaja no
  // corpo); o tick toca uma vez, ~3,5s depois, se a resposta ainda não chegou.
  // Sem pré-gravados: a voz fixa do Kauã dividia espaço com a voz do sistema e
  // o Alexandre pediu para falar só no começo — uma voz só, a configurada.
  const armFiller = useCallback((context?: string) => {
    if (!enabledRef.current) return;
    disarmFiller();
    fillerArmedRef.current = true;
    fillerIdleSinceRef.current = Date.now();
    const trimmed = (context ?? "").trim().slice(0, 800);
    const token = getStoredToken();
    void (async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/filler`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ context: trimmed, ...ttsSpeechOpts() }),
        });
        if (!response.ok) return;
        const url = URL.createObjectURL(await response.blob());
        // chegou tarde (resposta já começou / desarmado): descarta sem tocar.
        if (!fillerArmedRef.current) { URL.revokeObjectURL(url); return; }
        fillerDynamicRef.current = url;
      } catch { /* sem IA/TTS: fica silencioso — melhor que voz errada */ }
    })();
    fillerTimerRef.current = setInterval(() => {
      if (!fillerArmedRef.current) { disarmFiller(); return; }
      const url = fillerDynamicRef.current;
      if (!url) return; // ainda gerando: espera chegar (só toca se chegar a tempo)
      if (Date.now() - fillerIdleSinceRef.current < FILLER_FIRST_MS) return;
      const main = audioRef.current;
      if (main && !main.paused) return; // nunca por cima da voz principal
      fillerDynamicRef.current = null;
      fillerArmedRef.current = false; // papel cumprido: é um filler por mensagem
      if (fillerTimerRef.current) { clearInterval(fillerTimerRef.current); fillerTimerRef.current = null; }
      const audio = new Audio(url);
      audio.playbackRate = getTtsConfig().speed;
      fillerAudioRef.current = audio;
      audio.onended = () => { if (fillerAudioRef.current === audio) fillerAudioRef.current = null; };
      audio.play().catch(() => { /* autoplay bloqueado pelo navegador: ignora */ });
    }, FILLER_TICK_MS);
  }, [disarmFiller]);

  // Stream do chat: APENAS acumula o texto (pulando blocos de código). A fala
  // acontece no flushStream, como resumo por IA — decisão do Alexandre 2026-12-09.
  // A chegada do primeiro delta desarma o filler (a espera acabou).
  const appendStream = useCallback((text: string) => {
    if (!enabledRef.current) return;
    if (mutedRef.current) return; // "manda sem ler": a tela recebe o texto; a voz não
    if (fillerArmedRef.current) disarmFiller();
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
    if (streamPendingRef.current.length > STREAM_MAX_ACCUM) {
      streamPendingRef.current = streamPendingRef.current.slice(0, STREAM_MAX_ACCUM);
    }
  }, [disarmFiller]);

  // Fim da resposta (evento final): pede o resumo por IA e fala. Com o stream
  // ainda escrevendo a tela fica muda — é o trade-off aceito pelo Alexandre em
  // troca de ouvir só o que importa, na ordem certa, sem ler código.
  // O Gateway pode emitir mais de um "final" por run (broadcast pós-persistência
  // / mensagem assistant seguinte — queixa de 2026-12-09: "lê duas vezes"); o
  // debounce de 700ms mescla flushes próximos em UMA fala só com todo o texto
  // acumulado, e o stop() garante que nunca coexistam duas vozes.
  const flushStream = useCallback(() => {
    if (!enabledRef.current) return;
    if (mutedRef.current) return; // resposta silenciada: nem agenda o resumo
    disarmFiller();
    if (flushTimerRef.current !== null) window.clearTimeout(flushTimerRef.current);
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null;
      const text = streamPendingRef.current.trim();
      streamPendingRef.current = "";
      // Nada a falar (final da sessão vigia, resposta silenciosa): não toca no
      // áudio nem no estado — a fala em andamento (loop do vigia) continua.
      if (!text) return;
      // Final duplicado do Gateway com o MESMO texto (broadcast pós-persistência):
      // reler a mesma resposta do zero é o bug "lê 2x, 3x" — ignora.
      if (text === lastFlushTextRef.current) return;
      lastFlushTextRef.current = text;
      stopAudio(); // derruba cadeia anterior atrasada e qualquer áudio tocando
      const requestId = requestIdRef.current;
      lastFullRef.current = text; // comando de voz "repita" depois usa isso
      setSpeaking(true);
      void (async () => {
        try {
          const summary = await prepareSpeechText(text.slice(0, SPEECH_SUMMARY_MAX), "message");
          if (requestId !== requestIdRef.current || !summary) {
            if (requestId === requestIdRef.current) stopAudio();
            return;
          }
          lastSummaryRef.current = summary; // "repita"/pedido comparam com o que foi lido
          // Presença física (2026-12-14): antes de falar SOZINHO, confere pela
          // câmera se o Alexandre está visível. Ausente → espera chamando a cada
          // 5 min (a fala segura acontece no onPresent do gate); câmera/serviço
          // fora → fala direto (fail-open). O botão da bolha NÃO passa por aqui
          // (speakMessage) — quem clicou, com certeza está lá.
          const present = await presenceGate.checkPending();
          if (requestId !== requestIdRef.current) return; // cancelado durante a checagem
          if (!present) { pendingAutoReadRef.current = { summary }; return; }
          const blob = await api.speechAudio(summary, ttsSpeechOpts());
          lastBlobRef.current = blob;
          await playBlob(requestId, blob);
        } catch (err) {
          console.error(err);
          if (requestId === requestIdRef.current) stopAudio();
        }
      })();
    }, 700);
  }, [disarmFiller, playBlob, stopAudio]);

  // Nova mensagem do usuário / troca de sessão: cancela a voz da resposta
  // anterior (nada de resumo atrasado por cima da nova conversa) e o flush
  // agendado; o próximo stream começa do zero.
  const resetStream = useCallback(() => {
    mutedRef.current = false;
    setResponseMutedState(false);
    if (flushTimerRef.current !== null) { window.clearTimeout(flushTimerRef.current); flushTimerRef.current = null; }
    presenceGateRef.current?.cancel(); // nova mensagem cancela a espera de presença
    stopPresenceClip();
    pendingAutoReadRef.current = null;
    stop();
  }, [stop]);

  // Fala one-shot de texto completo (vigia/Jarbas/notificações): filtro clássico,
  // sem resumo por IA — alertas devem ser falados por inteiro.
  const speak = useCallback(async (text: string, opts?: { force?: boolean }) => {
    // force: usado pelo vigia global — a voz do vigia é sempre ativa, mesmo com
    // o TTS do console desligado (opts.force ignora o enabledRef).
    if (!enabledRef.current && !opts?.force) return;
    stopAudio();
    const requestId = requestIdRef.current;
    setSpeaking(true);
    const clean = cleanForFullSpeech(text);
    if (requestId !== requestIdRef.current || !clean) {
      if (requestId === requestIdRef.current) stopAudio();
      return;
    }
    try {
      const blob = await api.speechAudio(clean, ttsSpeechOpts());
      await playBlob(requestId, blob);
    } catch (err) {
      console.error(err);
      if (requestId === requestIdRef.current) stopAudio();
    }
  }, [stopAudio, playBlob]);

  // Fala transitória "fora do sistema" (confirmação de envio por voz,
  // 2026-12-09): toca em um elemento próprio, imune ao stop()/reset do stream —
  // o clique em enviar zera o hook, mas "enviando a mensagem" precisa acabar.
  const speakDetached = useCallback(async (text: string): Promise<void> => {
    if (!enabledRef.current) return;
    try {
      if (detachedAudioRef.current) {
        detachedAudioRef.current.pause();
        detachedAudioRef.current = null;
      }
      const blob = await api.speechAudio(cleanForFullSpeech(text), ttsSpeechOpts());
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.playbackRate = getTtsConfig().speed;
      detachedAudioRef.current = audio;
      audio.onended = () => { URL.revokeObjectURL(url); if (detachedAudioRef.current === audio) detachedAudioRef.current = null; };
      audio.onerror = () => { URL.revokeObjectURL(url); if (detachedAudioRef.current === audio) detachedAudioRef.current = null; };
      await audio.play().catch(() => { URL.revokeObjectURL(url); });
    } catch { /* fala de cortesia: nunca bloqueia o envio */ }
  }, []);
  speakDetachedRef.current = speakDetached;

  // Fala manual pelo botão da mensagem: resumo por modelo (residente), fallback
  // heurístico local. Clique na mesma fala = parar.
  const speakMessage = useCallback((id: string, text: string) => {
    if (activityRef.current?.id === id) { stopAudio(); return; }
    stopAudio(); // cancela qualquer outra fala (uma ativa por vez), mas preserva o stream
    const requestId = requestIdRef.current;
    lastFullRef.current = text; // botão também alimenta o "repita" por voz
    setSpeaking(true);
    setActivity({ id, phase: "preparing" });
    void (async () => {
      const clean = await prepareSpeechText(text, "message");
      if (requestId !== requestIdRef.current || !clean) {
        if (requestId === requestIdRef.current) stopAudio();
        return;
      }
      lastSummaryRef.current = clean;
      try {
        const blob = await api.speechAudio(clean, ttsSpeechOpts());
        if (requestId !== requestIdRef.current) return;
        lastBlobRef.current = blob;
        await playBlob(requestId, blob);
        if (requestId !== requestIdRef.current) return;
        setActivity({ id, phase: "playing" });
      } catch (err) {
        console.error(err);
        if (requestId === requestIdRef.current) stopAudio();
      }
    })();
  }, [stopAudio, playBlob]);

  // Comando de voz sobre a leitura (Alexandre, 2026-12-09): o gatilho é
  // "repita/repete/de novo"; sem pedido = replay instantâneo do áudio em cache;
  // com pedido = a IA resumidora recebe texto original + o que foi lido antes +
  // a instrução livre, e pode atender qualquer coisa (parte final, mais detalhe,
  // só as perguntas...). Container velho/offline cai no fallback local.
  const runSpeechCommand = useCallback(async (cmd: { pedido?: string; fallbackText?: string }) => {
    // fallbackText (2026-12-11): depois de um reload/refresh a memória de fala
    // (lastFullRef) morre com a aba, mas a última mensagem do chat continua na
    // tela — sem isso o "repita resumindo" respondia "não tenho resposta recente"
    // mesmo com a resposta do agente visível no histórico.
    const full = lastFullRef.current || cmd.fallbackText?.trim() || "";
    if (!cmd.pedido) {
      const blob = lastBlobRef.current;
      if (blob) {
        stopAudio();
        const requestId = requestIdRef.current;
        setSpeaking(true);
        try { await playBlob(requestId, blob); } catch (err) {
          console.error(err);
          if (requestId === requestIdRef.current) stopAudio();
        }
        return;
      }
      if (lastSummaryRef.current) { void speak(lastSummaryRef.current); return; }
      if (full) { void speak(cleanForFullSpeech(full)); return; }
      void speak("Não tenho uma resposta recente para repetir.");
      return;
    }
    if (!full) {
      void speak("Não tenho uma resposta recente para aplicar esse pedido.");
      return;
    }
    stopAudio();
    const requestId = requestIdRef.current;
    setSpeaking(true);
    try {
      let toSpeak = "";
      try {
        toSpeak = await api.speechSummary(full.slice(0, SPEECH_SUMMARY_MAX), {
          pedido: cmd.pedido.slice(0, 300),
          ...(lastSummaryRef.current ? { resumoAnterior: lastSummaryRef.current.slice(0, SPEECH_SUMMARY_MAX) } : {}),
        });
      } catch { toSpeak = ""; }
      if (!toSpeak) toSpeak = localSpeechFallback(full, cmd.pedido);
      if (requestId !== requestIdRef.current) return;
      if (!toSpeak) { stopAudio(); return; }
      const blob = await api.speechAudio(toSpeak, ttsSpeechOpts());
      if (requestId !== requestIdRef.current) return;
      lastSummaryRef.current = toSpeak;
      lastBlobRef.current = blob;
      await playBlob(requestId, blob);
    } catch (err) {
      console.error(err);
      if (requestId === requestIdRef.current) stopAudio();
    }
  }, [stopAudio, playBlob, speak]);

  const toggle = useCallback(() => {
    setEnabled((prev) => {
      if (prev) { stop(); } else { streamPendingRef.current = ""; }
      return !prev;
    });
  }, [stop]);

  // Arma/desarma o "sem ler" do run. Chamado pelo send() a cada envio (keyboard
  // sempre re-arma para false; "manda sem ler" passa true) — depois do resetStream
  // do próprio send, senão o reset derrubaria o flag logo em seguida.
  const setResponseMuted = useCallback((muted: boolean) => {
    mutedRef.current = muted;
    setResponseMutedState(muted);
    if (muted) {
      streamPendingRef.current = "";
      if (flushTimerRef.current !== null) { window.clearTimeout(flushTimerRef.current); flushTimerRef.current = null; }
    }
  }, []);

  useEffect(() => () => stop(), [stop]);

  return {
    enabled, speaking, supported, activity, responseMuted,
    speak, appendStream, flushStream, resetStream, armFiller, runSpeechCommand,
    speakMessage, stop, toggle, speakDetached, setResponseMuted,
    getStreamText: () => streamPendingRef.current,
    /** true enquanto o gate de presença espera o Alexandre aparecer (leitura automática segura). */
    presenceOpen: () => Boolean(presenceGateRef.current?.isOpen()),
    /** Resposta de presença por VOZ ("estou aqui"/"cheguei"/config): libera a leitura pendente. */
    presenceAnswer: (text: string): boolean => Boolean(presenceGateRef.current?.handleUtterance(text)),
    /** Interação no site durante a espera: cancela e dispara a leitura pendente. */
    presenceInteract: () => { presenceGateRef.current?.notifyInteraction(); },
  };
}
