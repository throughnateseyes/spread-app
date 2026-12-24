import { getAsset, importImage } from './assets';
import { listingGone, parseListingPage, photoName, photoSources, isFloorPlan, type ListingFacts } from './email/listings';
import { captionProblems, factEdits, factsTable, type FactPlan, type FactsTable } from './facts';
import { computeLayout } from './layout';
import { nodeLink, setNodeLink } from './links';
import { fetchImage, fetchPage } from './platform';
import { photoFields } from './repeat';
import { normaliseSpans, remapSpans } from './richtext';
import { useStore } from './store';
import { bestCenter, subjectMaps } from './subject';
import { cloneBoard, findNode, walk } from './tree';
import type { AssetMeta, Doc, ListingInfo } from './types';

// Starting a post from a listing's link: its page gives the facts and the photos, and the row (often a
// copy of the last good post) takes them in, in one undo step. The words nobody can take off a page
// (the hook, the caption) are reported, not made up. The facts stay on the row, so a changed rent can
// be spotted before it goes out.

/** Reads a listing page. Throws in plain words when there's nothing to use. */
export async function readListingPage(url: string): Promise<ListingFacts> {
  const page = await fetchPage(url);
  const gone = listingGone(url, page.url);
  if (gone) throw new Error(gone);
  const f = parseListingPage(page.html, url);
  if (!f.address && !f.price && !f.photos.length) throw new Error('That page doesn’t look like a listing (no address, price or photos found).');
  return f;
}

export const infoOf = (f: ListingFacts): ListingInfo => ({
  url: f.url,
  address: f.address,
  unit: f.unit,
  price: f.price,
  beds: f.beds,
  baths: f.baths,
  sqft: f.sqft,
  neighborhood: f.neighborhood,
  city: f.city,
  unitFeatures: f.unitFeatures,
  buildingFeatures: f.buildingFeatures,
  available: f.available ?? null,
  readAt: Date.now(),
});

/** "12 Oak Street Unit 1". */
export const listingName = (f: Pick<ListingInfo, 'address' | 'unit' | 'url'>) => (f.address ? `${f.address}${f.unit ? ` Unit ${f.unit}` : ''}` : f.url);

const money = (n: number | null) => (n === null ? 'no price' : `$${n.toLocaleString('en-US')}`);

/** What the page says now that it didn't when the row was made, in plain words. */
export function listingChanges(was: ListingInfo, now: ListingFacts): string[] {
  const out: string[] = [];
  if (now.available === false && was.available !== false) out.push('It is off the market now.');
  if (now.available !== false && was.available === false) out.push('It is available again.');
  if (now.price !== was.price && !(now.price === null && now.available === false)) out.push(`Rent was ${money(was.price)}, now ${money(now.price)}.`);
  if (now.sqft !== was.sqft && now.sqft) out.push(`Size was ${was.sqft ? `${was.sqft} sq ft` : 'not listed'}, now ${now.sqft} sq ft.`);
  if (now.beds !== was.beds || now.baths !== was.baths) out.push(`Beds and baths were ${was.beds ?? '?'} and ${was.baths ?? '?'}, now ${now.beds ?? '?'} and ${now.baths ?? '?'}.`);
  return out;
}

// ---------- photos ----------

export interface ListingPhotos {
  metas: AssetMeta[];
  /** The floor plan's asset ids, among metas. */
  floorPlans: string[];
  skipped: string[];
}

