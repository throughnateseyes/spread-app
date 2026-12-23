import Konva from 'konva';
import { useStore, currentLayout, activeOrigin } from './store';
import { absoluteBoxes, canvasRefs, setSourceOverride } from './render';
import { ensurePreviews, loadFull, pinPreviews, PRIORITY } from './assets';
import { walk } from './tree';
import type { Box, SceneNode } from './types';

// Export renders a clone of the board being exported (its group in the live content layer; the whole
// layer only when another row could show through, see sourceFor) on an offscreen stage at scale 1,
// cropping one slide at a time. Photos are swapped to full-resolution bitmaps
// (decoded per slide, so memory stays bounded) instead of the on-screen previews. Renders that use
// previews (phone preview, strips, Claude's looks, Home and library pictures) first decode and pin
// every preview the row draws (withPreviews): previews are decoded on demand, not at open.

export interface ExportOptions {
  scale: number;
  format: 'png' | 'jpeg';
  quality?: number;
  slides?: number[];
  includeStrip?: boolean;
  prefix?: string;
  onProgress?: (done: number, total: number) => void;
  /** Board to export (default: the active board). */
  boardId?: string;
}

/** Rendering always works on the active board; switch to the requested one first. */
function useBoard(id?: string) {
  if (id) useStore.getState().setActiveBoard(id);
}

const MAX_CANVAS = 16000;

/** Every photo the active board draws (visible image layers at any depth, repeats and frames included). */
function boardPhotos(): string[] {
  const out = new Set<string>();
  walk(useStore.getState().doc.nodes, (n) => {
    if (!n.visible) return false;
    if (n.type === 'image' && n.assetId) out.add(n.assetId);
  });
  return [...out];
}

/**
 * Runs a render of the active board with all of its photos' previews decoded and pinned (the memory
 * budget can't evict them mid-render). Previews are decoded on demand (assets.ts), so a row that
 * was never scrolled to has none until now.
 */
async function withPreviews<T>(fn: () => Promise<T>): Promise<T> {
  const ids = boardPhotos();
  const unpin = pinPreviews(ids);
  try {
    await ensurePreviews(ids, PRIORITY.now);
    return await fn();
  } finally {
    unpin();
  }
}

async function quiesce() {
  // Editing/cropping state changes what the content layer draws; clear it first.
  const s = useStore.getState();
  if (s.editingTextId || s.croppingId) s.set({ editingTextId: null, croppingId: null });
  await document.fonts.ready;
  // Let React commit the state change (rAF alone stalls when the window is in the background).
  await new Promise((r) => {
    requestAnimationFrame(() => r(null));
    setTimeout(() => r(null), 60);
  });
}

/**
 * What the offscreen layer is built from: the active board's own group (`board:<id>`, see BoardView in
 * Canvas.tsx), or the whole content layer when that can't give the same pixels.
 *
 * A board group is self-contained: its slide backgrounds and layers sit at the board's canvas origin,
 * frames clip with their own clipFunc, fonts and photo sources are global, and nothing in it reads
 * another board. The one effect that reads what's already on the canvas is background blur
 * (effects.ts paintBackdrop): it blurs every pixel drawn before it in the render region. Those pixels
 * come only from this board, unless another row's layers overflow into this board's area. So the full
 * layer is kept for that case only: the board has a background blur and another row's drawn bounds
 * reach the region being rendered (bleed included). Also when the group isn't on the canvas yet.
 */
function sourceFor(live: Konva.Layer, region: Box | null): Konva.Container {
  const s = useStore.getState();
  const id = 'board:' + s.doc.id;
  const groups = live.getChildren();
  const own = groups.find((g) => g.id() === id) as Konva.Group | undefined;
  if (!own) return live;
  if (region && blurReach(s.doc.nodes) > 0) {
    const reach = blurReach(s.doc.nodes);
    const r = { x: region.x - reach, y: region.y, w: region.w + reach * 2, h: region.h };
    for (const g of groups) {
      if (g === own || !g.visible()) continue;
      const b = g.getClientRect({ relativeTo: live, skipShadow: false });
      if (b.width && b.height && b.x < r.x + r.w && b.x + b.width > r.x && b.y < r.y + r.h && b.y + b.height > r.y) return live;
    }
  }
  return own;
}

/**
 * Runs `fn` on an offscreen layer holding a clone of the active board's group (or of the whole content
 * layer, see sourceFor). `region` is the canvas-space area that will be rendered, for that check.
 */
