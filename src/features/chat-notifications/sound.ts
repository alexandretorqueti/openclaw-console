type AudioCtxCtor = typeof AudioContext;

let sharedCtx: AudioContext | null = null;

function getAudioContextConstructor(): AudioCtxCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioCtxCtor })
      .webkitAudioContext
  );
}

export function warmNotificationAudio(): void {
  try {
    const Ctx = getAudioContextConstructor();
    if (!Ctx) return;
    if (!sharedCtx) sharedCtx = new Ctx();
    if (sharedCtx.state === 'suspended') {
      void sharedCtx.resume();
    }
  } catch {
    // Áudio indisponível
  }
}

/** Toque "ding-dong" curto e agradável (A5 seguido de E6), igual ao console antigo. */
export function playNotificationSound(): void {
  try {
    const Ctx = getAudioContextConstructor();
    if (!Ctx) return;
    if (!sharedCtx) sharedCtx = new Ctx();
    if (sharedCtx.state === 'suspended') {
      void sharedCtx.resume();
    }

    const ctx = sharedCtx;
    const now = ctx.currentTime;

    const tone = (
      frequency: number,
      startOffset: number,
      duration: number,
      volume: number,
    ) => {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      const start = now + startOffset;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(volume, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.start(start);
      oscillator.stop(start + duration + 0.05);
    };

    tone(880, 0, 0.35, 0.16);
    tone(1318.5, 0.14, 0.5, 0.13);
  } catch {
    // Áudio indisponível
  }
}
