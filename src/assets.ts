import { decodeBitmap } from './decode';
import { useEffect, useSyncExternalStore } from 'react';
import type { AssetMeta } from './types';
import { uid } from './tree';

// Asset registry: the binary side of the document. Doc only stores AssetMeta; blobs, decoded
// previews and thumbnails live here, keyed by asset id.
//
// Memory strategy: every photo's compressed bytes (its Blob) stay in memory, available
// synchronously, so saving, export and every other reader of the bytes works as it always did. The
// DECODED pictures are lazy and evictable:
// - the preview (≤ PREVIEW_MAX px) is decoded on demand (`ensurePreview`, or `setViewWants` from the
//   canvas for the rows near the view) through a small queue, nearest first, and dropped again
//   under a memory budget (least recently drawn first, never what is near the view or pinned);
// - the thumbnail (≤ THUMB_MAX px JPEG) comes from the project file when it has one, else it is
//   made lazily the first time something needs it and saved with the project next time.
// Full resolution is decoded only during export (loadFull). New imports are de-duplicated and
// capped on the way in (see "import policy" below).

export const PREVIEW_MAX = 1800;
export const THUMB_MAX = 320;
export const THUMB_QUALITY = 0.8;
/** Decoded preview memory (previews + their mip levels and baked adjustment copies) kept at most. */
export const PREVIEW_BUDGET_BYTES = 600 * 1024 * 1024;
/** Decodes running at once. Each one is off the UI thread except a short copy onto a canvas. */
export const DECODE_CONCURRENCY = 3;
/** Decoded thumbnails kept for drawing placeholders (they are tiny; this is a few hundred). */
const THUMB_BITMAP_BUDGET = 48 * 1024 * 1024;

/** Queue priorities: lower runs first. */
export const PRIORITY = {
  /** Someone is waiting on it (an export, the crop overlay). */
  now: -10,
  /** On a row inside the viewport. */
  visible: 0,
  /** A photo tray cell on screen. */
  tray: 1,
  /** Rows near the view but off screen start here, plus their distance in viewports. */
  near: 2,
  /** Work nobody is looking at yet (Rows tab pictures). */
  background: 100,
} as const;

export interface AssetRecord {
  meta: AssetMeta;
  blob: Blob;
  /**
   * The decoded on-canvas picture, or undefined while it isn't decoded (it is dropped again under the
   * memory budget). Read it without triggering work; `ensurePreview` / `requestPreview` decode it.
   */
  preview?: HTMLCanvasElement;
  /** The small JPEG picture (THUMB_MAX), once known: read from the file or made lazily. */
  thumbBlob?: Blob;
  /** Object URL of `thumbBlob`. */
  thumbUrl?: string;
  /** `thumbBlob` came from the project file (or has been saved since). */
  thumbStored?: boolean;
}

const registry = new Map<string, AssetRecord>();

export function getAsset(id: string): AssetRecord | undefined {
  return registry.get(id);
}

export function allAssets(): AssetRecord[] {
  return [...registry.values()];
}

/** The preview canvas if it is decoded, else null. Never starts any work. */
export function peekPreview(id: string | null | undefined): HTMLCanvasElement | null {
  return (id && registry.get(id)?.preview) || null;
}

export function hasPreview(id: string): boolean {
  return !!registry.get(id)?.preview;
}

// ---------- change notifications (batched) ----------
// Pictures arriving (previews, thumbnails) bump one version, at most every NOTIFY_MS, so thirty
// photos decoding in a burst cause a couple of redraws, not thirty.

const NOTIFY_MS = 40;
const listeners = new Set<() => void>();
let version = 0;
let notifyTimer: ReturnType<typeof setTimeout> | null = null;

function changed() {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    version++;
    for (const l of [...listeners]) l();
  }, NOTIFY_MS);
}

