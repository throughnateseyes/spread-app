import { computeLayout } from './layout';
import { MAYBE, carryCrop, compare, pairUp, type Tiny } from './photomatch';
import { picture } from './photosheet';
import { photoFields } from './repeat';
import { useStore } from './store';
import { bestCenter, subjectMap } from './subject';
import { collectAssetIds, walk } from './tree';
import type { AssetMeta, Doc, ImageNode } from './types';

// Swapping a row's photos for a better set of the same ones: drafts are laid out with what is on the
// listing page, and the sharp set arrives later under other names. Each photo is matched by what it
// shows (src/photomatch.ts) and keeps its crop, so nothing has to be placed again.

const SIDE = 72;
const cache = new Map<string, Tiny>();

async function tinyOf(id: string, meta: AssetMeta): Promise<Tiny | null> {
  const known = cache.get(id);
  if (known) return known;
  const pic = await picture(id).catch(() => null);
  if (!pic) return null;
  const k = SIDE / Math.max(pic.w, pic.h);
  const w = Math.max(8, Math.round(pic.w * k));
  const h = Math.max(8, Math.round(pic.h * k));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(pic.src, 0, 0, w, h);
  pic.close();
  const d = ctx.getImageData(0, 0, w, h).data;
  const px = new Float32Array(w * h);
  for (let i = 0; i < px.length; i++) px[i] = (0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2]) / 255;
  const tiny: Tiny = { w, h, px, ratio: meta.width && meta.height ? meta.width / meta.height : pic.w / pic.h };
  cache.set(id, tiny);
  return tiny;
}

/** Small pictures of many photos, a few at a time. */
async function tinies(ids: string[], assets: Doc['assets']): Promise<{ id: string; tiny: Tiny }[]> {
  const out: { id: string; tiny: Tiny }[] = [];
  for (let i = 0; i < ids.length; i += 8) {
    const got = await Promise.all(ids.slice(i, i + 8).map(async (id) => ({ id, tiny: assets[id] ? await tinyOf(id, assets[id]) : null })));
    for (const g of got) if (g.tiny) out.push({ id: g.id, tiny: g.tiny });
  }
  return out;
}

export interface SwapItem {
  /** The photo on the row now. */
  from: string;
  /** Its match in the new set, or null. */
  to: string | null;
  /** How alike the two are (1 = the same picture). */
  score: number;
  /** same: clearly the same picture. maybe: worth a look first. smaller: the same, but not as sharp. none: nothing like it. already: the new set holds this very file. */
  match: 'same' | 'maybe' | 'smaller' | 'none' | 'already';
  /** Slides it is on, from 0. */
  slides: number[];
  /** Layers showing it. */
  layers: number;
}

export interface SwapPlan {
  boardId: string;
  items: SwapItem[];
  /** New photos no layer asked for. */
  unused: string[];
  /** Email pictures that load from their own web address: the picture on the canvas isn't what is sent, so they're left. */
  linked: { id: string; name: string }[];
}

const linkedPicture = (d: Doc, id: string) => !!d.email?.imageUrls?.[id]?.trim();

/** The photos on a row, in slide order, with where they are. */
function photosOn(d: Doc): { id: string; slides: number[]; layers: number }[] {
  const layout = computeLayout(d.nodes);
  const found = new Map<string, { id: string; slides: number[]; layers: number; x: number }>();
  walk(d.nodes, (n) => {
    if (n.type !== 'image' || !n.assetId || linkedPicture(d, n.id)) return;
    const b = layout.get(n.id);
    const x = b?.x ?? 0;
    const slide = Math.max(0, Math.min(d.slides.length - 1, Math.floor((x + (b?.w ?? 0) / 2) / d.slideWidth)));
    const at = found.get(n.assetId) ?? { id: n.assetId, slides: [], layers: 0, x };
    at.layers++;
    at.x = Math.min(at.x, x);
    if (!at.slides.includes(slide)) at.slides.push(slide);
    found.set(n.assetId, at);
  });
  return [...found.values()].sort((a, b) => a.x - b.x).map(({ id, slides, layers }) => ({ id, slides: slides.sort((a, b) => a - b), layers }));
}

/** How many of a photo's pixels cover the part it shares with the other one, across. */
const sharedWidth = (m: AssetMeta, shared: number) => (m.width / m.height > shared ? m.height * shared : m.width);

/**
 * Finds each photo on the row in the new set. `sharper` keeps only bigger copies (looking through the
 * whole tray); a set the user chose may also be the same size, retouched.
 */
