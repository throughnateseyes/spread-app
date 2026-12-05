import { autoGapRole, measureText, planUnits, textLines, type LayoutMap, type UnitItem, type UnitPlan } from './layout';
import { absoluteBoxes } from './render';
import { fontWeights } from './fonts';
import { LINK_ISSUE_TEXT, collectLinks } from './links';
import { ROLE_ORDER, isOnScale, roleOf, roleValue, scaleSteps, type SpaceRole } from './scale';
import { STYLE_LABEL, styleDiffs } from './tokens';
import { photoSharpness } from './sharpness';
import { walk } from './tree';
import type { Box, Brand, Doc, FrameNode, ImageNode, Paint, Project, SceneNode, TextNode } from './types';

// Layout lint: the mechanical checks ("the Floor") the app can compute exactly, so Claude spends
// its attention on taste instead of eyeballing margins. Pure function of the board + its layout,
// plus the project's brand when it has one (off-palette colors, off-brand fonts, sizes off the scale).

export interface LintIssue {
  severity: 'error' | 'warn';
  rule: string;
  message: string;
  /** 0-based page/slide index, when the issue is on one. */
  page: number | null;
  ids: string[];
  keys: (string | null)[];
}

const DEFAULT_MARGIN = 60;

export function hexRgb(c: string): [number, number, number, number] | null {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(c.trim());
  if (!m) return null;
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255, m[2] ? parseInt(m[2], 16) / 255 : 1];
}

