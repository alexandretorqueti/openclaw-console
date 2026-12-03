// Print da tela do host: o botão do chat chama POST /api/screenshot e o BFF
// captura a tela local com `screenshot-desktop` (npm), reduz a resolução com
// `sharp` (JPEG de qualidade baixa) e devolve o base64 para o front anexar à
// conversa. A captura roda no container do BFF (host network), então printa a
// tela do próprio servidor onde o OpenClaw roda.
import { spawn } from "node:child_process";
import sharp from "sharp";

export type ScreenshotResult = { name: string; base64: string };

const MAX_SIDE = 800;
const JPEG_QUALITY = 70;

/**
 * Captura a tela do host onde o BFF roda. Usa o binário local do pacote
 * `screenshot-desktop` (node_modules/.bin) — sem dependência de PATH, que no
 * container não tem o X/`scrot` no caminho do processo.
 */
export async function captureScreenshot(): Promise<ScreenshotResult> {
  const raw = await new Promise<Buffer>((resolvePromise, rejectPromise) => {
    const child = spawn("screenshot-desktop", { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => rejectPromise(error));
    child.on("close", (code) => {
      if (code !== 0) {
        rejectPromise(Object.assign(new Error(`screenshot-desktop saiu com código ${code}${stderr ? `: ${stderr.slice(0, 300)}` : ""}`), { code: "SCREENSHOT_FAILED" }));
        return;
      }
      resolvePromise(Buffer.concat(chunks));
    });
  });
  if (raw.length === 0) throw Object.assign(new Error("A captura da tela veio vazia."), { code: "SCREENSHOT_EMPTY" });

  // Baixa resolução: limita o maior lado e comprime em JPEG — o anexo fica
  // leve o bastante para o chat e o modelo de visão enxerga sem esforço.
  const metadata = await sharp(raw).metadata().catch(() => null);
  const width = metadata?.width ?? 0;
  const height = metadata?.height ?? 0;
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const jpeg = await sharp(raw)
    .rotate() // aplica EXIF, caso o screenshot-desktop já o tenha gravado
    .resize({
      width: scale < 1 ? Math.max(1, Math.round(width * scale)) : undefined,
      height: scale < 1 ? Math.max(1, Math.round(height * scale)) : undefined,
      fit: "inside",
    })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return { name: `print-tela-${stamp}.jpg`, base64: jpeg.toString("base64") };
}
