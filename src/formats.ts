import { contrastRatio } from './lint';
import { absoluteBoxes, cropGeometry } from './render';
import { computeLayout, planUnits, type LayoutMap, type UnitItem, type UnitPlan } from './layout';
import { roleValue } from './scale';
import { cleanTags, cloneWithNewIds, deepClone, makeDoc, makeEmailBoard, makeFrame, makeImage, makeShape, uid, walk } from './tree';
import { EMAIL_STYLE, EMAIL_WIDTH, makeEmailRoot } from './email/templates';
import { isWebSafe } from './email/html';
import type { Box, Doc, FrameNode, ImageNode, Paint, SceneNode, TextNode } from './types';

// One idea, every format. A finished carousel is read as an idea (per slide: the words and what
// each one is for, the main photo and where its subject sits, a card or scrim, the colors) and laid
// out again for another format on that format's own spacing scale and safe zones, instead of being
// shrunk: a Story (one 9:16 frame per slide, text clear of the platform's buttons), a Reel cover
// (the cover's heading only, big enough to read in the profile grid, inside the 4:5 and 3:4 crops)
// and an email header (photo, headline, a line and a button, on a 600px email in inbox-safe type).

export type FormatId = 'story' | 'reel-cover' | 'email-header';

export const FORMATS: Record<FormatId, { label: string; tag: string; w: number; h: number; kind: Doc['kind'] }> = {
  story: { label: 'Story', tag: 'story', w: 1080, h: 1920, kind: 'carousel' },
  'reel-cover': { label: 'Reel cover', tag: 'reel cover', w: 1080, h: 1920, kind: 'carousel' },
  'email-header': { label: 'Email header', tag: 'email header', w: EMAIL_WIDTH, h: 900, kind: 'email' },
};

export const FORMAT_IDS = Object.keys(FORMATS) as FormatId[];
export const isFormatId = (v: unknown): v is FormatId => typeof v === 'string' && v in FORMATS;

/**
 * Where the platform draws over a 1080×1920 post (lint's safe-zone rule uses the same strips): the
 * profile row and progress bar on top, the caption, reply bar and audio at the bottom, the like,
 * comment and share buttons down the right of the lower half.
 */
const TALL = { top: 256, bottom: 384, right: 144 };
/** A Reel cover is also shown cropped: 4:5 in the feed (y 285–1635) and 3:4 in the profile grid. */
const REEL = { top: 320, bottom: 384 };
/** Smallest sizes that still read on a Reel cover in the profile grid, a third of the phone wide. */
const REEL_MIN: Record<string, number> = { headline: 112, subhead: 56, eyebrow: 36 };

const KNOWN_ROLES = ['eyebrow', 'headline', 'subhead', 'meta', 'body', 'label', 'value', 'price', 'cta', 'caption', 'fine'];
const CTA_WORDS = /\b(book|tour|apply|learn more|link in bio|dm|call|visit|schedule|sign up|rsvp|get|see|shop|read|tap)\b|→|›|»/i;
const SWIPE = /\bswipe\b|\bnext slide\b/i;
const COUNTER = /^\s*\d+\s*(\/|of)\s*\d+\s*$/i;

// ---------- reading the idea ----------

/** A piece of copy, or a button/badge (a filled frame holding only text), in reading order. */
interface Piece {
  /** The layer to copy: a text, or the whole button frame. */
  node: TextNode | FrameNode;
  /** Its words (all of a button's text). */
  text: string;
  role: string;
  fontSize: number;
  box: Box;
  /** A text-only auto-layout block kept whole (a details table, a list): it spans the column. */
  block?: boolean;
}

interface PhotoRef {
  node: ImageNode;
  /** Its visible part on this slide, slide-relative. */
  box: Box;
  /** The point of the photo at the middle of what showed on this slide, 0–1 of the source. */
  focus: { cx: number; cy: number };
  /** Source pixels, for the aspect. */
  srcW: number;
  srcH: number;
}

export interface SlideIdea {
  index: number;
  pieces: Piece[];
  photo: PhotoRef | null;
  /** Share of the slide the main photo covers. */
  photoCover: number;
  /** Words sit on the photo (not beside it). */
  onPhoto: boolean;
  /** The photo is above the words (else below), when beside them. */
  photoFirst: boolean;
  /** Where the words sat: 0 top … 1 bottom (the middle of their block). */
  anchor: number;
  /** The words sat in a filled card: its look. */
  card: { fill: Paint; radius: number; stroke: string | null; strokeWidth: number } | null;
  /** A see-through shape over the photo, slide-relative, so text stays readable. */
  scrim: { paint: Paint; box: Box } | null;
  background: string;
  /** Mostly centered copy. */
  centered: boolean;
  /** Layers left out (decoration, page counters, "swipe" hints). */
  dropped: string[];
}