/** Calls `fn` (batched) whenever decoded pictures or thumbnails arrive. Returns the unsubscribe. */
export function subscribeAssets(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Increases whenever pictures or thumbnails arrive (for useSyncExternalStore). */
export const assetsVersion = () => version;

// ---------- caches derived from a preview (mips, baked adjustments, effect results) ----------

/** A cache keyed by a preview canvas (render.ts, effects.ts). Eviction asks it to let go of one. */
export interface DerivedCache {
  /** Bytes it holds for this source. */
  bytes(src: object): number;
  /** Drop (and free) everything made from this source. */
  release(src: object): void;
}
const derived: DerivedCache[] = [];
export function registerDerivedCache(c: DerivedCache) {
  derived.push(c);
}
/** A derived cache grew: re-check the budget soon. */
export function noteDerivedGrowth() {
  scheduleBudget();
}

function releaseDerived(src: object) {
  for (const c of derived) c.release(src);
}

// ---------- use tracking: what is drawn, near, pinned ----------

/** When each photo was last drawn or asked for (performance.now()). Least recent is evicted first. */
const lastUsed = new Map<string, number>();
/** Previews that must not be evicted right now (export, crop, overlay), by pin count. */
const pins = new Map<string, number>();
/** Photos on the rows near the view (the canvas's latest `setViewWants`). Never evicted. */
let nearIds = new Set<string>();
/** Photos whose bytes couldn't be decoded: not retried until the bytes change. */
const failed = new Set<string>();

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** The canvas drew this photo (with its preview, a thumbnail or a placeholder). Cheap; call per draw. */
export function markDrawn(id: string) {
  lastUsed.set(id, now());
}

/** Keeps these previews from being evicted until the returned function is called. */
export function pinPreviews(ids: Iterable<string>): () => void {
  const list = [...new Set(ids)];
  for (const id of list) pins.set(id, (pins.get(id) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (const id of list) {
      const n = (pins.get(id) ?? 1) - 1;
      if (n > 0) pins.set(id, n);
      else pins.delete(id);
    }
    scheduleBudget();
  };
}

// ---------- the decode queue ----------

type JobKind = 'preview' | 'thumb';

interface Job {
  key: string;
  id: string;
  kind: JobKind;
  priority: number;
  seq: number;
  /** Soft requesters still interested (canvas rows, tray cells). */
  refs: number;
  /** Someone awaits it: never cancelled. */
  hard: boolean;
  running: boolean;
  promise: Promise<void>;
  resolve: () => void;
}

const jobs = new Map<string, Job>();
let running = 0;
let seqNo = 0;

function addJob(id: string, kind: JobKind, priority: number, hard: boolean): Job {
  const key = `${kind}:${id}`;
  const had = jobs.get(key);
  if (had) {
    if (!had.running) had.priority = Math.min(had.priority, priority);
    if (hard) had.hard = true;
    else had.refs++;
    return had;
  }
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  const job: Job = { key, id, kind, priority, seq: seqNo++, refs: hard ? 0 : 1, hard, running: false, promise, resolve };
  jobs.set(key, job);
  schedulePump();
  return job;
}

/** Starts work after the current batch of requests is in, so the nearest of them goes first. */
let pumpQueued = false;
function schedulePump() {
  if (pumpQueued) return;
  pumpQueued = true;
  queueMicrotask(() => {
    pumpQueued = false;
    pump();
  });
}

/** A soft requester lost interest: a job nobody else wants is dropped before it starts. */
function releaseJob(job: Job) {
  if (job.hard) return;
  job.refs--;
  if (job.refs <= 0 && !job.running && jobs.get(job.key) === job) {
    jobs.delete(job.key);
    job.resolve();
  }
}

/** Starts the best waiting jobs (lowest priority, then oldest) while there is room. */
function pump() {
  while (running < DECODE_CONCURRENCY) {
    let best: Job | undefined;
    for (const j of jobs.values()) {
      if (j.running) continue;
      if (!best || j.priority < best.priority || (j.priority === best.priority && j.seq < best.seq)) best = j;
    }
    if (!best) return;
    start(best);
  }
}

function start(job: Job) {
  job.running = true;
  running++;
  const work = job.kind === 'preview' ? decodePreview(job.id) : makeThumb(job.id);
  void work
    .catch((e) => {
      failed.add(job.id);
      console.warn(`Couldn't decode ${registry.get(job.id)?.meta.name ?? job.id}`, e);
    })
    .finally(() => {
      running--;
      if (jobs.get(job.key) === job) jobs.delete(job.key);
      job.resolve();
      pump();
    });
}

function cancelJobsFor(id: string) {
  for (const kind of ['preview', 'thumb'] as const) {
    const j = jobs.get(`${kind}:${id}`);
    if (j && !j.running) {
      jobs.delete(j.key);
      j.resolve();
    }
  }
}

const decodable = (rec: AssetRecord | undefined): rec is AssetRecord => !!rec && rec.meta.kind === 'image';

/**
 * Decodes a photo's preview if it isn't decoded yet; concurrent callers share one decode. Resolves
 * (never rejects) when it is there, or when it can't be decoded: check `peekPreview` after. Pin it
 * first (`pinPreviews`) if it must survive until you draw it.
 */
export function ensurePreview(id: string, priority: number = PRIORITY.now): Promise<void> {
  const rec = registry.get(id);
  if (!decodable(rec) || rec.preview || failed.has(id)) return Promise.resolve();
  lastUsed.set(id, now());
  return addJob(id, 'preview', priority, true).promise;
}

/** Many previews at once (see ensurePreview). */
export function ensurePreviews(ids: Iterable<string>, priority: number = PRIORITY.now): Promise<void> {
  return Promise.all([...new Set(ids)].map((id) => ensurePreview(id, priority))).then(() => undefined);
}

/**
 * Asks for a preview without waiting. The returned function withdraws the request: a decode that
 * hasn't started and nobody else wants is then dropped (rows scrolled past, tray cells unmounted).
 */
export function requestPreview(id: string, priority: number): () => void {
  const rec = registry.get(id);
  if (!decodable(rec) || rec.preview || failed.has(id)) return () => {};
  const job = addJob(id, 'preview', priority, false);
  let done = false;
  return () => {
    if (!done) releaseJob(job);
    done = true;
  };
}

/** Makes (or waits for) a photo's thumbnail. Resolves either way: check `getAsset(id).thumbUrl` after. */
export function ensureThumb(id: string, priority: number = PRIORITY.background): Promise<void> {
  const rec = registry.get(id);
  if (!decodable(rec) || rec.thumbBlob || failed.has(id)) return Promise.resolve();
  return addJob(id, 'thumb', priority, true).promise;
}

/** Asks for a thumbnail without waiting; the returned function withdraws the request. */
export function requestThumb(id: string, priority: number): () => void {
  const rec = registry.get(id);
  if (!decodable(rec) || rec.thumbBlob || failed.has(id)) return () => {};
  const job = addJob(id, 'thumb', priority, false);
  let done = false;
  return () => {
    if (!done) releaseJob(job);
    done = true;
  };
}

/** Requests the canvas holds for the rows near the view, by asset id. */
const viewHeld = new Map<string, { job: Job | null; release: () => void }>();

/**
 * The canvas's photos near the view, with a priority each (lower = nearer). Previews for them are
 * requested, and they are kept from eviction; requests for photos no longer listed are withdrawn
 * (queued decodes for rows scrolled past are dropped before they start). Pass an empty map when
 * nothing is shown.
 */
export function setViewWants(wants: Map<string, number>) {
  for (const [id, h] of viewHeld) {
    if (!wants.has(id)) {
      h.release();
      viewHeld.delete(id);
    }
  }
  for (const [id, p] of wants) {
    const h = viewHeld.get(id);
    if (h) {
      // Still wanted: follow its new distance (a deprioritised row waits behind nearer ones).
      if (h.job && !h.job.running && !h.job.hard && jobs.get(h.job.key) === h.job) h.job.priority = p;
      if (h.job && jobs.get(h.job.key) !== h.job) h.job = null;
      if (!h.job && !hasPreview(id)) {
        h.release();
        viewHeld.set(id, held(id, p));
      }
      continue;
    }
    viewHeld.set(id, held(id, p));
  }
  nearIds = new Set(wants.keys());
  scheduleBudget();
}

function held(id: string, priority: number): { job: Job | null; release: () => void } {
  const rec = registry.get(id);
  if (!decodable(rec) || rec.preview || failed.has(id)) return { job: null, release: () => {} };
  const job = addJob(id, 'preview', priority, false);
  let done = false;
  return {
    job,
    release: () => {
      if (!done) releaseJob(job);
      done = true;
    },
  };
}

// ---------- decoding ----------

type Drawable = CanvasImageSource & { width: number; height: number };

/** A w×h target that fits within `max`, from the meta's upright size (null when it isn't known). */
function fitSize(meta: AssetMeta, max: number): { width: number; height: number } | null {
  const { width: w, height: h } = meta;
  if (!(w > 0 && h > 0)) return null;
  const k = Math.min(1, max / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

/**
 * Decodes `blob` upright straight to about `max` px (the full-resolution bitmap isn't kept), onto a
 * canvas. Falls back to a plain decode and a downscale when the size isn't known or the resized
 * decode comes out with the wrong shape (orientation applied after the resize).
 */
async function decodeScaled(blob: Blob, meta: AssetMeta, max: number): Promise<HTMLCanvasElement> {
  const fit = fitSize(meta, max);
  if (fit && (fit.width !== meta.width || fit.height !== meta.height)) {
    let bmp: ImageBitmap | null = null;
    try {
      bmp = await decodeBitmap(blob, { imageOrientation: 'from-image', resizeWidth: fit.width, resizeHeight: fit.height, resizeQuality: 'high' });
    } catch {
      bmp = null;
    }
    if (bmp) {
      const want = fit.width / fit.height;
      const got = bmp.width / Math.max(1, bmp.height);
      if (Math.abs(got - want) <= want * 0.02) {
        const c = scaledCanvas(bmp, bmp.width, bmp.height, max);
        bmp.close();
        return c;
      }
      bmp.close();
    }
  }
  const full = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  try {
    return scaledCanvas(full, full.width, full.height, max);
  } finally {
    full.close();
  }
}

async function decodePreview(id: string) {
  const rec = registry.get(id);
  if (!decodable(rec) || rec.preview) return;
  const blob = rec.blob;
  const c = await decodeScaled(blob, rec.meta, PREVIEW_MAX);
  // Removed, replaced or re-encoded while decoding: this picture is of bytes nobody holds any more.
  if (registry.get(id) !== rec || rec.blob !== blob || rec.preview) {
    releaseCanvas(c);
    return;
  }
  rec.preview = c;
  lastUsed.set(id, now());
  // A thumbnail from the preview costs a few ms; from the original, a whole decode.
  if (!rec.thumbBlob) await setThumbFrom(rec, c).catch(() => {});
  changed();
  scheduleBudget();
}

async function makeThumb(id: string) {
  const rec = registry.get(id);
  if (!decodable(rec) || rec.thumbBlob) return;
  const blob = rec.blob;
  if (rec.preview) return setThumbFrom(rec, rec.preview);
  const c = await decodeScaled(blob, rec.meta, THUMB_MAX);
  try {
    if (registry.get(id) !== rec || rec.blob !== blob || rec.thumbBlob) return;
    await setThumbFrom(rec, c);
  } finally {
    releaseCanvas(c);
  }
}

async function thumbBlobOf(src: Drawable): Promise<Blob | null> {
  const thumbCanvas = scaledCanvas(src, src.width, src.height, THUMB_MAX);
  try {
    return await new Promise<Blob | null>((r) => thumbCanvas.toBlob(r, 'image/jpeg', THUMB_QUALITY));
  } finally {
    if (thumbCanvas !== src) releaseCanvas(thumbCanvas);
  }
}

async function setThumbFrom(rec: AssetRecord, src: Drawable) {
  const blob = rec.blob;
  const b = await thumbBlobOf(src);
  if (!b || rec.blob !== blob || rec.thumbBlob) return;
  putThumb(rec, b, false);
}

function putThumb(rec: AssetRecord, blob: Blob, stored: boolean) {
  if (rec.thumbUrl) URL.revokeObjectURL(rec.thumbUrl);
  dropThumbBitmap(rec.meta.id);
  rec.thumbBlob = blob;
  rec.thumbUrl = URL.createObjectURL(blob);
  rec.thumbStored = stored;
  changed();
}

function clearThumb(rec: AssetRecord) {
  if (rec.thumbUrl) URL.revokeObjectURL(rec.thumbUrl);
  dropThumbBitmap(rec.meta.id);
  rec.thumbBlob = undefined;
  rec.thumbUrl = undefined;
  rec.thumbStored = false;
}

/** A thumbnail read from the project file. Ignored for an unknown or non-photo asset. */
export function setStoredThumb(id: string, blob: Blob) {
  const rec = registry.get(id);
  if (!decodable(rec)) return;
  putThumb(rec, blob.type ? blob : blob.slice(0, blob.size, 'image/jpeg'), true);
}

/** The thumbnail is now in a saved file. */
export function markThumbStored(id: string, blob: Blob) {
  const rec = registry.get(id);
  if (rec && rec.thumbBlob === blob) rec.thumbStored = true;
}

/**
 * A photo's thumbnail URL for an <img>, updating when it arrives. While `active` (the cell is on
 * screen) a missing thumbnail is requested, and the request is withdrawn when it scrolls away or
 * unmounts, so a long list asks only for what is shown.
 */
export function useThumbUrl(id: string, active = true, priority: number = PRIORITY.tray): string | undefined {
  const url = useSyncExternalStore(subscribeAssets, () => registry.get(id)?.thumbUrl);
  const missing = !url;
  useEffect(() => (active && missing ? requestThumb(id, priority) : undefined), [id, active, missing, priority]);
  return url;
}

// ---------- decoded thumbnails, for drawing placeholders ----------

const thumbBitmaps = new Map<string, ImageBitmap>();
let thumbBitmapBytes = 0;
const thumbDecoding = new Set<string>();

function dropThumbBitmap(id: string) {
  const b = thumbBitmaps.get(id);
  if (!b) return;
  thumbBitmaps.delete(id);
  thumbBitmapBytes -= b.width * b.height * 4;
  b.close();
}

/**
 * The thumbnail as a drawable bitmap, or null. When the thumbnail is known but not decoded yet, it
 * is decoded in the background (a small JPEG, about a millisecond) and listeners are told. Never
 * makes a thumbnail from the original: on the canvas the preview is coming anyway.
 */
export function peekThumbBitmap(id: string | null | undefined): ImageBitmap | null {
  if (!id) return null;
  const hit = thumbBitmaps.get(id);
  if (hit) {
    thumbBitmaps.delete(id);
    thumbBitmaps.set(id, hit);
    return hit;
  }
  const rec = registry.get(id);
  const blob = rec?.thumbBlob;
  if (!rec || !blob || thumbDecoding.has(id) || typeof createImageBitmap !== 'function') return null;
  thumbDecoding.add(id);
  createImageBitmap(blob)
    .then((bmp) => {
      thumbDecoding.delete(id);
      if (registry.get(id) !== rec || rec.thumbBlob !== blob || thumbBitmaps.has(id)) return bmp.close();
      thumbBitmaps.set(id, bmp);
      thumbBitmapBytes += bmp.width * bmp.height * 4;
      for (const [k, b] of thumbBitmaps) {
        if (thumbBitmapBytes <= THUMB_BITMAP_BUDGET || k === id) break;
        dropThumbBitmap(k);
      }
      changed();
    })
    .catch(() => thumbDecoding.delete(id));
  return null;
}

// ---------- the memory budget ----------

let budgetBytes = PREVIEW_BUDGET_BYTES;
/** Changes the preview budget (tests, a settings switch). */
export function setPreviewBudget(bytes: number) {
  budgetBytes = Math.max(0, bytes);
  scheduleBudget();
}

let budgetTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleBudget() {
  if (budgetTimer) return;
  budgetTimer = setTimeout(() => {
    budgetTimer = null;
    enforceBudget();
  }, 200);
}

/** A record's decoded bytes: its preview plus everything derived from it. */
function recordBytes(rec: AssetRecord): number {
  const p = rec.preview;
  if (!p) return 0;
  let n = p.width * p.height * 4;
  for (const c of derived) n += c.bytes(p);
  return n;
}

/** Ids of the previews that would be evicted, in order, to bring `total` down to `target`. Pure. */
export function evictionOrder(cands: { id: string; bytes: number; lastUsed: number }[], total: number, target: number): string[] {
  const out: string[] = [];
  for (const c of [...cands].sort((a, b) => a.lastUsed - b.lastUsed)) {
    if (total <= target) break;
    out.push(c.id);
    total -= c.bytes;
  }
  return out;
}

/**
 * Over budget: drops the least recently drawn previews that aren't near the view or pinned, down to
 * 90% of the budget (so it doesn't run again on the next decode). What's near can go over it.
 */
export function enforceBudget() {
  let total = 0;
  const cands: { id: string; bytes: number; lastUsed: number }[] = [];
  for (const [id, rec] of registry) {
    if (!rec.preview) continue;
    const bytes = recordBytes(rec);
    total += bytes;
    if (!nearIds.has(id) && !pins.has(id)) cands.push({ id, bytes, lastUsed: lastUsed.get(id) ?? 0 });
  }
  if (total <= budgetBytes) return;
  for (const id of evictionOrder(cands, total, budgetBytes * 0.9)) evictPreview(id);
}

/** Drops one preview and everything made from it. The bytes and the thumbnail stay. */
export function evictPreview(id: string) {
  const rec = registry.get(id);
  const p = rec?.preview;
  if (!rec || !p) return;
  rec.preview = undefined;
  releaseDerived(p);
}

/** Drops every decoded preview that isn't near the view or pinned (a parked tab, memory pressure). */
export function evictAllPreviews() {
  for (const [id, rec] of registry) if (rec.preview && !nearIds.has(id) && !pins.has(id)) evictPreview(id);
}

// ---------- stats ----------

export interface AssetStats {
  photos: number;
  withPreview: number;
  previewBytes: number;
  budgetBytes: number;
  withThumb: number;
  storedThumbs: number;
  queued: number;
}

/** Decoding state of the photos in `ids` (default: every registered photo). Read-only. */
export function assetStats(ids?: Iterable<string>): AssetStats {
  const s: AssetStats = { photos: 0, withPreview: 0, previewBytes: 0, budgetBytes, withThumb: 0, storedThumbs: 0, queued: 0 };
  const want = ids ? new Set(ids) : null;
  for (const [id, rec] of registry) {
    if (rec.meta.kind !== 'image' || (want && !want.has(id))) continue;
    s.photos++;
    if (rec.preview) {
      s.withPreview++;
      s.previewBytes += recordBytes(rec);
    }
    if (rec.thumbBlob) s.withThumb++;
    if (rec.thumbBlob && rec.thumbStored) s.storedThumbs++;
  }
  for (const j of jobs.values()) if (!want || want.has(j.id)) s.queued++;
  return s;
}

// ---------- registering and removing ----------

/** Frees everything decoded for a record (never its bytes). */
function releaseRecord(rec: AssetRecord) {
  if (rec.preview) releaseDerived(rec.preview);
  rec.preview = undefined;
  clearThumb(rec);
}

export function clearAssets() {
  for (const r of registry.values()) releaseRecord(r);
  registry.clear();
  byHash.clear();
  for (const j of jobs.values()) if (!j.running) j.resolve();
  for (const [k, j] of jobs) if (!j.running) jobs.delete(k);
  viewHeld.clear();
  nearIds = new Set();
  lastUsed.clear();
  pins.clear();
  failed.clear();
}

export function removeAsset(id: string) {
  const r = registry.get(id);
  if (r) releaseRecord(r);
  registry.delete(id);
  cancelJobsFor(id);
  viewHeld.get(id)?.release();
  viewHeld.delete(id);
  lastUsed.delete(id);
  failed.delete(id);
}

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
const FONT_EXT = /\.(ttf|otf|woff2?)$/i;

export function isImageFile(f: { name: string; type?: string }) {
  return (f.type && f.type.startsWith('image/') && !/heic|heif/i.test(f.type)) || IMAGE_EXT.test(f.name);
}
export function isFontFile(f: { name: string }) {
  return FONT_EXT.test(f.name);
}
export function isHeic(f: { name: string; type?: string }) {
  return /\.(heic|heif)$/i.test(f.name) || /heic|heif/i.test(f.type ?? '');
}

function scaledCanvas(src: CanvasImageSource, sw: number, sh: number, max: number) {
  const k = Math.min(1, max / Math.max(sw, sh));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * k));
  c.height = Math.max(1, Math.round(sh * k));
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

/**
 * HEIC/HEIF (iPhone) photos can't be decoded by Chromium, so convert them to high-quality JPEG.
 * The decoder (libheif, ~3 MB) is only loaded the first time a HEIC shows up.
 */
export async function toDecodable(blob: Blob, name: string): Promise<{ blob: Blob; name: string }> {
  if (!isHeic({ name, type: blob.type })) return { blob, name };
  const { heicTo } = await import('heic-to');
  const jpeg = await heicTo({ blob, type: 'image/jpeg', quality: 0.95 });
  return { blob: jpeg, name: name.replace(/\.(heic|heif)$/i, '') + '.jpg' };
}

/**
 * Registers an image and returns its meta (the caller adds it to the doc).
 *
 * - With an `id`, it RESTORES an asset that is already part of a document (opening a project, an
 *   autosave, a template): the bytes are kept exactly as given, never hashed, shrunk or matched,
 *   and nothing is decoded when `opts.meta` gives the size (the preview comes on demand).
 * - Without one, it IMPORTS new bytes through `importImage`: de-duplicated against this project and
 *   shrunk by `importPolicy`. A duplicate returns the existing asset's meta (same id), so callers
 *   simply add that id to the tray again. Its preview is decoded at once (the user is looking at it).
 */
export async function registerImage(input: Blob, rawName: string, id?: string, opts: ImportOptions & { meta?: AssetMeta } = {}): Promise<AssetMeta> {
  if (id !== undefined) return restoreImage(input, rawName, id, opts.meta);
  return (await importImage(input, rawName, opts)).meta;
}

async function restoreImage(input: Blob, rawName: string, id: string, known?: AssetMeta): Promise<AssetMeta> {
  const { blob, name } = await toDecodable(input, rawName);
  let meta: AssetMeta;
  if (known && known.width > 0 && known.height > 0 && blob === input) {
    meta = { ...known, id, name, kind: 'image', mime: blob.type || known.mime || guessMime(name) };
  } else {
    // The size isn't known (or a HEIC was just converted): one decode to measure it, nothing kept.
    const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    meta = { ...(known ?? {}), id, name, kind: 'image', mime: blob.type || guessMime(name), width: bmp.width, height: bmp.height };
    bmp.close();
  }
  const old = registry.get(id);
  if (old) releaseRecord(old);
  cancelJobsFor(id);
  failed.delete(id);
  registry.set(id, { meta, blob });
  return meta;
}

// ---------- import policy: shrink and de-duplicate photos as they come in ----------
//
// A project can hold thousands of photos, and a 1× export uses well under half of a camera's
// resolution per axis. So new photos are capped by pixel count (16 MP, long side ≤ 12000) and
// stored as JPEG where that loses nothing visible. A cap on pixels rather than on each side keeps
// a wide photo wide: a panorama run across five slides keeps enough width to stay sharp. Screenshots
// and flat graphics stay PNG, since JPEG blurs their edges. Transparency, animation and vectors are
// never touched. Photos already in a project change only through `shrinkAsset`.

export interface ImportPolicy {
  /** False keeps every photo exactly as imported ("Keep originals"); HEIC still becomes JPEG. */
  shrink: boolean;
  /** Reuse a photo this project already has when the same bytes are imported again. */
  dedupe: boolean;
  /** Most pixels a stored photo may have (width × height). */
  maxPixels: number;
  /** Longest allowed long side, px. */
  maxLong: number;
  /** JPEG quality for re-encoded photos. */
  quality: number;
}

/** The one switch. Mutate it (e.g. `importPolicy.shrink = false`) to change every later import. */
// 16 MP keeps ordinary phone photos (12 MP, 4032×3024) as they came and scales larger ones (33 MP camera
// files, 48 MP phone shots) to about 4600×3460: room for a landscape photo to fill a portrait slide at
// 2× or to be cropped in hard at 1×. Quality 0.92 is past where JPEG loss shows on a photo.
export const importPolicy: ImportPolicy = { shrink: true, dedupe: true, maxPixels: 16_000_000, maxLong: 12000, quality: 0.92 };

/** Bytes per pixel above which an opaque PNG is a photo saved as PNG; screenshots and flat art compress far below it. */
const PHOTO_PNG_BYTES_PER_PX = 1.5;

/** HEIC's quality when shrinking is off: as close to the original as a JPEG gets. */
const KEEP_QUALITY = 0.95;

export type ImageKind = 'jpeg' | 'png' | 'gif' | 'svg' | 'webp' | 'avif' | 'bmp' | 'heic' | 'other';

const KIND_MIME: Record<ImageKind, string> = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', heic: 'image/heic', other: '' };

/** What an image really is, from its first bytes; the type and name are only a fallback. */
export function sniffKind(head: Uint8Array, mime = '', name = ''): ImageKind {
  const ascii = (from: number, to: number) => {
    let s = '';
    for (let i = from; i < Math.min(to, head.length); i++) s += String.fromCharCode(head[i]);
    return s;
  };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
  if (ascii(0, 4) === 'GIF8') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (/^(heic|heix|hevc|hevx|heim|heis)$/.test(brand)) return 'heic';
    if (/^(mif1|msf1)$/.test(brand)) return /avif/i.test(mime) || /\.avif$/i.test(name) ? 'avif' : 'heic';
  }
  if (head[0] === 0x42 && head[1] === 0x4d) return 'bmp';
  if (/<svg[\s>]/i.test(ascii(0, Math.min(head.length, 1024)))) return 'svg';
  const t = (mime || guessMime(name)).toLowerCase();
  if (isHeic({ name, type: mime })) return 'heic';
  const byMime = (Object.keys(KIND_MIME) as ImageKind[]).find((k) => KIND_MIME[k] && KIND_MIME[k] === t);
  return byMime ?? (/svg/.test(t) || /\.svg$/i.test(name) ? 'svg' : 'other');
}

/** The size a w×h image is stored at under the policy (unchanged when it already fits). */
export function fitWithin(width: number, height: number, policy: Pick<ImportPolicy, 'maxPixels' | 'maxLong'> = importPolicy) {
  const k = Math.min(1, Math.sqrt(policy.maxPixels / Math.max(1, width * height)), policy.maxLong / Math.max(width, height));
  if (!(k < 1)) return { width, height, scaled: false };
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), scaled: true };
}

