import Konva from 'konva';
import type { Box, FrameNode, SceneNode, TextNode } from './types';
import { clearRichCache, hasSpans, measureRich, richLines } from './richtext';
import { roleValue, snapToScale, spaceUnit, stepAlong, type SpaceRole } from './scale';

/** A board as the spacing scale sees it (kind, size and its own unit, if set). */
export type ScaleBoard = Parameters<typeof spaceUnit>[0];

// Layout engine: resolves every node's box (relative to its parent) from stored sizes,
// hug/fill sizing and auto layout frames. Pure function of the node tree (+ loaded fonts).

export type LayoutMap = Map<string, Box>;

// ---------- text measurement ----------

const measurer = new Konva.Text({ wrap: 'word', padding: 0 });
const measureCache = new Map<string, { w: number; h: number }>();

export function clearMeasureCache() {
  measureCache.clear();
  clearRichCache();
}

export function textFontStyle(t: TextNode) {
  return `${t.italic ? 'italic ' : ''}${t.fontWeight}`;
}

export function displayText(t: TextNode) {
  return t.uppercase ? t.text.toUpperCase() : t.text;
}

export function letterSpacingPx(t: TextNode) {
  return (t.letterSpacing / 100) * t.fontSize;
}

/** Measures text. `width` undefined = no wrapping (auto width). */
export function measureText(t: TextNode, width?: number): { w: number; h: number } {
  // Styled ranges change widths (a bold word is wider), so those layers are measured run by run.
  if (hasSpans(t)) return measureRich(t, width);
  const key = [t.text, t.uppercase, t.fontFamily, t.fontWeight, t.italic, t.fontSize, t.lineHeight, t.letterSpacing, width ?? 'auto'].join('|');
  const hit = measureCache.get(key);
  if (hit) return hit;
  measurer.setAttrs({
    text: displayText(t) || ' ',
    fontFamily: t.fontFamily,
    fontStyle: textFontStyle(t),
    fontSize: t.fontSize,
    lineHeight: t.lineHeight,
    letterSpacing: letterSpacingPx(t),
    width: (width === undefined ? 'auto' : Math.max(1, width)) as number,
  });
  // Round up to whole units, but ignore float noise: 2 lines of 9.5pt at 1.4737 is 28.0003, not 29.
  const up = (v: number) => Math.ceil(v - 0.01);
  const r = { w: width === undefined ? up(measurer.width()) : width, h: up(measurer.height()) };
  measureCache.set(key, r);
  return r;
}

export interface TextLine {
  text: string;
  /** Rendered width including letter spacing. */
  width: number;
  /** Last line of its paragraph (not stretched when justified). */
  last: boolean;
}

/**
 * The exact lines the canvas draws for a text layer at `width` (Konva's word wrap). The PDF
 * export places each one explicitly so line breaks match the canvas, and lint reads them.
 */
export function textLines(t: TextNode, width: number): TextLine[] {
  if (hasSpans(t)) return richLines(t, width).map((l) => ({ text: l.text, width: l.width, last: l.last }));
  measurer.setAttrs({
    text: displayText(t) || ' ',
    fontFamily: t.fontFamily,
    fontStyle: textFontStyle(t),
    fontSize: t.fontSize,
    lineHeight: t.lineHeight,
    letterSpacing: letterSpacingPx(t),
    width: Math.max(1, width),
  });
  const arr = (measurer as unknown as { textArr: { text: string; width: number; lastInParagraph: boolean }[] }).textArr;
  return arr.map((l) => ({ text: l.text, width: l.width, last: l.lastInParagraph }));
}

// ---------- layout ----------

/** Natural size of a node, given optional externally-imposed width/height (from fill sizing). */
function measure(n: SceneNode, map: LayoutMap, fixedW?: number, fixedH?: number): { w: number; h: number } {
  if (n.type === 'text') {
    let w: number;
    let h: number;
    if (fixedW !== undefined) w = fixedW;
    else if (n.sizingH === 'hug') w = measureText(n).w;
    else w = n.w;
    if (fixedH !== undefined) h = fixedH;
    else if (n.sizingV === 'hug') h = n.sizingH === 'hug' && fixedW === undefined ? measureText(n).h : measureText(n, w).h;
    else h = n.h;
    return { w, h };
  }
  if (n.type === 'frame') return layoutFrame(n, map, fixedW, fixedH);
  return { w: fixedW ?? n.w, h: fixedH ?? n.h };
}