const area = (b: Box) => Math.max(0, b.w) * Math.max(0, b.h);
const clip = (b: Box, r: Box): Box => {
  const x = Math.max(b.x, r.x);
  const y = Math.max(b.y, r.y);
  return { x, y, w: Math.min(b.x + b.w, r.x + r.w) - x, h: Math.min(b.y + b.h, r.y + r.h) - y };
};
const union = (bs: Box[]): Box | null => {
  if (!bs.length) return null;
  const x = Math.min(...bs.map((b) => b.x));
  const y = Math.min(...bs.map((b) => b.y));
  return { x, y, w: Math.max(...bs.map((b) => b.x + b.w)) - x, h: Math.max(...bs.map((b) => b.y + b.h)) - y };
};
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const solidOf = (p: Paint | null | undefined) => (p && p.kind === 'solid' ? p.color : null);
const alphaOf = (hex: string) => (hex.length === 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1);
const textOf = (n: SceneNode): string => {
  const out: string[] = [];
  walk([n], (c) => void (c.type === 'text' && out.push(c.text)));
  return out.join(' ').trim();
};
const HEADING = ['eyebrow', 'headline', 'subhead'];
/** An auto-layout block of copy that isn't a heading: label/value rows, a list, rules between them. */
const copyBlock = (f: FrameNode) => {
  if (f.layout === 'none' || f.children.length < 2) return false;
  let texts = 0;
  let ok = true;
  walk(f.children, (c) => {
    if (c.type === 'image' || (c.role && HEADING.includes(c.role))) ok = false;
    if (c.type === 'text') texts++;
  });
  return ok && texts >= 2;
};
const onlyText = (f: FrameNode) => {
  let ok = true;
  let texts = 0;
  walk(f.children, (c) => {
    if (c.type === 'text') texts++;
    else if (c.type !== 'frame') ok = false;
  });
  return ok && texts > 0 && texts <= 3;
};

/** Roles for pieces that don't say: the biggest is the headline; smaller text before it an eyebrow, after it a subhead, meta, price, CTA or body. */
function inferRoles(pieces: Piece[]) {
  const loose = pieces.filter((p) => !KNOWN_ROLES.includes(p.role));
  if (!loose.length) return;
  const hasHead = pieces.some((p) => p.role === 'headline');
  const texts = pieces.filter((p) => !p.block);
  if (!texts.length) return;
  const top = Math.max(...texts.map((p) => p.fontSize));
  const smallest = Math.min(...texts.map((p) => p.fontSize));
  const headAt = hasHead ? pieces.findIndex((p) => p.role === 'headline') : pieces.findIndex((p) => !p.block && p.fontSize === top);
  pieces.forEach((p, i) => {
    if (KNOWN_ROLES.includes(p.role)) return;
    const w = words(p.text);
    if (i === headAt) p.role = 'headline';
    else if (p.node.type === 'frame') p.role = CTA_WORDS.test(p.text) ? 'cta' : 'meta';
    else if (i < headAt) p.role = w <= 8 ? 'eyebrow' : 'body';
    else if (/\$\s?\d/.test(p.text) && w <= 6) p.role = 'price';
    else if (w <= 6 && CTA_WORDS.test(p.text)) p.role = 'cta';
    else if (p.fontSize >= top * 0.6 && p.fontSize > smallest * 1.2) p.role = 'subhead';
    else if (w <= 8 && ((p.node as TextNode).uppercase || p.fontSize <= smallest * 1.05)) p.role = 'meta';
    else p.role = 'body';
  });
}