export function luminance([r, g, b]: [number, number, number, number]) {
  const ch = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

export function contrastRatio(a: string, b: string): number | null {
  const x = hexRgb(a);
  const y = hexRgb(b);
  if (!x || !y) return null;
  const [l1, l2] = [luminance(x), luminance(y)].sort((p, q) => q - p);
  return (l1 + 0.05) / (l2 + 0.05);
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const contains = (outer: Box, p: { x: number; y: number }) => p.x >= outer.x && p.x <= outer.x + outer.w && p.y >= outer.y && p.y <= outer.y + outer.h;

export function lintBoard(doc: Doc, layout: LayoutMap, brand: Brand | null = null, project: Project | null = null): { issues: LintIssue[]; summary: string } {
  const issues: LintIssue[] = [];
  // Inboxes draw email text in their own fonts (Arial or Georgia, which have a regular and a
  // bold), so the weights a canvas font ships say nothing about how an email looks.
  if (doc.kind !== 'email') lintWeights(doc, issues);
  lintRepeats(doc, issues);
  // Structure rules read the auto layout tree, not geometry, so they run on emails too.
  lintSpacing(doc, issues);
  if (project) lintStyles(doc, project, issues);
  lintPhotos(doc, layout, issues);
  if (doc.kind === 'email') {
    lintLinks(doc, issues);
    lintNarrowText(doc, layout, issues);
    lintEmailText(doc, issues);
    if (brand) lintBrand(doc, brand, 'px', issues);
    return summarize(issues, 'Email layout is checked by spread_email_html.');
  }
  const W = doc.slideWidth;
  const H = doc.slideHeight;
  const N = doc.slides.length;
  const isDoc = doc.kind === 'document';
  // Print documents are in points; screen documents and carousels in px.
  const print = isDoc && doc.page?.units !== 'px';
  const u = print ? 'pt' : 'px';
  const m = doc.page?.margins ?? { t: DEFAULT_MARGIN, r: DEFAULT_MARGIN, b: DEFAULT_MARGIN, l: DEFAULT_MARGIN };
  const baseline = doc.page?.baseline ?? 0;
  const abs = absoluteBoxes(doc.nodes, layout);
  const add = (severity: LintIssue['severity'], rule: string, message: string, nodes: SceneNode[], page: number | null) =>
    issues.push({ severity, rule, message, page, ids: nodes.map((n) => n.id), keys: nodes.map((n) => n.key ?? null) });
  const label = (n: SceneNode) => (n.key ? `"${n.key}"` : n.type === 'text' ? `"${n.text.slice(0, 32).replace(/\n/g, ' ')}${n.text.length > 32 ? '…' : ''}"` : n.name);
  const pageOf = (b: Box) => Math.min(N - 1, Math.max(0, Math.floor((b.x + b.w / 2) / W)));

  // Visible nodes in paint order, with absolute boxes.
  const all: { n: SceneNode; b: Box; z: number }[] = [];
  walk(doc.nodes, (n) => {
    if (!n.visible) return false;
    const b = abs.get(n.id);
    if (b) all.push({ n, b, z: all.length });
  });
  const texts = all.filter((e): e is { n: TextNode; b: Box; z: number } => e.n.type === 'text' && e.n.text.trim().length > 0);

  // Empty pages.
  for (let i = 0; i < N; i++) {
    const region = { x: i * W, y: 0, w: W, h: H };
    if (!all.some((e) => overlaps(e.b, region))) add('warn', 'empty-page', `${isDoc ? 'Page' : 'Slide'} ${i + 1} is empty.`, [], i);
  }

  const lefts: { x: number; e: (typeof texts)[number] }[] = [];
  for (const e of texts) {
    const { n, b } = e;
    const p = pageOf(b);
    const px = b.x - p * W;

    // Off the page / across a page edge.
    if (b.y < 0 || b.y + b.h > H || b.x < 0 || b.x + b.w > N * W) add('error', 'off-page', `${label(n)} runs off the ${isDoc ? 'page' : 'slide'}.`, [n], p);
    const crossK = Math.floor(b.x / W) !== Math.floor((b.x + b.w - 0.01) / W);
    if (crossK) {
      if (isDoc) add('error', 'crosses-page', `${label(n)} crosses from page ${Math.floor(b.x / W) + 1} to the next. Pages don't continue into each other.`, [n], p);
      else add('warn', 'crosses-seam', `${label(n)} crosses a seam. Fine for a deliberate bridge, if the break falls between words.`, [n], p);
    }

    // Margins.
    if (!crossK) {
      const gaps = { left: px, right: W - (px + b.w), top: b.y, bottom: H - (b.y + b.h) };
      const want = { left: m.l, right: m.r, top: m.t, bottom: m.b };
      const short = (Object.keys(gaps) as (keyof typeof gaps)[]).filter((k) => gaps[k] < want[k] - 0.5 && gaps[k] >= 0);
      if (short.length) add('warn', 'margin', `${label(n)} is inside the ${short.map((k) => `${k} margin (${r1(gaps[k])} < ${want[k]})`).join(', ')}.`, [n], p);
    }

    // Cut-off text in a fixed-height box.
    if (n.sizingV === 'fixed' && measureText(n, b.w).h > b.h + 1) add('error', 'overflow', `${label(n)} doesn't fit its box: the last lines are cut off.`, [n], p);

    // Tiny text.
    const min = print ? 7 : isDoc ? 16 : 20;
    if (n.fontSize < min) add('warn', 'tiny-text', `${label(n)} is ${n.fontSize}${u}; below ${min} is hard to read${print ? ' in print' : ' on a screen'}.`, [n], p);

    // Line length and single-word last lines (body text only).
    const lines = textLines(n, b.w);
    const body = print ? n.fontSize <= 14 : n.fontSize <= 40;
    if (body && lines.length >= 2) {
      const full = lines.filter((l) => !l.last);
      const avg = full.length ? full.reduce((s, l) => s + l.text.length, 0) / full.length : 0;
      if (avg > 95) add('warn', 'line-length', `${label(n)} has lines of ~${Math.round(avg)} characters; 45–90 reads best.`, [n], p);
      else if (avg && avg < 25 && lines.length >= 3) add('warn', 'line-length', `${label(n)} has very short lines (~${Math.round(avg)} characters); widen the box or shorten the copy.`, [n], p);
      lines.forEach((l, i) => {
        if (l.last && i > 0 && !lines[i - 1].last && !/\s/.test(l.text.trim()) && l.text.trim().length > 0)
          add('warn', 'widow', `${label(n)} ends a paragraph with one word on its own line ("${l.text.trim()}").`, [n], p);
      });
    }

    // Line spacing and letter spacing change with size: big type tight, small type open.
    const display = print ? n.fontSize >= 24 : n.fontSize >= (isDoc ? 40 : 56);
    const lh = r1(n.lineHeight * 100) / 100;
    if (lines.length >= 2 && display && n.lineHeight > 1.25)
      add('warn', 'leading', `${label(n)} is display type (${n.fontSize}${u}) at ${lh} line height, so its lines drift apart. Set big type at 0.95–1.15 so it reads as one shape.`, [n], p);
    else if (lines.length >= 2 && body && !display && n.lineHeight < 1.3)
      add('warn', 'leading', `${label(n)} is body text at ${lh} line height, which feels cramped. Body reads best at 1.35–1.6.`, [n], p);
    if (n.uppercase && n.fontSize <= (print ? 14 : 32) && n.letterSpacing < 3)
      add('warn', 'tracking', `${label(n)} is small all-caps at ${r1(n.letterSpacing)}% letter spacing. Small caps need air: +5–12%.`, [n], p);
    else if (!n.uppercase && n.fontSize >= (print ? 36 : 96) && n.letterSpacing > 1)
      add('warn', 'tracking', `${label(n)} is ${n.fontSize}${u} with +${r1(n.letterSpacing)}% letter spacing, which looks loose at that size. Big type wants 0 to −3%.`, [n], p);
    if (n.uppercase && lines.length >= 3 && n.text.length > 80)
      add('warn', 'caps-body', `${label(n)} is ${lines.length} lines of all-caps, which reads slowly. Keep caps for labels and short heads; set this in sentence case.`, [n], p);

    // Baseline grid.
    if (baseline > 0) {
      const off = (b.y - m.t) % baseline;
      const d = Math.min(Math.abs(off), Math.abs(baseline - Math.abs(off)));
      if (d > 0.5) add('warn', 'baseline', `${label(n)} starts ${r1(d)}${u} off the ${baseline}${u} baseline grid (y=${r1(b.y)}).`, [n], p);
    }

    // Contrast against what's directly behind the text.
    const c = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    const under = all.filter((u) => u.z < e.z && u.n.type !== 'text' && contains(u.b, c)).pop();
    if (!(under && under.n.type === 'image')) {
      let bg = doc.slides[p]?.background ?? doc.background;
      if (under && (under.n.type === 'rect' || under.n.type === 'ellipse' || under.n.type === 'frame')) {
        const f = under.n.fill;
        if (f && f.kind === 'solid' && (hexRgb(f.color)?.[3] ?? 1) > 0.9) bg = f.color;
        else bg = '';
      }
      const ratio = bg ? contrastRatio(n.fill, bg) : null;
      const large = print ? n.fontSize >= 18 || (n.fontSize >= 14 && n.fontWeight >= 700) : n.fontSize >= 48;
      if (ratio !== null && ratio < (large ? 3 : 4.5)) add('warn', 'contrast', `${label(n)} has ${r1(ratio)}:1 contrast with its background; aim for ${large ? 3 : 4.5}:1.`, [n], p);
    }

    lefts.push({ x: r1(b.x), e });
  }

  // Overlapping text blocks.
  for (let i = 0; i < texts.length; i++)
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i];
      const b = texts[j];
      const ox = Math.min(a.b.x + a.b.w, b.b.x + b.b.w) - Math.max(a.b.x, b.b.x);
      const oy = Math.min(a.b.y + a.b.h, b.b.y + b.b.h) - Math.max(a.b.y, b.b.y);
      if (ox > 1 && oy > 1) add('warn', 'overlap', `${label(a.n)} and ${label(b.n)} overlap.`, [a.n, b.n], pageOf(a.b));
    }

  // Near-miss alignment: left edges 0.5–3 units apart on the same page.
  const byPage = new Map<number, typeof lefts>();
  for (const l of lefts) {
    const p = pageOf(l.e.b);
    byPage.set(p, [...(byPage.get(p) ?? []), l]);
  }
  for (const [p, all] of byPage) {
    // A right-aligned block (dates flush right) lines up on its right edge; its left edge is free.
    const rightOf = (e: (typeof lefts)[number]['e']) => r1(e.b.x + e.b.w);
    const list = all.filter((l) => all.some((o) => o !== l && o.x === l.x) || !all.some((o) => o !== l && Math.abs(rightOf(o.e) - rightOf(l.e)) < 0.5));
    const xs = [...new Set(list.map((l) => l.x))].sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i++) {
      const d = xs[i] - xs[i - 1];
      if (d >= 0.5 && d <= 3) {
        const a = list.filter((l) => l.x === xs[i - 1]).map((l) => l.e.n);
        const b = list.filter((l) => l.x === xs[i]).map((l) => l.e.n);
        add('warn', 'alignment', `Left edges almost line up: ${a.map(label).join(', ')} at x=${xs[i - 1]} vs ${b.map(label).join(', ')} at x=${xs[i]}.`, [...a, ...b], p);
      }
    }
  }

  // Inconsistent vertical rhythm: stacked text blocks whose gaps differ by a hair.
  for (const [p, list] of byPage) {
    const col = list.map((l) => l.e).sort((a, b) => a.b.y - b.b.y);
    const gaps: { g: number; a: TextNode; b: TextNode }[] = [];
    for (let i = 0; i < col.length; i++) {
      const a = col[i];
      // Measure from the lowest block on a line (a date beside a taller role isn't a gap).
      if (col.some((c) => c !== a && c.b.y < a.b.y + a.b.h && c.b.y + c.b.h > a.b.y && c.b.y + c.b.h > a.b.y + a.b.h + 0.5)) continue;
      const next = col.slice(i + 1).find((c) => c.b.y >= a.b.y + a.b.h - 0.5 && Math.min(a.b.x + a.b.w, c.b.x + c.b.w) - Math.max(a.b.x, c.b.x) > 0.5 * Math.min(a.b.w, c.b.w));
      // Rhythm is about the small gaps inside and between groups; a big jump is structure (a hanging date to the next one).
      if (next && next.b.y - (a.b.y + a.b.h) <= Math.max(36, 3 * a.n.fontSize * a.n.lineHeight)) gaps.push({ g: r1(next.b.y - (a.b.y + a.b.h)), a: a.n, b: next.n });
    }
    // With a baseline grid, the grid is the spacing scale: flag gaps that fall off it.
    if (baseline > 0) {
      for (const g of gaps) {
        const off = g.g % baseline;
        if (Math.min(off, baseline - off) > 0.25) add('warn', 'spacing', `Gap of ${g.g}${u} between ${label(g.a)} and ${label(g.b)} is off the ${baseline}${u} spacing grid.`, [g.a, g.b], p);
      }
      continue;
    }
    const values = [...new Set(gaps.map((g) => g.g))].sort((a, b) => a - b);
    for (let i = 1; i < values.length; i++) {
      const d = values[i] - values[i - 1];
      if (d > 0 && d <= 2) {
        const odd = gaps.filter((g) => g.g === values[i]).length <= gaps.filter((g) => g.g === values[i - 1]).length ? values[i] : values[i - 1];
        const g = gaps.find((x) => x.g === odd)!;
        add('warn', 'spacing', `Gap of ${odd} between ${label(g.a)} and ${label(g.b)} is a hair off the ${odd === values[i] ? values[i - 1] : values[i]} used elsewhere.`, [g.a, g.b], p);
      }
    }
  }

  // Type system.
  const families = new Set(texts.map((t) => t.n.fontFamily));
  if (families.size > 2) add('warn', 'type-system', `${families.size} font families (${[...families].join(', ')}); two is usually the limit.`, [], null);
  const sizes = [...new Set(texts.map((t) => t.n.fontSize))].sort((a, b) => a - b);
  if (sizes.length > 6) add('warn', 'type-system', `${sizes.length} different font sizes (${sizes.join(', ')}); pick a scale of 4–6.`, [], null);

  lintFormat(doc, texts, pageOf, add, label);
  if (!brand) lintPalette(doc, issues);

  lintFreeLayers(doc, abs, issues);
  lintTypeSteps(doc, issues);

  if (brand) lintBrand(doc, brand, u, issues);
  return summarize(issues);
}

