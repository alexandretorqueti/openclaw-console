// Bailarinha do rodapé (2026-12-10 16:01, "só de brincadeira" — Alexandre).
// Existe enquanto a trilha de espera existe: dança e atravessa o rodapé quando
// a música toca, congela na pose quando a voz fala por cima (pause) e sai de
// cena com um fade quando a trilha acaba. Respeita prefers-reduced-motion.
//
// 19:38 — modo bichinho de estimação (opção #4 do Alexandre): o cursor que se
// aproxima faz ela parar de dançar e se inclinar "olhando" para ele (✨); um
// clique nela = pirueta completa + risadinha (bipes do vocabulário de earcons)
// + coraçãozinho. Zero bibliotecas, zero dependência do backend.
import { useCallback, useEffect, useRef, useState } from "react";
import { playVoiceBeep } from "./dictation";
import { subscribeWaitingMusic, waitingMusicState, type WaitingMusicState } from "./waitingMusic";

const NEAR_RADIUS_PX = 130;

export function Bailarina() {
  const [state, setState] = useState<WaitingMusicState>(waitingMusicState());
  const [montada, setMontada] = useState(() => waitingMusicState() !== "stopped");
  const [near, setNear] = useState(false);
  const [side, setSide] = useState(1);
  const [carinho, setCarinho] = useState(0); // incrementa a cada clique (reinicia a animação)
  const rootRef = useRef<HTMLDivElement | null>(null);
  const carinhoTimerRef = useRef<number | null>(null);
  const lastPointerRef = useRef({ x: -9999, y: -9999 });
  useEffect(() => {
    const onMove = (event: PointerEvent) => { lastPointerRef.current = { x: event.clientX, y: event.clientY }; };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => window.removeEventListener("pointermove", onMove);
  }, []);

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

  // Proximidade do cursor: leitura de posição com carimbo de tempo (o passeio é
  // animado, então o rect muda mesmo sem o mouse se mexer — reavaliar sozinho).
  useEffect(() => {
    if (!montada || state === "stopped") return;
    let ultimo = 0;
    const avaliar = (cx: number, cy: number) => {
      const el = rootRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const dx = cx - (r.left + r.width / 2);
      const dy = cy - (r.top + r.height / 2);
      const distancia = Math.hypot(dx, dy);
      setNear(distancia < NEAR_RADIUS_PX);
      if (dx !== 0) setSide(dx > 0 ? 1 : -1);
    };
    const onMove = (event: PointerEvent) => {
      const agora = performance.now();
      if (agora - ultimo < 80) return; // ~12Hz basta p/ "sentir" aproximação
      ultimo = agora;
      avaliar(event.clientX, event.clientY);
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    // o corpo dela anda sozinho pelo rodapé: reavalia de vez em quando mesmo
    // com o cursor parado (ela pode "caminhar até" o mouse e notar).
    const pulse = window.setInterval(() => {
      if (!rootRef.current) return;
      ultimo = performance.now();
      const last = lastPointerRef.current;
      avaliar(last.x, last.y);
    }, 400);
    return () => { window.removeEventListener("pointermove", onMove); window.clearInterval(pulse); };
  }, [montada, state]);

  const fazerCarinho = useCallback(() => {
    setCarinho((n) => n + 1);
    setNear(true);
    // risadinha: dois bipes curtos do vocabulário (wake = subida alegre, cmd =
    // plim de "obrigada"), com volume da tela de Voz.
    playVoiceBeep("wake");
    window.setTimeout(() => playVoiceBeep("cmd"), 140);
    if (carinhoTimerRef.current !== null) window.clearTimeout(carinhoTimerRef.current);
    carinhoTimerRef.current = window.setTimeout(() => { carinhoTimerRef.current = null; setCarinho(0); }, 1100);
  }, []);
  useEffect(() => () => { if (carinhoTimerRef.current !== null) window.clearTimeout(carinhoTimerRef.current); }, []);

  if (!montada) return null;
  const cls = state === "playing" ? "tocando" : state === "paused" ? "pausada" : "fora";
  const interagindo = carinho > 0;
  return (
    <div
      ref={rootRef}
      className={`bailarina ${cls}${near ? " focada" : ""}${interagindo ? " piroleta" : ""}`}
      aria-hidden="true"
      onClick={fazerCarinho}
      title=""
    >
      <span className="bailarina-olhar" style={near && !interagindo ? { transform: `rotate(${side * 9}deg)` } : undefined}>
        <span key={carinho || undefined} className="bailarina-corpo">💃</span>
      </span>
      <span className="bailarina-nota">♪</span>
      {near && <span className="bailarina-brilho">✨</span>}
      {interagindo && <span className="bailarina-coracao">💗</span>}
    </div>
  );
}

export default Bailarina;