/** Whether `planImport` needs to know if the image is opaque. Only these cases pay for the check. */
export function needsAlphaCheck(kind: ImageKind, scaled: boolean, bytesPerPixel = Infinity) {
  if (kind === 'bmp') return true;
  // A PNG within the limits is only re-encoded when it's an opaque photo, so a screenshot skips the check.
  if (kind === 'png') return scaled || bytesPerPixel > PHOTO_PNG_BYTES_PER_PX;
  return scaled && (kind === 'webp' || kind === 'avif' || kind === 'other');
}

export type ImportPlan =
  | { keep: true; reason: string }
  | { keep: false; width: number; height: number; format: 'jpeg' | 'png'; quality: number; reason: string };

/**
 * The decision table, as a pure function. `width`/`height` are the upright (EXIF-applied) pixels;
 * `opaque` is only read where `needsAlphaCheck` says so (unknown counts as transparent). `bytes` is the
 * file's size, which tells a photo saved as PNG from a screenshot (unknown counts as a photo). Callers
 * still keep the original when the re-encode comes out larger (except HEIC, which can't be kept).
 */
export function planImport(o: { kind: ImageKind; width: number; height: number; opaque?: boolean; bytes?: number }, policy: ImportPolicy = importPolicy): ImportPlan {
  const { kind } = o;
  if (kind === 'svg' || kind === 'gif') return { keep: true, reason: kind === 'svg' ? 'vector' : 'may be animated' };
  if (!policy.shrink) {
    if (kind === 'heic') return { keep: false, width: o.width, height: o.height, format: 'jpeg', quality: KEEP_QUALITY, reason: 'HEIC → JPEG (keep originals)' };
    return { keep: true, reason: 'keep originals' };
  }
  const fit = fitWithin(o.width, o.height, policy);
  const jpeg = (reason: string): ImportPlan => ({ keep: false, width: fit.width, height: fit.height, format: 'jpeg', quality: policy.quality, reason });
  const png = (reason: string): ImportPlan => ({ keep: false, width: fit.width, height: fit.height, format: 'png', quality: 1, reason });
  const opaque = o.opaque === true;
  switch (kind) {
    case 'heic':
      return jpeg(fit.scaled ? 'HEIC, over the limits' : 'HEIC');
    case 'jpeg':
      return fit.scaled ? jpeg('over the limits') : { keep: true, reason: 'JPEG within the limits' };
    case 'png':
    case 'bmp': {
      // A screenshot, logo or flat graphic compresses well as PNG and gets soft edges as JPEG, so only
      // a photo (many bytes per pixel) becomes JPEG. BMP is uncompressed: it always becomes something.
      const photo = o.bytes === undefined || o.bytes / Math.max(1, o.width * o.height) > PHOTO_PNG_BYTES_PER_PX;
      if (opaque && photo) return jpeg(fit.scaled ? 'opaque photo, over the limits' : 'opaque photo');
      if (fit.scaled) return png(opaque ? 'graphic, over the limits' : 'transparent, over the limits');
      if (kind === 'bmp') return png(opaque ? 'graphic' : 'uses transparency');
      return { keep: true, reason: opaque ? 'screenshot or graphic' : 'uses transparency' };
    }
    default:
      // WebP, AVIF and other rasters: already compressed, so only touched when too big.
      if (!fit.scaled) return { keep: true, reason: 'within the limits' };
      return opaque ? jpeg('over the limits') : png('transparent, over the limits');
  }
}

