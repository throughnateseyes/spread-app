import { ensureThumb, getAsset, peekPreview, PRIORITY } from './assets';

// Where a photo's subject is, roughly, so a crop for a new shape lands on it. A tall Story crop of a
// landscape photo shows a third of its width; centering that on the middle of what the carousel
// showed can land on a blank wall beside the sofa. This reads a small copy of the photo (the
// thumbnail, about 64px across) and scores each spot by what draws the eye: edges and texture,
// color, and how far it stands out from the photo's average, with a gentle pull toward the middle.
// No model, no network: a few thousand pixels, a millisecond per photo.

export interface SubjectMap {
  w: number;
  h: number;
  /** Interest per cell, 0–1, row by row. */
  v: Float32Array;
}

const SIDE = 64;
const cache = new Map<string, SubjectMap | null>();

/** Reads the subject map for a photo (cached per asset). Null when it can't be read. */
export async function subjectMap(assetId: string): Promise<SubjectMap | null> {
  if (cache.has(assetId)) return cache.get(assetId)!;
  const map = await readMap(assetId).catch(() => null);
  cache.set(assetId, map);
  return map;
}

/** Subject maps for several photos at once. */
export async function subjectMaps(ids: Iterable<string>): Promise<Map<string, SubjectMap>> {
  const out = new Map<string, SubjectMap>();
  await Promise.all(
    [...new Set(ids)].map(async (id) => {
      const m = await subjectMap(id);
      if (m) out.set(id, m);
    }),
  );
  return out;
}

async function readMap(id: string): Promise<SubjectMap | null> {
  if (typeof document === 'undefined') return null;
  let src: CanvasImageSource | null = peekPreview(id);
  let close: (() => void) | null = null;
  if (!src) {
    await ensureThumb(id, PRIORITY.now);
    const blob = getAsset(id)?.thumbBlob;
    if (!blob || typeof createImageBitmap !== 'function') return null;
    const bmp = await createImageBitmap(blob);
    src = bmp;
    close = () => bmp.close();
  }
  const sw = (src as { width: number }).width;
  const sh = (src as { height: number }).height;
  if (!(sw > 0 && sh > 0)) return null;
  const s = SIDE / Math.max(sw, sh);
  const w = Math.max(4, Math.round(sw * s));
  const h = Math.max(4, Math.round(sh * s));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(src, 0, 0, w, h);
  close?.();
  return interest(ctx.getImageData(0, 0, w, h).data, w, h);
}

/** The interest map of RGBA pixels (exported for tests). */
export function interest(px: Uint8ClampedArray, w: number, h: number): SubjectMap {
  const n = w * h;
  const lum = new Float32Array(n);
  const sat = new Float32Array(n);
  let mr = 0;
  let mg = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    const r = px[i * 4];
    const g = px[i * 4 + 1];
    const b = px[i * 4 + 2];
    lum[i] = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    const hi = Math.max(r, g, b);
    const lo = Math.min(r, g, b);
    sat[i] = hi ? (hi - lo) / hi : 0;
    mr += r;
    mg += g;
    mb += b;
  }
  mr /= n;
  mg /= n;
  mb /= n;
  const at = (x: number, y: number) => lum[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
  const raw = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Sobel: edges and texture are where things are (furniture, faces, plants), not walls and sky.
      const gx = at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
      const gy = at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
      const edge = Math.min(1, Math.hypot(gx, gy) / 2);
      const i = y * w + x;
      const dr = px[i * 4] - mr;
      const dg = px[i * 4 + 1] - mg;
      const db = px[i * 4 + 2] - mb;
      const odd = Math.min(1, Math.sqrt(dr * dr + dg * dg + db * db) / 160);
      raw[i] = 0.55 * edge + 0.25 * odd + 0.2 * sat[i];
    }
  }
  // A 3×3 blur so one bright pixel doesn't win, then 0–1.
  const v = new Float32Array(n);
  let max = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      let k = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          s += raw[yy * w + xx];
          k++;
        }
      }
      v[y * w + x] = s / k;
      max = Math.max(max, s / k);
    }
  }
  if (max > 0) for (let i = 0; i < n; i++) v[i] /= max;
  return { w, h, v };
}

export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Where to center a crop window (`win`, as a share of the photo's width and height) so it holds the
 * most of the subject. The window stays inside `within` (what the source showed, as shares) wherever
 * it fits in it, and is pulled gently toward `prefer` (the source's own center) so a busy corner
 * doesn't beat a calm subject. Returns the center as shares of the photo, like a crop's cx/cy.
 */
export function bestCenter(map: SubjectMap, win: { w: number; h: number }, within: Region, prefer: { cx: number; cy: number }): { cx: number; cy: number } {
  const { w, h, v } = map;
  // Summed-area table for O(1) window sums.
  const sum = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += v[y * w + x];
      sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
    }
  }
  const box = (x0: number, y0: number, x1: number, y1: number) => sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0];

  const ww = Math.min(1, win.w);
  const wh = Math.min(1, win.h);
  // The range the window's center may take on each axis.
  const range = (size: number, lo: number, len: number, pref: number): [number, number] => {
    const half = size / 2;
    if (size >= len) {
      // Wider than what showed: center on what showed, kept inside the photo.
      const c = Math.min(1 - half, Math.max(half, lo + len / 2));
      return [c, c];
    }
    const a = Math.max(half, lo + half);
    const b = Math.min(1 - half, lo + len - half);
    return a <= b ? [a, b] : [Math.min(1 - half, Math.max(half, pref)), Math.min(1 - half, Math.max(half, pref))];
  };
  const [ax, bx] = range(ww, within.x, within.w, prefer.cx);
  const [ay, by] = range(wh, within.y, within.h, prefer.cy);
  const steps = 24;
  let best = { cx: Math.min(bx, Math.max(ax, prefer.cx)), cy: Math.min(by, Math.max(ay, prefer.cy)) };
  let bestScore = -Infinity;
  const total = box(0, 0, w, h) || 1;
  for (let i = 0; i <= (ax === bx ? 0 : steps); i++) {
    const cx = ax === bx ? ax : ax + ((bx - ax) * i) / steps;
    for (let j = 0; j <= (ay === by ? 0 : steps); j++) {
      const cy = ay === by ? ay : ay + ((by - ay) * j) / steps;
      const x0 = Math.max(0, Math.round((cx - ww / 2) * w));
      const x1 = Math.min(w, Math.max(x0 + 1, Math.round((cx + ww / 2) * w)));
      const y0 = Math.max(0, Math.round((cy - wh / 2) * h));
      const y1 = Math.min(h, Math.max(y0 + 1, Math.round((cy + wh / 2) * h)));
      // The share of the photo's interest inside, less a pull back toward the source's center.
      const score = box(x0, y0, x1, y1) / total - 0.35 * (Math.abs(cx - prefer.cx) + Math.abs(cy - prefer.cy));
      if (score > bestScore) {
        bestScore = score;
        best = { cx, cy };
      }
    }
  }
  return best;
}
