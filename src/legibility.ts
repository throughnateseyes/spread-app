import { absoluteBoxes } from './render';
import { renderBackdrops } from './exporter';
import { textLines, type LayoutMap } from './layout';
import { hexRgb, luminance, type LintIssue } from './lint';
import { walk } from './tree';
import type { Box, Doc, SceneNode, TextNode } from './types';

// Contrast for text the plain check can't judge: text over a photo, a gradient or a see-through
// shape. The slides are drawn with every text layer hidden, then the pixels under each line of text
// are measured against the text's color. Busy photos are judged by their worst parts, not their
// average: a line that's readable on 90% of its length still loses the word over the bright window.

/** Pixels per slide pixel for the backdrop render: enough to see a line of body text, cheap to read. */
const SCALE_FOR = (w: number) => Math.min(0.5, 540 / w);
/** The share of a line's pixels allowed to fall below the target. */
const WORST = 0.1;

const r1 = (v: number) => Math.round(v * 10) / 10;
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const contains = (o: Box, p: { x: number; y: number }) => p.x >= o.x && p.x <= o.x + o.w && p.y >= o.y && p.y <= o.y + o.h;

const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

interface Probe {
  n: TextNode;
  page: number;
  /** Line boxes in slide-local px (where the glyphs actually are). */
  lines: Box[];
  large: boolean;
}

/** Text layers whose background isn't one flat, opaque color. */
function probes(doc: Doc, layout: LayoutMap): Probe[] {
  const W = doc.slideWidth;
  const N = doc.slides.length;
  const abs = absoluteBoxes(doc.nodes, layout);
  const all: { n: SceneNode; b: Box; z: number }[] = [];
  walk(doc.nodes, (n) => {
    if (!n.visible) return false;
    const b = abs.get(n.id);
    if (b) all.push({ n, b, z: all.length });
  });
  const print = doc.kind === 'document' && doc.page?.units !== 'px';
  const out: Probe[] = [];
  for (const e of all) {
    if (e.n.type !== 'text' || !e.n.text.trim()) continue;
    const n = e.n;
    const b = e.b;
    const behind = all.filter((u) => u.z < e.z && u.n.type !== 'text' && overlaps(u.b, b));
    if (!behind.length) continue;
    const flat = (u: (typeof behind)[number]) => {
      const k = u.n;
      if (k.type !== 'rect' && k.type !== 'ellipse' && k.type !== 'frame') return false;
      if (k.backdropBlur) return false;
      const f = k.fill;
      return !f || (f.kind === 'solid' && ((hexRgb(f.color)?.[3] ?? 1) > 0.9 || (hexRgb(f.color)?.[3] ?? 1) === 0) && k.opacity > 0.9);
    };
    // Everything behind it is one flat color (or an empty frame): the plain check covers that.
    if (behind.every(flat)) continue;
    // On an opaque card that covers the whole text (over a photo, say): also the plain check's.
    const top = behind[behind.length - 1];
    if (flat(top) && top.b.x <= b.x && top.b.y <= b.y && top.b.x + top.b.w >= b.x + b.w && top.b.y + top.b.h >= b.y + b.h && 'fill' in top.n && top.n.fill) continue;
    const c = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    const page = Math.min(N - 1, Math.max(0, Math.floor(c.x / W)));
    const lh = n.fontSize * n.lineHeight;
    const lines = textLines(n, b.w)
      .map((l, i) => {
        const w = Math.min(b.w, l.width);
        const x = n.align === 'center' ? b.x + (b.w - w) / 2 : n.align === 'right' ? b.x + b.w - w : b.x;
        // The glyphs sit in the middle of the line box: skip the leading above and below.
        const pad = Math.max(0, (lh - n.fontSize) / 2) + n.fontSize * 0.12;
        return { x: x - page * W, y: b.y + i * lh + pad, w, h: Math.max(1, lh - 2 * pad) };
      })
      .filter((l) => l.w > 1 && l.y < b.y + b.h);
    if (!lines.length) continue;
    const large = print ? n.fontSize >= 18 || (n.fontSize >= 14 && n.fontWeight >= 700) : n.fontSize >= 48 || (n.fontSize >= 38 && n.fontWeight >= 700);
    out.push({ n, page, lines, large });
  }
  return out;
}

/** Luminances of the backdrop pixels under a text's lines (transparent parts show the page color). */
function backdrop(img: ImageData, k: number, lines: Box[], bg: [number, number, number]): number[] {
  const lums: number[] = [];
  for (const l of lines) {
    const x0 = Math.max(0, Math.floor(l.x * k));
    const x1 = Math.min(img.width, Math.ceil((l.x + l.w) * k));
    const y0 = Math.max(0, Math.floor(l.y * k));
    const y1 = Math.min(img.height, Math.ceil((l.y + l.h) * k));
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const i = (y * img.width + x) * 4;
        const a = img.data[i + 3] / 255;
        const px = [0, 1, 2].map((c) => img.data[i + c] * a + bg[c] * (1 - a));
        lums.push(luminance([px[0], px[1], px[2], 1]));
      }
  }
  return lums;
}