export function summarize(issues: LintIssue[], clean = 'Clean: no layout issues found.') {
  const errors = issues.filter((i) => i.severity === 'error').length;
  const warns = issues.length - errors;
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const found = [errors && count(errors, 'error'), warns && count(warns, 'warning')].filter(Boolean).join(', ');
  return { issues, summary: issues.length ? `${found}.` : clean };
}

const fontKey = (f: string) =>
  f
    .toLowerCase()
    .replace(/\s+variable$/, '')
    .trim();

/** Text set in a weight its font doesn't have won't look the way the number says, with no other sign. */
function lintWeights(doc: Doc, issues: LintIssue[]) {
  walk(doc.nodes, (n) => {
    if (n.type !== 'text' || !n.visible) return;
    const weights = fontWeights(n.fontFamily, doc);
    if (!weights || weights.includes(n.fontWeight)) return;
    const message = `${n.fontFamily} has no ${n.fontWeight} weight. Available: ${weights.join(', ')}.`;
    issues.push({ severity: 'warn', rule: 'font-weight', message, page: null, ids: [n.id], keys: [n.key ?? null] });
  });
}

function lintRepeats(doc: Doc, issues: LintIssue[]) {
  walk(doc.nodes, (n) => {
    if (n.type !== 'frame' || !n.repeat) return;
    n.repeat.rows.forEach((row, i) => {
      const empty = n.repeat!.fields.filter((f) => !row[f]);
      if (empty.length) issues.push({ severity: 'warn', rule: 'repeat', message: `Card ${i + 1} in "${n.name}" has nothing for ${empty.join(', ')}.`, page: null, ids: [n.id], keys: [n.key ?? null] });
    });
    return false;
  });
}

/** Text that has drifted from its style: one issue per style, naming what differs. */
function lintStyles(doc: Doc, project: Project, issues: LintIssue[]) {
  for (const style of project.textStyles ?? []) {
    const off: TextNode[] = [];
    const what = new Set<string>();
    walk(doc.nodes, (n) => {
      if (n.type !== 'text' || n.textStyle !== style.id || n.cloneOf) return;
      const diffs = styleDiffs(n, style);
      if (!diffs.length) return;
      off.push(n);
      for (const k of diffs) what.add(STYLE_LABEL[k]);
    });
    if (off.length) issues.push({ severity: 'warn', rule: 'text-style', message: `${off.length} ${off.length === 1 ? 'layer differs' : 'layers differ'} from ${style.name}: ${[...what].join(', ')}.`, page: null, ids: off.map((n) => n.id), keys: off.map((n) => n.key ?? null) });
  }
}

/**
 * Email text boxed to a fixed width inside a wider card or column. The email keeps that width, so
 * it wraps where the canvas does, and an inbox font that runs wider (Arial for Roboto) breaks it in
 * new places: "1050 Post / St". Text that hugs its words or fills the card has no such limit.
 */
