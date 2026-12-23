import { useStore } from './store';
import { computeLayout, type LayoutMap } from './layout';
import { absoluteBoxes } from './render';
import { collectAssetIds, cloneBoard, cloneWithNewIds, uid, walk } from './tree';
import type { Box, Doc, ImageNode, SceneNode, TextNode } from './types';

// The cover round: before a carousel is built, Claude makes a few different covers (each with its
// closing slide) as short rows of their own, sees them the size a phone and the profile grid show
// them, and the user picks. The picked pair then goes into the post in one step. Covers and closers
// are where posts were sent back; the photo slides between them rarely were.

/** A row that is still just a cover option: made as one, and nobody has built it out. */
export const isCoverOption = (b: Pick<Doc, 'coverOption' | 'slides'>) => !!b.coverOption && b.slides.length <= 2;

export interface CoverFacts {
  /** The biggest line on the cover and its size on the slide, in px. */
  lead: { text: string; px: number; font: string } | null;
  smallest: number | null;
  words: number;
  /** Share of the cover under photos, 0–100. */
  photoCover: number;
  /** The biggest photo on the cover. */
  photo: string | null;
  /** Where the lead sits: "bottom left". */
  at: string | null;
  /** Two photos side by side on one slide (0-based slides). */
  sideBySide: number[];
}

const clip = (b: Box, r: Box): Box => {
  const x = Math.max(b.x, r.x);
  const y = Math.max(b.y, r.y);
  return { x, y, w: Math.max(0, Math.min(b.x + b.w, r.x + r.w) - x), h: Math.max(0, Math.min(b.y + b.h, r.y + r.h) - y) };
};
const area = (b: Box) => b.w * b.h;