/** Reads each slide of a board as an idea. */
export function readIdea(board: Doc, layout?: LayoutMap): SlideIdea[] {
  const lay = layout ?? computeLayout(board.nodes);
  const abs = absoluteBoxes(board.nodes, lay);
  const W = board.slideWidth;
  const H = board.slideHeight;
  // Each top-level layer's paint order, so a scrim counts only when it sits above the photo.
  const order = new Map<string, number>();
  let z = 0;
  walk(board.nodes, (n) => void order.set(n.id, z++));

  return board.slides.map((sl, i) => {
    const slide: Box = { x: i * W, y: 0, w: W, h: H };
    const on = (b: Box | undefined) => !!b && area(clip(b, slide)) > 0.5 * area(b);
    const pieces: Piece[] = [];
    const photos: { node: ImageNode; vis: Box; b: Box }[] = [];
    const shapes: { n: SceneNode; vis: Box; paint: Paint }[] = [];
    const dropped: string[] = [];
    let cardVotes = new Map<string, { f: FrameNode; chars: number }>();
    const cardOf = new Map<string, FrameNode>();

    walk(board.nodes, (n, parent) => {
      if (!n.visible) return false;
      const b = abs.get(n.id);
      if (!b) return false;
      // A card (a filled frame of copy, smaller than the slide) passes its look to the text inside.
      if (parent && cardOf.has(parent.id)) cardOf.set(n.id, cardOf.get(parent.id)!);
      if (n.type === 'frame') {
        const fillHex = solidOf(n.fill);
        const filled = (!!n.fill && (fillHex === null || alphaOf(fillHex) > 0.05)) || n.strokeWidth > 0;
        if (filled && on(b) && onlyText(n) && area(b) < 0.25 * W * H && n.role !== 'headline') {
          const text = textOf(n);
          let size = 0;
          walk(n.children, (c) => void (c.type === 'text' && (size = Math.max(size, c.fontSize))));
          pieces.push({ node: n, text, role: n.role ?? '', fontSize: size, box: clip(b, slide) });
          return false;
        }
        if (on(b) && area(b) < 0.9 * W * H && copyBlock(n)) {
          let size = 0;
          walk(n.children, (c) => void (c.type === 'text' && (size = Math.max(size, c.fontSize))));
          pieces.push({ node: n, text: textOf(n), role: n.role && KNOWN_ROLES.includes(n.role) ? n.role : 'body', fontSize: size, box: clip(b, slide), block: true });
          return false;
        }
        if (filled && area(b) < 0.9 * W * H && area(clip(b, slide)) > 0) cardOf.set(n.id, n);
        if (!filled || area(b) >= 0.9 * W * H) return;
      }
      if (n.type === 'text') {
        if (!n.text.trim() || !on(b)) return;
        if (COUNTER.test(n.text)) return void dropped.push(`page counter “${n.text.trim()}”`);
        if (SWIPE.test(n.text) && words(n.text) <= 5) return void dropped.push(`“${n.text.trim()}” (no swiping here)`);
        pieces.push({ node: n, text: n.text, role: n.role ?? '', fontSize: n.fontSize, box: clip(b, slide) });
        const card = cardOf.get(n.id);
        if (card) {
          const v = cardVotes.get(card.id) ?? { f: card, chars: 0 };
          v.chars += n.text.length;
          cardVotes.set(card.id, v);
        }
        return;
      }
      if (n.type === 'image') {
        const vis = clip(b, slide);
        if (n.assetId && area(vis) > 0) photos.push({ node: n, vis, b });
        return;
      }
      if (n.type === 'rect' || n.type === 'ellipse' || n.type === 'frame') {
        const vis = clip(b, slide);
        if (area(vis) <= 0) return;
        const paint = n.fill;
        const hex = solidOf(paint);
        const seeThrough = !!paint && (paint.kind !== 'solid' || (hex !== null && alphaOf(hex) < 0.95) || n.opacity < 0.95);
        if (paint && seeThrough && area(vis) >= 0.12 * W * H) shapes.push({ n, vis, paint: n.opacity < 0.95 && hex ? { kind: 'solid', color: withAlpha(hex, alphaOf(hex) * n.opacity) } : paint });
        else if (n.type !== 'frame') dropped.push(n.name);
      }
    });

    // Reading order: top to bottom, then left to right within a line.
    pieces.sort((a, b) => (Math.abs(a.box.y - b.box.y) < Math.min(a.box.h, b.box.h) / 2 ? a.box.x - b.box.x : a.box.y - b.box.y));
    inferRoles(pieces);

    // The main photo: the one showing most on this slide; small pictures (logos, stickers) are left out.
    photos.sort((a, b) => area(b.vis) - area(a.vis));
    const main = photos[0] && area(photos[0].vis) >= 0.08 * W * H ? photos[0] : null;
    for (const p of photos) if (p !== main) dropped.push(p.node.name);
    let photo: PhotoRef | null = null;
    if (main) {
      const meta = board.assets[main.node.assetId!];
      const srcW = meta?.width || main.b.w;
      const srcH = meta?.height || main.b.h;
      const g = cropGeometry(main.node, main.b.w, main.b.h, srcW, srcH);
      // The middle of the visible part, in the layer's own px, then in the source's.
      let lx = main.vis.x + main.vis.w / 2 - main.b.x;
      let ly = main.vis.y + main.vis.h / 2 - main.b.y;
      if (main.node.flipX) lx = main.b.w - lx;
      if (main.node.flipY) ly = main.b.h - ly;
      const sx = main.node.fit === 'fit' ? 0.5 * srcW : g.sx + lx / g.k;
      const sy = main.node.fit === 'fit' ? 0.5 * srcH : g.sy + ly / g.k;
      photo = { node: main.node, box: { ...main.vis, x: main.vis.x - slide.x }, focus: { cx: sx / srcW, cy: sy / srcH }, srcW, srcH };
    }
    const photoCover = photo ? area(photo.box) / (W * H) : 0;
    const copy = union(pieces.map((p) => ({ ...p.box, x: p.box.x - slide.x })));
    const onPhoto = !!(photo && copy && area(clip(copy, photo.box)) > 0.5 * area(copy));
    const photoFirst = !photo || !copy ? true : photo.box.y + photo.box.h / 2 <= copy.y + copy.h / 2;
    const anchor = copy ? (copy.y + copy.h / 2) / H : 0.5;

    // The card most of the copy sits in.
    const chars = pieces.reduce((s, p) => s + p.text.length, 0) || 1;
    const vote = [...cardVotes.values()].sort((a, b) => b.chars - a.chars)[0];
    const card = vote && vote.chars > chars * 0.6 && vote.f.fill ? { fill: vote.f.fill, radius: vote.f.radius, stroke: vote.f.stroke, strokeWidth: vote.f.strokeWidth } : null;
    cardVotes = new Map();

    // A scrim: a see-through shape above the photo where the words are.
    const above = (n: SceneNode) => !main || (order.get(n.id) ?? 0) > (order.get(main.node.id) ?? 0);
    const sc = onPhoto && copy ? shapes.find((s) => above(s.n) && area(clip({ ...s.vis, x: s.vis.x - slide.x }, copy)) > 0.3 * area(copy)) : undefined;
    const scrim = sc ? { paint: sc.paint, box: { ...sc.vis, x: sc.vis.x - slide.x } } : null;
    for (const s of shapes) if (s !== sc) dropped.push(s.n.name);

    const centeredChars = pieces.filter((p) => p.node.type === 'text' && p.node.align === 'center').reduce((s, p) => s + p.text.length, 0);
    return { index: i, pieces, photo, photoCover, onPhoto, photoFirst, anchor, card, scrim, background: sl.background ?? board.background, centered: centeredChars > chars / 2, dropped };
  });
}