function layoutFrame(f: FrameNode, map: LayoutMap, fixedW?: number, fixedH?: number): { w: number; h: number } {
  const auto = f.layout !== 'none';
  if (!auto) {
    const w = fixedW ?? f.w;
    const h = fixedH ?? f.h;
    for (const c of f.children) {
      const s = measure(c, map);
      map.set(c.id, { x: c.x, y: c.y, w: s.w, h: s.h });
    }
    return { w, h };
  }

  const row = f.layout === 'row';
  const pad = f.padding;
  const padMain = row ? pad.l + pad.r : pad.t + pad.b;
  const padCross = row ? pad.t + pad.b : pad.l + pad.r;
  const mainSizing = row ? f.sizingH : f.sizingV;
  const crossSizing = row ? f.sizingV : f.sizingH;
  const outerMain = row ? fixedW : fixedH;
  const outerCross = row ? fixedH : fixedW;

  const hugMain = outerMain === undefined && mainSizing === 'hug';
  const hugCross = outerCross === undefined && crossSizing === 'hug';
  const frameMain = outerMain ?? (row ? f.w : f.h);
  const frameCross = outerCross ?? (row ? f.h : f.w);
  const innerMain = hugMain ? undefined : Math.max(0, frameMain - padMain);
  const innerCross = hugCross ? undefined : Math.max(0, frameCross - padCross);

  const kids = f.children.filter((c) => c.visible);
  const sizes = new Map<string, { w: number; h: number }>();
  const mainOf = (s: { w: number; h: number }) => (row ? s.w : s.h);
  const crossOf = (s: { w: number; h: number }) => (row ? s.h : s.w);
  const childMainSizing = (c: SceneNode) => (row ? c.sizingH : c.sizingV);
  const childCrossSizing = (c: SceneNode) => (row ? c.sizingV : c.sizingH);
  const fit = (c: SceneNode, main?: number, cross?: number) =>
    row ? measure(c, map, main, cross) : measure(c, map, cross, main);

  // Pass 1: everything that doesn't fill the main axis.
  let used = 0;
  const fillers: SceneNode[] = [];
  for (const c of kids) {
    const crossFill = childCrossSizing(c) === 'fill' && innerCross !== undefined ? innerCross : undefined;
    if (childMainSizing(c) === 'fill' && innerMain !== undefined) {
      fillers.push(c);
      continue;
    }
    const s = fit(c, undefined, crossFill);
    sizes.set(c.id, s);
    used += mainOf(s);
  }
  const gapTotal = Math.max(0, kids.length - 1) * (f.justify === 'between' ? 0 : f.gap);
  // Pass 2: fill children share what's left.
  if (fillers.length && innerMain !== undefined) {
    const each = Math.max(0, (innerMain - used - gapTotal) / fillers.length);
    for (const c of fillers) {
      const crossFill = childCrossSizing(c) === 'fill' && innerCross !== undefined ? innerCross : undefined;
      const s = fit(c, each, crossFill);
      sizes.set(c.id, s);
      used += mainOf(s);
    }
  }

  let maxCross = 0;
  for (const c of kids) maxCross = Math.max(maxCross, crossOf(sizes.get(c.id)!));
  const resolvedInnerCross = innerCross ?? maxCross;
  // Cross-fill children inside a hugging frame stretch to the tallest sibling.
  if (innerCross === undefined) {
    for (const c of kids) {
      if (childCrossSizing(c) === 'fill') {
        const s = sizes.get(c.id)!;
        sizes.set(c.id, fit(c, mainOf(s), resolvedInnerCross));
      }
    }
  }

  const contentMain = used + gapTotal;
  const resolvedInnerMain = innerMain ?? contentMain;
  let gap = f.gap;
  let cursor = 0;
  if (f.justify === 'between') {
    gap = kids.length > 1 ? Math.max(0, (resolvedInnerMain - used) / (kids.length - 1)) : 0;
  } else if (f.justify === 'center') cursor = (resolvedInnerMain - contentMain) / 2;
  else if (f.justify === 'end') cursor = resolvedInnerMain - contentMain;

  const startMain = row ? pad.l : pad.t;
  const startCross = row ? pad.t : pad.l;
  for (const c of kids) {
    const s = sizes.get(c.id)!;
    const cm = mainOf(s);
    const cc = crossOf(s);
    let off = 0;
    if (f.alignItems === 'center') off = (resolvedInnerCross - cc) / 2;
    else if (f.alignItems === 'end') off = resolvedInnerCross - cc;
    const m = startMain + cursor;
    const x = row ? m : startCross + off;
    const y = row ? startCross + off : m;
    map.set(c.id, { x, y, w: s.w, h: s.h });
    cursor += cm + gap;
  }
  // Hidden children keep their stored geometry so the layers panel can still reference them.
  for (const c of f.children) if (!c.visible) map.set(c.id, { x: c.x, y: c.y, ...measure(c, map) });

  const main = hugMain ? contentMain + padMain : frameMain;
  const cross = hugCross ? maxCross + padCross : frameCross;
  return row ? { w: main, h: cross } : { w: cross, h: main };
}