function withOffscreenLayer<T>(fn: (layer: Konva.Layer) => Promise<T>, region: Box | null = null): Promise<T> {
  const live = canvasRefs.content;
  if (!live) throw new Error('Canvas not ready');
  const s = useStore.getState();
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;width:10px;height:10px;overflow:hidden;';
  document.body.appendChild(host);
  const stage = new Konva.Stage({ container: host, width: s.doc.slideWidth, height: s.doc.slideHeight });
  const src = sourceFor(live, region);
  let layer: Konva.Layer;
  if (src === live) layer = live.clone() as Konva.Layer;
  else {
    // The layer's own settings without its children, then just this board.
    layer = new Konva.Layer({ ...live.getAttrs() });
    layer.add(src.clone() as Konva.Group);
  }
  stage.add(layer);
  return fn(layer).finally(() => {
    stage.destroy();
    host.remove();
  });
}

/** The active board's whole strip in canvas space: what any render of it can touch. */
function stripRegion(): Box {
  const d = useStore.getState().doc;
  const o = activeOrigin();
  return { x: o.x, y: o.y, w: d.slideWidth * d.slides.length, h: d.slideHeight };
}

function assetsIn(region: Box): Set<string> {
  const s = useStore.getState();
  const abs = absoluteBoxes(s.doc.nodes, currentLayout());
  const out = new Set<string>();
  walk(s.doc.nodes, (n) => {
    if (!n.visible) return false;
    const b = abs.get(n.id);
    if (n.type === 'image' && n.assetId && b && b.x < region.x + region.w && b.x + b.w > region.x && b.y < region.y + region.h && b.y + b.h > region.y) {
      out.add(n.assetId);
    }
  });
  return out;
}

function toBlob(c: HTMLCanvasElement, format: 'png' | 'jpeg', quality = 0.95): Promise<Blob> {
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Encoding failed'))), `image/${format}`, quality));
}

/** How far past a slide's edges to draw, so background blur at a seam can see the next slide. */
function blurReach(nodes: SceneNode[]) {
  let most = 0;
  walk(nodes, (n) => {
    if ((n.type === 'rect' || n.type === 'ellipse' || n.type === 'frame') && n.visible && n.backdropBlur) most = Math.max(most, n.backdropBlur);
  });
  return Math.ceil(most * 3);
}

function render(layer: Konva.Layer, region: Box, pixelRatio: number, format: 'png' | 'jpeg', bleed = { l: 0, r: 0 }) {
  let c = layer.toCanvas({ x: region.x - bleed.l, y: region.y, width: region.w + bleed.l + bleed.r, height: region.h, pixelRatio }) as HTMLCanvasElement;
  if (bleed.l || bleed.r) {
    const slide = document.createElement('canvas');
    slide.width = Math.round(region.w * pixelRatio);
    slide.height = c.height;
    slide.getContext('2d')!.drawImage(c, -bleed.l * pixelRatio, 0);
    c = slide;
  }
  if (format === 'png') return c;
  // JPEG has no alpha: flatten onto white.
  const out = document.createElement('canvas');
  out.width = c.width;
  out.height = c.height;
  const ctx = out.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(c, 0, 0);
  return out;
}

/** Renders slides to canvases with full-res photos. `each` receives (slideIndex, canvas). */
/** `prepare` runs once on the offscreen copy before anything is drawn (to hide layers in it, say). */
async function renderSlides(indices: number[], pixelRatio: number, format: 'png' | 'jpeg', fullRes: boolean, each: (i: number, c: HTMLCanvasElement) => Promise<void>, prepare?: (layer: Konva.Layer) => void) {
  // Full resolution decodes each slide's photos from their bytes below; previews only otherwise.
  if (!fullRes) return withPreviews(() => renderSlidesNow(indices, pixelRatio, format, false, each, prepare));
  return renderSlidesNow(indices, pixelRatio, format, true, each, prepare);
}

