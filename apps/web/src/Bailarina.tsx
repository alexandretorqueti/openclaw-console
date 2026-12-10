// Bailarinha do rodapé (2026-12-10 16:01, "só de brincadeira" — Alexandre).
// Existe enquanto a trilha de espera existe: dança e atravessa o rodapé quando
// a música toca, congela na pose quando a voz fala por cima (pause) e sai de
// cena com um fade quando a trilha acaba. Puro adorno: aria-hidden, sem
// pointer-events, e some inteiro para quem usa prefers-reduced-motion.
import { useEffect, useState } from "react";
import { subscribeWaitingMusic, waitingMusicState, type WaitingMusicState } from "./waitingMusic";

export function Bailarina() {
  const [state, setState] = useState<WaitingMusicState>(waitingMusicState());
  const [montada, setMontada] = useState(() => waitingMusicState() !== "stopped");
  useEffect(() => {
    let t: number | undefined;
    // "acabou a música = sumiu": sai do DOM depois do fade (16:22); se a trilha
    // voltar antes do fade acabar, ela emenda e continua dançando.
    const unsub = subscribeWaitingMusic((next) => {
      setState(next);
      if (next === "stopped") t = window.setTimeout(() => setMontada(false), 500);
      else { if (t !== undefined) window.clearTimeout(t); setMontada(true); }
    });
    return () => { if (t !== undefined) window.clearTimeout(t); unsub(); };
  }, []);
  if (!montada) return null;
  const cls = state === "playing" ? "tocando" : state === "paused" ? "pausada" : "fora";
  return (
    <div className={`bailarina ${cls}`} aria-hidden="true">
      <span className="bailarina-corpo">💃</span>
      <span className="bailarina-nota">♪</span>
    </div>
  );
}

export default Bailarina;
