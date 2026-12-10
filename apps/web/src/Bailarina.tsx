// Bailarinha do rodapé (2026-12-10 16:01, "só de brincadeira" — Alexandre).
// Existe enquanto a trilha de espera existe: dança e atravessa o rodapé quando
// a música toca, congela na pose quando a voz fala por cima (pause) e sai de
// cena com um fade quando a trilha acaba. Puro adorno: aria-hidden, sem
// pointer-events, e some inteiro para quem usa prefers-reduced-motion.
import { useEffect, useState } from "react";
import { subscribeWaitingMusic, waitingMusicState, type WaitingMusicState } from "./waitingMusic";

export function Bailarina() {
  const [state, setState] = useState<WaitingMusicState>(waitingMusicState());
  useEffect(() => subscribeWaitingMusic(setState), []);
  const cls = state === "playing" ? "tocando" : state === "paused" ? "pausada" : "fora";
  return (
    <div className={`bailarina ${cls}`} aria-hidden="true">
      <span className="bailarina-corpo">💃</span>
      <span className="bailarina-nota">♪</span>
    </div>
  );
}

export default Bailarina;