async function renderSlidesNow(indices: number[], pixelRatio: number, format: 'png' | 'jpeg', fullRes: boolean, each: (i: number, c: HTMLCanvasElement) => Promise<void>, prepare?: (layer: Konva.Layer) => void) {
  await quiesce();
  const s = useStore.getState();
  const W = s.doc.slideWidth;
  const H = s.doc.slideHeight;
  const o = activeOrigin();
  const reach = blurReach(s.doc.nodes);
  await withOffscreenLayer(async (layer) => {
    prepare?.(layer);
    const cache = new Map<string, ImageBitmap>();
    try {
      for (const i of indices) {
        const region = { x: i * W, y: 0, w: W, h: H };
        const bleed = { l: Math.min(reach, i * W), r: Math.min(reach, (s.doc.slides.length - 1 - i) * W) };
        if (fullRes) {
          const need = assetsIn({ ...region, x: region.x - bleed.l, w: W + bleed.l + bleed.r });
          for (const [id, bmp] of cache) {
            if (!need.has(id)) {
              bmp.close();
              cache.delete(id);
            }
          }
          for (const id of need) {
            if (!cache.has(id)) {
              const p = loadFull(id);
              if (p) cache.set(id, await p);
            }
          }
          setSourceOverride(cache as any);
        }
        // Layer coords are canvas space; boards are offset by their origin.
        await each(i, render(layer, { ...region, x: region.x + o.x, y: region.y + o.y }, pixelRatio, format, bleed));
      }
    } finally {
      setSourceOverride(null);
      for (const b of cache.values()) b.close();
    }
  }, stripRegion());
}

export async function exportSlides(opts: ExportOptions): Promise<{ name: string; blob: Blob }[]> {
  useBoard(opts.boardId);
  const s = useStore.getState();
  const n = s.doc.slides.length;
  const indices = (opts.slides?.length ? opts.slides : [...Array(n).keys()]).filter((i) => i >= 0 && i < n);
  const prefix = opts.prefix || 'slide';
  const ext = opts.format === 'png' ? 'png' : 'jpg';
  const total = indices.length + (opts.includeStrip ? 1 : 0);
  const out: { name: string; blob: Blob }[] = [];
  let done = 0;
  opts.onProgress?.(0, total);
  await renderSlides(indices, opts.scale, opts.format, true, async (i, c) => {
    out.push({ name: `${prefix}-${String(i + 1).padStart(2, '0')}.${ext}`, blob: await toBlob(c, opts.format, opts.quality ?? 0.95) });
    opts.onProgress?.(++done, total);
  });
  if (opts.includeStrip) {
    const W = s.doc.slideWidth * n;
    const ratio = Math.min(opts.scale, MAX_CANVAS / W, MAX_CANVAS / s.doc.slideHeight);
    await withPreviews(async () => {
      await quiesce();
      await withOffscreenLayer(async (layer) => {
        const o = activeOrigin();
        const c = render(layer, { x: o.x, y: o.y, w: W, h: s.doc.slideHeight }, ratio, 'jpeg');
        out.push({ name: `${prefix}-strip.jpg`, blob: await toBlob(c, 'jpeg', 0.92) });
      }, stripRegion());
    });
    opts.onProgress?.(++done, total);
  }
  return out;
}

/** Quick JPEG renders (preview-resolution photos) for the phone preview. Caller revokes the URLs. */
export async function renderPreviews(scale = 0.5, boardId?: string): Promise<string[]> {
  useBoard(boardId);
  const n = useStore.getState().doc.slides.length;
  const urls: string[] = [];
  await renderSlides([...Array(n).keys()], scale, 'jpeg', false, async (_i, c) => {
    urls.push(URL.createObjectURL(await toBlob(c, 'jpeg', 0.85)));
  });
  return urls;
}

/** The whole board as one image (all slides side by side), longest side capped — for comparing variations. */
export async function renderBoardStripBase64(boardId: string, maxSide = 2400): Promise<{ boardId: string; mime: string; base64: string; width: number; height: number }> {
  useBoard(boardId);
  return withPreviews(() => stripBase64(boardId, maxSide));
}

async function stripBase64(boardId: string, maxSide: number): Promise<{ boardId: string; mime: string; base64: string; width: number; height: number }> {
  await quiesce();
  const s = useStore.getState();
  const W = s.doc.slideWidth * s.doc.slides.length;
  const H = s.doc.slideHeight;
  const ratio = Math.min(1, maxSide / Math.max(W, H));
  const o = activeOrigin();
  return withOffscreenLayer(async (layer) => {
    const c = render(layer, { x: o.x, y: o.y, w: W, h: H }, ratio, 'jpeg');
    return { boardId, mime: 'image/jpeg', base64: c.toDataURL('image/jpeg', 0.85).split(',')[1], width: c.width, height: c.height };
  }, stripRegion());
}