export function computeLayout(nodes: SceneNode[]): LayoutMap {
  const map: LayoutMap = new Map();
  for (const n of nodes) {
    const s = measure(n, map);
    map.set(n.id, { x: n.x, y: n.y, w: s.w, h: s.h });
  }
  return map;
}

/** Absolute (strip-space) box of a node: sums parent offsets. Ignores ancestor rotation. */
export function absoluteBox(map: LayoutMap, path: string[]): Box | null {
  let x = 0;
  let y = 0;
  let last: Box | null = null;
  for (const pid of path) {
    const b = map.get(pid);
    if (!b) return null;
    x += b.x;
    y += b.y;
    last = b;
  }
  return last ? { x, y, w: last.w, h: last.h } : null;
}

// ---------- inferring auto layout from an arrangement (Figma's Shift+A) ----------

export interface InferredAutoLayout {
  layout: 'row' | 'column';
  gap: number;
  alignItems: 'start' | 'center' | 'end';
  /** The ids in the order the auto layout should hold them. */
  order: string[];
}

const EDGE_TOLERANCE = 1;

/** Do the boxes, sorted along an axis, sit one after another without overlapping on it? */
function stacksAlong(boxes: (Box & { id: string })[], row: boolean) {
  const s = [...boxes].sort((a, b) => (row ? a.x - b.x : a.y - b.y));
  for (let i = 1; i < s.length; i++) {
    const prevEnd = row ? s[i - 1].x + s[i - 1].w : s[i - 1].y + s[i - 1].h;
    if ((row ? s[i].x : s[i].y) < prevEnd - EDGE_TOLERANCE) return false;
  }
  return true;
}

/**
 * Works out the auto layout that reproduces how layers are already arranged, the way Figma does
 * when you press Shift+A: the direction they're stacked in, the space between them, and the edge
 * they line up on. Two layers keep their exact gap. Three or more get one even gap: the shared gap
 * if they're already evenly spaced, otherwise the average, rounded.
 */
export function inferAutoLayout(boxes: (Box & { id: string })[], force?: 'row' | 'column'): InferredAutoLayout {
  if (!boxes.length) return { layout: 'column', gap: 0, alignItems: 'start', order: [] };
  const row = rowAxis(boxes, force);
  const sorted = sortAlong(boxes, row);
  const gaps = gapsAlong(sorted, row);
  let gap = 0;
  if (gaps.length === 1) gap = gaps[0];
  else if (gaps.length > 1) {
    const even = Math.max(...gaps) - Math.min(...gaps) <= EDGE_TOLERANCE;
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    gap = even ? gaps[0] : mean;
  }
  // Keep half units (points on paper often land on .5), drop float noise.
  gap = Math.max(0, Math.round(gap * 2) / 2);
  return { layout: row ? 'row' : 'column', gap, alignItems: sharedEdge(sorted, row), order: sorted.map((b) => b.id) };
}