/** From a PNG's header: false when it has no alpha channel and no tRNS chunk, so it is surely opaque. */
function pngMayHaveAlpha(b: Uint8Array): boolean {
  if (b.length < 33) return true;
  const colorType = b[25];
  if (colorType === 4 || colorType === 6) return true;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let off = 8; off + 8 <= b.length; ) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(b[off + 4], b[off + 5], b[off + 6], b[off + 7]);
    if (type === 'tRNS') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    off += 12 + len;
  }
  return true;
}

/** True when no pixel is see-through, judged on a ≤512 px copy (cheap; errs towards "transparent"). */
function looksOpaque(src: CanvasImageSource & { width: number; height: number }): boolean {
  const probe = scaledCanvas(src, src.width, src.height, 512);
  const px = probe.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, probe.width, probe.height).data;
  for (let i = 3; i < px.length; i += 4) if (px[i] < 255) return false;
  return true;
}

/** A high-quality downscale of a decoded bitmap (no second decode of the file). */
async function resized(src: ImageBitmap, w: number, h: number): Promise<CanvasImageSource> {
  try {
    return await createImageBitmap(src, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
  } catch {
    // Fallback: halve step by step, then one last small step.
    let cur: CanvasImageSource & { width: number; height: number } = src;
    while (cur.width / 2 >= w && cur.height / 2 >= h) {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(cur.width / 2));
      c.height = Math.max(1, Math.round(cur.height / 2));
      const ctx = c.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(cur, 0, 0, c.width, c.height);
      cur = c;
    }
    return cur;
  }
}

