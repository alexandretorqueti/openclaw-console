// Print da tela do host para o botão do chat. O ServerIA roda GNOME em
// Wayland, e o screenshot-desktop (X11) só enxergaria o Xwayland rootless
// (tela vazia) — a captura real é feita pelo helper console-shot no host
// (tools/console-shot/), que usa o portal XDG e escuta em 127.0.0.1. O BFF
// busca o PNG do helper, reduz para baixa resolução com `sharp` e devolve
// base64 para o front anexar à conversa.
// O mesmo helper também serve frames da webcam (rota /cam, ffmpeg/v4l2) —
// o modo vigia "webcam" usa captureWebcam(), idêntico em fluxo.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import sharp from "sharp";

export type ScreenshotResult = { name: string; base64: string };

// Baixa resoluçao mas LEGÍVEL: o monitor é 4K (3840x2160); a ~800px o texto
// pequeno (abas, menus, terminal) vira ruído e o modelo não identifica o que
// está na tela. 1280 no maior lado mantém o texto legível (~90KB) p/ visão.
const MAX_SIDE = 1280;
const JPEG_QUALITY = 75;

// Miolo comum de /api/screenshot e /api/webcam: busca o frame do helper
// console-shot (rota `path`) e devolve JPEG em baixa resolução com base64.
// `persist=true` (chamada de tool do agente, ex.: globalshot) grava uma cópia em
// `<state>/media/inbound/<name>` para que um `MEDIA: <name>` citado no texto da
// resposta resolva no proxy e a foto apareça no chat. Best-effort: falha de
// escrita não derruba a captura (o base64 continua chegando ao modelo).
async function captureFromHelper(path: string, prefix: string, emptyError: string, persist = false): Promise<ScreenshotResult> {
  const shotUrl = process.env.CONSOLE_SHOT_URL || "http://127.0.0.1:6285";
  const shotToken = process.env.CONSOLE_SHOT_TOKEN || "";
  if (!shotToken) {
    throw Object.assign(new Error("Serviço de captura não configurado: defina CONSOLE_SHOT_TOKEN no .env e suba o helper openclaw-console-shot no host."), { code: "SHOT_UNCONFIGURED" });
  }
  let upstream: Response;
  try {
    upstream = await fetch(`${shotUrl}${path}`, {
      headers: { Authorization: `Bearer ${shotToken}` },
      signal: AbortSignal.timeout(25_000),
    });
  } catch (error: unknown) {
    throw Object.assign(new Error(`Não foi possível alcançar o serviço de captura do host (${shotUrl}): ${error instanceof Error ? error.message : String(error)}`), { code: "SHOT_UNREACHABLE" });
  }
  if (!upstream.ok) {
    const detail = (await upstream.text().catch(() => "")).slice(0, 300);
    throw Object.assign(new Error(`Serviço de captura respondeu HTTP ${upstream.status}${detail ? `: ${detail}` : ""}`), { code: "SHOT_ERROR" });
  }
  const raw = Buffer.from(await upstream.arrayBuffer());
  if (raw.length < 1024) throw Object.assign(new Error(emptyError), { code: "SCREENSHOT_EMPTY" });

  // Baixa resolução: limita o maior lado e comprime em JPEG — o anexo fica
  // leve para o chat e o modelo de visão enxerga sem esforço.
  const metadata = await sharp(raw).metadata().catch(() => null);
  const width = metadata?.width ?? 0;
  const height = metadata?.height ?? 0;
  const scale = width && height ? Math.min(1, MAX_SIDE / Math.max(width, height)) : 1;
  const jpeg = await sharp(raw)
    .resize({
      width: scale < 1 ? Math.max(1, Math.round(width * scale)) : undefined,
      height: scale < 1 ? Math.max(1, Math.round(height * scale)) : undefined,
      fit: "inside",
    })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const name = `${prefix}-${stamp}.jpg`;
  if (persist) {
    try {
      const dir = resolve(process.env.OPENCLAW_AGENT_WORKSPACE_ROOT?.trim() || "/data/.openclaw", "media", "inbound");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), jpeg);
    } catch (error) {
      // Sem disco/mount de mídia (dev), a captura segue valendo só em base64.
      console.warn(`[screenshot] falha ao persistir ${name}:`, error instanceof Error ? error.message : String(error));
    }
  }
  return { name, base64: jpeg.toString("base64") };
}

export async function captureScreenshot(persist = false): Promise<ScreenshotResult> {
  return captureFromHelper("/shot", "print-tela", "A captura da tela veio vazia.", persist);
}

// Frame da webcam do host (/dev/video0) — mesmo fluxo da tela, rota /cam.
export async function captureWebcam(persist = false): Promise<ScreenshotResult> {
  return captureFromHelper("/cam", "webcam", "A captura da webcam veio vazia.", persist);
}
