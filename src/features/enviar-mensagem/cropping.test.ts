import { describe, expect, it } from 'vitest';
import {
  clampRect,
  cropFileName,
  cropJpegFile,
  dataUrlToBytes,
  imageRectToPercent,
  jpegDataUrlToFile,
  rectFromPoints,
  screenRectToImageRect,
  type CropHost,
  type CropSurface,
} from './cropping';

// jpeg "fake" válido para atob: "e30=" → "{}"
const FAKE_DATA_URL = 'data:image/jpeg;base64,e30=';

function fakeHost(size: { width: number; height: number }): {
  host: CropHost;
  drawn: Array<{ sx: number; sy: number; sw: number; sh: number; surface: [number, number] }>;
} {
  const drawn: Array<{ sx: number; sy: number; sw: number; sh: number; surface: [number, number] }> = [];
  const host: CropHost = {
    async load() {
      return { image: { tag: 'img' }, width: size.width, height: size.height };
    },
    createSurface(width, height): CropSurface {
      return {
        width,
        height,
        drawRegion(_source, sx, sy, sw, sh) {
          drawn.push({ sx, sy, sw, sh, surface: [width, height] });
        },
        toJpegDataUrl() {
          return FAKE_DATA_URL;
        },
      };
    },
  };
  return { host, drawn };
}

describe('rectFromPoints', () => {
  it('normaliza arraste em qualquer sentido para x,y mínimos', () => {
    expect(rectFromPoints({ x: 80, y: 90 }, { x: 20, y: 30 })).toEqual({
      x: 20,
      y: 30,
      width: 60,
      height: 60,
    });
    expect(rectFromPoints({ x: 10, y: 40 }, { x: 50, y: 15 })).toEqual({
      x: 10,
      y: 15,
      width: 40,
      height: 25,
    });
  });
});

describe('clampRect', () => {
  const size = { width: 1280, height: 720 };

  it('corta o retângulo que ultrapassa os limites da imagem', () => {
    expect(clampRect({ x: 1250, y: 710, width: 100, height: 100 }, size)).toEqual({
      x: 1250,
      y: 710,
      width: 30,
      height: 10,
    });
  });

  it('empurra coordenadas negativas para a origem', () => {
    expect(clampRect({ x: -20, y: -5, width: 100, height: 50 }, size)).toEqual({
      x: 0,
      y: 0,
      width: 80,
      height: 45,
    });
  });

  it('aceita recorte cobrindo a imagem inteira', () => {
    expect(clampRect({ x: 0, y: 0, width: 1280, height: 720 }, size)).toEqual({
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    });
  });

  it('rejeita recorte abaixo do lado mínimo', () => {
    expect(clampRect({ x: 10, y: 10, width: 5, height: 300 }, size)).toBeNull();
    expect(clampRect({ x: 10, y: 10, width: 300, height: 7 }, size)).toBeNull();
  });

  it('rejeita retângulo degenerado (arraste sem deslocamento)', () => {
    expect(clampRect({ x: 100, y: 100, width: 0, height: 0 }, size)).toBeNull();
  });

  it('rejeita recorte que sai totalmente da imagem', () => {
    expect(clampRect({ x: 2000, y: 900, width: 100, height: 100 }, size)).toBeNull();
  });
});

describe('cropJpegFile', () => {
  it('desenha exatamente a região validada numa surface do tamanho do recorte', async () => {
    const { host, drawn } = fakeHost({ width: 1280, height: 720 });
    const file = await cropJpegFile(
      FAKE_DATA_URL,
      { x: 100, y: 50, width: 300, height: 200 },
      'recorte.jpg',
      host,
    );
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toEqual({ sx: 100, sy: 50, sw: 300, sh: 200, surface: [300, 200] });
    expect(file.type).toBe('image/jpeg');
    expect(file.name).toBe('recorte.jpg');
  });

  it('valida clamp antes de desenhar (região estourada é ajustada)', async () => {
    const { host, drawn } = fakeHost({ width: 100, height: 100 });
    await cropJpegFile(FAKE_DATA_URL, { x: 90, y: 90, width: 500, height: 500 }, 'c.jpg', host);
    expect(drawn[0]).toEqual({ sx: 90, sy: 90, sw: 10, sh: 10, surface: [10, 10] });
  });

  it('lança erro quando a região é pequena demais', async () => {
    const { host } = fakeHost({ width: 1280, height: 720 });
    await expect(
      cropJpegFile(FAKE_DATA_URL, { x: 10, y: 10, width: 3, height: 400 }, 'c.jpg', host),
    ).rejects.toThrow(/pequena demais/);
  });
});

describe('screenRectToImageRect', () => {
  const natural = { width: 1280, height: 720 };

  it('escala px de tela para px naturais (prévia em 50%)', () => {
    const rect = screenRectToImageRect(
      { x: 50, y: 40, width: 200, height: 100 },
      640,
      natural,
    );
    expect(rect).toEqual({ x: 100, y: 80, width: 400, height: 200 });
  });

  it('aplica clamp no limite direito/inferior da imagem', () => {
    // palco 640px → natural 1280 (scale 2): x=600,y=325,w=100,h=100
    // → natural x=1200,y=650,w=200,h=200 → clamp: w até 1280, h até 720
    const rect = screenRectToImageRect(
      { x: 600, y: 325, width: 100, height: 100 },
      640,
      natural,
    );
    expect(rect).toEqual({ x: 1200, y: 650, width: 80, height: 70 });
  });

  it('devolve null quando o arraste começa totalmente fora da imagem', () => {
    expect(
      screenRectToImageRect({ x: 700, y: 400, width: 50, height: 50 }, 640, natural),
    ).toBeNull();
  });

  it('devolve null quando o arraste não sai do lugar', () => {
    expect(screenRectToImageRect({ x: 10, y: 10, width: 0, height: 0 }, 640, natural)).toBeNull();
  });
});

describe('imageRectToPercent', () => {
  it('converte recorte natural em % do palco', () => {
    expect(
      imageRectToPercent({ x: 320, y: 180, width: 640, height: 360 }, { width: 1280, height: 720 }),
    ).toEqual({ left: 25, top: 25, width: 50, height: 50 });
  });
});

describe('cropFileName', () => {
  it('mantém a base e anexa as dimensões', () => {
    expect(cropFileName('print-tela-2026-12-30.jpg', { x: 0, y: 0, width: 400, height: 250 })).toBe(
      'print-tela-2026-12-30-recorte-400x250.jpg',
    );
  });

  it('troca extensão de png para jpg e usa fallback sem extensão conhecida', () => {
    expect(cropFileName('captura.png', { x: 0, y: 0, width: 9, height: 9 })).toBe(
      'captura-recorte-9x9.jpg',
    );
    expect(cropFileName('', { x: 0, y: 0, width: 9, height: 9 })).toBe(
      'print-tela-recorte-9x9.jpg',
    );
  });
});

describe('dataUrlToBytes / jpegDataUrlToFile', () => {
  it('decodifica o payload após a vírgula do data URL', () => {
    expect(Array.from(dataUrlToBytes(FAKE_DATA_URL))).toEqual([0x7b, 0x7d]);
    const file = jpegDataUrlToFile(FAKE_DATA_URL, 'x.jpg');
    expect(file.type).toBe('image/jpeg');
    expect(file.size).toBe(2);
  });
});
