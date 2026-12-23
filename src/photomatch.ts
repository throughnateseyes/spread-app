// Is this the same photo? Pure: small grey pictures in, scores out (scripts/test-photomatch.mjs).
//
// A draft is laid out with whatever photos were at hand (off the listing page, 1600px); the sharp set
// arrives later under other names, sometimes in another shape (3:2 originals of 16:9 crops). So photos
// are compared by what they show, and the crop each one had is carried over to the new shape.

/** A photo as a small grid of luminance (0–1), row by row. */
export interface Tiny {
  w: number;
  h: number;
  px: Float32Array;
  /** Width ÷ height of the photo itself (the grid is rounded). */
  ratio: number;
}

export interface Crop {
  zoom: number;
  cx: number;
  cy: number;
}

export interface Match {
  /** 1 = the same picture. */
  score: number;
  /** The shape both photos share: one of them, trimmed to the other's shape around its centre. */
  shared: number;
}

/** The centred part of a photo of `ratio` that has the shape `c`, as shares of the photo. */
const part = (ratio: number, c: number) => (ratio > c ? { w: c / ratio, h: 1 } : { w: 1, h: ratio / c });

const GRID = 28;

/** The part of a photo with shape `c`, sampled to GRID × GRID, zero mean and unit length. */
function sample(t: Tiny, c: number): Float32Array | null {
  const p = part(t.ratio, c);
  const out = new Float32Array(GRID * GRID);
  let sum = 0;
  for (let j = 0; j < GRID; j++)
    for (let i = 0; i < GRID; i++) {
      const x = Math.max(0, Math.min(t.w - 1, (0.5 + ((i + 0.5) / GRID - 0.5) * p.w) * t.w - 0.5));
      const y = Math.max(0, Math.min(t.h - 1, (0.5 + ((j + 0.5) / GRID - 0.5) * p.h) * t.h - 0.5));
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const x1 = Math.min(t.w - 1, x0 + 1);
      const y1 = Math.min(t.h - 1, y0 + 1);
      const fx = x - x0;
      const fy = y - y0;
      const v = (t.px[y0 * t.w + x0] * (1 - fx) + t.px[y0 * t.w + x1] * fx) * (1 - fy) + (t.px[y1 * t.w + x0] * (1 - fx) + t.px[y1 * t.w + x1] * fx) * fy;
      out[j * GRID + i] = v;
      sum += v;
    }
  const mean = sum / out.length;
  let len = 0;
  for (let i = 0; i < out.length; i++) {
    out[i] -= mean;
    len += out[i] * out[i];
  }
  if (len < 1e-4) return null; // a blank picture matches nothing
  const k = 1 / Math.sqrt(len);
  for (let i = 0; i < out.length; i++) out[i] *= k;
  return out;
}

/** How alike two photos are, whatever their size, brightness or trimmed edges. */
export function compare(a: Tiny, b: Tiny): Match {
  let best: Match = { score: -1, shared: a.ratio };
  const shapes = Math.abs(a.ratio / b.ratio - 1) < 0.01 ? [a.ratio] : [a.ratio, b.ratio];
  for (const c of shapes) {
    const x = sample(a, c);
    const y = sample(b, c);
    if (!x || !y) continue;
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * y[i];
    if (s > best.score) best = { score: s, shared: c };
  }
  return best;
}

/** From here up it's the same picture. */
export const SURE = 0.93;
/** From here up it's worth showing: maybe the same picture retouched, maybe the same room again. */
export const MAYBE = 0.8;

export interface Pair {
  from: string;
  to: string;
  score: number;
  shared: number;
  /** Clearly the same picture, and no other candidate comes close. */
  sure: boolean;
}

/** The best partner for each photo, each new photo used once, best matches first. */
export function pairUp(from: { id: string; tiny: Tiny }[], to: { id: string; tiny: Tiny }[]): Pair[] {
  const all: Pair[] = [];
  for (const a of from) {
    const scored = to.filter((b) => b.id !== a.id).map((b) => ({ b, m: compare(a.tiny, b.tiny) }));
    scored.sort((x, y) => y.m.score - x.m.score);
    scored.forEach(({ b, m }, i) => {
      if (m.score < MAYBE) return;
      const next = scored[i === 0 ? 1 : 0]?.m.score ?? -1;
      all.push({ from: a.id, to: b.id, score: Math.round(m.score * 1000) / 1000, shared: m.shared, sure: m.score >= SURE && m.score - next > 0.015 });
    });
  }
  all.sort((x, y) => y.score - x.score);
  const usedFrom = new Set<string>();
  const usedTo = new Set<string>();
  return all.filter((p) => {
    if (usedFrom.has(p.from) || usedTo.has(p.to)) return false;
    usedFrom.add(p.from);
    usedTo.add(p.to);
    return true;
  });
}

/**
 * The crop that shows the same part of the new photo as `crop` did of the old one, in a slot of shape
 * `slot`. `shared` is the shape the two have in common (from compare). `moved`: the new photo doesn't
 * reach as far as the old one there, so the crop had to slide or tighten to stay inside it.
 */
export function carryCrop(crop: Crop, slot: number, oldRatio: number, newRatio: number, shared: number): { crop: Crop; moved: boolean } {
  const a = part(oldRatio, shared);
  const b = part(newRatio, shared);
  const zoom = Math.max(1, crop.zoom);
  // The window on the old photo, kept inside it as the canvas does.
  const win = part(oldRatio, slot);
  const w = win.w / zoom;
  const h = win.h / zoom;
  const inside = (v: number, half: number) => Math.max(half, Math.min(1 - half, v));
  const ox = inside(crop.cx, w / 2);
  const oy = inside(crop.cy, h / 2);
  const cx = 0.5 + ((ox - 0.5) / a.w) * b.w;
  const cy = 0.5 + ((oy - 0.5) / a.h) * b.h;
  const full = part(newRatio, slot);
  const want = full.w / ((w / a.w) * b.w);
  const z = Math.max(1, want);
  const x = inside(cx, full.w / z / 2);
  const y = inside(cy, full.h / z / 2);
  const r = (v: number) => Math.round(v * 10000) / 10000;
  return { crop: { zoom: Math.abs(z - 1) < 0.002 ? 1 : r(z), cx: r(x), cy: r(y) }, moved: want < 0.98 || Math.abs(x - cx) > 0.01 || Math.abs(y - cy) > 0.01 };
}
