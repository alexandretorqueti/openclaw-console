// "Musiquinha de elevador" enquanto o agente processa (acessibilidade,
// 2026-12-10). Gerada por WebAudio — sem asset, sem rede: acorde suave em
// triangle waves com ataque/longo release, progressão i–VI–III–VII_loop.
// Volume bem baixo (padrão 0,035): é presença, não anúncio. Pausa quando a voz
// fala (chamada do App) e para no fim do run.
import { getTtsConfig } from "./ttsConfig";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let timer: number | undefined;
let playing = false;

// Am (A2·C3·E3) → F (F2·A2·C3) → C (C3·E3·G3) → G (G2·B2·D3); ~4,5s por acorde.
// (11:37) Uma oitava acima: 87–165 Hz quase não sai em caixa de notebook/
// monitor — a "musiquinha inaudível". 175–392 Hz é ouvido em qualquer alto-falante.
const CHORDS: number[][] = [
  [220.0, 261.63, 329.63],
  [174.61, 220.0, 261.63],
  [261.63, 329.63, 392.0],
  [196.0, 246.94, 293.66],
];
const STEP_MS = 4500;

function playChord(freqs: number[], t0: number, dur: number, peak: number) {
  if (!ctx || !master) return;
  for (const f of freqs) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.value = f;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.9); // ataque lento: sem "toc"
    gain.gain.setValueAtTime(peak, t0 + dur - 1.1);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain).connect(master);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }
}

export function startWaitingMusic(): void {
  if (playing) return;
  playing = true;
  let index = 0;
  const kick = () => {
    try {
      ctx = ctx ?? new AudioContext();
      if (ctx.state === "suspended") void ctx.resume();
      if (!master) {
        master = ctx.createGain();
        master.gain.value = 1;
        master.connect(ctx.destination);
      }
      const now = ctx.currentTime;
      playChord(CHORDS[index % CHORDS.length], now, STEP_MS / 1000 + 0.6, 0.07 * musicScale());
      index += 1;
    } catch {
      playing = false; // autoplay bloqueado ou sem WebAudio: silêncio, nunca erro
    }
  };
  kick();
  timer = window.setInterval(kick, STEP_MS);
}

export function stopWaitingMusic(): void {
  if (!playing) return;
  playing = false;
  if (timer !== undefined) { window.clearInterval(timer); timer = undefined; }
  // Nota em andamento: sem fade global (each voice has its own release) — só
  // paramos de agendar. O master sobrevive para o próximo start.
}

export function waitingMusicPlaying(): boolean { return playing; }

// Trilha é fundo: escala relativa ao volume dos alertas mas com teto próprio,
// para nunca brigar com a fala (alertVolume 0,18 → 1,0; 0,5 → ~1,1).
function musicScale(): number {
  const v = getTtsConfig().alertVolume;
  return Math.min(1.2, Math.max(0.6, v / 0.18));
}
