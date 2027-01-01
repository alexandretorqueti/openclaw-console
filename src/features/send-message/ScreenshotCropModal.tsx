import { useEffect, useState, type CSSProperties, type PointerEvent } from 'react';
import { Loader2, Scissors, X } from 'lucide-react';
import { cropFileName, cropJpegFile, imageRectToPercent, rectFromPoints, screenRectToImageRect, type Rect } from './cropping';

interface ScreenshotCropModalProps {
  /** Print bruto (tela inteira) vindo do BFF. */
  capture: { name: string; base64: string };
  /** Anexa o recorte selecionado (File JPEG já gerado). */
  onCropped: (file: File) => void;
  /** Anexa o print sem recorte (tela toda). */
  onFull: () => void;
  onCancel: () => void;
}

/**
 * Prévia do Print com seleção de área (Opção A): arrastar sobre a imagem
 * desenha o retângulo do recorte; "Tela toda" anexa o print inteiro.
 * A geometria é mantida em pixels de tela e convertida para pixels naturais
 * da imagem só no confirm (clampRect), então zoom/redimensionamento não
 * distorcem o recorte.
 */
export function ScreenshotCropModal({
  capture,
  onCropped,
  onFull,
  onCancel,
}: ScreenshotCropModalProps) {
  const dataUrl = `data:image/jpeg;base64,${capture.base64}`;
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [drag, setDrag] = useState<{ start: Point0; current: Point0 } | null>(null);
  const [sel, setSel] = useState<Rect | null>(null);
  // Posição do retângulo confirmado em % do box visível (evita ler ref no render).
  const [selDisplay, setSelDisplay] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onCancel();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  function pointOf(e: PointerEvent<HTMLDivElement>): Point0 {
    const box = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  }

  function handlePointerDown(e: PointerEvent<HTMLDivElement>) {
    if (busy) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = pointOf(e);
    setDrag({ start: p, current: p });
    setSel(null);
    setError(null);
  }

  function handlePointerMove(e: PointerEvent<HTMLDivElement>) {
    if (!drag || busy) return;
    const current = pointOf(e);
    setDrag({ ...drag, current });
  }

  function handlePointerUp(e: PointerEvent<HTMLDivElement>) {
    if (!drag || busy) return;
    const rect = rectFromPoints(drag.start, drag.current);
    setDrag(null);
    if (!natural) return;
    const naturalRect = screenRectToImageRect(rect, e.currentTarget.clientWidth, natural);
    setSel(naturalRect);
    setSelDisplay(naturalRect ? imageRectToPercent(naturalRect, natural) : null);
  }

  async function handleConfirmCrop() {
    if (!sel || busy) return;
    setBusy(true);
    setError(null);
    try {
      const file = await cropJpegFile(dataUrl, sel, cropFileName(capture.name, sel));
      onCropped(file);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const preview = drag
    ? {
        left: Math.min(drag.start.x, drag.current.x),
        top: Math.min(drag.start.y, drag.current.y),
        width: Math.abs(drag.start.x - drag.current.x),
        height: Math.abs(drag.start.y - drag.current.y),
      }
    : null;

  return (
    <div style={styles.overlay} role="dialog" aria-modal="true" aria-label="Selecionar área do print">
      <div style={styles.panel}>
        <div style={styles.header}>
          <span style={styles.title}>Print da tela — selecione a área ou envie inteira</span>
          <button type="button" onClick={onCancel} style={styles.closeBtn} aria-label="Fechar">
            <X size={15} />
          </button>
        </div>

        <div style={styles.canvasWrap}>
          <div
            style={styles.stage}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
          >
            <img
              src={dataUrl}
              alt="Print da tela"
              draggable={false}
              style={styles.image}
              onLoad={(e) => {
                const img = e.currentTarget;
                setNatural({ width: img.naturalWidth, height: img.naturalHeight });
              }}
            />
            {preview && <div style={{ ...styles.selection, ...preview }} />}
            {!preview && selDisplay && (
              <div
                style={{
                  ...styles.selection,
                  left: `${selDisplay.left}%`,
                  top: `${selDisplay.top}%`,
                  width: `${selDisplay.width}%`,
                  height: `${selDisplay.height}%`,
                }}
              />
            )}
            {!sel && !preview && <div style={styles.hint}>Arraste sobre a imagem para recortar</div>}
          </div>
        </div>

        <div style={styles.footer}>
          <span style={styles.meta}>
            {sel
              ? `Recorte: ${sel.width}×${sel.height}px`
              : natural
                ? `${natural.width}×${natural.height}px`
                : 'Carregando…'}
            {error ? ` — ${error}` : ''}
          </span>
          <div style={styles.actions}>
            <button type="button" onClick={onCancel} style={styles.btn} disabled={busy}>
              Cancelar
            </button>
            <button type="button" onClick={onFull} style={styles.btn} disabled={busy}>
              Tela toda
            </button>
            <button
              type="button"
              onClick={() => void handleConfirmCrop()}
              style={{ ...styles.btnPrimary, opacity: sel && !busy ? 1 : 0.5 }}
              disabled={!sel || busy}
            >
              {busy ? (
                <Loader2 size={13} className="painel-spin" color="#fff" />
              ) : (
                <Scissors size={13} />
              )}
              <span>Anexar recorte</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

type Point0 = { x: number; y: number };

const styles: Record<string, CSSProperties> = {
  overlay: {
    position: 'fixed',
    inset: 0,
    zIndex: 70,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
  },
  panel: {
    backgroundColor: '#09090b',
    border: '1px solid #27272a',
    borderRadius: 10,
    width: 'min(1100px, 96vw)',
    maxHeight: '92vh',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '10px 14px',
    borderBottom: '1px solid #1f1f23',
  },
  title: { fontSize: 12.5, color: '#e4e4e7', fontWeight: 600 },
  closeBtn: {
    background: 'transparent',
    border: 'none',
    color: '#71717a',
    cursor: 'pointer',
    padding: 4,
    display: 'flex',
  },
  canvasWrap: {
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
    backgroundColor: '#050507',
  },
  stage: {
    position: 'relative',
    width: '100%',
    cursor: 'crosshair',
    userSelect: 'none',
    touchAction: 'none',
    lineHeight: 0,
  },
  image: {
    display: 'block',
    width: '100%',
    height: 'auto',
    pointerEvents: 'none',
  },
  selection: {
    position: 'absolute',
    border: '2px solid #7dd3fc',
    outline: '9999px solid rgba(0, 0, 0, 0.42)',
    backgroundColor: 'transparent',
    pointerEvents: 'none',
  },
  hint: {
    position: 'absolute',
    top: 10,
    left: 12,
    fontSize: 11.5,
    color: '#a1a1aa',
    backgroundColor: 'rgba(9, 9, 11, 0.75)',
    padding: '4px 8px',
    borderRadius: 6,
    pointerEvents: 'none',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    padding: '10px 14px',
    borderTop: '1px solid #1f1f23',
  },
  meta: { fontSize: 11.5, color: '#a1a1aa' },
  actions: { display: 'flex', gap: 8 },
  btn: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    fontSize: 12,
    color: '#d4d4d8',
    backgroundColor: '#18181b',
    border: '1px solid #27272a',
    borderRadius: 7,
    padding: '6px 12px',
    cursor: 'pointer',
  },
  btnPrimary: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    fontSize: 12,
    color: '#fff',
    backgroundColor: '#2563eb',
    border: '1px solid #3b82f6',
    borderRadius: 7,
    padding: '6px 12px',
    cursor: 'pointer',
  },
};
