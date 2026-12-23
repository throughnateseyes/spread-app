import { ensureThumb, getAsset, peekPreview, PRIORITY } from './assets';
import { bestCenter, subjectMap } from './subject';
import { SOFT_SCALE } from './sharpness';
import type { AssetMeta } from './types';

// What the photos look like, for Claude: numbered contact sheets it can see, and what it can't read
// off a small picture (is it big enough to fill a slide, and where is there room for type). Choosing a
// cover photo from file names is guessing; every post starts by looking.

const COLS = 5;
const CELL_W = 304;
const CELL_H = 228;
const GAP = 8;
/** Photos on one sheet. */
export const SHEET_PHOTOS = 25;

/** A small canvas of a photo (its preview or stored thumbnail), or null when it can't be read. */
export async function picture(id: string): Promise<{ src: CanvasImageSource; w: number; h: number; close: () => void } | null> {
  const p = peekPreview(id);
  if (p) return { src: p, w: p.width, h: p.height, close: () => {} };
  await ensureThumb(id, PRIORITY.now);
  const blob = getAsset(id)?.thumbBlob;
  if (!blob) return null;
  const b = await createImageBitmap(blob);
  return { src: b, w: b.width, h: b.height, close: () => b.close() };
}

/** Draws the photos on one sheet, each with its tray number. Returns a JPEG as base64. */
export async function contactSheet(photos: { id: string; n: number }[]): Promise<{ mime: string; base64: string; width: number; height: number }> {
  const rows = Math.ceil(photos.length / COLS);
  const cols = Math.min(COLS, photos.length);
  const c = document.createElement('canvas');
  c.width = GAP + cols * (CELL_W + GAP);
  c.height = GAP + rows * (CELL_H + GAP);
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  await Promise.all(
    photos.map(async (p, i) => {
      const x = GAP + (i % COLS) * (CELL_W + GAP);
      const y = GAP + Math.floor(i / COLS) * (CELL_H + GAP);
      ctx.fillStyle = '#ececec';
      ctx.fillRect(x, y, CELL_W, CELL_H);
      const pic = await picture(p.id).catch(() => null);
      if (pic) {
        const k = Math.min(CELL_W / pic.w, CELL_H / pic.h);
        const w = pic.w * k;
        const h = pic.h * k;
        ctx.drawImage(pic.src, x + (CELL_W - w) / 2, y + (CELL_H - h) / 2, w, h);
        pic.close();
      }
      const label = String(p.n);
      ctx.font = '600 22px Helvetica, Arial, sans-serif';
      const lw = ctx.measureText(label).width + 16;
      ctx.fillStyle = 'rgba(0,0,0,0.82)';
      ctx.fillRect(x, y, lw, 32);
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x + 8, y + 17);
    }),
  );
  return { mime: 'image/jpeg', base64: c.toDataURL('image/jpeg', 0.82).split(',')[1], width: c.width, height: c.height };
}

export interface PhotoRead {
  /** The crop center (shares of the photo) that keeps the subject when it fills one slide. */
  crop: { cx: number; cy: number };
  /** Bands of the full-slide crop with room for type, quietest first, with the text color that reads there. */
  room: { band: 'top' | 'middle' | 'bottom'; text: 'white' | 'dark'; /** Some detail behind the type: darken or lighten that end softly. */ shade?: true }[];
}

/** A band is quiet when neighboring pixels differ by less than this on average (0–1 luminance). */
const QUIET = 0.022;
/** Up to this, large type still works with a soft shade under it (a facade against the sky). */
const FAIR = 0.045;

/** Reads the crop a photo gets when it fills a slide of `ratio` (width ÷ height). */
export async function readPhoto(id: string, ratio: number): Promise<PhotoRead | null> {
  const map = await subjectMap(id);
  const pic = await picture(id).catch(() => null);
  if (!map || !pic) return null;
  const r = pic.w / pic.h;
  const win = r > ratio ? { w: ratio / r, h: 1 } : { w: 1, h: r / ratio };
  const at = bestCenter(map, win, { x: 0, y: 0, w: 1, h: 1 }, { cx: 0.5, cy: 0.5 });
  const W = 72;
  const H = Math.round(W / ratio);
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(pic.src, (at.cx - win.w / 2) * pic.w, (at.cy - win.h / 2) * pic.h, win.w * pic.w, win.h * pic.h, 0, 0, W, H);
  pic.close();
  const px = ctx.getImageData(0, 0, W, H).data;
  return { crop: { cx: Math.round(at.cx * 1000) / 1000, cy: Math.round(at.cy * 1000) / 1000 }, room: quietBands(px, W, H) };
}

/** The thirds of a slide quiet enough for type (exported for tests). */
export function quietBands(px: Uint8ClampedArray, w: number, h: number): PhotoRead['room'] {
  const lum = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    return (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) / 255;
  };
  const out: (PhotoRead['room'][number] & { d: number })[] = [];
  (['top', 'middle', 'bottom'] as const).forEach((band, b) => {
    const y0 = Math.floor((b * h) / 3);
    const y1 = Math.floor(((b + 1) * h) / 3);
    let diff = 0;
    let sum = 0;
    let n = 0;
    for (let y = y0; y < y1 - 1; y++)
      for (let x = 0; x < w - 1; x++) {
        const v = lum(x, y);
        diff += (Math.abs(v - lum(x + 1, y)) + Math.abs(v - lum(x, y + 1))) / 2;
        sum += v;
        n++;
      }
    const d = diff / n;
    if (d < FAIR) out.push({ band, text: sum / n > 0.55 ? 'dark' : 'white', ...(d >= QUIET ? { shade: true as const } : {}), d });
  });
  return out.sort((a, b) => a.d - b.d).map(({ d: _d, ...r }) => r);
}

export type Fit = 'sharp' | 'slightly soft' | 'too small';

/** How a photo holds up filling a W×H slide, or a spread across two. */
export function fillsSlide(meta: Pick<AssetMeta, 'width' | 'height'>, W: number, H: number): { one: Fit; two: Fit; scale: number } {
  const at = (w: number) => Math.max(w / meta.width, H / meta.height);
  const say = (k: number): Fit => (k <= SOFT_SCALE ? 'sharp' : k <= 1.5 ? 'slightly soft' : 'too small');
  return { one: say(at(W)), two: say(at(W * 2)), scale: Math.round(at(W) * 100) / 100 };
}