/** Photos enlarged past their own pixels (or below print resolution), which come out soft. */
function lintPhotos(doc: Doc, layout: LayoutMap, issues: LintIssue[]) {
  const abs = absoluteBoxes(doc.nodes, layout);
  const W = doc.slideWidth;
  walk(doc.nodes, (n) => {
    if (!n.visible) return false;
    if (n.type !== 'image' || !n.assetId) return;
    const b = abs.get(n.id);
    if (!b) return;
    const sharp = photoSharpness(n as ImageNode, b.w, b.h, doc.assets[n.assetId], doc);
    if (!sharp?.soft) return;
    const name = n.key ? `"${n.key}"` : `"${n.name}"`;
    const zoomed = n.fit === 'fill' && n.crop.zoom > 1.01;
    const fix = zoomed ? 'Zoom the crop out, make the frame smaller, or use a larger photo.' : 'Make the frame smaller or use a larger photo.';
    const what = sharp.dpi !== null ? `prints at ${sharp.dpi} dpi (150 or more looks sharp)` : `is enlarged to ${Math.round(sharp.scale * 100)}% of its pixels`;
    const page = doc.kind === 'email' ? null : Math.min(doc.slides.length - 1, Math.max(0, Math.floor((b.x + b.w / 2) / W)));
    issues.push({ severity: 'warn', rule: 'soft-photo', message: `Photo ${name} ${what} and will look soft. ${fix}`, page, ids: [n.id], keys: [n.key ?? null] });
  });
}

function lintNarrowText(doc: Doc, layout: LayoutMap, issues: LintIssue[]) {
  const visit = (list: SceneNode[], parent: FrameNode | null) => {
    for (const n of list) {
      if (!n.visible) continue;
      if (n.type === 'frame') {
        if (n.layout !== 'none') visit(n.children, n);
        continue;
      }
      if (n.type !== 'text' || n.sizingH === 'hug' || !parent || parent.layout !== 'column' || !/\S\s+\S/.test(n.text.trim())) continue;
      const b = layout.get(n.id);
      const pb = layout.get(parent.id);
      if (!b || !pb) continue;
      const cell = pb.w - parent.padding.l - parent.padding.r;
      if (b.w > cell * 0.75 || cell - b.w < 24 || textLines(n, b.w).length < 2) continue;
      const quote = `"${n.text.trim().slice(0, 32).replace(/\n/g, ' ')}${n.text.trim().length > 32 ? '…' : ''}"`;
      const where = /card/i.test(parent.name) || parent.fill ? 'card' : 'column';
      issues.push({
        severity: 'warn',
        rule: 'narrow-text',
        message: `${quote} is boxed to ${Math.round(b.w)}px inside a ${Math.round(cell)}px ${where}, so it wraps there, and inboxes that swap in a wider font can break it in new places. Set its width to Fill so it uses the whole ${where}.`,
        page: null,
        ids: [n.id],
        keys: [n.key ?? null],
      });
    }
  };
  visit(doc.nodes, null);
}

function lintLinks(doc: Doc, issues: LintIssue[]) {
  for (const l of collectLinks(doc.nodes)) {
    if (l.issue) issues.push({ severity: 'warn', rule: 'link', message: `Link on "${l.name}": ${LINK_ISSUE_TEXT[l.issue]}.`, page: null, ids: [l.id], keys: [l.key] });
  }
}

// ---------- spacing and grouping ----------
//
// Gestalt by proximity: things that belong together sit closer than things that don't, and every
// gap is a value on the board's spacing scale (scale.ts). These rules read the auto layout tree
// rather than measured boxes, so they run on emails as well as carousels and documents.

const SIDE_NAME = { t: 'top', r: 'right', b: 'bottom', l: 'left' } as const;
const fmt = (v: number) => String(Math.round(v * 100) / 100);
const listAnd = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const snippet = (t: string, max = 28) => `"${t.trim().slice(0, max).replace(/\n/g, ' ')}${t.trim().length > max ? '…' : ''}"`;
/** How a frame is named in a message: its key, else its layer name. */
const frameLabel = (n: SceneNode) => `"${n.key ?? n.name}"`;
/** How a child is named in a list of siblings: key, role, a quote of its text, or its layer name. */
const shortName = (n: SceneNode) => n.key ?? n.role ?? (n.type === 'text' ? snippet(n.text, 20) : n.name);
const isAuto = (n: SceneNode): n is FrameNode => n.type === 'frame' && n.layout !== 'none';
const visibleKids = (f: FrameNode) => f.children.filter((c) => c.visible);
/** A fill or stroke that draws a box: the edge content can sit too close to. */
const boxed = (f: FrameNode) => (!!f.fill && !(f.fill.kind === 'solid' && (hexRgb(f.fill.color)?.[3] ?? 1) === 0)) || (!!f.stroke && f.strokeWidth > 0);
/**
 * A layer a repeat generated (a copied card, or a line of them): it's checked once, through the
 * first card it was copied from. The first line holds that card, so it stays.
 */