function withAlpha(hex: string, a: number) {
  const base = hex.slice(0, 7);
  return `${base}${Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, '0').toUpperCase()}`;
}

// ---------- building ----------

/** A copy of a piece's layer for the new board: fresh ids, its role, wrapping to the column. */
function copyPiece(p: Piece, wrap: boolean): SceneNode {
  const n = cloneWithNewIds(deepClone(p.node)) as TextNode | FrameNode;
  n.x = 0;
  n.y = 0;
  n.role = p.role;
  delete n.free;
  delete n.bind;
  delete n.cloneOf;
  walk([n], (c) => {
    delete c.bind;
    delete c.cloneOf;
  });
  if (n.type === 'text') {
    n.sizingH = wrap ? 'fill' : 'hug';
    n.sizingV = 'hug';
  } else {
    n.sizingH = p.block ? 'fill' : 'hug';
    n.sizingV = 'hug';
  }
  return n;
}

/**
 * A column of copy at a fixed width, grouped the way the hierarchy reads (heading unit, body,
 * action), each level's gap a role on the board's scale.
 */
function copyStack(nodes: SceneNode[], width: number, board: Doc, name = 'Copy'): FrameNode {
  const items: UnitItem[] = nodes.map((n) => ({ type: n.type, role: n.role, key: n.key, fontSize: n.type === 'text' ? n.fontSize : undefined, group: n.type === 'frame' }));
  const plan = planUnits(items);
  const unit = (u: UnitPlan, top: boolean, label: string): FrameNode =>
    makeFrame(0, 0, width, 100, {
      name: label,
      fill: null,
      clip: false,
      layout: 'column',
      gap: roleValue(u.role, board),
      padding: { t: 0, r: 0, b: 0, l: 0 },
      sizingH: top ? 'fixed' : 'fill',
      sizingV: 'hug',
      children: u.children.map((c) => (typeof c === 'number' ? nodes[c] : unit(c, false, c.name ? c.name[0].toUpperCase() + c.name.slice(1) : 'Stack'))),
    });
  return unit(plan, true, name);
}