/** The whole board on a canvas at 1x, or smaller when that wouldn't fit one (`ratio` says how much). */
export async function renderBoardCanvas(boardId: string, maxSide = 8000): Promise<{ canvas: HTMLCanvasElement; ratio: number }> {
  useBoard(boardId);
  return withPreviews(() => boardCanvas(maxSide));
}

async function boardCanvas(maxSide: number): Promise<{ canvas: HTMLCanvasElement; ratio: number }> {
  await quiesce();
  const s = useStore.getState();
  const W = s.doc.slideWidth * s.doc.slides.length;
  const H = s.doc.slideHeight;
  const ratio = Math.min(1, maxSide / Math.max(W, H));
  const o = activeOrigin();
  return withOffscreenLayer(async (layer) => ({ canvas: render(layer, { x: o.x, y: o.y, w: W, h: H }, ratio, 'jpeg'), ratio }), stripRegion());
}

/**
 * How Claude looks at a render. Each one answers one designer's question:
 * - normal: the slide as it is.
 * - squint: blurred, the way a designer squints. Whatever still stands out is the real hierarchy.
 * - grayscale: color removed, so only light against dark is left (value structure, contrast).
 * - phone: the size a phone actually shows it (a feed post is ~390pt wide; an email ~375): is the small text still readable?
 * - grid: the cover as a profile-grid tile (center 3:4 crop, ~130pt wide): does it read as a thumbnail?
 */
export type RenderView = 'normal' | 'squint' | 'grayscale' | 'phone' | 'grid';

function viewed(c: HTMLCanvasElement, view: RenderView): HTMLCanvasElement {
  if (view === 'normal' || view === 'phone') return c;
  const src = c;
  if (view === 'grid') {
    // Instagram's profile grid shows the middle of a post at 3:4.
    const want = c.height * 0.75;
    const cw = Math.min(c.width, want);
    const ch = cw === want ? c.height : Math.min(c.height, c.width / 0.75);
    const out = document.createElement('canvas');
    const w = 130;
    out.width = w;
    out.height = Math.round((w * ch) / cw);
    const ctx = out.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, (c.width - cw) / 2, (c.height - ch) / 2, cw, ch, 0, 0, out.width, out.height);
    return out;
  }
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  const ctx = out.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);
  // A squint softens detail to about a hundredth of the slide's width; text becomes shapes.
  ctx.filter = view === 'squint' ? `blur(${Math.max(2, Math.round(src.width / 90))}px)` : 'grayscale(1)';
  ctx.drawImage(src, 0, 0);
  return out;
}

/** Base64 JPEG renders for automation (Claude looks at these). See RenderView for `view`. */
export async function renderSlidesBase64(indices: number[], scale = 0.4, boardId?: string, view: RenderView = 'normal'): Promise<{ index: number; mime: string; base64: string }[]> {
  useBoard(boardId);
  const d = useStore.getState().doc;
  // Phone and grid views fix their own size; the others use the scale asked for.
  const k = view === 'phone' ? (d.kind === 'email' ? 375 : 390) / d.slideWidth : view === 'grid' ? Math.min(1, 520 / d.slideWidth) : scale;
  const out: { index: number; mime: string; base64: string }[] = [];
  await renderSlides(indices, k, 'jpeg', false, async (i, c) => {
    out.push({ index: i, mime: 'image/jpeg', base64: viewed(c, view).toDataURL('image/jpeg', 0.85).split(',')[1] });
  });
  return out;
}

/**
 * The active board's slides drawn with the given layers hidden (all text, for the photo contrast check),
 * as pixels. Preview-resolution photos, `scale` × slide size. Keyed by slide index.
 */
export async function renderBackdrops(indices: number[], hideIds: Set<string>, scale: number): Promise<Map<number, ImageData>> {
  const out = new Map<number, ImageData>();
  await renderSlides(
    indices,
    scale,
    'png',
    false,
    async (i, c) => {
      out.set(i, c.getContext('2d')!.getImageData(0, 0, c.width, c.height));
    },
    (layer) => {
      for (const n of layer.find((k: Konva.Node) => hideIds.has(k.id()))) n.visible(false);
    },
  );
  return out;
}

/** The caption as a text file that sorts after the slides it goes up with. */
export const captionFile = (caption: string, prefix: string) => ({ name: `${prefix}-caption.txt`, blob: new Blob([caption.trim() + '\n'], { type: 'text/plain;charset=utf-8' }) });
