// Trilha de espera "musiquinha de elevador" (acessibilidade 2026-12-10).
// Lote 2 (mesmo dia): o Alexandre pediu MÚSICA DE VERDADE — agora sorteamos
// gravações clássicas de domínio público/CC0 servidas do próprio app
// (apps/web/public/music/, ver scripts/fetch-waiting-music.sh). O sintetizador
// de acordes (lote 1) continua como FALLBACK se o áudio falhar/offline.
//
// Comportamento: start sorteya uma faixa ≠ anterior e toca em loop; pause/resume
// preservam a posição (voz que fala por cima não recomeça a música); stop zera.
// Volume segue alertVolume da tela de Voz (a trilha fica ~45% do nível dos bipes
// porque toca por muito mais tempo).
import { getTtsConfig } from "./ttsConfig";

export const WAITING_TRACKS: ReadonlyArray<{ file: string; title: string }> = [
  { file: "/music/clair-de-lune.mp3", title: "Debussy — Clair de Lune" },
  { file: "/music/chopin-nocturne.mp3", title: "Chopin — Nocturne Op. 9 No. 2" },
  { file: "/music/air-bach.mp3", title: "Bach — Air" },
  { file: "/music/air-strings.mp3", title: "Bach — Air (cordas)" },
  { file: "/music/goldberg-aria.mp3", title: "Bach — Aria Goldberg (Musopen)" },
  { file: "/music/mozart-sonata14.mp3", title: "Mozart — Sonata No. 14" },
  // lote 3 (19:57, mais variação):
  { file: "/music/gymnopedie-1.mp3", title: "Satie — Gymnopédie No. 1" },
  { file: "/music/gymnopedie-3.mp3", title: "Satie — Gymnopédie No. 3" },
  { file: "/music/valsa-flores.mp3", title: "Tchaikovsky — Valsa das Flores" },
  { file: "/music/adagio-albinoni.mp3", title: "Albinoni — Adágio" },
];

export type WaitingMusicState = "playing" | "paused" | "stopped";
let musicState: WaitingMusicState = "stopped";
const stateListeners = new Set<(s: WaitingMusicState) => void>();
function setMusicState(next: WaitingMusicState) {
  if (musicState === next) return;
  musicState = next;
  for (const cb of stateListeners) { try { cb(next); } catch { /* ouvinte teimoso */ } }
}
export function waitingMusicState(): WaitingMusicState { return musicState; }
// (16:01) A bailarinha do rodapé escuta aqui: dança quando toca, congela na
// pose quando a voz fala por cima, sai de cena quando a trilha acaba.
export function subscribeWaitingMusic(cb: (s: WaitingMusicState) => void): () => void {
  stateListeners.add(cb);
  cb(musicState);
  return () => stateListeners.delete(cb);
}

let el: HTMLAudioElement | null = null;
let currentIndex = -1;
let synthTimer: number | null = null; // fallback (lote 1)
let synthNodes: AudioNode[] = [];
let synthCtx: AudioContext | null = null;

const musicGainScale = () => {
  const vol = getTtsConfig().alertVolume;
  return Math.min(0.3, Math.max(0.03, vol * 0.45));
};