const generated = (n: SceneNode, parent: FrameNode | null) => !!n.cloneOf && !(parent?.repeat && parent.children[0] === n);
function lintSpacing(doc: Doc, issues: LintIssue[]) {
  const email = doc.kind === 'email';
  const steps = scaleSteps(doc).filter((s) => s > 0);
  const ladder = steps.map(fmt).join(' ');
  const rv = (r: SpaceRole) => roleValue(r, doc);
  const tag = (s: number) => {
    const r = roleOf(s, doc);
    return r ? `${fmt(s)} (${r})` : fmt(s);
  };
  const nearest = (v: number) => {
    const lo = [...steps].reverse().find((s) => s < v - 0.01);
    const hi = steps.find((s) => s > v + 0.01);
    return [lo, hi]
      .filter((s): s is number => s !== undefined)
      .map(tag)
      .join(' or ');
  };
  const roles = ROLE_ORDER.map((r) => ({ r, v: rv(r) }));
  const add = (rule: string, message: string, nodes: SceneNode[]) =>
    issues.push({ severity: 'warn', rule, message, page: null, ids: nodes.map((n) => n.id), keys: nodes.map((n) => n.key ?? null) });
  const gaps = new Map<number, FrameNode[]>();

  walk(doc.nodes, (f, parent) => {
    if (!f.visible || generated(f, parent)) return false;
    if (!isAuto(f)) return;
    const kids = visibleKids(f);
    // The gap only separates something when there are two children and justify doesn't override it.
    const spaced = kids.length >= 2 && f.justify !== 'between';

    // off-scale: gap and padding sides on the board's ladder. One issue per frame.
    const off: string[] = [];
    const offVals: number[] = [];
    if (spaced && !isOnScale(f.gap, doc)) {
      off.push(`gap ${fmt(f.gap)}`);
      offVals.push(f.gap);
    }
    const sidesBy = new Map<number, string[]>();
    for (const s of ['t', 'r', 'b', 'l'] as const) if (!isOnScale(f.padding[s], doc)) sidesBy.set(f.padding[s], [...(sidesBy.get(f.padding[s]) ?? []), SIDE_NAME[s]]);
    for (const [v, names] of sidesBy) {
      off.push(names.length === 4 ? `padding ${fmt(v)}` : `padding ${names.join('/')} ${fmt(v)}`);
      offVals.push(v);
    }
    if (off.length) {
      const vals = [...new Set(offVals)];
      const near = vals.length === 1 ? nearest(vals[0]) : vals.map((v) => `${nearest(v)} for ${fmt(v)}`).join('; ');
      add('off-scale', `${frameLabel(f)} ${listAnd(off)} ${off.length === 1 ? 'is' : 'are'} off the spacing scale (${ladder}). Nearest: ${near}.`, [f]);
    }

    if (spaced && f.gap > 0) gaps.set(f.gap, [...(gaps.get(f.gap) ?? []), f]);

    // card-padding: inside a drawn box, content must sit no closer to the edge than to itself.
    if (boxed(f) && kids.length >= 2 && f.gap > 0) {
      const min = Math.min(f.padding.t, f.padding.r, f.padding.b, f.padding.l);
      if (min < f.gap - 0.01) {
        const sides = (['t', 'r', 'b', 'l'] as const).filter((s) => Math.abs(f.padding[s] - min) < 0.01).map((s) => SIDE_NAME[s]);
        const where = sides.length === 4 ? '' : ` on the ${listAnd(sides)}`;
        const up = steps.find((s) => s > f.gap + 0.01);
        const what = kids.every((k) => k.type === 'text') ? 'lines' : 'items';
        add(
          'card-padding',
          `${frameLabel(f)} has ${fmt(min)} padding${where} but ${fmt(f.gap)} between its ${what}: content sits closer to the edge than to itself. Make padding at least the gap (${fmt(f.gap)}${up ? ` or ${fmt(up)}` : ''}).`,
          [f],
        );
      }
    }

    // uniform-gap: unlike children all one even gap apart, where the stack builder (layout.ts
    // planUnits, the one definition of how children group) would nest them into units instead.
    // An email's root column carries section rhythm in each section's padding, so it's exempt; a
    // stack of stacks is peers at one level (sections, cards), so one even gap is right there.
    if (spaced && f.gap > 0 && kids.length >= 3 && !(email && !parent) && !kids.every(isAuto)) {
      const items: UnitItem[] = kids.map((k) => ({ type: k.type, role: k.role, key: k.key, fontSize: k.type === 'text' ? k.fontSize : undefined, group: k.type === 'frame' }));
      const plan = autoGapRole(items) === 'nest' ? planUnits(items) : null;
      const isUnit = (c: number | UnitPlan): c is UnitPlan => typeof c !== 'number';
      // planUnits falls back to one level at item when the children make no units: nothing to nest.
      if (plan && (plan.role !== 'item' || plan.children.some(isUnit))) {
        const g = f.gap;
        const outer = rv(plan.role);
        // Flag only when the plan changes a distance: a unit (at either level) sits tighter than
        // the current gap, or the gap between units grows. Re-wrapping at the same spacing is silent.
        const tighter = (u: UnitPlan): boolean => rv(u.role) < g - 0.01 || u.children.filter(isUnit).some(tighter);
        if (outer > g + 0.01 || plan.children.filter(isUnit).some(tighter)) {
          const leaves = (u: UnitPlan): number[] => u.children.flatMap((c) => (typeof c === 'number' ? [c] : leaves(c)));
          const stack = (u: UnitPlan) => `${leaves(u).map((i) => shortName(kids[i])).join(' + ')} in one stack (${u.role}, ${fmt(rv(u.role))})`;
          // Outer units first, then what goes inside each of them.
          const fixes: string[] = [];
          for (const u of plan.children.filter(isUnit)) {
            fixes.push(`put ${stack(u)}`);
            for (const inner of u.children.filter(isUnit)) fixes.push(`inside it, put ${stack(inner)}`);
          }
          fixes.push(Math.abs(g - outer) > 0.01 ? `set this gap to ${plan.role} (${fmt(outer)})` : `keep this gap at ${plan.role} (${fmt(outer)})`);
          const sep = fixes.some((x) => x.startsWith('inside')) ? '; ' : ', ';
          const said = fixes.length > 1 ? `${fixes.slice(0, -1).join(sep)}${sep}and ${fixes[fixes.length - 1]}` : fixes[0];
          add('uniform-gap', `${frameLabel(f)} spaces ${listAnd(kids.map(shortName))} all ${fmt(g)} apart. They aren't equals: ${said}.`, [f]);
        }
      }
    }

    // grouping (nesting): a same-axis stack directly inside another must be tighter than the space
    // around it, and a heading unit (2-3 short lines) at most half of it.
    if (spaced && f.gap > 0) {
      for (const c of kids) {
        if (!isAuto(c) || c.layout !== f.layout || c.justify === 'between' || c.gap <= 0 || generated(c, f)) continue;
        const inner = visibleKids(c);
        if (inner.length < 2) continue;
        const unit = inner.length <= 3 && inner.every((x) => x.type === 'text' && x.text.trim().length > 0 && x.text.trim().length <= 140);
        if (unit ? c.gap <= f.gap / 2 + 0.01 : c.gap < f.gap - 0.01) continue;
        const pick = (ok: (v: number) => boolean, from: number[]) => from.find(ok);
        const tighten = pick((v) => v <= f.gap / 2 + 0.01, [...roles.map((r) => r.v)].reverse()) ?? pick((v) => v <= f.gap / 2 + 0.01, [...steps].reverse());
        const raise = pick((v) => v >= 2 * c.gap - 0.01, roles.map((r) => r.v)) ?? pick((v) => v >= 2 * c.gap - 0.01, steps) ?? 2 * c.gap;
        const why = unit ? 'A unit needs at most half its surroundings' : `Space inside a group must be tighter than around it, ideally half`;
        const fix = tighten !== undefined ? `tighten to ${tag(tighten)}, or raise the outer gap to ${tag(raise)}` : `raise the outer gap to ${tag(raise)}`;
        add('grouping', `${frameLabel(c)} is ${fmt(c.gap)} inside, ${fmt(f.gap)} around (1:${fmt(f.gap / c.gap)}). ${why}: ${fix}.`, [c]);
      }
    }
  });

  // gap-count: a board reads as a system when it uses a handful of gaps.
  const values = [...gaps.keys()].sort((a, b) => a - b);
  if (values.length > 5) {
    const folds = new Map<string, number[]>();
    for (const v of values) {
      if (roleOf(v, doc)) continue;
      let best = roles[0];
      for (const r of roles) if (Math.abs(r.v - v) < Math.abs(best.v - v)) best = r;
      const t = `${fmt(best.v)} (${best.r})`;
      folds.set(t, [...(folds.get(t) ?? []), v]);
    }
    const plan = [...folds].map(([t, vs]) => `${listAnd(vs.map(fmt))} into ${t}`);
    const nodes = values.filter((v) => !roleOf(v, doc)).flatMap((v) => gaps.get(v)!);
    add('gap-count', `${values.length} different auto layout gaps on this board (${values.map(fmt).join(' ')}); keep to 5 or fewer so the rhythm reads. Fold ${listAnd(plan)}.`, nodes);
  }
}