const toBlob = (c: HTMLCanvasElement, type: string, quality: number) =>
  new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode the image'))), type, quality));

const releaseCanvas = (c: HTMLCanvasElement) => {
  c.width = 0;
  c.height = 0;
};

interface Processed {
  blob: Blob;
  name: string;
  mime: string;
  width: number;
  height: number;
  /** Upright size of what came in. */
  inWidth: number;
  inHeight: number;
  preview: HTMLCanvasElement | null;
  /** The stored bytes differ from the input. */
  changed: boolean;
  reason: string;
}

async function decodeUpright(input: Blob, kind: ImageKind): Promise<ImageBitmap> {
  if (kind === 'heic') {
    // Straight to pixels (libheif applies the HEIC's rotation), so the photo is encoded only once.
    const { heicTo } = await import('heic-to');
    return heicTo({ blob: input, type: 'bitmap' });
  }
  // 'from-image' applies EXIF orientation, so width/height and every re-encode are upright.
  return createImageBitmap(input, { imageOrientation: 'from-image' });
}

const renamed = (name: string, ext: string) => name.replace(/\.[^./\\]+$/, '') + '.' + ext;

/** Applies the policy to one image's bytes. Never touches the registry. */
async function processImage(input: Blob, head: Uint8Array, name: string, policy: ImportPolicy, wantPreview: boolean): Promise<Processed> {
  const kind = sniffKind(head, input.type, name);
  const mime = KIND_MIME[kind] || input.type || guessMime(name);
  const typed = input.type === mime || !mime ? input : input.slice(0, input.size, mime);
  const bmp = await decodeUpright(typed, kind);
  const inWidth = bmp.width;
  const inHeight = bmp.height;
  const kept = (reason: string, preview: HTMLCanvasElement | null): Processed => ({ blob: typed, name, mime, width: inWidth, height: inHeight, inWidth, inHeight, preview, changed: false, reason });
  try {
    const fit = fitWithin(inWidth, inHeight, policy);
    let opaque: boolean | undefined;
    const bpp = input.size / Math.max(1, inWidth * inHeight);
    if (policy.shrink && needsAlphaCheck(kind, fit.scaled, bpp)) opaque = kind === 'png' && !pngMayHaveAlpha(head) ? true : looksOpaque(bmp);
    const plan = planImport({ kind, width: inWidth, height: inHeight, opaque, bytes: input.size }, policy);
    if (plan.keep) return kept(plan.reason, wantPreview ? scaledCanvas(bmp, inWidth, inHeight, PREVIEW_MAX) : null);

    const src = plan.width !== inWidth || plan.height !== inHeight ? await resized(bmp, plan.width, plan.height) : bmp;
    const c = document.createElement('canvas');
    c.width = plan.width;
    c.height = plan.height;
    const ctx = c.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    if (plan.format === 'jpeg') {
      // Only reached once the image is judged opaque (or is a photo format with no alpha), so the
      // white only fills pixels that were never meant to be seen through.
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
    }
    ctx.drawImage(src, 0, 0, c.width, c.height);
    if (src !== bmp && src instanceof ImageBitmap) src.close();
    const outMime = plan.format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const out = await toBlob(c, outMime, plan.quality);
    const preview = wantPreview ? scaledCanvas(c, c.width, c.height, PREVIEW_MAX) : null;
    releaseCanvas(c);
    // Never store a bigger file than we were given (HEIC can't be kept, so it always converts).
    if (kind !== 'heic' && out.size >= input.size) {
      if (preview && (plan.width !== inWidth || plan.height !== inHeight)) {
        releaseCanvas(preview);
        return kept('re-encode was larger', scaledCanvas(bmp, inWidth, inHeight, PREVIEW_MAX));
      }
      return kept('re-encode was larger', preview);
    }
    const outName = plan.format === 'jpeg' ? (kind === 'jpeg' ? name : renamed(name, 'jpg')) : kind === 'png' ? name : renamed(name, 'png');
    return { blob: out, name: outName, mime: outMime, width: plan.width, height: plan.height, inWidth, inHeight, preview, changed: true, reason: plan.reason };
  } finally {
    bmp.close();
  }
}