/** The photo, cropped for a new box around the same subject. */
function photoLayer(ref: PhotoRef, x: number, y: number, w: number, h: number, name = 'Photo'): ImageNode {
  const im = makeImage(x, y, w, h, ref.node.assetId, ref.node.name || name);
  im.crop = { zoom: 1, cx: ref.focus.cx, cy: ref.focus.cy };
  im.adjust = { ...ref.node.adjust };
  if (ref.node.effects?.length) im.effects = deepClone(ref.node.effects).map((e) => ({ ...e, id: uid() }));
  im.flipX = ref.node.flipX;
  im.flipY = ref.node.flipY;
  if (ref.node.fit === 'fit') im.fit = 'fit';
  if (ref.node.key) im.key = ref.node.key;
  return im;
}

const heightOf = (n: SceneNode) => computeLayout([n]).get(n.id)?.h ?? n.h;

/** Pieces kept for a format: a Reel cover keeps only its heading. */
function piecesFor(format: FormatId, idea: SlideIdea): Piece[] {
  if (format !== 'reel-cover') return idea.pieces;
  const head = idea.pieces.filter((p) => ['eyebrow', 'headline', 'subhead'].includes(p.role));
  return head.length ? head : idea.pieces.slice(0, 1);
}

/** Lays one slide's idea out on a 1080×1920 frame at x offset `ox`. Returns the layers. */
function tallFrame(idea: SlideIdea, format: 'story' | 'reel-cover', board: Doc, ox: number, notes: string[]): SceneNode[] {
  const W = board.slideWidth;
  const H = board.slideHeight;
  const out: SceneNode[] = [];
  const safeTop = format === 'reel-cover' ? REEL.top : TALL.top;
  const safeBottom = H - (format === 'reel-cover' ? REEL.bottom : TALL.bottom);
  const side = roleValue('page', board);
  const section = roleValue('section', board);
  const pieces = piecesFor(format, idea);

  const nodes = pieces.map((p) => {
    const n = copyPiece(p, true);
    if (format === 'reel-cover' && n.type === 'text') {
      const min = REEL_MIN[p.role];
      if (min && n.fontSize < min) {
        n.fontSize = min;
        delete n.textStyle;
      }
    }
    return n;
  });

  // Where the copy goes: on the photo, beside it (above or below), or on its own.
  const mode: 'overlay' | 'split' | 'type' = !idea.photo ? 'type' : !nodes.length || (idea.onPhoto && idea.photoCover >= 0.5) ? 'overlay' : 'split';
  const anchorAt: 'top' | 'center' | 'bottom' = idea.anchor < 0.4 ? 'top' : idea.anchor > 0.6 ? 'bottom' : 'center';
  // The lower half's right edge belongs to the like/comment/share buttons.
  const lowRight = mode === 'split' ? idea.photoFirst : anchorAt !== 'top';
  const right = lowRight ? TALL.right : side;
  const left = idea.centered ? right : side;
  const cardPad = idea.card ? roleValue('group', board) : 0;
  const width = W - left - right;

  let stack: FrameNode | null = null;
  if (nodes.length) {
    stack = copyStack(nodes, width - cardPad * 2, board);
    if (idea.card) {
      stack.fill = deepClone(idea.card.fill);
      stack.radius = idea.card.radius;
      stack.stroke = idea.card.stroke;
      stack.strokeWidth = idea.card.strokeWidth;
      stack.padding = { t: cardPad, r: cardPad, b: cardPad, l: cardPad };
      stack.w = width;
      stack.name = 'Card';
    }
  }
  const textH = stack ? heightOf(stack) : 0;
  const room = safeBottom - safeTop;
  if (stack && textH > room) notes.push(`${format === 'story' ? `Frame ${idea.index + 1}` : 'The cover'}'s copy is ${Math.round(textH)}px tall, more than the ${room}px between the buttons: cut words or a size step.`);

  const place = (y: number) => {
    if (!stack) return;
    stack.x = ox + left;
    stack.y = Math.round(Math.max(safeTop, Math.min(y, safeBottom - textH)));
  };

  if (mode === 'type') {
    place(anchorAt === 'top' ? safeTop : anchorAt === 'bottom' ? safeBottom - textH : safeTop + (room - textH) / 2);
  } else if (mode === 'overlay') {
    const bg = photoLayer(idea.photo!, ox, 0, W, H);
    bg.free = 'bleed';
    out.push(bg);
    if (idea.scrim) {
      // The same scrim over the same share of the frame, so it still sits behind the words.
      const s = idea.scrim.box;
      const r = makeShape('rect', ox, 0, W, H);
      r.name = 'Scrim';
      r.fill = deepClone(idea.scrim.paint);
      r.free = 'overlay';
      r.y = Math.round((s.y / sourceH) * H);
      r.h = Math.round((s.h / sourceH) * H);
      out.push(r);
    }
    place(anchorAt === 'top' ? safeTop : anchorAt === 'bottom' ? safeBottom - textH : safeTop + (room - textH) / 2);
  } else {
    // Split: the photo takes what the copy leaves, a section apart, bleeding off its own edge.
    // Never under the copy: when the copy needs the room the photo gets shorter, and goes when it would be a sliver.
    const max = Math.round(H * 0.62);
    const sliver = Math.round(H * 0.18);
    if (idea.photoFirst) {
      const ph = Math.min(max, safeBottom - textH - section);
      if (ph >= sliver) out.push(Object.assign(photoLayer(idea.photo!, ox, 0, W, ph), { free: 'bleed' as const }));
      else notes.push(`Frame ${idea.index + 1}: the copy needs the whole frame, so its photo was left out.`);
      place(ph >= sliver ? ph + section : safeTop + Math.max(0, (room - textH) / 2));
    } else {
      const py = Math.max(H - max, safeTop + textH + section);
      if (H - py >= sliver) out.push(Object.assign(photoLayer(idea.photo!, ox, py, W, H - py), { free: 'bleed' as const }));
      else notes.push(`Frame ${idea.index + 1}: the copy needs the whole frame, so its photo was left out.`);
      place(safeTop);
    }
  }
  if (stack) out.push(stack);
  return out;
}

