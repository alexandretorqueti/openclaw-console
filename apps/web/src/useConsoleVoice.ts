// ---- Microfone GLOBAL do console (refatoração 2026-12-11) ----
// Quem ouve é o console, não o chat: o ditado (Whisper + gate "fala comigo,
// Jarbas" + comandos de voz) vivia dentro do ChatPane, que é REMONTADO a cada
// troca de sessão (key={session.key}) — por isso o mic "morria" depois da
// leitura e o estado de voz se perdia entre chats. Este hook move o motor de
// voz para ConsoleApp; cada área de composer (ChatPane, GroupChatPane) se
// registra como ALVO do ditado via registerComposer(). Inclui a janela direta
// de 8s após a fala do agente ("pode falar sem gatilho") e o fluxo
// "novo chat" com confirmação por voz.
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import {
  applyDictationTextTransforms,
  createWakeGate,
  createWhisperDictation,
  dictationSupported,
  playMicWarmupTone,
  playVoiceBeep,
  stripWakeKeyword,
  type DictationOutcome,
  type WakeGate,
  type WhisperDictation,
} from "./dictation";
import { hasRealWords, parseConfirmReply, parseVoiceCommand, type VoiceCommand } from "./voiceCommands";

const WAKE_WINDOW_MS = 45_000;   // janela de ditado após o gatilho
const DIRECT_WINDOW_MS = 8_000;  // janela livre após a voz do agente terminar
const DICTATION_PAUSE_GAP_MS = 900; // pausa que fecha segmento ("quase ao vivo")
const SPEECH_FOLLOW_MS = 4_500;  // janela pós-bip do "repita"

export interface VoiceComposerTarget {
  /** rascunho atual da caixa */
  getDraft(): string;
  /** substitui o conteúdo da caixa */
  setDraft(text: string): void;
  /** envia (o alvo valida busy/anexos por conta própria); ler:false = "manda sem ler" */
  submit(opts?: { viaVoiceConfirm?: boolean; ler?: boolean }): void;
  /** ocupado (respondendo/enviando): o hook não dispara submit por voz */
  isBusy?: () => boolean;
  /** chat de grupo não tem re-leitura com "Está OK?" — "enviar" manda direto */
  supportsVoiceConfirm: boolean;
}

export interface ConsoleVoiceDeps {
  micEnabled: boolean;
  ttsEnabled: boolean;
  ttsSpeaking: boolean;
  processing: boolean;
  /** tts.speak — fala que pode ser cancelada pela próxima (pergunta "Está OK?") */
  speakText: (text: string) => void;
  /** tts.speakDetached — aviso curto imune a reset do stream */
  speakDetached: (text: string) => void;
  /** tts.runSpeechCommand — "repita" e pedidos livres à IA da leitura */
  runSpeechCommand: (cmd: { pedido?: string; fallbackText?: string }) => void;
  /** "manda sem ler" (2026-12-16): marca a resposta do próximo run para não ser falada. */
  muteResponseRead: (muted: boolean) => void;
  /** Última mensagem assistant visível do chat ativo (fallback do "repita" pós-reload) */
  getLastAssistantText: () => string;
  navigateChat: (dir: "next" | "previous") => void;
  openAgentByName: (name: string) => void;
  canNewChat: () => boolean;
  newChatAgentName: () => string;
  createNewChat: () => void;
}

export interface ConsoleVoiceHandle {
  registerComposer: (target: VoiceComposerTarget) => void;
  unregisterComposer: (target: VoiceComposerTarget) => void;
  listening: boolean;
  wakeRemainingMs: number | null;
  wakeMode: "wake" | "direct" | null;
  speakingPulse: boolean;
  transcribing: boolean;
  sttError: string | null;
  supported: boolean;
  toggleListening: () => void;
  /** fechar a janela de ditado (Enter/botão enviar também fecha) */
  closeGate: () => void;
  /** digitação manual cancela perguntas pendentes ("Está OK?" / novo chat) */
  cancelConfirm: () => void;
  /**
   * Chamada de presença foi tocada (2026-12-15, 15:54): garante escuta da
   * resposta — liga o microfone se parado e abre a janela direta (responder
   * "estou aqui" não precisa de gatilho de wake).
   */
  ensureListening: () => void;
  /** injeta o estado do gate de presença: `waiting` (esperando), `answer` (regex cadastrada) e `release` (prova de presença por wake/comando) */
  setPresenceWaiting: (waiting: () => boolean, answer: (text: string) => boolean, release: () => void) => void;
}