/** Whether boxes run along a row (else a column): how they're stacked, or where their centres spread out more. */
function rowAxis(boxes: Box[], force?: 'row' | 'column'): boolean {
  if (force) return force === 'row';
  if (boxes.length === 1) return boxes[0].w >= boxes[0].h;
  const asRow = stacksAlong(boxes as (Box & { id: string })[], true);
  const asColumn = stacksAlong(boxes as (Box & { id: string })[], false);
  if (asRow !== asColumn) return asRow;
  // Both (a diagonal) or neither (overlapping): follow where the centres spread out more.
  const cx = boxes.map((b) => b.x + b.w / 2);
  const cy = boxes.map((b) => b.y + b.h / 2);
  return Math.max(...cx) - Math.min(...cx) >= Math.max(...cy) - Math.min(...cy);
}

const sortAlong = <T extends Box>(boxes: T[], row: boolean) => [...boxes].sort((a, b) => (row ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x));

/** The space between each box and the next, boxes already sorted along the axis. */
function gapsAlong(sorted: Box[], row: boolean): number[] {
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i - 1];
    const c = sorted[i];
    gaps.push(row ? c.x - (p.x + p.w) : c.y - (p.y + p.h));
  }
  return gaps;
}

/** Cross-axis alignment: the edge the boxes share. Start wins ties, as in Figma. */
function sharedEdge(sorted: Box[], row: boolean): 'start' | 'center' | 'end' {
  const starts = sorted.map((b) => (row ? b.y : b.x));
  const ends = sorted.map((b) => (row ? b.y + b.h : b.x + b.w));
  const mids = sorted.map((b) => (row ? b.y + b.h / 2 : b.x + b.w / 2));
  const same = (v: number[]) => Math.max(...v) - Math.min(...v) <= EDGE_TOLERANCE;
  return sorted.length < 2 || same(starts) ? 'start' : same(mids) ? 'center' : same(ends) ? 'end' : 'start';
}

const unionBox = (boxes: Box[]): Box => {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y };
};

// ---------- hierarchy: which layers belong together, and how far apart ----------
// Shared by stacks built from a spec (gap: 'auto') and by stacks inferred from loose layers, so
// both make the same groups: a heading unit, the body, then the action, each tight inside and
// further apart from each other. Never three unlike things at one even gap.

/** Roles that open a block and read as one unit with each other. */
export const HEADING_ROLES = ['eyebrow', 'headline', 'subhead', 'meta'];
/** Running text: it wraps to its column. */
export const BODY_ROLES = ['body', 'caption', 'fine'];
/** What closes a block. */
export const TAIL_ROLES = ['cta', 'price'];
/** Sets of roles whose members sit at the related gap with each other. */
const RELATED_SETS = [HEADING_ROLES, ['label', 'value'], ['price', 'meta']];

/** What the hierarchy rules need to know about a child. */
export interface UnitItem {
  type: string;
  role?: string;
  key?: string;
  fontSize?: number;
  /** A stack or frame holding other layers. */
  group?: boolean;
}

const keyBase = (k?: string) => (k ? k.replace(/[-_ ]?\d+$/, '') : null);

/**
 * Equals in a list: keys that differ only by a trailing number, or the same type and role. Text
 * without roles also needs the same size; stacks and frames need a role they share (two unnamed
 * stacks are separate groups, not a list).
 */
export function likeItems(items: UnitItem[]): boolean {
  if (items.length < 2) return false;
  const bases = items.map((i) => keyBase(i.key));
  if (bases.every((b, i) => b && b !== items[i].key && b === bases[0])) return true;
  const a = items[0];
  if (!items.every((i) => i.type === a.type && i.role === a.role && !!i.group === !!a.group)) return false;
  if (a.role !== undefined) return true;
  if (a.group) return false;
  return a.type !== 'text' || items.every((i) => i.fontSize === a.fontSize);
}

/**
 * The gap role for a stack's children (gap: 'auto'): related for a related set or a pair, item for
 * like items or a heading + body pair, group for a stack of stacks (or a pair with a stack in it). 'nest' means three or more
 * unlike children, text and stacks mixed or not: they shouldn't share one gap, so the caller groups
 * them with planUnits.
 */