/** Downloads the listing's photos in page order, each at the largest size its host has. */
export async function listingPhotos(f: ListingFacts, onProgress?: (done: number, total: number) => void): Promise<ListingPhotos> {
  const got = new Array<AssetMeta | null>(f.photos.length).fill(null);
  const skipped: string[] = [];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < f.photos.length) {
      const i = next++;
      const url = f.photos[i];
      let why = '';
      for (const src of photoSources(url)) {
        try {
          const r = await fetchImage(src);
          got[i] = (await importImage(new Blob([r.data as BlobPart], { type: r.type }), photoName(url), { source: { name: photoName(url) } })).meta;
          break;
        } catch (e) {
          why = (e as Error).message;
        }
      }
      if (!got[i]) skipped.push(`${photoName(url)} (${why})`);
      onProgress?.(++done, f.photos.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, f.photos.length) }, worker));
  const seen = new Set<string>();
  const metas: AssetMeta[] = [];
  const floorPlans: string[] = [];
  got.forEach((m, i) => {
    if (!m || seen.has(m.id)) return;
    seen.add(m.id);
    metas.push(m);
    if (isFloorPlan(f.photos[i])) floorPlans.push(m.id);
  });
  return { metas, floorPlans, skipped };
}

/** Pictures that are photos of the place: not a logo, an icon or anything small. */
function photoSlots(d: Doc): string[] {
  const layout = computeLayout(d.nodes);
  const found = new Map<string, number>();
  walk(d.nodes, (n) => {
    if (n.type !== 'image' || !n.assetId) return;
    const m = d.assets[n.assetId];
    const b = layout.get(n.id);
    if (!m || !b || b.w < d.slideWidth * 0.2 || /svg|gif/.test(m.mime) || /logo|icon|badge/i.test(`${n.name} ${m.name}`)) return;
    if (/png/.test(m.mime) && !isFloorPlan(m.name) && b.w < d.slideWidth * 0.5) return;
    if (d.email?.imageUrls?.[n.id]?.trim()) return;
    found.set(n.assetId, Math.min(found.get(n.assetId) ?? Infinity, d.kind === 'email' ? b.y : b.x));
  });
  return [...found].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

// ---------- the plan and the fill ----------

export interface ListingPlan extends FactPlan {
  table: FactsTable;
}

/** What filling this row from the listing would change. */
export function planListing(d: Doc, f: ListingFacts): ListingPlan {
  return { ...factEdits(d.nodes, f, d.listing), table: factsTable(f) };
}

export interface FillListing {
  /** Fill a copy of the row (named after the listing) and leave the row as it is. */
  copy?: boolean;
  /** Layer ids whose words stay as they are. */
  keep?: string[];
  photos?: ListingPhotos | null;
  /** Put the listing's photos where the old apartment's are, in page order. */
  place?: boolean;
}

export interface ListingResult {
  boardId: string;
  /** Same tree, so the ids in the plan are the row's own (a copy's when copy was set). */
  plan: ListingPlan;
  /** Photos put on the slides. */
  placed: number;
  /** Photos still showing the other apartment: there weren't enough new ones, or place was off. */
  oldPhotos: string[];
  /** Links that went to the old listing and now go to this one. */
  links: number;
  captionProblems: string[];
}

/** The part of a listing's address every listing on that site shares (https://site.com/listing/). */
const listingBase = (url: string) => {
  try {
    const u = new URL(url);
    const first = u.pathname.split('/').filter(Boolean);
    return first.length > 1 ? `${u.host.replace(/^www\./, '')}/${first[0]}/` : null;
  } catch {
    return null;
  }
};

/** Puts the listing's facts (and photos) on a row, or on a copy of it. One undo step. */
export async function fillFromListing(boardId: string, f: ListingFacts, opts: FillListing = {}): Promise<ListingResult> {
  const src = useStore.getState().project.boards.find((b) => b.id === boardId);
  if (!src) throw new Error('That row is gone.');
  if (src.finished && !opts.copy) throw new Error(`"${src.name}" is done, so it keeps its design. Fill a copy of it instead.`);
  // Built on a detached copy first, so a copy of the row and its edits land together.
  const d = cloneBoard(src, listingName(f));
  const ids = new Map<string, string>();
  const pairIds = (a: Doc['nodes'], b: Doc['nodes']) =>
    a.forEach((n, i) => {
      ids.set(n.id, b[i].id);
      const c = b[i];
      if (n.type === 'frame' && c.type === 'frame') pairIds(n.children, c.children);
    });
  pairIds(src.nodes, d.nodes);
  const keep = new Set((opts.keep ?? []).flatMap((id) => [id, ids.get(id) ?? id]));

  const target: Doc = opts.copy ? d : src;
  const plan = planListing(target, f);
  plan.edits = plan.edits.filter((e) => !keep.has(e.id));
  const metas = opts.photos?.metas ?? [];
  const floors = new Set(opts.photos?.floorPlans ?? []);
  const old = plan.same ? [] : photoSlots(target).filter((id) => !metas.some((m) => m.id === id));
  const swap = new Map<string, string>();
  if (opts.place && metas.length) {
    const rooms = metas.filter((m) => !floors.has(m.id)).map((m) => m.id);
    const plans = [...floors];
    for (const id of old) {
      const to = isFloorPlan(target.assets[id]?.name ?? '') ? plans.shift() : rooms.shift();
      if (to) swap.set(id, to);
    }
  }
  const maps = await subjectMaps(swap.values());
  const layout = computeLayout(target.nodes);
  const base = listingBase(f.url);
  let links = 0;
  let placed = 0;

  const write = (b: Doc) => {
    for (const e of plan.edits) {
      const n = findNode(b.nodes, e.id);
      if (n?.type !== 'text') continue;
      const before = n.text;
      n.text = e.to;
      n.spans = remapSpans(before, e.to, n.spans);
      n.spans = n.spans ? normaliseSpans(n) : undefined;
      if (!n.spans) delete n.spans;
    }
    // One listing link on the row, and it isn't this one: it followed the other apartment.
    const linked = new Set<string>();
    walk(b.nodes, (n) => {
      const l = nodeLink(n);
      if (l && base && listingBase(l) === base) linked.add(l);
    });
    if (!plan.several.length && linked.size === 1 && !linked.has(f.url))
      walk(b.nodes, (n) => {
        if (!linked.has(nodeLink(n) ?? '')) return;
        setNodeLink(n, f.url);
        links++;
      });
    walk(b.nodes, (n) => {
      if (n.type === 'frame' && n.repeat) for (const k of photoFields(n)) for (const r of n.repeat.rows) if (swap.has(r[k])) r[k] = swap.get(r[k])!;
      if (n.type !== 'image' || !n.assetId || !swap.has(n.assetId)) return;
      const to = swap.get(n.assetId)!;
      const m = metas.find((x) => x.id === to)!;
      const box = layout.get(n.id);
      const slot = box && box.h > 0 ? box.w / box.h : 1;
      const r = m.width / m.height;
      const win = r > slot ? { w: slot / r, h: 1 } : { w: 1, h: r / slot };
      const map = maps.get(to);
      n.assetId = to;
      n.crop = { zoom: 1, ...(map ? bestCenter(map, win, { x: 0, y: 0, w: 1, h: 1 }, { cx: 0.5, cy: 0.5 }) : { cx: 0.5, cy: 0.5 }) };
      placed++;
    });
    if (!plan.several.length) {
      b.listing = infoOf(f);
      // The caption was about the other apartment.
      if (!plan.same) delete b.caption;
    }
  };

  if (opts.copy) {
    delete d.note;
    write(d);
  }
  useStore.getState().changeProject((p) => {
    for (const b of [...p.boards, ...(opts.copy ? [d] : [])])
      for (const m of metas) {
        b.assets[m.id] = getAsset(m.id)?.meta ?? m;
        if (!b.assetOrder.includes(m.id)) b.assetOrder.push(m.id);
      }
    if (opts.copy) {
      p.boards.splice(p.boards.findIndex((b) => b.id === boardId) + 1, 0, d);
      p.activeBoardId = d.id;
    } else write(p.boards.find((b) => b.id === boardId)!);
  });
  const after = useStore.getState().project.boards.find((b) => b.id === target.id)!;
  return {
    boardId: target.id,
    plan,
    placed,
    oldPhotos: old.filter((id) => !swap.has(id)),
    links,
    captionProblems: after.caption ? captionProblems(after.caption, after.listing) : [],
  };
}