/** true se a fala inteira é o pedido de ajuda "o que eu posso dizer?". */
const voiceHelpMatch = (utterance: string): boolean => {
  try { return parseVoiceCommand(applyDictationTextTransforms(utterance).trim())?.type === "voiceHelp"; } catch { return false; }
};

export function useConsoleVoice(deps: ConsoleVoiceDeps): ConsoleVoiceHandle {
  const { micEnabled, ttsSpeaking, processing } = deps;
  // Closures de callbacks sempre na versão mais recente (padrão dos refs do App).
  const depsRef = useRef(deps);
  depsRef.current = deps;
  // Estado do run na hora do edge de fala (2026-12-15, 15:11): fala transitória
  // durante run ativo — ack "vou enviar", monitor "sigo monitorando" — NÃO pode
  // abrir a janela direta; só a leitura da resposta final abre.
  const processingRef = useRef(false);
  processingRef.current = processing;

  const [listening, setListening] = useState(false);
  const [wakeRemainingMs, setWakeRemainingMs] = useState<number | null>(null);
  const [wakeMode, setWakeMode] = useState<"wake" | "direct" | null>(null);
  const [speakingPulse, setSpeakingPulse] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [sttError, setSttError] = useState<string | null>(null);
  // Espera de presença (2026-12-14): o gate de leitura automática está chamando
  // o Alexandre porque ele não aparece na câmera. Enquanto aberto, a fala
  // transcrita vira RESPOSTA DE PRESENÇA ANTES do fluxo de ditado — o gate libera
  // a leitura pendente (answer) e o beep confirma; o resto segue como ditado.
  // Setado pelo App via tts.presenceOpen()/tts.presenceAnswer().
  const presenceRef = useRef<{ waiting: () => boolean; answer: (text: string) => boolean; release: () => void } | null>(null);

  const composerRef = useRef<VoiceComposerTarget | null>(null);
  const dictationRef = useRef<WhisperDictation | null>(null);
  // Mutex de start (2026-12-11): `active` só vira true depois do await
  // getUserMedia; sem isto, dois efeitos no mesmo tick (fim do TTS, processing,
  // micEnabled) passavam o guard de isActive() e criavam DOIS motores — o mesmo
  // áudio era transcrito duas vezes (texto duplicado na caixa e leitura em dobro).
  const startingRef = useRef(false);
  // Anti-duplicata de finals: mesma fala transcrita duas vezes em ≤3s é eco do
  // race antigo / sobreposição de segmentos do Whisper — descarta a segunda.
  const lastFinalRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const wakeGateRef = useRef<WakeGate | null>(null);
  const wakeIntervalRef = useRef<number | undefined>(undefined);
  const pulseTimerRef = useRef<number | undefined>(undefined);
  const micToneStopRef = useRef<((opts?: { silent?: boolean }) => void) | null>(null);
  const intentionalStopRef = useRef(false);
  const wasProcessingRef = useRef(false);
  // Janela direta (8s) pedida quando a fala termina, mas o mic ainda está
  // aquecendo: abre assim que o motor liga (senão 1s de calibração come a janela).
  const openDirectAfterReadyRef = useRef(false);
  // Run disparado por "manda sem ler": sem leitura, quem reabre o mic é o FIM DO
  // RUN (janela de 8s como com voz desligada), não o edge de fala.
  const silentRunRef = useRef(false);

  // Janela pós-bip do "repita": a próxima fala vira pedido livre à IA da leitura.
  const speechFollowUntilRef = useRef(0);
  const speechFollowTimerRef = useRef<number | undefined>(undefined);
  const clearSpeechFollow = () => {
    speechFollowUntilRef.current = 0;
    if (speechFollowTimerRef.current !== undefined) { window.clearTimeout(speechFollowTimerRef.current); speechFollowTimerRef.current = undefined; }
  };

  // "enviar" em dois tempos: relê + "Está OK?"; resposta vale mesmo depois da leitura.
  const sendConfirmUntilRef = useRef(0);
  const sendConfirmTimerRef = useRef<number | undefined>(undefined);
  const clearSendConfirm = () => {
    sendConfirmUntilRef.current = 0;
    if (sendConfirmTimerRef.current !== undefined) { window.clearTimeout(sendConfirmTimerRef.current); sendConfirmTimerRef.current = undefined; }
  };
  const armSendConfirm = (ms: number) => {
    sendConfirmUntilRef.current = Date.now() + ms;
    if (sendConfirmTimerRef.current !== undefined) window.clearTimeout(sendConfirmTimerRef.current);
    sendConfirmTimerRef.current = window.setTimeout(() => { sendConfirmUntilRef.current = 0; sendConfirmTimerRef.current = undefined; }, ms);
  };

  // "novo chat" com confirmação falada (mesma mecânica, janela própria).
  const newChatUntilRef = useRef(0);
  const newChatTimerRef = useRef<number | undefined>(undefined);
  const clearNewChatConfirm = () => {
    newChatUntilRef.current = 0;
    if (newChatTimerRef.current !== undefined) { window.clearTimeout(newChatTimerRef.current); newChatTimerRef.current = undefined; }
  };
  const armNewChatConfirm = (ms: number) => {
    newChatUntilRef.current = Date.now() + ms;
    if (newChatTimerRef.current !== undefined) window.clearTimeout(newChatTimerRef.current);
    newChatTimerRef.current = window.setTimeout(() => { newChatUntilRef.current = 0; newChatTimerRef.current = undefined; }, ms);
  };

  const registerComposer = useCallback((target: VoiceComposerTarget) => { composerRef.current = target; }, []);
  const unregisterComposer = useCallback((target: VoiceComposerTarget) => { if (composerRef.current === target) composerRef.current = null; }, []);

  if (!wakeGateRef.current) wakeGateRef.current = createWakeGate({ windowMs: WAKE_WINDOW_MS });

  const stopMicTone = (opts?: { silent?: boolean }) => {
    const stop = micToneStopRef.current;
    micToneStopRef.current = null;
    stop?.(opts);
  };
  const stopWakeCountdown = () => {
    if (wakeIntervalRef.current !== undefined) { window.clearInterval(wakeIntervalRef.current); wakeIntervalRef.current = undefined; }
    setWakeRemainingMs(null);
    setWakeMode(null);
  };
  const startWakeCountdown = () => {
    stopWakeCountdown();
    wakeIntervalRef.current = window.setInterval(() => {
      const gate = wakeGateRef.current;
      const remaining = gate?.remainingMs() ?? 0;
      if (remaining > 0) {
        setWakeRemainingMs(remaining);
        setWakeMode(gate?.mode() ?? null);
      } else {
        setWakeRemainingMs(null);
        setWakeMode(null);
      }
    }, 250);
  };
  const closeGate = useCallback(() => { wakeGateRef.current?.close(); }, []);
  const cancelConfirm = useCallback(() => { clearSendConfirm(); clearNewChatConfirm(); }, []);

  // Janela direta pós-fala: "pode falar sem gatilho por 8s".
  const maybeOpenDirect = () => {
    const gate = wakeGateRef.current;
    if (!gate || gate.open) return; // janela viva (wake ou direct) não é estendida no meio
    gate.openFor(DIRECT_WINDOW_MS);
    playVoiceBeep("wake");
  };

  const transcribeSegment = async (blob: Blob): Promise<string> => {
    setTranscribing(true);
    setSttError(null);
    try {
      return await api.stt(blob);
    } catch (error) {
      setSttError(error instanceof Error ? error.message : "Falha ao transcrever o ditado.");
      return "";
    } finally {
      setTranscribing(false);
    }
  };

  const askSendConfirm = (text: string) => {
    const toRead = text.length > 500 ? `${text.slice(0, 500)} …o resto não vou ler` : text;
    // Teto estimado da leitura; o efeito ttsSpeaking re-arma 14s DEPOIS que o
    // áudio termina (era o bug "falo OK e não envia", 2026-12-10 00:16).
    armSendConfirm(Math.min(150 * toRead.length, 90_000) + 20_000);
    depsRef.current.speakText(`${toRead} Está OK?`);
  };

  const askNewChatConfirm = () => {
    const name = depsRef.current.newChatAgentName() || "o agente atual";
    const question = `Vou criar um chat novo com ${name}. Posso confirmar?`;
    armNewChatConfirm(Math.min(150 * question.length, 90_000) + 20_000);
    depsRef.current.speakText(question);
  };

  // "O que eu posso dizer?" — menu FALADO do momento exato (Alexandre, 2026-12-11).
  // Prioridade = estado da janela de voz; a leitura da resposta já re-arma a
  // janela direta de 8s pelo efeito ttsSpeaking, então ele pode agir na hora.
  const buildVoiceHelp = (): string => {
    const d = depsRef.current;
    const now = Date.now();
    const target = composerRef.current;
    if (sendConfirmUntilRef.current && now < sendConfirmUntilRef.current) {
      return 'Agora você pode responder: "está ok" para enviar, "leia de novo" para ouvir outra vez, "não" para cancelar; ou falar a correção que eu ajusto.';
    }
    if (newChatUntilRef.current && now < newChatUntilRef.current) {
      return 'Responda "sim" ou "está ok" para criar o chat novo, "leia de novo" para repetir a pergunta, ou "não" para deixar como está.';
    }
    if (speechFollowUntilRef.current && now < speechFollowUntilRef.current) {
      return 'Pode falar o pedido sobre a última leitura, por exemplo: "só as perguntas", "mais curto". Em silêncio, eu repito do jeito que li.';
    }
    if (!dictationRef.current?.isActive()) {
      return d.micEnabled
        ? "O microfone está reacendendo; tente de novo daqui a pouco."
        : "O microfone está desligado. Acione o botão de voz na barra lateral para ligar.";
    }
    const direct = wakeGateRef.current?.mode() === "direct";
    const group = target ? !target.supportsVoiceConfirm : false;
    const cmds = [group ? '"enviar" manda o que está na caixa' : '"enviar" manda depois que eu ler e pedir o ok'];
    if (!group && d.ttsEnabled) cmds.push('"manda sem ler" manda na hora e responde só por escrito');
    if (target) cmds.push('"novo chat" cria uma conversa', '"repita" rever a última leitura', '"limpa tudo" apaga a caixa');
    cmds.push('ou "abre" mais o nome do agente para trocar');
    return direct
      ? `Estou te ouvindo agora. Pode ditar a mensagem; ou dizer ${cmds.join("; ")}.`
      : `Diga "fala comigo, Jarbas" para abrir a escuta e ditar. Os comandos: ${cmds.join("; ")}.`;
  };

  const processDictatedText = (raw: string): DictationOutcome => {
    const transcript = applyDictationTextTransforms(raw).trim();
    if (!transcript) return "empty";
    const d = depsRef.current;
    const target = composerRef.current;
    const voiceCommand = parseVoiceCommand(transcript);
    if (voiceCommand) {
      if (voiceCommand.type === "send") {
        wakeGateRef.current?.close(); // próximo ditado pede novo gatilho
        if (!target) { playVoiceBeep("error"); setSttError('Nenhum chat aberto para enviar. Diga "abre" e o nome do agente.'); return "command"; }
        const currentText = (target.getDraft() || "").trim();
        if (currentText && target.isBusy?.()) {
          // Resposta em andamento: não empurra envio para o buraco — avisa (a voz
          // entra junto com o toast: em 6s a mensagem sumia e parecia mic mudo).
          playVoiceBeep("error"); setSttError("Aguarde a resposta terminar antes de enviar.");
          d.speakDetached("Aguarde a resposta terminar.");
        } else if (currentText && voiceCommand.ler !== false && d.ttsEnabled && target.supportsVoiceConfirm) {
          // Confirmar por voz antes de mandar (2026-12-09): sem TTS ligado, envio direto.
          playVoiceBeep("cmd");
          clearSpeechFollow();
          askSendConfirm(currentText);
        } else if (currentText) {
          // O flag do run silencioso é SEMPRE reatribuído aqui: um "manda" normal
          // depois de uma tentativa bloqueada não pode herdá-lo (e vice-versa).
          silentRunRef.current = voiceCommand.ler === false;
          if (voiceCommand.ler === false) {
            // "manda sem ler" (2026-12-16): manda direto (sem re-leitura do rascunho
            // e sem ack) e a resposta do agente aparece SÓ ESCRITA; o mic reabre a
            // janela de 8s no fim do run (silentRunRef), como com voz desligada.
            playVoiceBeep("sent");
            clearSpeechFollow();
            clearSendConfirm();
            d.muteResponseRead(true);
            target.submit({ viaVoiceConfirm: true, ler: false });
          } else {
            target.submit();
          }
        }
        else {
          // "manda" com a caixa vazia era um no-op silencioso (parecia que o
          // comando não funcionava) — agora bipa, avisa e fala.
          playVoiceBeep("error");
          setSttError('A caixa está vazia — dite a mensagem antes de dizer "manda".');
          d.speakDetached("A caixa está vazia.");
        }
      } else if (voiceCommand.type === "nextChat") {
        d.navigateChat("next");
      } else if (voiceCommand.type === "previousChat") {
        d.navigateChat("previous");
      } else if (voiceCommand.type === "openAgent") {
        d.openAgentByName(voiceCommand.name);
      } else if (voiceCommand.type === "newChat") {
        if (!d.canNewChat()) { playVoiceBeep("error"); setSttError("Abra um agente primeiro para criar um chat novo."); return "command"; }
        playVoiceBeep("cmd");
        clearSpeechFollow();
        clearSendConfirm();
        askNewChatConfirm();
      } else if (voiceCommand.type === "voiceHelp") {
        playVoiceBeep("cmd");
        depsRef.current.speakText(buildVoiceHelp());
      } else if (voiceCommand.type === "clearDraft") {
        target?.setDraft("");
      } else if (voiceCommand.type === "speech") {
        // "repita": bip e a próxima fala vira pedido da IA da leitura; silêncio = replay.
        playVoiceBeep("cmd");
        clearSpeechFollow();
        if (voiceCommand.pedido) {
          void d.runSpeechCommand({ pedido: voiceCommand.pedido, fallbackText: d.getLastAssistantText() });
        } else {
          speechFollowUntilRef.current = Date.now() + SPEECH_FOLLOW_MS;
          speechFollowTimerRef.current = window.setTimeout(() => {
            speechFollowUntilRef.current = 0;
            speechFollowTimerRef.current = undefined;
            void d.runSpeechCommand({ fallbackText: depsRef.current.getLastAssistantText() });
          }, SPEECH_FOLLOW_MS);
        }
      } else if (voiceCommand.type === "undoWords") {
        const keptText = (target?.getDraft() || "").replace(/\s+$/, "");
        if (keptText && target) {
          const words = keptText.split(/\s+/);
          const next = words.slice(0, Math.max(0, words.length - voiceCommand.count)).join(" ");
          target.setDraft(next);
        }
      }
      return "command";
    }
    if (!target) {
      // Sem alvo (nenhum composer registrado): fala sem gatilho morre em silêncio;
      // fala na janela avisa uma vez para não parecer microfone mudo.
      if (wakeGateRef.current?.open) { playVoiceBeep("error"); setSttError("Nenhum chat aberto para receber o ditado."); }
      return "empty";
    }
    const current = target.getDraft();
    const startsWithPunctuation = /^[\.,;:!?\n]/.test(transcript);
    const separator = startsWithPunctuation ? "" : " ";
    const next = current.trim() ? `${current.trimEnd()}${separator}${transcript}` : transcript;
    target.setDraft(next);
    return "appended";
  };

  const handleSendConfirmReply = async (utterance: string): Promise<void> => {
    const target = composerRef.current;
    const text = (target?.getDraft() || "").trim();
    if (!target || !text) { clearSendConfirm(); return; }
    // "manda sem ler" respondendo ao "Está OK?" é um SIM que já dispensa a
    // leitura da resposta (parseConfirmReply puro cairia em "edit" e o 4B
    // borraria o rascunho com a instrução).
    const asSend = parseVoiceCommand(applyDictationTextTransforms(utterance).trim());
    if (asSend?.type === "send" && asSend.ler === false) {
      if (target.isBusy?.()) { depsRef.current.speakDetached("Aguarde a resposta terminar; a mensagem fica na caixa."); return; }
      clearSendConfirm();
      playVoiceBeep("sent");
      silentRunRef.current = true;
      depsRef.current.muteResponseRead(true);
      target.submit({ viaVoiceConfirm: true, ler: false });
      return;
    }
    const kind = parseConfirmReply(applyDictationTextTransforms(utterance).trim());
    if (kind === "ok") {
      if (target.isBusy?.()) { depsRef.current.speakDetached("Aguarde a resposta terminar; a mensagem fica na caixa."); return; }
      clearSendConfirm();
      silentRunRef.current = false; // confirmação simples = leitura normal depois
      playVoiceBeep("sent");
      depsRef.current.speakDetached("enviando a mensagem");
      target.submit({ viaVoiceConfirm: true });
      return;
    }
    if (kind === "read") { playVoiceBeep("cmd"); askSendConfirm(text); return; }
    if (kind === "cancel") {
      clearSendConfirm();
      depsRef.current.speakDetached("deixei aqui na caixa");
      return;
    }
    // Correção: o 4B reescreve o rascunho com o ditado; re-leio e re-pergunto.
    const fixed = await api.voiceQuick("edit", { texto: text, fala: utterance.slice(0, 1200) });
    if (!sendConfirmUntilRef.current) return; // janela fechou enquanto o 4B pensava
    const next = fixed && fixed !== text && fixed.length <= text.length * 2 + 300 ? fixed : text;
    target.setDraft(next);
    askSendConfirm(next || text);
  };

  /** @returns true se a fala consumida foi a resposta do "novo chat". */
  const handleNewChatReply = (utterance: string): boolean => {
    const kind = parseConfirmReply(applyDictationTextTransforms(utterance).trim());
    if (kind === "ok") {
      clearNewChatConfirm();
      playVoiceBeep("sent");
      depsRef.current.createNewChat();
      depsRef.current.speakDetached("chat novo criado");
      return true;
    }
    if (kind === "read") { playVoiceBeep("cmd"); askNewChatConfirm(); return true; }
    if (kind === "cancel") {
      clearNewChatConfirm();
      depsRef.current.speakDetached("deixei como está");
      return true;
    }
    // "edit": não era sim/não — fecha a pergunta e deixa a fala seguir como ditado.
    clearNewChatConfirm();
    return false;
  };

  const handleDictationSegment = async (blob: Blob): Promise<void> => {
    const gate = wakeGateRef.current;
    if (!gate) return;
    const raw = await transcribeSegment(blob);
    const trimmed = raw.trim();
    if (trimmed && trimmed === lastFinalRef.current.text && Date.now() - lastFinalRef.current.at < 3_000) return;
    if (trimmed) lastFinalRef.current = { text: trimmed, at: Date.now() };
    if (!trimmed) {
      setSttError("O microfone gravou, mas nenhuma fala foi detectada — verifique o volume/dispositivo de entrada do microfone.");
      return;
    }
    // Barulho virado interjeição ("Oh.", "thank you") não dispara recusa nem tooltip.
    if (!hasRealWords(trimmed)) return;
    // Espera de presença aberta: "estou aqui"/"cheguei"/o que a tela de Voz cadastrar
    // respondem à chamada e LIBERAM a leitura pendente (gate.handleUtterance).
    // Qualquer outra fala cai no fluxo normal.
    if (presenceRef.current?.waiting()) {
      const presence = applyDictationTextTransforms(trimmed).trim();
      if (presenceRef.current.answer(presence)) {
        playVoiceBeep("sent");
        return;
      }
      // 2026-12-14: ACORDAR/dar comando ao console durante a espera ("fala comigo
      // Jarbas", gatilho cadastrado, "manda", "apaga tudo") também é prova de
      // presença — libera a leitura pendente e a fala SEGUE no fluxo normal (sem
      // return, senão o comando se perderia). stripWakeKeyword cobre nativos +
      // cadastrados com a tolerância a garbo de cada um.
      if (stripWakeKeyword(presence) !== null || parseVoiceCommand(presence)) {
        presenceRef.current.release();
      }
    }
    // "O que eu posso dizer?" vale até dentro das janelas de confirmação — é
    // pergunta de ajuda, não resposta ao pedido.
    if (voiceHelpMatch(trimmed)) { processDictatedText(trimmed); return; }
    if (sendConfirmUntilRef.current && Date.now() < sendConfirmUntilRef.current) {
      void handleSendConfirmReply(trimmed);
      return;
    }
    if (newChatUntilRef.current && Date.now() < newChatUntilRef.current) {
      if (handleNewChatReply(trimmed)) return;
    }
    // Comandos PUROS independem da janela: "enviar"/"novo chat" sozinhos são sempre intencionais.
    if (parseVoiceCommand(applyDictationTextTransforms(trimmed).trim())) { processDictatedText(trimmed); return; }
    if (speechFollowUntilRef.current && Date.now() < speechFollowUntilRef.current) {
      clearSpeechFollow();
      void depsRef.current.runSpeechCommand({ pedido: trimmed, fallbackText: depsRef.current.getLastAssistantText() });
      return;
    }
    // Camada 2: IA local desambigua homófonos usando a caixa como contexto.
    const draftBefore = composerRef.current?.getDraft() || "";
    let base = trimmed;
    const polished = await api.polishDictation(trimmed, draftBefore);
    if (polished) {
      base = polished;
      if (parseVoiceCommand(applyDictationTextTransforms(base).trim())) { processDictatedText(base); return; }
    }
    const wasGateClosed = !gate.open;
    const kept = gate.filter(base);
    if (kept !== null) {
      // Bip de "entendi" só na ABERTURA por gatilho (renovação/direta silenciosas).
      if (wasGateClosed && stripWakeKeyword(base) !== null) playVoiceBeep("wake");
      processDictatedText(kept);
    } else {
      playVoiceBeep("reject");
      setSttError('Gatilho não reconhecido. O microfone ouviu: "' + trimmed.slice(0, 60) + '"');
      return;
    }
  };

  // O App injeta o estado do gate de presença: `waiting` é true enquanto o gate
  // está chamando o Alexandre; `answer` entrega a fala ao gate (libera a leitura
  // pendente quando casa com alguma regex cadastrada na tela de Voz); `release`
  // libera direto (wake/comando falado durante a espera = prova de presença).
  const setPresenceWaiting = useCallback((waiting: () => boolean, answer: (text: string) => boolean, release: () => void) => {
    presenceRef.current = { waiting, answer, release };
  }, []);

  const startListening = async () => {
    if (!depsRef.current.micEnabled) return;
    if (startingRef.current || dictationRef.current?.isActive()) return;
    startingRef.current = true;
    try {
    if (!dictationSupported()) return;
    stopMicTone({ silent: true });
    micToneStopRef.current = playMicWarmupTone();
    const dictation = createWhisperDictation({
      onSpeechActivity: () => {
        setSpeakingPulse(true);
        if (pulseTimerRef.current !== undefined) window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = window.setTimeout(() => setSpeakingPulse(false), 700);
      },
      onSegmentEnd: (blob) => { void handleDictationSegment(blob); },
      onReady: () => { stopMicTone(); },
      onError: (message) => {
        stopMicTone({ silent: true });
        setSttError(message);
        if (dictationRef.current === dictation) {
          dictationRef.current = null;
          setListening(false);
        }
      },
    }, { pauseGapMs: DICTATION_PAUSE_GAP_MS });
    dictationRef.current = dictation;
    intentionalStopRef.current = false;
    await dictation.start();
    // Alguém chamou stop() enquanto o mic aquecia (desligar/trocar de aba):
    // não assume o estado nem abre countdown — devolve o microfone e sai.
    if (dictationRef.current !== dictation) {
      dictation.stop();
      stopMicTone({ silent: true });
      return;
    }
    if (!dictation.isActive()) {
      stopMicTone({ silent: true });
      if (dictationRef.current === dictation) {
        dictationRef.current = null;
        setListening(false);
      }
      return;
    }
    setListening(true);
    startWakeCountdown();
    if (openDirectAfterReadyRef.current) {
      openDirectAfterReadyRef.current = false;
      maybeOpenDirect();
    }
    } finally {
      startingRef.current = false;
    }
  };

  const stopListening = (opts?: { keepVoiceFlows?: boolean }) => {
    intentionalStopRef.current = true;
    // A pausa por fala do agente NÃO cancela as janelas de confirmação (bug
    // 2026-12-10 00:16); só o desligamento intencional do mic cancela.
    if (!opts?.keepVoiceFlows) { clearSpeechFollow(); clearSendConfirm(); clearNewChatConfirm(); }
    stopMicTone({ silent: true });
    wakeGateRef.current?.close();
    stopWakeCountdown();
    openDirectAfterReadyRef.current = false;
    dictationRef.current?.stop();
    dictationRef.current = null;
    setListening(false);
  };

  const toggleListening = useCallback(() => {
    if (dictationRef.current || startingRef.current) stopListening();
    else {
      // Clique no botão = intenção de falar: abre a janela direta assim que o mic aquece.
      openDirectAfterReadyRef.current = true;
      void startListening();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Botão global liga/desliga: desligar derruba o ditado; ligar religa na hora.
  useEffect(() => {
    if (!micEnabled) { stopListening(); return; }
    void startListening();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [micEnabled]);

  // Fala do agente: pausa o mic; ao TERMINAR (borda true→false) o mic religa e a
  // janela direta de 8s se abre — era aqui que o rearme quebrava (ChatPane
  // remontava no meio da leitura e perdia o estado).
  const prevSpeakingRef = useRef(false);
  useEffect(() => {
    const was = prevSpeakingRef.current;
    prevSpeakingRef.current = ttsSpeaking;
    if (ttsSpeaking) {
      if (dictationRef.current?.isActive()) stopListening({ keepVoiceFlows: true });
      return;
    }
    if (!was) return;
    // Janela de confirmação pendente: re-arma o timer E religa o motor de ditado —
    // a pausa por fala parou o mic; sem restart aqui o bip de "aguardando" tocava
    // com o microfone desligado (queixa 2026-12-11: "falou 'está OK' e desligou o mic").
    if (sendConfirmUntilRef.current > 0) { armSendConfirm(14_000); playVoiceBeep("await"); void startListening(); return; }
    if (newChatUntilRef.current > 0) { armNewChatConfirm(12_000); playVoiceBeep("await"); void startListening(); return; }
    if (!depsRef.current.micEnabled || !dictationSupported()) return;
    // Run ainda escrevendo: a fala que terminou foi cortesia (ack/progress), não a
    // resposta — fica sem janela (o fim do run/leitura cuida da escuta depois).
    if (processingRef.current) return;
    openDirectAfterReadyRef.current = true;
    void startListening();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsSpeaking]);

  // Fim do run: bip de "chegou" e mic de pé de novo (global: sem gate de sessão).
  useEffect(() => {
    const finished = wasProcessingRef.current && !processing;
    wasProcessingRef.current = processing;
    if (!finished) return;
    playVoiceBeep("arrived");
    // "manda sem ler": ninguém vai falar esta resposta — a janela de 8s nasce do
    // fim do run, igual ao caso de voz desligada (spec 2026-12-15: fim da escrita).
    const silent = silentRunRef.current;
    silentRunRef.current = false;
    if (depsRef.current.micEnabled) {
      // Voz DESLIGADA (ou run silenciado): o modelo terminou de escrever → abre a
      // janela direta de 8s agora (spec 2026-12-15 15:11: "ouvir assim que o modelo
      // terminasse de escrever"). Com voz ligada é a leitura que abre no seu edge.
      const opensWindow = !depsRef.current.ttsEnabled || silent;
      if (opensWindow) openDirectAfterReadyRef.current = true;
      if (dictationRef.current?.isActive()) {
        if (opensWindow) maybeOpenDirect();
      } else {
        void startListening();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processing]);

  // Erros do ditado somem sozinhos em 6s.
  useEffect(() => {
    if (!sttError) return;
    const timer = window.setTimeout(() => setSttError(null), 6_000);
    return () => window.clearTimeout(timer);
  }, [sttError]);

  // Desmontagem (troca de agente/view que remonte o shell): nunca deixar mic vivo.
  useEffect(() => () => {
    intentionalStopRef.current = true;
    dictationRef.current?.stop();
    dictationRef.current = null;
    stopWakeCountdown();
    if (pulseTimerRef.current !== undefined) window.clearTimeout(pulseTimerRef.current);
    if (speechFollowTimerRef.current !== undefined) window.clearTimeout(speechFollowTimerRef.current);
    if (sendConfirmTimerRef.current !== undefined) window.clearTimeout(sendConfirmTimerRef.current);
    if (newChatTimerRef.current !== undefined) window.clearTimeout(newChatTimerRef.current);
  }, []);

  // Chamada de presença (2026-12-15, 15:54): o gate falou "você está aí?" e a
  // fala é detached (não gera edge de ttsSpeaking) — sem isto, se o mic estava
  // desligado a pergunta ia ao vazio. Garante: mic ligado + janela direta.
  const ensureListening = () => {
    if (!depsRef.current.micEnabled || !dictationSupported()) return;
    openDirectAfterReadyRef.current = true;
    if (dictationRef.current?.isActive()) maybeOpenDirect();
    else void startListening();
  };

  return {
    registerComposer,
    unregisterComposer,
    listening,
    wakeRemainingMs,
    wakeMode,
    speakingPulse,
    transcribing,
    sttError,
    supported: typeof window !== "undefined" && dictationSupported(),
    toggleListening,
    closeGate,
    cancelConfirm,
    ensureListening,
    setPresenceWaiting,
  };
}
