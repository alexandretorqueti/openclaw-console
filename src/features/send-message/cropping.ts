/**
 * Recorte do Print da tela (Opção A): o print é capturado inteiro pelo BFF e
 * o usuário seleciona um pedaço no navegador antes de anexar. Funções puras
 * (geometria/conversão) separadas do glue de DOM (Image/canvas), que entra via
 * `CropHost` com implementação default de navegador — assim dá para testar a
 * lógica de recorte em Node sem browser.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface ImageSize {
  width: number;
  height: number;
}

/** Lado mínimo (px naturais) de um recorte para não enviar faixa sem sentido. */
export const MIN_CROP_SIDE = 8;

/** Qualidade JPEG do recorte exportado (mesma faixa do print original). */
export const CROP_JPEG_QUALITY = 0.85;

/** Retângulo a partir de dois cantos arrastados em qualquer ordem. */
export function rectFromPoints(a: Point, b: Point): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

/**
 * Restringe o retângulo aos limites da imagem, arredonda e exige o tamanho
 * mínimo. Recorte que começa fora da imagem encolhe a partir da borda visível
 * (fiel ao retângulo mostrado na prévia). Devolve `null` quando o recorte não
 * é válido (nada para cortar).
 */
export function clampRect(rect: Rect, size: ImageSize): Rect | null {
  const left = Math.min(Math.max(0, Math.round(rect.x)), size.width);
  const top = Math.min(Math.max(0, Math.round(rect.y)), size.height);
  const right = Math.max(left, Math.min(Math.round(rect.x + rect.width), size.width));
  const bottom = Math.max(top, Math.min(Math.round(rect.y + rect.height), size.height));
  const width = right - left;
  const height = bottom - top;
  if (width < MIN_CROP_SIDE || height < MIN_CROP_SIDE) return null;
  return { x: left, y: top, width, height };
}

/** `data:image/...;base64,XXXX` → bytes. */
export function dataUrlToBytes(dataUrl: string): Uint8Array<ArrayBuffer> {
  const comma = dataUrl.indexOf(',');
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Converte um retângulo desenhado na prévia (px de tela, origem no canto da
 * imagem exibida) para coordenadas naturais da imagem, já com clamp.
 * `stageWidth` é a largura visível da imagem em px de CSS.
 */
export function screenRectToImageRect(
  screenRect: Rect,
  stageWidth: number,
  natural: ImageSize,
): Rect | null {
  const scale = natural.width / Math.max(1, stageWidth);
  return clampRect(
    {
      x: screenRect.x * scale,
      y: screenRect.y * scale,
      width: screenRect.width * scale,
      height: screenRect.height * scale,
    },
    natural,
  );
}

/** Posição do retângulo confirmado como % do palco (independe de zoom/scroll). */
export function imageRectToPercent(
  rect: Rect,
  natural: ImageSize,
): { left: number; top: number; width: number; height: number } {
  return {
    left: (rect.x / natural.width) * 100,
    top: (rect.y / natural.height) * 100,
    width: (rect.width / natural.width) * 100,
    height: (rect.height / natural.height) * 100,
  };
}

/** JPEG (data URL) → File pronto para o pipeline de anexos. */
export function jpegDataUrlToFile(dataUrl: string, fileName: string): File {
  return new File([dataUrlToBytes(dataUrl)], fileName, { type: 'image/jpeg' });
}

export interface CropSurface {
  width: number;
  height: number;
  /** Desenha a região (sx,sy,sw,sh) da imagem na surface no canto (0,0). */
  drawRegion(source: unknown, sx: number, sy: number, sw: number, sh: number): void;
  toJpegDataUrl(quality: number): string;
}

/** Injeção de dependências de DOM para teste (default: navegador real). */
export interface CropHost {
  load(dataUrl: string): Promise<{ image: unknown; width: number; height: number }>;
  createSurface(width: number, height: number): CropSurface;
}

export const browserCropHost: CropHost = {
  load(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () =>
        resolve({ image: img, width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => reject(new Error('Falha ao carregar a imagem do print.'));
      img.src = dataUrl;
    });
  },
  createSurface(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D indisponível neste navegador.');
    return {
      width,
      height,
      drawRegion(source, sx, sy, sw, sh) {
        ctx.drawImage(source as CanvasImageSource, sx, sy, sw, sh, 0, 0, sw, sh);
      },
      toJpegDataUrl(quality) {
        return canvas.toDataURL('image/jpeg', quality);
      },
    };
  },
};

/**
 * Recorta a região `rect` (coordenadas naturais da imagem) de um print e gera
 * um novo File JPEG. O chamador deve validar `rect` com `clampRect` antes.
 */
export async function cropJpegFile(
  sourceDataUrl: string,
  rect: Rect,
  fileName: string,
  host: CropHost = browserCropHost,
  quality = CROP_JPEG_QUALITY,
): Promise<File> {
  const { image, width, height } = await host.load(sourceDataUrl);
  const inside = clampRect(rect, { width, height });
  if (!inside) {
    throw new Error('Área selecionada é pequena demais para recortar.');
  }
  const surface = host.createSurface(inside.width, inside.height);
  surface.drawRegion(image, inside.x, inside.y, inside.width, inside.height);
  return jpegDataUrlToFile(surface.toJpegDataUrl(quality), fileName);
}

/** Nome de arquivo do recorte: mantém a base do original + sufixo região. */
export function cropFileName(originalName: string, rect: Rect): string {
  const base = originalName.replace(/\.(jpe?g|png|webp)$/i, '') || 'print-tela';
  return `${base}-recorte-${rect.width}x${rect.height}.jpg`;
}