async function sha256(buf: ArrayBuffer): Promise<string | undefined> {
  try {
    const d = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
  } catch {
    return undefined; // no WebCrypto: import without de-duplication
  }
}

// ---------- de-duplication ----------

/**
 * Which project imports are matched against. Set once by the store side (src/importer.ts), so
 * this module needn't import the store. `key` names the open project; `metas` are its assets.
 */
export interface AssetScope {
  key: string;
  metas: () => Iterable<AssetMeta>;
}
let scope: AssetScope = { key: '', metas: () => [] };
export function setAssetScope(s: AssetScope) {
  scope = s;
}

/** This session's imports by source hash, for duplicates the doc hasn't been told about yet. */
const byHash = new Map<string, { id: string; scope: string }>();
const inFlight = new Map<string, Promise<AssetMeta>>();

function scopeMeta(id: string): AssetMeta | undefined {
  for (const m of scope.metas()) if (m.id === id) return m;
  return undefined;
}

function findByHash(hash: string): AssetMeta | undefined {
  for (const m of scope.metas()) if (m.kind === 'image' && m.hash === hash && registry.has(m.id)) return m;
  const hit = byHash.get(hash);
  // Only within the same project: a parked tab's photo must not be borrowed (closing it would drop the bytes).
  if (hit && hit.scope === scope.key && registry.has(hit.id)) return registry.get(hit.id)!.meta;
  return undefined;
}