export function autoGapRole(items: UnitItem[]): SpaceRole | 'nest' {
  if (items.length < 2) return 'related';
  const roles = items.map((i) => i.role);
  if (roles.every((r) => r) && RELATED_SETS.some((set) => roles.every((r) => set.includes(r!)))) return 'related';
  if (likeItems(items)) return 'item';
  if (items.every((i) => i.group)) return 'group';
  if (items.length === 2) {
    if (items.some((i) => i.group)) return 'group';
    // A one-line heading and the copy under it are a step apart, not one unit.
    const [r0, r1] = rolesOf(items);
    return items.every((i) => i.type === 'text') && HEADING_ROLES.includes(r0) && (BODY_ROLES.includes(r1) || r1 === 'body') ? 'item' : 'related';
  }
  return 'nest';
}

/**
 * Roles for children that don't say. A leading run of non-text children (pictures, shapes, frames
 * without a heading role) is media. The biggest text is the headline, smaller text before it an
 * eyebrow, anything after it body; other pictures and frames count as body.
 */
function rolesOf(items: UnitItem[]): string[] {
  let media = 0;
  while (media < items.length && items[media].type !== 'text' && !HEADING_ROLES.includes(items[media].role ?? '') && !TAIL_ROLES.includes(items[media].role ?? '')) media++;
  const loose = items.filter((i) => !i.role && i.type === 'text' && i.fontSize);
  const big = loose.length && !items.some((i) => i.role === 'headline') ? Math.max(...loose.map((i) => i.fontSize!)) : null;
  const head = big === null ? -1 : items.findIndex((i) => !i.role && i.type === 'text' && i.fontSize === big);
  return items.map((it, i) => (i < media ? 'media' : it.role ?? (i === head ? 'headline' : it.type === 'text' && head >= 0 && i < head ? 'eyebrow' : 'body')));
}

export type UnitName = 'media' | 'copy' | 'heading' | 'body' | 'action';

/**
 * The units a block reads as, in order: media (a leading run of pictures, shapes or frames), heading
 * (the eyebrow/headline/subhead/meta run after it), body (what follows), action (a trailing cta/price run).
 */
export function headingUnits(items: UnitItem[]): { name: UnitName; idx: number[] }[] {
  const roles = rolesOf(items);
  let m = 0;
  while (m < roles.length && roles[m] === 'media') m++;
  let i = m;
  while (i < roles.length && HEADING_ROLES.includes(roles[i])) i++;
  let j = roles.length;
  while (j > i && TAIL_ROLES.includes(roles[j - 1])) j--;
  const range = (a: number, b: number) => Array.from({ length: b - a }, (_, k) => a + k);
  return ([
    { name: 'media', idx: range(0, m) },
    { name: 'heading', idx: range(m, i) },
    { name: 'body', idx: range(i, j) },
    { name: 'action', idx: range(j, roles.length) },
  ] as { name: UnitName; idx: number[] }[]).filter((u) => u.idx.length);
}

/** How children group: the gap role at this level, and each child an index or a nested unit. */
export interface UnitPlan {
  role: SpaceRole;
  name?: UnitName;
  children: (number | UnitPlan)[];
}

/** A run of children as one level: a single child stays an index, more get their own plan. */
function runPlan(items: UnitItem[], idx: number[], name: UnitName, role?: SpaceRole): number | UnitPlan {
  if (idx.length === 1) return idx[0];
  const r = role ?? autoGapRole(idx.map((i) => items[i]));
  return { role: r === 'nest' ? 'item' : r, name, children: idx };
}

/**
 * Groups children by the hierarchy, two levels deep. Like items, a related set or a pair stay one
 * level. Three or more unlike children read as up to three units, in order: media (leading
 * pictures, shapes, frames), copy (the heading unit plus the body after it) and action (a trailing
 * cta/price run).
 * - The heading unit's lines sit at related; one line needs no frame.
 * - Copy gap: item after a one-line heading, with body paragraphs as direct children at that gap;
 *   group after a heading of two or more lines, with a body of two or more in its own stack at item.
 * - Outer gap, one level above the copy gap: group after an item copy gap, section after a group
 *   one. Without a body (heading and action only) it is group.
 * - With only one unit there is no outer level: the plan is that unit.
 * Unlike children that make only a body (body, image, caption) fall back to one level at item.
 * Indices in nested plans always point into `items`.
 */