/**
 * Text and frames placed by hand next to each other on one slide: nothing keeps their spacing
 * related, so it drifts. Deliberate free layers (bleeds, seam crossers, overlays, art), rotated
 * layers, backgrounds, images and shapes are fine, and so is a lone layer on its slide.
 */
function lintFreeLayers(doc: Doc, abs: Map<string, Box>, issues: LintIssue[]) {
  const W = doc.slideWidth;
  const H = doc.slideHeight;
  const N = doc.slides.length;
  const isDoc = doc.kind === 'document';
  const hasText = (n: SceneNode): boolean => (n.type === 'text' ? !!n.text.trim() : n.type === 'frame' && n.children.some((c) => c.visible && hasText(c)));
  const bySlide = new Map<number, { n: SceneNode; b: Box }[]>();
  const visit = (list: SceneNode[], parent: FrameNode | null) => {
    const freeHere = !parent || parent.layout === 'none';
    for (const n of list) {
      if (!n.visible || n.free || generated(n, parent) || Math.abs(n.rotation % 360) > 0.01) continue;
      if (n.type === 'frame') visit(n.children, n);
      if (!freeHere || (n.type !== 'text' && n.type !== 'frame')) continue;
      // A bare group isn't a layer of its own: its children are what float.
      if (n.type === 'frame' && n.layout === 'none' && !boxed(n)) continue;
      if (!hasText(n)) continue;
      const b = abs.get(n.id);
      if (!b) continue;
      if (Math.floor(b.x / W) !== Math.floor((b.x + b.w - 0.01) / W)) continue;
      const p = Math.min(N - 1, Math.max(0, Math.floor((b.x + b.w / 2) / W)));
      const cover = Math.max(0, Math.min(b.x + b.w, (p + 1) * W) - Math.max(b.x, p * W)) * Math.max(0, Math.min(b.y + b.h, H) - Math.max(b.y, 0));
      if (cover >= 0.9 * W * H) continue;
      bySlide.set(p, [...(bySlide.get(p) ?? []), { n, b }]);
    }
  };
  visit(doc.nodes, null);
  for (const [p, list] of [...bySlide].sort((a, b) => a[0] - b[0])) {
    if (list.length < 2) continue;
    const nodes = list.sort((a, b) => a.b.y - b.b.y || a.b.x - b.b.x).map((e) => e.n);
    issues.push({
      severity: 'warn',
      rule: 'free-layer',
      message: `${nodes.length} layers on ${isDoc ? 'page' : 'slide'} ${p + 1} float free (${nodes.map(shortName).join(', ')}). Put them in one auto layout stack (spread_wrap_nodes keeps their order), or mark a deliberate overlay with free.`,
      page: p,
      ids: nodes.map((n) => n.id),
      keys: nodes.map((n) => n.key ?? null),
    });
  }
}

/** Two font sizes so close (under 1.2x apart) that they read as a mistake rather than two levels. */
type AddIssue = (severity: LintIssue['severity'], rule: string, message: string, nodes: SceneNode[], page: number | null) => void;

/**
 * Format and hierarchy: text clear of the buttons Stories, Reels and TikTok draw over tall posts, and
 * one clear lead per slide (two heads the same size fight; a lead barely bigger than the rest doesn't lead).
 */
function lintFormat(doc: Doc, texts: { n: TextNode; b: Box }[], pageOf: (b: Box) => number, add: AddIssue, label: (n: SceneNode) => string) {
  const W = doc.slideWidth;
  const H = doc.slideHeight;
  const print = doc.kind === 'document' && doc.page?.units !== 'px';
  if (print) return;
  const k = W / 1080;

  // Tall 9:16 posts: the platform's own UI sits on top of these strips.
  if (H / W >= 1.7) {
    const zone = { top: 250 * k, bottom: 380 * k, right: 140 * k };
    for (const { n, b } of texts) {
      const p = pageOf(b);
      const px = b.x - p * W;
      const hits: string[] = [];
      if (b.y < zone.top) hits.push(`the top ${Math.round(zone.top)}px (profile name, progress bar)`);
      if (b.y + b.h > H - zone.bottom) hits.push(`the bottom ${Math.round(zone.bottom)}px (caption, reply bar, audio)`);
      else if (px + b.w > W - zone.right && b.y + b.h > H * 0.45) hits.push(`the right ${Math.round(zone.right)}px of the lower half (like, comment, share)`);
      if (hits.length) add('warn', 'safe-zone', `${label(n)} is in ${hits.join(' and ')}, where Stories, Reels and TikTok draw their own buttons and text.`, [n], p);
    }
  }

  // One lead per slide (carousels and screen pages; a print page of body copy has no single lead).
  const parentOf = new Map<string, string | null>();
  walk(doc.nodes, (n, parent) => {
    parentOf.set(n.id, parent?.id ?? null);
  });
  const byPage = new Map<number, { n: TextNode; b: Box }[]>();
  for (const t of texts) byPage.set(pageOf(t.b), [...(byPage.get(pageOf(t.b)) ?? []), t]);
  const what = doc.kind === 'document' ? 'Page' : 'Slide';
  for (const [p, list] of byPage) {
    if (list.length < 2) continue;
    const top = Math.max(...list.map((t) => t.n.fontSize));
    if (top < 40 * k) continue;
    const leads = list.filter((t) => t.n.fontSize >= top * 0.92);
    if (leads.length >= 2) {
      // Equal items in one stack are a list (similarity), not a fight.
      const parents = new Set(leads.map((t) => parentOf.get(t.n.id)));
      if (parents.size === 1 && [...parents][0]) continue;
      add('warn', 'focal-point', `${what} ${p + 1} has ${leads.length} texts competing to lead (${leads.map((t) => `${label(t.n)} ${t.n.fontSize}`).join(', ')}). Give one the lead, at least 1.5× the rest, or merge them.`, leads.map((t) => t.n), p);
      continue;
    }
    if (list.length < 3) continue;
    const lead = leads[0];
    const next = list.filter((t) => t !== lead).sort((a, b) => b.n.fontSize - a.n.fontSize)[0];
    const ratio = lead.n.fontSize / next.n.fontSize;
    // A much heavier weight leads without the size jump.
    if (ratio < 1.4 && lead.n.fontWeight < next.n.fontWeight + 200)
      add('warn', 'focal-point', `${what} ${p + 1}'s lead ${label(lead.n)} (${lead.n.fontSize}) is only ${ratio.toFixed(2)}× the next size (${label(next.n)}, ${next.n.fontSize}). A lead reads at a glance at 1.5× or more, or much heavier.`, [lead.n, next.n], p);
  }
}