export interface AssetSource {
  name: string;
  path?: string;
  mtime?: number;
}

export interface ImportOptions {
  /** Where it came from, so the original can be found again (never the bytes). */
  source?: AssetSource;
  policy?: ImportPolicy;
}

export interface ImportResult {
  meta: AssetMeta;
  /** True when the project already had these bytes and its asset was returned instead. */
  duplicate: boolean;
}

/** Imports new image bytes: de-duplicates, shrinks per `importPolicy`, registers, returns the meta. */
export async function importImage(input: Blob, rawName: string, opts: ImportOptions = {}): Promise<ImportResult> {
  const policy = opts.policy ?? importPolicy;
  const buf = await input.arrayBuffer();
  const hash = policy.dedupe || policy.shrink ? await sha256(buf) : undefined;
  if (hash && policy.dedupe) {
    const twin = findByHash(hash);
    if (twin) return { meta: twin, duplicate: true };
    const pending = inFlight.get(hash);
    if (pending) return { meta: await pending, duplicate: true };
  }
  const job = (async () => {
    const head = new Uint8Array(buf, 0, Math.min(buf.byteLength, 64 * 1024));
    const out = await processImage(input, head, rawName, policy, true);
    const id = uid();
    const meta: AssetMeta = { id, name: out.name, kind: 'image', mime: out.mime, width: out.width, height: out.height };
    if (hash) meta.hash = hash;
    if (out.changed) meta.original = { width: out.inWidth, height: out.inHeight, bytes: input.size, type: input.type || KIND_MIME[sniffKind(head, '', rawName)] || guessMime(rawName) };
    meta.source = opts.source ?? { name: rawName };
    const rec: AssetRecord = { meta, blob: out.blob, preview: out.preview ?? undefined };
    registry.set(id, rec);
    lastUsed.set(id, now());
    if (out.preview) await setThumbFrom(rec, out.preview).catch(() => {});
    changed();
    scheduleBudget();
    if (hash) byHash.set(hash, { id, scope: scope.key });
    return meta;
  })();
  if (hash) inFlight.set(hash, job);
  try {
    return { meta: await job, duplicate: false };
  } finally {
    if (hash) inFlight.delete(hash);
  }
}

// ---------- shrinking photos already in a project ----------

export interface ShrinkResult {
  before: number;
  after: number;
  /** The asset's new meta (same id). The caller writes it into every board's asset table. */
  meta: AssetMeta;
}

/**
 * Applies the import policy to a photo already in the project, in place: same id, new blob, new
 * meta, fresh preview and thumbnail. Null when nothing would change (already within the policy,
 * transparent, GIF/SVG, or the re-encode wouldn't be smaller).
 *
 * Everything drawn from the old bytes is dropped: the preview canvas is replaced, so the mip
 * levels, baked adjustments (render.ts) and effect results (effects.ts), all keyed by that
 * canvas, are never hit again; the old thumbnail URL is revoked.
 *
 * NOT undoable: the bytes aren't part of undo history. The caller must write `meta` into the
 * project (every board's `assets[id]`) and mark it dirty so it is saved and the canvas redraws.
 */
export async function shrinkAsset(id: string, policy: ImportPolicy = importPolicy): Promise<ShrinkResult | null> {
  const rec = registry.get(id);
  if (!rec || rec.meta.kind !== 'image') return null;
  const current = scopeMeta(id) ?? rec.meta;
  const blob = rec.blob;
  const buf = await blob.arrayBuffer();
  const head = new Uint8Array(buf, 0, Math.min(buf.byteLength, 64 * 1024));
  const out = await processImage(blob, head, current.name, { ...policy, shrink: true }, true);
  if (!out.changed || registry.get(id) !== rec || rec.blob !== blob) {
    if (out.preview) releaseCanvas(out.preview);
    return null;
  }
  // An old asset was stored exactly as imported, so hashing it now still matches its source file.
  const hash = current.hash ?? (current.original ? undefined : await sha256(buf));
  const meta: AssetMeta = {
    ...current,
    name: out.name,
    mime: out.mime,
    width: out.width,
    height: out.height,
    original: current.original ?? { width: out.inWidth, height: out.inHeight, bytes: blob.size, type: blob.type || current.mime },
    ...(hash ? { hash } : {}),
  };
  // Keep the new preview only where one was decoded or wanted; the thumbnail is remade either way.
  const keepPreview = !!rec.preview || jobs.has(`preview:${id}`) || nearIds.has(id) || pins.has(id);
  if (rec.preview) releaseDerived(rec.preview);
  clearThumb(rec);
  rec.blob = out.blob;
  rec.meta = meta;
  rec.preview = keepPreview && out.preview ? out.preview : undefined;
  failed.delete(id);
  if (out.preview) {
    await setThumbFrom(rec, out.preview).catch(() => {});
    if (!keepPreview) releaseCanvas(out.preview);
  }
  changed();
  scheduleBudget();
  if (hash) byHash.set(hash, { id, scope: scope.key });
  return { before: blob.size, after: out.blob.size, meta };
}

export interface ShrinkEstimate {
  id: string;
  name: string;
  bytes: number;
  width: number;
  height: number;
  /** Size after shrinking. */
  targetWidth: number;
  targetHeight: number;
  /** 'scale': over the limits, will shrink. 'maybe': within them, shrinks only if it's an opaque photo (PNG/BMP → JPEG). */
  likely: 'scale' | 'maybe';
  /** Rough guess from the pixel count alone (JPEG at the same quality); the real figure comes from shrinkAsset. */
  estimatedBytes: number;
}

/**
 * For a storage dialog: which registered photos `shrinkAsset` would likely change, and a rough
 * size after. Synchronous and cheap (no decoding), so it can't see transparency; measured on real
 * projects, capping plus JPEG kept about half of the bytes.
 */
export function shrinkCandidates(ids?: Iterable<string>, policy: ImportPolicy = importPolicy): ShrinkEstimate[] {
  const out: ShrinkEstimate[] = [];
  for (const id of ids ?? registry.keys()) {
    const rec = registry.get(id);
    if (!rec || rec.meta.kind !== 'image') continue;
    const m = scopeMeta(id) ?? rec.meta;
    const kind = sniffKind(new Uint8Array(0), rec.blob.type || m.mime, m.name);
    if (kind === 'gif' || kind === 'svg') continue;
    const fit = fitWithin(m.width, m.height, policy);
    const lossless = kind === 'png' || kind === 'bmp';
    // A PNG that compresses like a screenshot is kept as it is unless it's over the limits.
    const photoLike = kind === 'bmp' || rec.blob.size / Math.max(1, m.width * m.height) > PHOTO_PNG_BYTES_PER_PX;
    if (!fit.scaled && !(lossless && photoLike)) continue;
    const ratio = (fit.width * fit.height) / Math.max(1, m.width * m.height);
    // A photo PNG → JPEG typically lands near a fifth of the PNG; anything else scales with its pixels.
    const estimatedBytes = Math.round(rec.blob.size * ratio * (lossless && photoLike ? 0.2 : 1));
    out.push({ id, name: m.name, bytes: rec.blob.size, width: m.width, height: m.height, targetWidth: fit.width, targetHeight: fit.height, likely: fit.scaled ? 'scale' : 'maybe', estimatedBytes });
  }
  return out;
}