export async function planSwap(boardId: string, newIds: string[], opts: { sharper?: boolean } = {}): Promise<SwapPlan> {
  const d = useStore.getState().project.boards.find((b) => b.id === boardId);
  if (!d) throw new Error('That row is gone.');
  const on = photosOn(d);
  const onRow = new Set(on.map((p) => p.id));
  const linked: SwapPlan['linked'] = [];
  walk(d.nodes, (n) => void (n.type === 'image' && linkedPicture(d, n.id) && linked.push({ id: n.id, name: n.name })));
  const given = new Set(newIds);
  const wanted = [...given].filter((id) => d.assets[id]?.kind === 'image' && !onRow.has(id));

  const [from, all] = await Promise.all([tinies(on.map((p) => p.id), d.assets), tinies(wanted, d.assets)]);
  // The set may hold one picture twice (web and full size): the largest stands for both.
  all.sort((a, b) => d.assets[b.id].width * d.assets[b.id].height - d.assets[a.id].width * d.assets[a.id].height);
  const to: typeof all = [];
  const twins = new Set<string>();
  for (const c of all) {
    if (all.length <= 200 && to.some((k) => compare(k.tiny, c.tiny).score > 0.992)) twins.add(c.id);
    else to.push(c);
  }
  const bigger = (a: string, b: string, shared: number, by: number) => sharedWidth(d.assets[b], shared) >= sharedWidth(d.assets[a], shared) * by;
  const pairs = new Map(pairUp(from, to).map((p) => [p.from, p]));
  const items: SwapItem[] = on.map((p) => {
    const m = pairs.get(p.id);
    const base = { from: p.id, slides: p.slides, layers: p.layers };
    if (!m) return { ...base, to: null, score: 0, match: !opts.sharper && given.has(p.id) ? 'already' : 'none' };
    if (!bigger(p.id, m.to, m.shared, opts.sharper ? 1.05 : 0.98)) return opts.sharper ? { ...base, to: null, score: 0, match: 'none' } : { ...base, to: m.to, score: m.score, match: 'smaller' };
    return { ...base, to: m.to, score: m.score, match: m.sure ? 'same' : 'maybe' };
  });
  const taken = new Set(items.map((i) => i.to));
  return { boardId, items, unused: wanted.filter((id) => !taken.has(id) && !twins.has(id)), linked };
}

export interface SwapResult {
  /** Layers changed. */
  layers: number;
  /** Rows changed. */
  boards: string[];
  /** Where the new photo doesn't reach as far as the old one, so its crop slid a little. */
  moved: { boardId: string; slide: number }[];
  /** Finished rows that use the old photos, left as they are. */
  finished: string[];
}

/** Puts the new photos in, each layer showing the same part of the picture as before. One undo step. */
export async function applySwap(boardIds: string[], pairs: { from: string; to: string }[], add: AssetMeta[] = []): Promise<SwapResult> {
  const st = useStore.getState();
  const assets: Doc['assets'] = { ...st.project.boards[0].assets, ...Object.fromEntries(add.map((m) => [m.id, m])) };
  const swap = new Map(pairs.filter((p) => p.from !== p.to).map((p) => [p.from, p.to]));
  const how = new Map<string, { a: Tiny; b: Tiny; shared: number; same: boolean }>();
  const centers = new Map<string, Awaited<ReturnType<typeof subjectMap>>>();
  for (const [a, b] of swap) {
    if (!assets[a] || !assets[b]) throw new Error('One of those photos is no longer in the project.');
    const [x, y] = await Promise.all([tinyOf(a, assets[a]), tinyOf(b, assets[b])]);
    if (!x || !y) throw new Error(`Couldn't read ${assets[x ? b : a].name}.`);
    const m = compare(x, y);
    how.set(a, { a: x, b: y, shared: m.shared, same: m.score >= MAYBE });
    centers.set(b, await subjectMap(b));
  }

  const rows = useStore.getState().project.boards.filter((b) => boardIds.includes(b.id));
  const finished = rows.filter((b) => b.finished && [...collectAssetIds(b.nodes)].some((id) => swap.has(id))).map((b) => b.id);
  const layouts = new Map(rows.filter((b) => !b.finished).map((b) => [b.id, computeLayout(b.nodes)]));
  const done = new Set<string>();
  let layers = 0;
  const moved: SwapResult['moved'] = [];
  useStore.getState().changeProject((proj) => {
    for (const b of proj.boards)
      for (const m of add) {
        b.assets[m.id] = m;
        if (m.kind === 'image' && !b.assetOrder.includes(m.id)) b.assetOrder.push(m.id);
      }
    for (const b of proj.boards) {
      const layout = layouts.get(b.id);
      if (!layout) continue;
      walk(b.nodes, (n) => {
        if (n.type === 'frame' && n.repeat) {
          // The table behind a repeat names its photos too, or it would put the old ones back.
          for (const f of photoFields(n)) for (const r of n.repeat.rows) if (swap.has(r[f])) r[f] = swap.get(r[f])!;
        }
        if (n.type !== 'image' || !n.assetId || linkedPicture(b, n.id)) return;
        const to = swap.get(n.assetId);
        const h = how.get(n.assetId);
        if (!to || !h) return;
        const img = n as ImageNode;
        const box = layout.get(n.id);
        const slot = box && box.w > 0 && box.h > 0 ? box.w / box.h : n.w / Math.max(1, n.h);
        const map = centers.get(to);
        if (h.same) {
          const c = carryCrop(img.crop, slot, h.a.ratio, h.b.ratio, h.shared);
          img.crop = c.crop;
          if (c.moved && img.fit === 'fill') moved.push({ boardId: b.id, slide: Math.max(0, Math.min(b.slides.length - 1, Math.floor(((box?.x ?? 0) + (box?.w ?? 0) / 2) / b.slideWidth))) });
        } else {
          // Another picture altogether: the old crop means nothing, so start from its subject.
          const r = h.b.ratio;
          const win = r > slot ? { w: slot / r, h: 1 } : { w: 1, h: r / slot };
          img.crop = { zoom: 1, ...(map ? bestCenter(map, win, { x: 0, y: 0, w: 1, h: 1 }, { cx: 0.5, cy: 0.5 }) : { cx: 0.5, cy: 0.5 }) };
        }
        img.assetId = to;
        layers++;
        done.add(b.id);
      });
    }
  });
  return { layers, boards: [...done], moved, finished };
}

/** Other rows still being worked on that show any of these photos. */
export function rowsWith(ids: Iterable<string>, except: string): string[] {
  const want = new Set(ids);
  return useStore
    .getState()
    .project.boards.filter((b) => b.id !== except && !b.finished && [...collectAssetIds(b.nodes)].some((id) => want.has(id)))
    .map((b) => b.id);
}