export function planUnits(items: UnitItem[]): UnitPlan {
  const all = items.map((_, i) => i);
  const role = autoGapRole(items);
  if (role !== 'nest') return { role, children: all };
  const units = new Map(headingUnits(items).map((u) => [u.name, u.idx]));
  const media = units.get('media') ?? [];
  const head = units.get('heading') ?? [];
  const body = units.get('body') ?? [];
  const action = units.get('action') ?? [];

  let copy: number | UnitPlan | null = null;
  let copyGap: SpaceRole | null = null;
  if (head.length && body.length) {
    if (head.length === 1) {
      copyGap = 'item';
      copy = { role: 'item', name: 'copy', children: [head[0], ...body] };
    } else {
      copyGap = 'group';
      copy = { role: 'group', name: 'copy', children: [runPlan(items, head, 'heading', 'related'), runPlan(items, body, 'body', 'item')] };
    }
  } else if (head.length) copy = runPlan(items, head, 'heading', 'related');
  else if (body.length) copy = runPlan(items, body, 'body');

  const parts = [media.length ? runPlan(items, media, 'media') : null, copy, action.length ? runPlan(items, action, 'action') : null].filter((p): p is number | UnitPlan => p !== null);
  if (parts.length === 1) {
    const only = parts[0];
    if (typeof only === 'number') return { role: 'item', children: all };
    const { name: _name, ...plan } = only;
    return plan;
  }
  return { role: copyGap === 'group' ? 'section' : 'group', children: parts };
}

/** A sibling layer as inferStacks sees it: its box (relative to its parent) and what it is. */
export interface StackBox extends Box, UnitItem {
  id: string;
}

/** A stack worked out from loose layers. Children are layer ids or nested stacks. */
export interface StackPlan {
  layout: 'row' | 'column';
  gap: number;
  alignItems: 'start' | 'center' | 'end';
  /** Where the stack's contents sit, in the layers' parent's coordinates. */
  box: Box;
  children: (string | StackPlan)[];
  /** Set when the stack is a heading, body or action unit (grouped by planUnits). */
  name?: UnitName;
}

/** A gap at least this many times the smallest one (or the unit) is a break between groups. */
const BREAK_RATIO = 1.6;

/**
 * Wraps loose sibling layers in stacks that keep their hierarchy. Along the axis they run on, the
 * gaps are sorted into classes (a gap ~1.6× the class below starts a new one); the stack splits at
 * its largest class and each run is worked out the same way, so tight things stay tight and
 * groups stay apart. Each level's gap snaps to the board's scale, and an inner gap is at most half
 * the gap around it (the outer one steps up the scale if needed). Evenly spaced but unlike layers
 * group by the heading-unit rule (planUnits) rather than sharing one gap.
 */