function hsl([r, g, b]: [number, number, number, number]): [number, number, number] {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === R ? (G - B) / d + (G < B ? 6 : 0) : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [h * 60, s, l];
}

/**
 * The distinct accent hues on a board: chromatic colors in text, shapes, gradients and backgrounds
 * (photos aside), near hues (under 25° apart) grouped. Each group lists its colors and layers.
 */
export function accentHues(doc: Doc): { hex: string; n: SceneNode | null }[][] {
  const found: { h: number; hex: string; n: SceneNode | null }[] = [];
  const note = (hex: string | null | undefined, n: SceneNode | null) => {
    const rgb = hex ? hexRgb(hex) : null;
    if (!rgb || rgb[3] < 0.3) return;
    const [h, s, l] = hsl(rgb);
    if (s < 0.25 || l < 0.12 || l > 0.9) return;
    found.push({ h, hex: hex!.slice(0, 7).toUpperCase(), n });
  };
  const paint = (f: Paint | null | undefined, n: SceneNode) => {
    if (!f) return;
    if (f.kind === 'solid') note(f.color, n);
    else if (f.kind === 'linear' || f.kind === 'radial') (note(f.from, n), note(f.to, n));
    else f.points.forEach((pt) => note(pt.color, n));
  };
  note(doc.background, null);
  doc.slides.forEach((sl) => note(sl.background, null));
  walk(doc.nodes, (n) => {
    if (!n.visible) return false;
    if (n.type === 'text') {
      note(n.fill, n);
      n.spans?.forEach((sp) => note(sp.fill, n));
    } else if (n.type === 'rect' || n.type === 'ellipse' || n.type === 'frame') {
      paint(n.fill, n);
      if (n.strokeWidth > 0) note(n.stroke, n);
    }
  });
  if (!found.length) return [];
  const sorted = [...found].sort((a, b) => a.h - b.h);
  const groups: (typeof found)[] = [];
  for (const f of sorted) {
    const g = groups[groups.length - 1];
    if (g && f.h - g[g.length - 1].h < 25) g.push(f);
    else groups.push([f]);
  }
  // Around the wheel: the reddest pinks and the reds are one hue.
  if (groups.length > 1 && sorted[0].h + 360 - sorted[sorted.length - 1].h < 25) groups[0].push(...groups.pop()!);
  return groups;
}

/** Color discipline without a brand: neutrals plus one accent (60-30-10), two at most. */
function lintPalette(doc: Doc, issues: LintIssue[]) {
  const groups = accentHues(doc);
  if (groups.length < 3) return;
  const nodes = [...new Map(groups.flat().filter((f) => f.n).map((f) => [f.n!.id, f.n!])).values()];
  issues.push({
    severity: 'warn',
    rule: 'palette',
    message: `${groups.length} different accent hues (${groups.map((g) => g[0].hex).join(', ')}). Strong palettes are neutrals plus one accent, two at most: about 60% background, 30% supporting tone, 10% accent, with the accent saved for what should be seen or tapped first.`,
    page: null,
    ids: nodes.map((n) => n.id),
    keys: nodes.map((n) => n.key ?? null),
  });
}

/**
 * Email text has to survive a phone: most clients show a 600px email at about 375px wide. Body copy
 * under 14px and short labels under 12px, each summed up in one issue grouped by size.
 */
function lintEmailText(doc: Doc, issues: LintIssue[]) {
  const body = new Map<number, TextNode[]>();
  const labels = new Map<number, TextNode[]>();
  walk(doc.nodes, (n) => {
    if (!n.visible) return false;
    if (n.type !== 'text' || !n.text.trim()) return;
    const isBody = n.text.length > 60 || n.text.includes('\n');
    const [map, min] = isBody ? [body, 14] : [labels, 12];
    if (n.fontSize < min) map.set(n.fontSize, [...(map.get(n.fontSize) ?? []), n]);
  });
  const name = (n: TextNode) => (n.key ? n.key : `"${n.text.slice(0, 24).replace(/\n/g, ' ')}${n.text.length > 24 ? '…' : ''}"`);
  const list = (m: Map<number, TextNode[]>) =>
    [...m.entries()]
      .sort((x, y) => x[0] - y[0])
      .map(([size, ns]) => `${size}px: ${[...new Set(ns.map(name))].slice(0, 5).join(', ')}${ns.length > 5 ? ` and ${ns.length - 5} more` : ''}`)
      .join('; ');
  const push = (m: Map<number, TextNode[]>, message: string) => {
    const nodes = [...m.values()].flat();
    if (nodes.length) issues.push({ severity: 'warn', rule: 'tiny-text', message: `${message} (${list(m)}).`, page: null, ids: nodes.map((n) => n.id), keys: nodes.map((n) => n.key ?? null) });
  };
  push(body, `${[...body.values()].flat().length} body text layer(s) under 14px, small on a phone, where a 600px email shows at about 375px wide. Body reads best at 16px, 14px at least`);
  push(labels, `${[...labels.values()].flat().length} short label(s) under 12px, too small to read on a phone. Labels and meta lines at 12–13px are fine`);
}