function startSynthFallback(): void {
  // (19:57 APOSENTADO por pedido do Alexandre) — os acordes sintetizados eram a
  // "musiquinha de tons". Com as faixas reais servindo em produção, toda recusa
  // de play() era política de autoplay (sem gesto), não falta de áudio: agora a
  // tentativa extra é NO PRÓXIMO GESTO, e erro real de carregamento = silêncio.
  // A máquina de timer/contexto abaixo ficou morta de propósito p/ o stop/pause
  // existentes continuarem válidos.
}
void 0;
function startSynthFallbackRetired() {

  if (typeof window === "undefined" || synthTimer !== null) return;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return;
  try {
    // (19:21 vazamento) Sem gesto do usuário o AudioContext nasce SUSPENSO: o
    // relógio congela e cada step() agenda acordes no MESMO instante futuro que
    // nunca tocam — até alguém clicar em algo e o contexto retomar: aí tudo
    // despeja junto e vira a "frequênciazinha o tempo todo" que o Alexandre ouviu.
    // Agora: só agendamos com o relógio rodando; se suspenso, resume e tenta de
    // novo (sem timer ativo no meio tempo, sem pilha de acordes).
    if (synthCtx && synthCtx.state === "suspended") void synthCtx.resume();
    const ctx = synthCtx && synthCtx.state !== "closed" ? synthCtx : new Ctx();
    synthCtx = ctx;
    if (ctx.state !== "running") {
      const t = window.setTimeout(() => {
        if (synthCtx === ctx && ctx.state === "running" && synthTimer === null && (el !== null || forceSynthPending)) startSynthFallback();
      }, 400);
      if (ctx.state === "suspended") void ctx.resume().finally(() => window.clearTimeout(t));
      forceSynthPending = true;
      return;
    }
    forceSynthPending = false;
    const master = ctx.createGain();
    master.gain.value = musicGainScale() * 0.5;
    master.connect(ctx.destination);
    const chords = [
      [220.0, 261.63, 329.63], [174.61, 220.0, 261.63], [261.63, 329.63, 392.0], [196.0, 246.94, 293.66],
    ];
    let i = 0;
    const step = () => {
      const now = ctx.currentTime;
      for (const freq of chords[i % chords.length]) {
        const osc = ctx.createOscillator(); osc.type = "triangle"; osc.frequency.value = freq;
        const g = ctx.createGain(); g.gain.value = 0.0001;
        osc.connect(g); g.connect(master); osc.start(now); osc.stop(now + 5.4);
        g.gain.setValueAtTime(0.0001, now);
        g.gain.exponentialRampToValueAtTime(0.5, now + 1.2);
        g.gain.exponentialRampToValueAtTime(0.0001, now + 4.9);
        synthNodes.push(osc);
        osc.onended = () => { synthNodes = synthNodes.filter((n) => n !== osc); };
      }
      i += 1;
    };
    step();
    synthTimer = window.setInterval(() => { if (ctx.state === "running") step(); }, 4500);
  } catch { /* sem áudio */ }
}

let forceSynthPending = false;
function stopSynthFallback() {
  if (synthTimer !== null) { window.clearInterval(synthTimer); synthTimer = null; }
  for (const n of synthNodes) { try { (n as OscillatorNode).stop(); } catch { /* já parado */ } }
  synthNodes = [];
  // fechar o contexto derruba QUALQUER agendamento pendente (os acordes congelados
  // que explodiriam no próximo resume). Recriamos na volta.
  if (synthCtx) { const dying = synthCtx; synthCtx = null; if (dying.state !== "closed") void dying.close().catch(() => {}); }
  forceSynthPending = false;
}

export function waitingMusicTrack(): string | null {
  if (currentIndex < 0) return null;
  return WAITING_TRACKS[currentIndex]?.title ?? "trilha";
}

export function startWaitingMusic(force = false): void {
  if (typeof window === "undefined" || (!force && !getTtsConfig().waitingMusic)) return;
  stopWaitingMusic();
  let pick = Math.floor(Math.random() * WAITING_TRACKS.length);
  if (WAITING_TRACKS.length > 1 && pick === currentIndex) pick = (pick + 1) % WAITING_TRACKS.length;
  currentIndex = pick;
  el = new window.Audio(WAITING_TRACKS[pick].file);
  el.loop = true;
  el.volume = musicGainScale();
  el.preload = "auto";
  const audio = el;
  audio.addEventListener("error", () => { if (el === audio) { el = null; setMusicState("stopped"); } });
  audio.play().catch(() => {
    if (el !== audio) return;
    // autoplay bloqueado sem gesto: UMA retomada no primeiro toque/tecla.
    const retry = () => { if (el === audio) void audio.play().catch(() => { el = null; setMusicState("stopped"); }); };
    window.addEventListener("pointerdown", retry, { once: true, passive: true });
    window.addEventListener("keydown", retry, { once: true });
  });
  setMusicState("playing");
}

// pausa (voz foi falar por cima) — mantém posição
export function pauseWaitingMusic(): void { if (el) el.pause(); stopSynthFallback(); setMusicState("paused"); }
export function resumeWaitingMusic(): void {
  if (el) { el.volume = musicGainScale(); void el.play().catch(() => setMusicState("paused")); return; }
  setMusicState("playing");
}
export function stopWaitingMusic(): void {
  if (el) { el.pause(); el.src = ""; el = null; }
  currentIndex = -1;
  stopSynthFallback();
  setMusicState("stopped");
}
export function waitingMusicPlaying(): boolean { return el !== null || synthTimer !== null; }