/**
 * A policy-shrunk copy of an image's bytes and meta, for writing somewhere else (a template).
 * Leaves the registry alone. Null when the policy would keep it as it is.
 */
export async function shrunkCopy(blob: Blob, meta: AssetMeta, policy: ImportPolicy = importPolicy): Promise<{ blob: Blob; meta: AssetMeta } | null> {
  if (!policy.shrink || meta.kind !== 'image') return null;
  const buf = await blob.arrayBuffer();
  const out = await processImage(blob, new Uint8Array(buf, 0, Math.min(buf.byteLength, 64 * 1024)), meta.name, policy, false);
  if (!out.changed) return null;
  return {
    blob: out.blob,
    meta: { ...meta, name: out.name, mime: out.mime, width: out.width, height: out.height, original: meta.original ?? { width: out.inWidth, height: out.inHeight, bytes: blob.size, type: blob.type || meta.mime } },
  };
}

const fontRanges = new Map<string, [number, number]>();

/** The weights an uploaded variable font can draw, or undefined for a single-weight font. */
export const fontWeightRange = (family: string) => fontRanges.get(family);

/**
 * Finds a variable font's weight range by drawing it: a variable font lays down more ink as the
 * weight rises and stops changing past the ends of its axis. Works for every format, WOFF2 included.
 */
async function variableWeightRange(data: ArrayBuffer): Promise<[number, number] | null> {
  const family = `spread-probe-${uid()}`;
  const face = new FontFace(family, data.slice(0), { weight: '1 1000' });
  try {
    await face.load();
    document.fonts.add(face);
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 96;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const weights = [100, 200, 300, 400, 500, 600, 700, 800, 900];
    const ink = weights.map((w) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.font = `${w} 64px "${family}"`;
      ctx.fillText('Hamburg', 0, 72);
      const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let sum = 0;
      for (let i = 3; i < px.length; i += 4) sum += px[i];
      return sum;
    });
    const moved = weights.filter((_, i) => i < weights.length - 1 && ink[i] !== ink[i + 1]);
    return moved.length ? [moved[0], moved[moved.length - 1] + 100] : null;
  } catch {
    return null;
  } finally {
    document.fonts.delete(face);
  }
}

const NAMED_WEIGHTS: [RegExp, number][] = [
  [/\b(hairline|thin)\b/i, 100],
  [/\b(extra|ultra)\s*light\b/i, 200],
  [/\b(semi|demi)\s*bold\b/i, 600],
  [/\b(extra|ultra)\s*bold\b/i, 800],
  [/\b(black|heavy)\b/i, 900],
  [/\blight\b/i, 300],
  [/\bmedium\b/i, 500],
  [/\bbold\b/i, 700],
  [/\b(regular|normal|book|roman)\b/i, 400],
];

/** The weight a single-weight font file's family name says it is ("Roboto Bold" → 700), if any. */
export function weightInName(family: string): number | null {
  const name = family.replace(/([a-z])([A-Z])/g, '$1 $2');
  return NAMED_WEIGHTS.find(([re]) => re.test(name))?.[1] ?? null;
}

/**
 * The CSS font-weight descriptors an uploaded font is registered under, one face per entry.
 * A variable font gets its range. A single-weight font gets 400 plus the weight its name gives
 * ("Roboto Bold" → 400 and 700): at 700 the browser draws the real bold instead of thickening it a
 * second time, and designs saved with that font at 400 keep drawing the same file as before.
 */
export function fontFaceWeights(family: string): string[] {
  const range = fontRanges.get(family);
  if (range) return [`${range[0]} ${range[1]}`];
  const named = weightInName(family);
  return named && named !== 400 ? ['400', String(named)] : ['400'];
}

/** Registers a font file under a CSS family name derived from the file name. */
export async function registerFont(blob: Blob, name: string, id = uid(), family?: string): Promise<AssetMeta> {
  const fam = family ?? name.replace(FONT_EXT, '').replace(/[-_]+/g, ' ').trim();
  const data = await blob.arrayBuffer();
  const range = await variableWeightRange(data);
  if (range) fontRanges.set(fam, range);
  // Without a declared range the browser treats a variable font as one weight and never moves its axis.
  for (const weight of fontFaceWeights(fam)) {
    const face = new FontFace(fam, data.slice(0), { weight });
    await face.load();
    document.fonts.add(face);
  }
  const meta: AssetMeta = { id, name, kind: 'font', mime: blob.type || guessMime(name), width: 0, height: 0, family: fam };
  registry.set(id, { meta, blob });
  return meta;
}

/** Full-resolution decode for export. Caller must close() the bitmap. */
export function loadFull(id: string): Promise<ImageBitmap> | null {
  const r = registry.get(id);
  if (!r) return null;
  return createImageBitmap(r.blob, { imageOrientation: 'from-image' });
}

export function guessMime(name: string) {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return (
    ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp', ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2' } as Record<string, string>)[ext] ?? 'application/octet-stream'
  );
}

export function extFor(meta: AssetMeta) {
  const fromName = meta.name.split('.').pop();
  if (fromName && fromName.length <= 5 && fromName !== meta.name) return fromName.toLowerCase();
  return meta.mime.split('/')[1] ?? 'bin';
}

// ---------- gathering files from drops / pickers ----------

/** Flattens a DataTransfer (files and dropped folders, recursively) into File objects. */
export async function filesFromDataTransfer(dt: DataTransfer): Promise<File[]> {
  const entries: FileSystemEntry[] = [];
  for (const item of Array.from(dt.items)) {
    const e = item.kind === 'file' ? item.webkitGetAsEntry?.() : null;
    if (e) entries.push(e);
  }
  if (!entries.length) return Array.from(dt.files);
  const out: File[] = [];
  const readEntry = async (e: FileSystemEntry): Promise<void> => {
    if (e.isFile) {
      out.push(await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej)));
    } else if (e.isDirectory) {
      const reader = (e as FileSystemDirectoryEntry).createReader();
      // readEntries returns batches; keep reading until empty.
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const b of batch) await readEntry(b);
      }
    }
  };
  for (const e of entries) await readEntry(e);
  return out;
}

/** Natural sort so IMG_2.jpg comes before IMG_10.jpg. */
export function sortFiles(files: File[]) {
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  return [...files].sort((a, b) => coll.compare((a as any).webkitRelativePath || a.name, (b as any).webkitRelativePath || b.name));
}