function lintTypeSteps(doc: Doc, issues: LintIssue[]) {
  const bySize = new Map<number, TextNode[]>();
  walk(doc.nodes, (n) => {
    if (!n.visible || n.free) return false;
    if (n.type === 'text' && n.text.trim()) bySize.set(n.fontSize, [...(bySize.get(n.fontSize) ?? []), n]);
  });
  const sizes = [...bySize.keys()].sort((a, b) => a - b);
  for (let i = 1; i < sizes.length; i++) {
    const [a, b] = [sizes[i - 1], sizes[i]];
    const ratio = b / a;
    if (!(ratio > 1 && ratio < 1.2)) continue;
    const nodes = [...bySize.get(a)!, ...bySize.get(b)!];
    // Land on a sensible size: one already on the board within reach (up to 1.5x), else an even number.
    const up = sizes.find((s) => s >= a * 1.2 - 0.01 && s <= a * 1.5) ?? 2 * Math.ceil((a * 1.2 - 0.01) / 2);
    const down = [...sizes].reverse().find((s) => s <= b / 1.2 + 0.01 && s >= b / 1.5) ?? 2 * Math.floor((b / 1.2 + 0.01) / 2);
    issues.push({
      severity: 'warn',
      rule: 'type-steps',
      message: `Font sizes ${fmt(a)} and ${fmt(b)} are only ${ratio.toFixed(2)}x apart, too close to read as two levels. Merge them into one size, or step them at least 1.2x apart: ${fmt(b)} → ${fmt(up)}, or ${fmt(a)} → ${fmt(down)}.`,
      page: null,
      ids: nodes.map((n) => n.id),
      keys: nodes.map((n) => n.key ?? null),
    });
  }
}

/**
 * Brand checks: every font is a brand font, every color is in the palette (scrims of pure black or
 * white and fully transparent stops are fine), and every size is on the brand's type scale.
 * One issue per off-brand value, listing every layer that uses it.
 */
function lintBrand(doc: Doc, brand: Brand, u: 'pt' | 'px', issues: LintIssue[]) {
  const byValue = (rule: string, entries: [string, SceneNode][], message: (v: string) => string) => {
    const groups = new Map<string, SceneNode[]>();
    for (const [v, n] of entries) groups.set(v, [...(groups.get(v) ?? []), n]);
    for (const [v, nodes] of groups) {
      const uniq = [...new Map(nodes.map((n) => [n.id, n])).values()];
      issues.push({ severity: 'warn', rule, message: message(v) + (uniq.length ? ` (${uniq.length} layer${uniq.length > 1 ? 's' : ''})` : ''), page: null, ids: uniq.map((n) => n.id), keys: uniq.map((n) => n.key ?? null) });
    }
  };
  const texts: TextNode[] = [];
  const nodes: SceneNode[] = [];
  walk(doc.nodes, (n) => {
    if (!n.visible) return false;
    nodes.push(n);
    if (n.type === 'text' && n.text.trim()) texts.push(n);
  });

  const fams = brand.fonts.map((f) => fontKey(f.family));
  if (fams.length) {
    const names = brand.fonts.map((f) => f.family).join(' or ');
    byValue('brand-font', texts.filter((t) => !fams.includes(fontKey(t.fontFamily))).map((t) => [t.fontFamily, t]), (f) => `"${f}" isn't a ${brand.name} font; use ${names}.`);
  }

  const palette = brand.colors.map((c) => ({ c, rgb: hexRgb(c.hex)! })).filter((p) => p.rgb);
  if (palette.length) {
    const near = (rgb: number[]) => palette.find((p) => Math.max(Math.abs(p.rgb[0] - rgb[0]), Math.abs(p.rgb[1] - rgb[1]), Math.abs(p.rgb[2] - rgb[2])) <= 4);
    const ok = (hex: string) => {
      const rgb = hexRgb(hex);
      if (!rgb) return true;
      if (rgb[3] === 0) return true;
      const neutral = (rgb[0] === 0 && rgb[1] === 0 && rgb[2] === 0) || (rgb[0] === 255 && rgb[1] === 255 && rgb[2] === 255);
      if (neutral && rgb[3] < 1) return true;
      return !!near(rgb);
    };
    const closest = (hex: string) => {
      const rgb = hexRgb(hex)!;
      const d = (p: (typeof palette)[number]) => (p.rgb[0] - rgb[0]) ** 2 + (p.rgb[1] - rgb[1]) ** 2 + (p.rgb[2] - rgb[2]) ** 2;
      const best = [...palette].sort((a, b) => d(a) - d(b))[0];
      return `${best.c.name} ${best.c.hex}`;
    };
    const used: [string, SceneNode][] = [];
    const paint = (p: Paint | null | undefined, n: SceneNode) => {
      if (!p) return;
      if (p.kind === 'solid') used.push([p.color, n]);
      else if (p.kind === 'mesh') used.push(...p.points.map((pt): [string, SceneNode] => [pt.color, n]));
      else used.push([p.from, n], [p.to, n]);
    };
    for (const n of nodes) {
      if (n.type === 'text') used.push([n.fill, n]);
      if (n.type === 'rect' || n.type === 'ellipse' || n.type === 'frame') paint(n.fill as Paint | null, n);
      if ('stroke' in n && n.stroke && (n.strokeWidth ?? 0) > 0) used.push([n.stroke, n]);
    }
    const bg = [doc.background, ...doc.slides.map((s) => s.background).filter((b): b is string => !!b)];
    const offBg = [...new Set(bg.filter((c) => !ok(c)).map((c) => c.slice(0, 7).toUpperCase()))];
    for (const c of offBg) issues.push({ severity: 'warn', rule: 'brand-color', message: `Background ${c} isn't in the ${brand.name} palette (closest: ${closest(c)}).`, page: null, ids: [], keys: [] });
    byValue('brand-color', used.filter(([c]) => !ok(c)).map(([c, n]) => [c.slice(0, 7).toUpperCase(), n]), (c) => `${c} isn't in the ${brand.name} palette (closest: ${closest(c)}).`);
  }

  const scale = brand.typeScale?.[u];
  if (scale?.length) {
    byValue('brand-scale', texts.filter((t) => !scale.some((s) => Math.abs(s - t.fontSize) < 0.26)).map((t) => [String(t.fontSize), t]), (v) => `${v}${u} isn't on the ${brand.name} type scale (${scale.join(' / ')}).`);
  }
}