/** Share of `r` under the boxes, overlaps counted once (sampled on a grid). */
function covered(boxes: Box[], r: Box): number {
  const N = 40;
  let hit = 0;
  for (let i = 0; i < N; i++)
    for (let j = 0; j < N; j++) {
      const x = r.x + ((i + 0.5) * r.w) / N;
      const y = r.y + ((j + 0.5) * r.h) / N;
      if (boxes.some((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h)) hit++;
    }
  return hit / (N * N);
}

export function coverFacts(b: Doc, layout: LayoutMap = computeLayout(b.nodes)): CoverFacts {
  const abs = absoluteBoxes(b.nodes, layout);
  const W = b.slideWidth;
  const H = b.slideHeight;
  const texts: { n: TextNode; b: Box }[] = [];
  const photos: { n: ImageNode; b: Box }[] = [];
  walk(b.nodes, (n) => {
    if (!n.visible) return false;
    const box = abs.get(n.id);
    if (!box) return;
    if (n.type === 'text' && n.text.trim()) texts.push({ n, b: box });
    if (n.type === 'image' && n.assetId) photos.push({ n, b: box });
  });
  const slide = (i: number): Box => ({ x: i * W, y: 0, w: W, h: H });
  const on = <T extends { b: Box }>(list: T[], i: number) => list.filter((e) => area(clip(e.b, slide(i))) > 0.25 * area(e.b));
  const t = on(texts, 0);
  const top = [...t].sort((x, y) => y.n.fontSize - x.n.fontSize)[0];
  const pics = photos.filter((e) => area(clip(e.b, slide(0))) > 0);
  const main = [...pics].sort((x, y) => area(clip(y.b, slide(0))) - area(clip(x.b, slide(0))))[0];
  const sideBySide = b.slides
    .map((_, i) => i)
    .filter((i) => {
      const p = photos.map((e) => clip(e.b, slide(i))).filter((x) => area(x) > 0.08 * W * H && area(x) < 0.9 * W * H);
      return p.some((x, k) => p.slice(k + 1).some((y) => (x.x + x.w <= y.x + 2 || y.x + y.w <= x.x + 2) && Math.min(x.y + x.h, y.y + y.h) - Math.max(x.y, y.y) > 0.5 * Math.min(x.h, y.h)));
    });
  const third = (v: number, names: [string, string, string]) => names[v < 1 / 3 ? 0 : v < 2 / 3 ? 1 : 2];
  return {
    lead: top ? { text: top.n.text.trim().replace(/\s+/g, ' ').slice(0, 80), px: Math.round(top.n.fontSize), font: top.n.fontFamily } : null,
    smallest: t.length ? Math.round(Math.min(...t.map((e) => e.n.fontSize))) : null,
    words: t.reduce((s, e) => s + e.n.text.trim().split(/\s+/).length, 0),
    photoCover: Math.round(covered(pics.map((e) => e.b), slide(0)) * 100),
    photo: main?.n.assetId ?? null,
    at: top ? `${third((top.b.y + top.b.h / 2) / H, ['top', 'middle', 'bottom'])} ${top.n.align === 'center' ? 'center' : top.n.align === 'right' ? 'right' : third(top.b.x / W, ['left', 'center', 'right'])}` : null,
    sideBySide,
  };
}

/** Text smaller than this on a 1080px slide can't be read as a profile-grid tile (about 10px there). */
const GRID_LEAD = 80;
/** Below this on a 1080px slide, text is a strain at phone size. */
const PHONE_MIN = 28;

/** What a cover gets wrong that the layout check doesn't look for. */
export function coverProblems(f: CoverFacts, slideWidth: number): string[] {
  const k = 1080 / slideWidth;
  const out: string[] = [];
  if (!f.lead) out.push('The cover has no words: nothing says what the post is about.');
  else if (f.lead.px * k < GRID_LEAD) out.push(`The headline is ${f.lead.px}px: too small to read in the profile grid. Go to ${Math.ceil(GRID_LEAD / k)}px or more, with fewer words if it doesn't fit.`);
  if (f.smallest !== null && f.smallest * k < PHONE_MIN) out.push(`The smallest text on the cover is ${f.smallest}px, a strain on a phone. ${Math.ceil(PHONE_MIN / k)}px or more, or cut it.`);
  if (f.words > 22) out.push(`${f.words} words on the cover. It has one job, to stop the thumb: move the details to the next slide.`);
  if (f.photo && f.photoCover >= 75 && f.photoCover < 97) out.push(`The photo covers ${f.photoCover}% of the cover, so a strip is left empty. Fill the slide, or make the empty part a clear, deliberate panel.`);
  if (f.sideBySide.length) out.push('Two photos stand side by side on one slide: each is a thin strip on a phone. Use one full photo, or stack them top and bottom.');
  return out;
}

/** What makes two covers different to a person scrolling past, not to a file comparison. */
const TRAITS: { name: string; same: (a: CoverFacts, b: CoverFacts) => boolean }[] = [
  { name: 'photo', same: (a, b) => a.photo === b.photo },
  { name: 'headline', same: (a, b) => (a.lead?.text ?? '').toLowerCase() === (b.lead?.text ?? '').toLowerCase() },
  { name: 'type position', same: (a, b) => a.at === b.at },
  { name: 'typeface', same: (a, b) => a.lead?.font === b.lead?.font },
  { name: 'headline size', same: (a, b) => Math.abs(Math.log((a.lead?.px ?? 1) / (b.lead?.px ?? 1))) < 0.25 },
];

/** Pairs of options that are really one idea: at least four of the five traits match. */
export function tooAlike(list: { name: string; facts: CoverFacts }[]): string[] {
  const out: string[] = [];
  list.forEach((a, i) =>
    list.slice(i + 1).forEach((b) => {
      const differ = TRAITS.filter((t) => !t.same(a.facts, b.facts)).map((t) => t.name);
      if (differ.length <= 1) out.push(`"${a.name}" and "${b.name}" are the same cover${differ.length ? ` with a different ${differ[0]}` : ''}. Change the idea: another photo, another hook, or type somewhere else.`);
    }),
  );
  return out;
}

// ---------- putting a picked option into the post ----------

/** Which slide a top-level layer belongs to (by its middle). */
const slideAt = (box: Box, W: number, count: number) => Math.min(count - 1, Math.max(0, Math.floor((box.x + box.w / 2) / W)));

function layersOn(b: Doc, slide: number): { n: SceneNode; box: Box }[] {
  const layout = computeLayout(b.nodes);
  return b.nodes.flatMap((n) => {
    const box = layout.get(n.id);
    return box && slideAt(box, b.slideWidth, b.slides.length) === slide ? [{ n, box }] : [];
  });
}

const idsIn = (nodes: SceneNode[]) => {
  const out: string[] = [];
  walk(nodes, (n) => void out.push(n.id));
  return out;
};

export interface CoverSwap {
  parts: ('cover' | 'closer')[];
  /** Layers taken out of the post. */
  removed: string[];
  added: number;
}

/**
 * Puts an option's cover and/or closing slide into `to`, in place of the ones it has. Mutates `to`
 * (call it inside a store change). Throws, before touching anything, when a layer it would take out
 * also covers the next slide, or was edited by hand (`edited`) and `replaceEdited` isn't set.
 */
export function placeCover(from: Doc, to: Doc, parts: ('cover' | 'closer')[], opts: { edited?: Set<string>; replaceEdited?: boolean } = {}): CoverSwap {
  if (from.slideWidth !== to.slideWidth || from.slideHeight !== to.slideHeight) throw new Error(`The cover is ${from.slideWidth}×${from.slideHeight} and the post is ${to.slideWidth}×${to.slideHeight}. They must be the same size.`);
  const want = parts.filter((p) => p === 'cover' || from.slides.length > 1);
  if (!want.length) throw new Error(`"${from.name}" has no closing slide.`);
  const W = to.slideWidth;
  const last = to.slides.length - 1;
  // A one-slide post has no closing slide yet: it gets one.
  const newLast = want.includes('closer') && last === 0;
  const jobs = want.map((part) => ({ part, src: part === 'cover' ? 0 : from.slides.length - 1, dst: part === 'cover' ? 0 : newLast ? 1 : last }));
  const out = jobs.flatMap((j) => (j.part === 'closer' && newLast ? [] : layersOn(to, j.dst)));
  for (const j of jobs) {
    if (j.part === 'closer' && newLast) continue;
    for (const { n, box } of layersOn(to, j.dst)) {
      const spill = Math.max(j.dst * W - box.x, box.x + box.w - (j.dst + 1) * W);
      // Off the strip's own ends there is no slide to spoil.
      const intoNeighbor = (j.dst > 0 && j.dst * W - box.x > 8) || (j.dst < last && box.x + box.w - (j.dst + 1) * W > 8);
      if (intoNeighbor) throw new Error(`"${n.name}" runs ${Math.round(spill)}px from the ${j.part} onto the slide next to it, so replacing the ${j.part} would leave a hole there. Trim or move that layer first.`);
    }
  }
  const removedIds = new Set(idsIn(out.map((e) => e.n)));
  const touched = [...removedIds].filter((id) => opts.edited?.has(id));
  if (touched.length && !opts.replaceEdited) throw new Error(`The user edited ${touched.length} layer${touched.length === 1 ? '' : 's'} on the slide this would replace. Ask them first, then pass replaceEdited: true.`);

  const top = new Set(out.map((e) => e.n.id));
  to.nodes = to.nodes.filter((n) => !top.has(n.id));
  if (newLast) to.slides.push({ id: uid(), background: null });
  let added = 0;
  for (const j of jobs) {
    const bg = from.slides[j.src].background ?? from.background;
    to.slides[j.dst].background = bg === to.background ? null : bg;
    for (const { n } of layersOn(from, j.src)) {
      const c = cloneWithNewIds(n);
      c.x += (j.dst - j.src) * W;
      to.nodes.push(c);
      added++;
    }
  }
  for (const id of collectAssetIds(to.nodes)) if (!to.assets[id] && from.assets[id]) to.assets[id] = from.assets[id];
  return { parts: want, removed: out.map((e) => e.n.name), added };
}

/** Puts one row's cover and/or closing slide into another, as one undo step (the row menu and spread_use_cover). */
export function swapCover(fromId: string, toId: string, parts: ('cover' | 'closer')[] = ['cover', 'closer'], opts: { edited?: Set<string>; replaceEdited?: boolean } = { replaceEdited: true }): CoverSwap {
  const from = useStore.getState().project.boards.find((b) => b.id === fromId);
  if (!from) throw new Error('That cover is no longer in the project.');
  let done: CoverSwap | null = null;
  useStore.getState().changeProject((p) => {
    const to = p.boards.find((b) => b.id === toId);
    if (!to) throw new Error('That post is no longer in the project.');
    done = placeCover(from, to, parts, opts);
  });
  useStore.setState({ selection: [], editingTextId: null, croppingId: null });
  return done!;
}

/** A whole post started from an option: its cover first, its closing slide last, empty slides between. */
export function postFromCover(from: Doc, slides: number, name?: string): Doc {
  const b = cloneBoard(from, name ?? from.name.replace(/^cover\s*[:·-]?\s*/i, ''));
  delete b.coverOption;
  delete b.note;
  const had = b.slides.length;
  const count = Math.max(had, slides);
  if (had < 2 || count === had) {
    while (b.slides.length < count) b.slides.push({ id: uid(), background: null });
    return b;
  }
  const shift = (count - had) * b.slideWidth;
  for (const { n } of layersOn(b, had - 1)) n.x += shift;
  b.slides.splice(had - 1, 0, ...Array.from({ length: count - had }, () => ({ id: uid(), background: null })));
  return b;
}