export function inferStacks(boxes: StackBox[], board: ScaleBoard, force?: 'row' | 'column'): StackPlan {
  const unit = spaceUnit(board);
  const snap = (v: number) => snapToScale(Math.max(0, v), board);
  const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);

  const finish = (row: boolean, gap: number, kids: (StackBox | StackPlan)[]): StackPlan => {
    const inner = Math.max(0, ...kids.map((k) => ('children' in k ? k.gap : 0)));
    while (gap < 2 * inner - 0.01) {
      const up = stepAlong(gap, board, 1);
      if (up <= gap) break;
      gap = up;
    }
    const boxesOf = kids.map((k) => ('children' in k ? k.box : k));
    return { layout: row ? 'row' : 'column', gap, alignItems: sharedEdge(boxesOf, row), box: unionBox(boxesOf), children: kids.map((k) => ('children' in k ? k : k.id)) };
  };

  type El = StackBox | StackPlan;
  const boxOf = (e: El): Box => ('children' in e ? e.box : e);
  // A stack already worked out (a tight run) is a group: body when units are grouped, media if it leads.
  const itemOfEl = (e: El): UnitItem => ('children' in e ? { type: 'frame', group: true } : e);

  /** Stacks for a unit plan over `els` (its indices point into `els`); ready-made stacks are named after their unit. */
  const fromUnits = (els: El[], plan: UnitPlan, row: boolean): StackPlan => {
    const names = new Map<number, UnitName>();
    for (const u of headingUnits(els.map(itemOfEl))) for (const i of u.idx) names.set(i, u.name);
    const rec = (p: UnitPlan, r: boolean): StackPlan => {
      const out = finish(
        r,
        roleValue(p.role, board),
        p.children.map((c) => {
          if (typeof c !== 'number') return rec(c, rowAxis(collect(c).map((i) => boxOf(els[i]))));
          const e = els[c];
          return 'children' in e && names.has(c) && !e.name ? { ...e, name: names.get(c) } : e;
        }),
      );
      return p.name ? { ...out, name: p.name } : out;
    };
    return rec(plan, row);
  };

  /** Three or more unlike units at one gap: group them by the unit model instead. */
  const grouped = (els: El[], row: boolean): StackPlan | null => {
    const items = els.map(itemOfEl);
    return autoGapRole(items) === 'nest' ? fromUnits(els, planUnits(items), row) : null;
  };

  const build = (bs: StackBox[], forced?: 'row' | 'column'): El => {
    if (bs.length === 1) return bs[0];
    const row = rowAxis(bs, forced);
    const sorted = sortAlong(bs, row);
    const gaps = gapsAlong(sorted, row).map((g) => Math.max(0, g));
    const classes = gapClasses(gaps, unit);
    const top = Math.max(...classes);
    if (top > 0) {
      const runs: StackBox[][] = [[sorted[0]]];
      gaps.forEach((_, i) => (classes[i] === top ? runs.push([sorted[i + 1]]) : runs[runs.length - 1].push(sorted[i + 1])));
      const els = runs.map((r) => build(r));
      // The runs sit at one gap class too, so the same rule applies at this level.
      return grouped(els, row) ?? finish(row, snap(mean(gaps.filter((_, i) => classes[i] === top))), els);
    }
    return grouped(sorted, row) ?? finish(row, snap(mean(gaps)), sorted);
  };

  const out = build(boxes, force);
  return 'children' in out ? out : { layout: 'column', gap: 0, alignItems: 'start', box: { x: out.x, y: out.y, w: out.w, h: out.h }, children: [out.id] };
}

/** Every leaf index in a unit plan, in order. */
const collect = (p: UnitPlan): number[] => p.children.flatMap((c) => (typeof c === 'number' ? [c] : collect(c)));


/** Each gap's class, 0 = the tightest. A gap ≥ 1.6× the smallest gap of the class below (or the unit, if bigger) starts a new class. */
function gapClasses(gaps: number[], unit: number): number[] {
  const sorted = [...new Set(gaps)].sort((a, b) => a - b);
  const classOf = new Map<number, number>();
  let c = 0;
  let floor = sorted[0];
  for (const g of sorted) {
    if (g >= BREAK_RATIO * Math.max(floor, unit)) {
      c++;
      floor = g;
    }
    classOf.set(g, c);
  }
  return gaps.map((g) => classOf.get(g)!);
}

/** Is `id`'s parent an auto layout frame? (Its x/y are then computed, not stored.) */
export function inAutoLayout(parent: FrameNode | null) {
  return !!parent && parent.layout !== 'none';
}

// Memoised layout per node tree (one per board). Keyed by the immutable nodes array.
let cacheVersion = -1;
let cache = new WeakMap<SceneNode[], LayoutMap>();
export function getLayout(nodes: SceneNode[], fontsVersion: number): LayoutMap {
  if (fontsVersion !== cacheVersion) {
    clearMeasureCache();
    cache = new WeakMap();
    cacheVersion = fontsVersion;
  }
  let m = cache.get(nodes);
  if (!m) {
    m = computeLayout(nodes);
    cache.set(nodes, m);
  }
  return m;
}

/** Height a board occupies: its slide height, or for auto-height boards the bottom of its content. */
export function contentBottom(nodes: SceneNode[], map: LayoutMap): number {
  let bottom = 0;
  for (const n of nodes) {
    const b = map.get(n.id);
    if (b && n.visible) bottom = Math.max(bottom, b.y + b.h);
  }
  return bottom;
}