/** The contrast ratio a text luminance reaches over all but the worst `q` share of the backdrop. */
function reach(lums: number[], text: number, q = WORST): number {
  const rs = lums.map((l) => ratio(l, text)).sort((a, b) => a - b);
  return rs[Math.min(rs.length - 1, Math.floor(rs.length * q))];
}

const hex = (rgb: number[]) => '#' + rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('').toUpperCase();

/**
 * The same color, darkened (on a light backdrop) or lightened (on a dark one) just enough to pass:
 * keeps a brand or accent color instead of falling back to black or white. Null if it would have to
 * go most of the way to black or white anyway.
 */
function shadeThatPasses(rgb: [number, number, number], lums: number[], target: number): { hex: string; ratio: number; darker: boolean } | null {
  // White, black and grays have no "same color" to keep.
  if (Math.max(...rgb) - Math.min(...rgb) < 30) return null;
  const sorted = [...lums].sort((a, b) => a - b);
  // Text darker than most of its backdrop gets darker still; lighter text gets lighter.
  const darken = luminance([rgb[0], rgb[1], rgb[2], 1]) < sorted[Math.floor(sorted.length / 2)];
  for (let t = 0.05; t <= 0.6 + 1e-9; t += 0.05) {
    const mix = rgb.map((c) => (darken ? c * (1 - t) : c + (255 - c) * t)) as [number, number, number];
    const r = reach(lums, luminance([mix[0], mix[1], mix[2], 1]));
    if (r >= target) return { hex: hex(mix), ratio: r, darker: darken };
  }
  return null;
}

/**
 * Contrast issues for text over photos, gradients and see-through shapes on the active board.
 * Needs the live canvas (it renders); returns [] for emails and boards with no such text.
 */
export async function lintPhotoContrast(doc: Doc, layout: LayoutMap): Promise<LintIssue[]> {
  if (doc.kind === 'email') return [];
  const list = probes(doc, layout);
  if (!list.length) return [];
  const hide = new Set<string>();
  walk(doc.nodes, (n) => {
    if (n.type === 'text') hide.add(n.id);
  });
  const k = SCALE_FOR(doc.slideWidth);
  const pages = [...new Set(list.map((p) => p.page))].sort((a, b) => a - b);
  const shots = await renderBackdrops(pages, hide, k);
  const issues: LintIssue[] = [];
  const label = (n: TextNode) => (n.key ? `"${n.key}"` : `"${n.text.slice(0, 32).replace(/\n/g, ' ')}${n.text.length > 32 ? '…' : ''}"`);
  for (const p of list) {
    const img = shots.get(p.page);
    const fill = hexRgb(p.n.fill);
    if (!img || !fill) continue;
    const bgHex = hexRgb(doc.slides[p.page]?.background ?? doc.background) ?? [255, 255, 255, 1];
    const lums = backdrop(img, k, p.lines, [bgHex[0], bgHex[1], bgHex[2]]);
    if (lums.length < 4) continue;
    const textLum = luminance(fill);
    const worst = reach(lums, textLum);
    const target = p.large ? 3 : 4.5;
    if (worst >= target) continue;
    // A shadow lifts text off a busy photo; only call it out when it's well short even so.
    const helped = !!p.n.shadow;
    if (helped && worst >= target * 0.6) continue;
    const median = reach(lums, textLum, 0.5);
    const mean = lums.reduce((s, v) => s + v, 0) / lums.length;
    const busy = Math.sqrt(lums.reduce((s, v) => s + (v - mean) ** 2, 0) / lums.length);
    const white = reach(lums, 1);
    const black = reach(lums, 0);
    const shade = shadeThatPasses([fill[0], fill[1], fill[2]], lums, target);
    const swap = white >= target && white > black ? 'white' : black >= target ? 'black' : null;
    const fixes = [
      shade && `${shade.hex}, a ${shade.darker ? 'darker' : 'lighter'} shade of the same color, reaches ${r1(shade.ratio)}:1`,
      !shade && swap && `${swap} text would reach ${r1(swap === 'white' ? white : black)}:1 here`,
      'put a scrim or gradient behind it',
      busy > 0.12 ? 'move it to a calmer part of the photo (this area is busy)' : null,
    ].filter(Boolean);
    issues.push({
      severity: 'warn',
      rule: 'photo-contrast',
      message: `${label(p.n)} sits on a picture or gradient: ${r1(worst)}:1 contrast over its worst tenth (median ${r1(median)}:1); aim for ${target}:1${helped ? ' even with its shadow' : ''}. Fix: ${fixes.join(', or ')}.`,
      page: p.page,
      ids: [p.n.id],
      keys: [p.n.key ?? null],
    });
  }
  return issues;
}