/** Source slide height for mapping scrims; set per adapt call. */
let sourceH = 1350;

const looksSerif = (family: string) => /serif|garamond|playfair|times|baskerville|caslon|bodoni|didot|lora|merriweather|fraunces|georgia|libre|cormorant|crimson|spectral|newsreader|instrument serif/i.test(family) && !/sans/i.test(family);

/** Email sizes by role (px), whatever the carousel used: a 600px column read at arm's length. */
const EMAIL_SIZE: Record<string, { size: number; lh: number }> = {
  eyebrow: { size: 12, lh: 1.4 },
  headline: { size: 36, lh: 1.15 },
  subhead: { size: 20, lh: 1.35 },
  meta: { size: 13, lh: 1.5 },
  price: { size: 18, lh: 1.3 },
  body: { size: 16, lh: 1.55 },
  caption: { size: 13, lh: 1.5 },
  fine: { size: 11, lh: 1.5 },
  cta: { size: 16, lh: 1.25 },
  label: { size: 13, lh: 1.4 },
  value: { size: 16, lh: 1.4 },
};

/** The header section for an email: the photo, then the copy on the email's spacing scale. */
export function emailHeader(idea: SlideIdea, board: Doc, notes: string[], fallbackCta?: Piece, palette: Palette = paletteOf([idea])): FrameNode {
  const bgHex = /^#[0-9a-f]{6}$/i.test(idea.background) ? idea.background : EMAIL_STYLE.ground;
  const dark = (contrastRatio(bgHex, '#FFFFFF') ?? 1) > 4.5;
  const pad = roleValue('page', board);
  const swapped = new Set<string>();
  // One heading, one line under it, the action: an email header isn't the whole carousel.
  const keep: Piece[] = [];
  for (const role of ['eyebrow', 'headline', 'subhead']) {
    const p = idea.pieces.find((x) => x.role === role);
    if (p) keep.push(p);
  }
  if (!keep.some((p) => p.role === 'subhead')) {
    const body = idea.pieces.find((p) => p.role === 'body' && !p.block && p.node.type === 'text' && words(p.text) <= 40);
    if (body) keep.push(body);
  }
  const cta = idea.pieces.find((p) => p.role === 'cta') ?? fallbackCta;

  const nodes: SceneNode[] = keep.map((p) => {
    const n = copyPiece(p, true) as TextNode;
    if (n.type !== 'text') return n;
    const s = EMAIL_SIZE[p.role] ?? EMAIL_SIZE.body;
    n.fontSize = p.role === 'headline' ? Math.max(28, Math.min(44, Math.round((p.fontSize * EMAIL_WIDTH) / 1080 / 2) * 2, s.size + 8)) : s.size;
    n.lineHeight = s.lh;
    if (p.role === 'headline') n.letterSpacing = Math.min(0, Math.max(-2, n.letterSpacing));
    delete n.textStyle;
    delete n.spans;
    if (!isWebSafe(n.fontFamily)) {
      swapped.add(n.fontFamily);
      n.fontFamily = looksSerif(n.fontFamily) ? 'Georgia' : 'Arial';
      if (n.fontFamily === 'Arial' && n.fontWeight > 400 && n.fontWeight < 700) n.fontWeight = 700;
    }
    const need = n.fontSize >= 24 ? 3 : 4.5;
    if ((contrastRatio(n.fill.slice(0, 7), bgHex) ?? 21) < need) n.fill = dark ? '#FFFFFF' : palette.ink && (contrastRatio(palette.ink, bgHex) ?? 0) >= 4.5 ? palette.ink : p.role === 'eyebrow' || p.role === 'meta' ? EMAIL_STYLE.muted : EMAIL_STYLE.text;
    return n;
  });
  if (cta) {
    // A button: inboxes can't put words on a photo, but they all draw a colored cell with a link.
    // "Link in bio" means nothing in an inbox: the button is the link.
    const label = /link in (the )?bio/i.test(cta.text) ? 'See the details' : cta.text.replace(/\s*(→|›|»)\s*$/, '').trim() || 'Learn more';
    const srcFill = cta.node.type === 'frame' ? solidOf(cta.node.fill) : null;
    const onWhite = (c: string | null | undefined) => !!c && (contrastRatio(c.slice(0, 7), '#FFFFFF') ?? 1) >= 3;
    const color = onWhite(srcFill) ? srcFill!.slice(0, 7) : onWhite(palette.accent) ? palette.accent! : onWhite(palette.ink) ? palette.ink! : EMAIL_STYLE.accent;
    const t = copyPiece({ ...cta, node: (cta.node.type === 'frame' ? findText(cta.node) : cta.node) ?? (cta.node as TextNode) }, false) as TextNode;
    Object.assign(t, { text: label, fontSize: EMAIL_SIZE.cta.size, lineHeight: EMAIL_SIZE.cta.lh, fontWeight: 700, fill: '#FFFFFF', uppercase: false, letterSpacing: 0, align: 'center', decoration: 'none', role: undefined, name: label });
    delete t.textStyle;
    delete t.spans;
    if (!isWebSafe(t.fontFamily)) t.fontFamily = 'Arial';
    const btn = makeFrame(0, 0, 200, 48, {
      name: `Button`,
      role: 'cta',
      layout: 'row',
      sizingH: 'hug',
      sizingV: 'hug',
      fill: { kind: 'solid', color },
      clip: false,
      radius: cta.node.type === 'frame' ? Math.min(24, cta.node.radius) : 0,
      gap: 0,
      padding: { t: roleValue('item', board), b: roleValue('item', board), l: roleValue('group', board), r: roleValue('group', board) },
      alignItems: 'center',
      justify: 'center',
      children: [t],
      link: cta.node.link ?? '',
    });
    nodes.push(btn);
  }
  if (swapped.size) notes.push(`Inboxes don't have ${[...swapped].join(' or ')}: the header is set in Georgia/Arial so it wraps the same in the inbox.`);
  const copy = copyStack(nodes, EMAIL_WIDTH - pad * 2, board);
  copy.sizingH = 'fill';
  copy.padding = { t: pad, r: pad, b: pad, l: pad };
  copy.w = EMAIL_WIDTH;
  if (idea.centered) copy.alignItems = 'center';

  const children: SceneNode[] = [];
  if (idea.photo) {
    // A banner, not the carousel's tall crop: 3:2 at most, the subject kept in frame.
    const im = photoLayer(idea.photo, 0, 0, EMAIL_WIDTH, 400, 'Header photo');
    im.name = `Header photo [alt:${(keep.find((p) => p.role === 'headline')?.text ?? 'Photo').replace(/\s+/g, ' ').slice(0, 80)}]`;
    im.sizingH = 'fill';
    im.sizingV = 'fixed';
    children.push(im);
  }
  children.push(copy);
  return makeFrame(0, 0, EMAIL_WIDTH, 100, {
    name: 'Section / Header',
    layout: 'column',
    sizingH: 'fill',
    sizingV: 'hug',
    fill: { kind: 'solid', color: bgHex },
    clip: false,
    gap: 0,
    padding: { t: 0, r: 0, b: 0, l: 0 },
    children,
  });
}

export interface Palette {
  /** The darkest text color the carousel uses: body text on a light email. */
  ink?: string;
  /** The color its call to action is set in. */
  accent?: string;
}

/** Colors the email header borrows from the carousel, so it stays in the same palette (and brand). */
export function paletteOf(ideas: SlideIdea[]): Palette {
  const fills: { hex: string; role: string }[] = [];
  for (const idea of ideas)
    for (const p of idea.pieces)
      walk([p.node], (c) => {
        if (c.type === 'text' && /^#[0-9a-f]{6}/i.test(c.fill)) fills.push({ hex: c.fill.slice(0, 7), role: p.role });
        if (c.type === 'frame' && p.role === 'cta' && solidOf(c.fill)) fills.push({ hex: solidOf(c.fill)!.slice(0, 7), role: 'cta-fill' });
      });
  const dark = fills.filter((f) => (contrastRatio(f.hex, '#FFFFFF') ?? 0) >= 7).sort((a, b) => (contrastRatio(b.hex, '#FFFFFF') ?? 0) - (contrastRatio(a.hex, '#FFFFFF') ?? 0));
  const cta = fills.find((f) => f.role === 'cta-fill') ?? fills.find((f) => f.role === 'cta' && (contrastRatio(f.hex, '#FFFFFF') ?? 0) >= 3);
  return { ...(dark[0] ? { ink: dark[0].hex } : {}), ...(cta ? { accent: cta.hex } : {}) };
}

/** The carousel's closing call to action (last slide first), for an email header whose cover has none. */
export function lastCta(ideas: SlideIdea[]): Piece | undefined {
  for (let i = ideas.length - 1; i >= 0; i--) {
    const c = ideas[i].pieces.find((p) => p.role === 'cta');
    if (c) return c;
  }
  return undefined;
}

function findText(f: FrameNode): TextNode | null {
  let t: TextNode | null = null;
  walk(f.children, (c) => void (!t && c.type === 'text' && (t = c)));
  return t;
}

export interface Adapted {
  board: Doc;
  notes: string[];
}

/**
 * A new board in `format` from `src`'s idea. `slides` picks which slides a Story uses (all by
 * default); a Reel cover and an email header use `slides[0]` (the cover by default).
 */
export function adaptBoard(src: Doc, format: FormatId, opts: { slides?: number[]; layout?: LayoutMap } = {}): Adapted {
  const ideas = readIdea(src, opts.layout);
  sourceH = src.slideHeight;
  const f = FORMATS[format];
  const notes: string[] = [];
  const pick = (opts.slides?.length ? opts.slides : format === 'story' ? ideas.map((_, i) => i) : [0]).filter((i) => i >= 0 && i < ideas.length);
  if (!pick.length) throw new Error(`slides are 0-based slide indexes (0–${ideas.length - 1}).`);
  const dropped = [...new Set(pick.flatMap((i) => ideas[i].dropped))];

  let board: Doc;
  if (f.kind === 'email') {
    board = makeEmailBoard(`${src.name} · ${f.label}`);
    const idea = ideas[pick[0]];
    const header = emailHeader(idea, board, notes, lastCta(ideas), paletteOf(ideas));
    const root = makeEmailRoot([header], 'Email', EMAIL_STYLE.ground);
    board.nodes = [root];
    // An email's height follows its content; the store only re-measures the row being edited.
    board.slideHeight = Math.max(200, Math.ceil(computeLayout([root]).get(root.id)?.h ?? board.slideHeight));
    board.background = EMAIL_STYLE.ground;
    const head = idea.pieces.find((p) => p.role === 'headline')?.text.replace(/\s+/g, ' ').trim();
    const line = idea.pieces.find((p) => p.role === 'subhead' || p.role === 'body')?.text.replace(/\s+/g, ' ').trim();
    board.email = { ...(head ? { subject: head.slice(0, 80) } : {}), ...(line ? { preheader: line.slice(0, 90) } : {}) };
  } else {
    board = makeDoc();
    board.name = `${src.name} · ${f.label}`;
    board.slideWidth = f.w;
    board.slideHeight = f.h;
    board.slides = pick.map((i) => ({ id: uid(), background: ideas[i].background === src.background ? null : ideas[i].background }));
    board.background = src.background;
    board.nodes = pick.flatMap((i, k) => tallFrame(ideas[i], format as 'story' | 'reel-cover', board, k * f.w, notes));
  }
  // The same photo tray as the source, like a variation row.
  board.assets = { ...src.assets };
  board.assetOrder = [...src.assetOrder];
  board.tags = cleanTags([...(src.tags ?? []), f.tag]);
  board.adaptedFrom = src.id;
  const what = format === 'story' ? `${pick.length} frame${pick.length === 1 ? '' : 's'}, copy kept between the top ${TALL.top}px and bottom ${TALL.bottom}px` : format === 'reel-cover' ? `the cover's heading at grid size, inside the 4:5 feed and 3:4 grid crops` : 'photo, headline and button on the email scale';
  board.note = `${f.label} from “${src.name}”: ${what}.`;
  if (dropped.length) notes.push(`Left out: ${dropped.slice(0, 6).join(', ')}${dropped.length > 6 ? `, and ${dropped.length - 6} more` : ''}.`);
  return { board, notes };
}
