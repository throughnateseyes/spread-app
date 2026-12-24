import { absoluteBoxes } from './render';
import { computeLayout, type LayoutMap } from './layout';
import { accentHues, type LintIssue } from './lint';
import { isCoverOption } from './covers';
import { native } from './platform';
import { walk } from './tree';
import type { Box, Doc, SceneNode, TextNode } from './types';

// Taste: what this user actually likes, measured. Every row they pick, reject or finish is measured
// (how big the lead is against the body, how many things are on a slide, how much text, how many
// accent colors…) and kept in ~/.spread/taste.json with its verdict and reason, across projects. The
// profile is the spread of those numbers for the rows they liked, and what set apart the rows they
// rejected for each reason ("Too busy" rows had 13 things a slide; liked rows 6). New drafts are
// held to it by spread_lint (rule 'taste') and spread_taste.

// ---------- the fingerprint ----------

/** One row's design, measured. Sizes are normalized to a 1080-wide slide so formats compare. */
export interface Fingerprint {
  /** Biggest text ÷ the main body size, median over slides that have both. */
  leadRatio: number | null;
  /** The biggest text, median over slides (px at 1080 wide). */
  lead: number | null;
  /** The smallest text on the row (px at 1080 wide). */
  smallest: number | null;
  /** Things on a slide: text, photos, shapes, filled frames (median). */
  elements: number;
  /** Words on a slide (median). */
  words: number;
  /** Share of the slide under text boxes (median, 0–1). */
  textCover: number;
  /** Share of the slide under photos (median, 0–1). */
  photoCover: number;
  /** Distinct accent hues on the row. */
  accents: number;
  /** Font families on the row. */
  families: number;
  /** Line height of body text, weighted by characters. */
  bodyLeading: number | null;
  /** Share of the characters set in capitals. */
  caps: number;
  /** Share of the characters centered. */
  centered: number;
  /** The narrowest gap between text and the slide edge (median over slides, px at 1080 wide). */
  margin: number | null;
}

export type Metric = keyof Fingerprint;

/** How each measurement reads to a person, and how far apart two values must be to matter. */
export const METRICS: Record<Metric, { label: string; one?: string; fmt: (v: number) => string; more: string; less: string; minGap: number; /** Only this direction is a gap worth flagging (bigger small text is never a problem). */ only?: 'more' | 'less' }> = {
  elements: { label: 'things per slide', one: 'thing per slide', fmt: (v) => String(Math.round(v)), more: 'busier', less: 'sparser', minGap: 2 },
  words: { label: 'words per slide', one: 'word per slide', fmt: (v) => String(Math.round(v)), more: 'wordier', less: 'leaner', minGap: 8 },
  textCover: { label: 'of the slide under text', fmt: (v) => `${Math.round(v * 100)}%`, more: 'more text-heavy', less: 'lighter on text', minGap: 0.06 },
  photoCover: { label: 'of the slide under photos', fmt: (v) => `${Math.round(v * 100)}%`, more: 'more photo-led', less: 'less photo-led', minGap: 0.15 },
  leadRatio: { label: 'lead ÷ body size', fmt: (v) => `${v.toFixed(1)}×`, more: 'more contrast between lead and body', less: 'flatter hierarchy', minGap: 0.4 },
  lead: { label: 'lead size', fmt: (v) => `${Math.round(v)}px`, more: 'a bigger lead', less: 'a smaller lead', minGap: 16 },
  smallest: { label: 'smallest text', fmt: (v) => `${Math.round(v)}px`, more: 'bigger small text', less: 'smaller small text', minGap: 4, only: 'less' },
  accents: { label: 'accent colors', one: 'accent color', fmt: (v) => String(Math.round(v)), more: 'more colorful', less: 'quieter in color', minGap: 1 },
  families: { label: 'typefaces', one: 'typeface', fmt: (v) => String(Math.round(v)), more: 'more typefaces', less: 'fewer typefaces', minGap: 1, only: 'more' },
  bodyLeading: { label: 'body line height', fmt: (v) => v.toFixed(2), more: 'airier body text', less: 'tighter body text', minGap: 0.12 },
  caps: { label: 'of the text in capitals', fmt: (v) => `${Math.round(v * 100)}%`, more: 'more all-caps', less: 'less all-caps', minGap: 0.15 },
  centered: { label: 'of the text centered', fmt: (v) => `${Math.round(v * 100)}%`, more: 'more centered', less: 'more left-aligned', minGap: 0.3 },
  margin: { label: 'tightest text margin', fmt: (v) => `${Math.round(v)}px`, more: 'roomier margins', less: 'tighter margins', minGap: 16 },
};

/** "1 typeface", "2 typefaces", "31px smallest text". */
export function say(m: Metric, v: number) {
  const d = METRICS[m];
  const f = d.fmt(v);
  return `${f} ${f === '1' && d.one ? d.one : d.label}`;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (i - lo);
};
const area = (b: Box) => Math.max(0, b.w) * Math.max(0, b.h);
const clip = (b: Box, r: Box): Box => {
  const x = Math.max(b.x, r.x);
  const y = Math.max(b.y, r.y);
  return { x, y, w: Math.min(b.x + b.w, r.x + r.w) - x, h: Math.min(b.y + b.h, r.y + r.h) - y };
};

/** Measures a row. `layout` defaults to a fresh layout of the row (pass the live one for the active row). */
export function fingerprint(doc: Doc, layout?: LayoutMap): Fingerprint {
  const lay = layout ?? computeLayout(doc.nodes);
  const abs = absoluteBoxes(doc.nodes, lay);
  const W = doc.slideWidth;
  const H = doc.slideHeight;
  const N = Math.max(1, doc.slides.length);
  const k = 1080 / W;
  const items: { n: SceneNode; b: Box }[] = [];
  walk(doc.nodes, (n) => {
    if (!n.visible) return false;
    const b = abs.get(n.id);
    if (!b) return;
    const counts = n.type === 'text' ? !!n.text.trim() : n.type === 'image' ? true : n.type === 'frame' ? !!n.fill || n.strokeWidth > 0 : n.type === 'rect' || n.type === 'ellipse';
    if (counts) items.push({ n, b });
  });
  const texts = items.filter((i): i is { n: TextNode; b: Box } => i.n.type === 'text');
  const per = { elements: [] as number[], words: [] as number[], textCover: [] as number[], photoCover: [] as number[], lead: [] as number[], leadRatio: [] as number[], margin: [] as number[] };
  for (let i = 0; i < N; i++) {
    const slide = { x: i * W, y: 0, w: W, h: H };
    const on = items.filter((it) => area(clip(it.b, slide)) > 0.25 * area(it.b) || area(clip(it.b, slide)) > 0.1 * area(slide));
    const t = on.filter((it): it is { n: TextNode; b: Box } => it.n.type === 'text');
    per.elements.push(on.length);
    per.words.push(t.reduce((s, it) => s + it.n.text.trim().split(/\s+/).length, 0));
    per.textCover.push(Math.min(1, t.reduce((s, it) => s + area(clip(it.b, slide)), 0) / area(slide)));
    per.photoCover.push(Math.min(1, on.filter((it) => it.n.type === 'image').reduce((s, it) => s + area(clip(it.b, slide)), 0) / area(slide)));
    if (t.length) {
      const top = Math.max(...t.map((it) => it.n.fontSize));
      per.lead.push(top * k);
      // The body is the size carrying the most characters, below the lead.
      const bySize = new Map<number, number>();
      for (const it of t) if (it.n.fontSize < top * 0.92) bySize.set(it.n.fontSize, (bySize.get(it.n.fontSize) ?? 0) + it.n.text.length);
      const body = [...bySize.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (body) per.leadRatio.push(top / body);
      const insets = t.map((it) => {
        const b = clip(it.b, slide);
        return Math.min(b.x - slide.x, slide.x + W - (b.x + b.w), b.y, H - (b.y + b.h));
      });
      per.margin.push(Math.max(0, Math.min(...insets)) * k);
    }
  }
  const chars = texts.reduce((s, it) => s + it.n.text.length, 0) || 1;
  const bodyTexts = texts.filter((it) => it.n.fontSize * k <= 40);
  const bodyChars = bodyTexts.reduce((s, it) => s + it.n.text.length, 0);
  return {
    leadRatio: median(per.leadRatio),
    lead: median(per.lead),
    // Only meaningful when there's more than one size: a lone headline isn't "small text".
    smallest: new Set(texts.map((it) => it.n.fontSize)).size > 1 ? Math.min(...texts.map((it) => it.n.fontSize)) * k : null,
    // Averages, not medians: a carousel of eight photos and two text slides still has words.
    elements: mean(per.elements),
    words: mean(per.words),
    textCover: mean(per.textCover),
    photoCover: mean(per.photoCover),
    accents: accentHues(doc).length,
    families: new Set(texts.map((it) => it.n.fontFamily)).size,
    bodyLeading: bodyChars ? bodyTexts.reduce((s, it) => s + it.n.lineHeight * it.n.text.length, 0) / bodyChars : null,
    caps: texts.filter((it) => it.n.uppercase).reduce((s, it) => s + it.n.text.length, 0) / chars,
    centered: texts.filter((it) => it.n.align === 'center').reduce((s, it) => s + it.n.text.length, 0) / chars,
    margin: median(per.margin),
  };
}

// ---------- the log ----------

export type Verdict = 'picked' | 'rejected' | 'finished';

export interface TasteEntry {
  /** The row's id; with `project`, the entry's identity. */
  boardId: string;
  /** The project file it came from (or its name before it is saved). */
  project: string;
  boardName: string;
  kind: Doc['kind'];
  /** "1080x1350": formats are compared with their own kind and shape. */
  size: string;
  tags: string[];
  brandId: string | null;
  verdict: Verdict;
  /** The reasons given ("Too busy · Type too small"), split. A finish's "why" counts as a reason too. */
  reasons: string[];
  at: number;
  metrics: Fingerprint;
  /** A cover option (a cover and closing slide on their own): compared with other covers, never with whole posts. */
  cover?: true;
}

interface TasteFile {
  version: 1;
  entries: TasteEntry[];
  /** Reason milestones already announced ("rejected|Too busy|3"), so each is said once. */
  announced?: string[];
  /** Set by "Clear": rows marked before this aren't re-learned when their project opens again. */
  clearedAt?: number;
  /** Posts with their Instagram numbers (src/performance.ts). Kept when taste is cleared. */
  posts?: unknown[];
}

/** Separator between preset reasons on one row (a comma could be part of the user's own words). */
export const REASON_SEP = ' · ';
export const splitReasons = (r: string | null | undefined) =>
  (r ?? '')
    .split(REASON_SEP)
    .map((x) => x.trim())
    .filter(Boolean);

let file: TasteFile = { version: 1, entries: [] };
let loaded: Promise<void> | null = null;
let saveTimer = 0;
const listeners = new Set<() => void>();

export function loadTaste(): Promise<void> {
  loaded ??= (async () => {
    const raw = (await native?.tasteRead?.().catch(() => null)) as TasteFile | null;
    if (raw && Array.isArray(raw.entries))
      file = { version: 1, entries: raw.entries.filter((e) => e && e.boardId && e.metrics), announced: raw.announced ?? [], ...(raw.clearedAt ? { clearedAt: raw.clearedAt } : {}), ...(Array.isArray(raw.posts) ? { posts: raw.posts } : {}) };
  })();
  return loaded;
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void native?.tasteWrite?.(file).catch(() => {}), 500);
  listeners.forEach((f) => f());
}

export function tasteEntries(): readonly TasteEntry[] {
  return file.entries;
}
export function onTasteChange(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Forgets everything (the "Clear" in the taste dialog). */
export function clearTaste() {
  file = { version: 1, entries: [], announced: [], clearedAt: Date.now(), ...(file.posts ? { posts: file.posts } : {}) };
  save();
}

/** The posts list kept in the same file (performance.ts owns its shape). */
export function storedPosts(): unknown[] {
  return file.posts ?? [];
}
export function storePosts(posts: unknown[]) {
  file.posts = posts;
  save();
}

/** True once the user has cleared their history: old verdicts stay forgotten. */
export const tasteCleared = () => !!file.clearedAt;

/** Forgets one row. */
export function forgetEntry(project: string, boardId: string) {
  file.entries = file.entries.filter((e) => !(e.project === project && e.boardId === boardId));
  save();
}

export const plural = (kind: Doc['kind']) => (kind === 'email' ? 'emails' : kind === 'document' ? 'pages' : 'carousels');

export function verdictOf(b: Doc): Verdict | null {
  if (b.finished) return 'finished';
  return b.status === 'picked' || b.status === 'rejected' ? b.status : null;
}

/**
 * Records a row's verdict (or drops its entry when it has none any more). Returns a line to tell the
 * user when a reason has now come up often enough to steer new work, once per milestone.
 */
export function recordRow(b: Doc, project: string, brandId: string | null, layout?: LayoutMap): string | null {
  const verdict = verdictOf(b);
  const i = file.entries.findIndex((e) => e.project === project && e.boardId === b.id);
  if (!verdict) {
    if (i >= 0) {
      file.entries.splice(i, 1);
      save();
    }
    return null;
  }
  const reasons = [...splitReasons(b.statusReason), ...splitReasons(b.finished?.why)];
  const entry: TasteEntry = {
    boardId: b.id,
    project,
    boardName: b.name,
    kind: b.kind,
    size: `${b.slideWidth}x${b.slideHeight}`,
    tags: b.tags ?? [],
    brandId,
    verdict,
    reasons,
    at: i >= 0 && file.entries[i].verdict === verdict ? file.entries[i].at : Date.now(),
    metrics: fingerprint(b, layout),
    ...(isCoverOption(b) ? { cover: true as const } : {}),
  };
  if (i >= 0) file.entries[i] = entry;
  else file.entries.push(entry);
  save();
  // Say so the third time a reason comes up for this kind of work.
  const side = verdict === 'rejected' ? 'rejected' : 'liked';
  const sameSide = (e: TasteEntry) => (e.verdict === 'rejected') === (verdict === 'rejected');
  for (const r of reasons) {
    const n = file.entries.filter((e) => e.kind === b.kind && !!e.cover === !!entry.cover && sameSide(e) && e.reasons.includes(r)).length;
    const key = `${side}|${b.kind}${entry.cover ? ' cover' : ''}|${r}|3`;
    if (n >= 3 && !file.announced?.includes(key)) {
      file.announced = [...(file.announced ?? []), key];
      save();
      return `${n} ${entry.cover ? 'covers' : plural(b.kind)} ${side === 'rejected' ? 'set aside' : 'liked'} for “${r}”. Spread now holds new drafts to what you like (Your taste, in the app menu).`;
    }
  }
  return null;
}

// ---------- the profile ----------

export interface MetricRange {
  metric: Metric;
  label: string;
  /** Liked rows: median and middle half. */
  median: number;
  low: number;
  high: number;
  n: number;
}

export interface ReasonPattern {
  reason: string;
  verdict: 'liked' | 'rejected';
  rows: number;
  /** How these rows differ from the liked rows overall (rejected reasons) or from the rejected ones (liked reasons). */
  differs: { metric: Metric; label: string; value: string; versus: string; direction: string; raw: number }[];
}

export interface TasteProfile {
  kind: Doc['kind'];
  /** The shape the profile was narrowed to, when there were enough rows of it. */
  size: string | null;
  liked: number;
  rejected: number;
  ranges: MetricRange[];
  reasons: ReasonPattern[];
  /** Plain-language summary lines. */
  summary: string[];
}

/** Rows needed before the profile says anything. */
export const MIN_LIKED = 3;

const valuesOf = (entries: TasteEntry[], m: Metric) => entries.map((e) => e.metrics[m]).filter((v): v is number => typeof v === 'number' && isFinite(v));

/**
 * The profile for one kind of work (and shape, when there are enough rows of it), from every project.
 * `exclude` leaves out a row (the draft being judged). `covers` reads cover options instead of whole posts.
 */
export function tasteProfile(kind: Doc['kind'], size?: string, exclude?: { project: string; boardId: string }, covers = false): TasteProfile {
  let pool = file.entries.filter((e) => e.kind === kind && !!e.cover === covers && !(exclude && e.project === exclude.project && e.boardId === exclude.boardId));
  let narrowed: string | null = null;
  if (size) {
    const same = pool.filter((e) => e.size === size);
    if (same.filter((e) => e.verdict !== 'rejected').length >= MIN_LIKED) {
      pool = same;
      narrowed = size;
    }
  }
  const liked = pool.filter((e) => e.verdict !== 'rejected');
  const rejected = pool.filter((e) => e.verdict === 'rejected');
  const ranges: MetricRange[] = [];
  for (const m of Object.keys(METRICS) as Metric[]) {
    const v = valuesOf(liked, m);
    if (v.length < MIN_LIKED) continue;
    ranges.push({ metric: m, label: METRICS[m].label, median: median(v)!, low: quantile(v, 0.25), high: quantile(v, 0.75), n: v.length });
  }
  const reasons: ReasonPattern[] = [];
  const byReason = new Map<string, TasteEntry[]>();
  for (const e of pool)
    for (const r of e.reasons) {
      const key = `${e.verdict === 'rejected' ? 'rejected' : 'liked'}|${r}`;
      byReason.set(key, [...(byReason.get(key) ?? []), e]);
    }
  for (const [key, rows] of byReason) {
    if (rows.length < 2) continue;
    const [verdict, reason] = key.split('|') as ['liked' | 'rejected', string];
    const base = verdict === 'rejected' ? liked : rejected.length >= 2 ? rejected : pool.filter((e) => !rows.includes(e));
    if (base.length < 2) continue;
    const differs: ReasonPattern['differs'] = [];
    for (const m of Object.keys(METRICS) as Metric[]) {
      const a = median(valuesOf(rows, m));
      const b = median(valuesOf(base, m));
      if (a === null || b === null) continue;
      const gap = a - b;
      // Relative to the spread of the comparison rows, and never below the metric's own minimum gap.
      const bv = valuesOf(base, m);
      const spread = bv.length >= 4 ? quantile(bv, 0.75) - quantile(bv, 0.25) : 0;
      if (Math.abs(gap) < Math.max(METRICS[m].minGap, spread)) continue;
      differs.push({ metric: m, label: METRICS[m].label, value: METRICS[m].fmt(a), versus: METRICS[m].fmt(b), direction: gap > 0 ? METRICS[m].more : METRICS[m].less, raw: a });
    }
    differs.sort((x, y) => Object.keys(METRICS).indexOf(x.metric) - Object.keys(METRICS).indexOf(y.metric));
    if (differs.length) reasons.push({ reason, verdict, rows: rows.length, differs: differs.slice(0, 3) });
  }
  reasons.sort((a, b) => b.rows - a.rows);
  const word = covers ? 'covers' : plural(kind);
  const summary: string[] = [];
  if (liked.length >= MIN_LIKED) {
    const pick = (m: Metric) => ranges.find((r) => r.metric === m);
    const bits = (['leadRatio', 'elements', 'words', 'textCover', 'accents', 'smallest'] as Metric[])
      .map(pick)
      .filter((r): r is MetricRange => !!r)
      .map((r) => say(r.metric, r.median));
    summary.push(`The ${word} you liked (${liked.length}${narrowed ? `, ${narrowed}` : ''}): ${bits.join(', ')}.`);
  } else summary.push(`Not enough liked ${word} yet (${liked.length} of ${MIN_LIKED}): export a few whole posts (that marks them done) and Spread learns what you like.`);
  for (const r of reasons.slice(0, 6))
    summary.push(`${r.verdict === 'rejected' ? 'Set aside' : 'Liked'} as “${r.reason}” (${r.rows}): ${r.differs.map((d) => `${say(d.metric, d.raw)} (vs ${d.versus})`).join(', ')}.`);
  return { kind, size: narrowed, liked: liked.length, rejected: rejected.length, ranges, reasons, summary };
}

/** Every kind of work the log has rows for. */
export function tasteKinds(): Doc['kind'][] {
  return [...new Set(file.entries.filter((e) => !e.cover).map((e) => e.kind))];
}

// ---------- judging a draft ----------

export interface TasteGap {
  metric: Metric;
  message: string;
  /** How far outside the liked range, in its own spreads (bigger = further). */
  distance: number;
}

/** Where a draft falls outside what this user liked, furthest first. At most `max`. */
export function compareToTaste(doc: Doc, layout: LayoutMap | undefined, project: string, max = 3): { profile: TasteProfile; metrics: Fingerprint; gaps: TasteGap[] } {
  const profile = tasteProfile(doc.kind, `${doc.slideWidth}x${doc.slideHeight}`, { project, boardId: doc.id }, isCoverOption(doc));
  const metrics = fingerprint(doc, layout);
  const gaps: TasteGap[] = [];
  if (profile.liked < MIN_LIKED) return { profile, metrics, gaps };
  for (const r of profile.ranges) {
    const v = metrics[r.metric];
    if (v === null || v === undefined) continue;
    const def = METRICS[r.metric];
    const width = Math.max(def.minGap, r.high - r.low);
    const over = v > r.high ? v - r.high : v < r.low ? v - r.low : 0;
    // Outside the middle half by at least the metric's minimum gap.
    if (Math.abs(over) < def.minGap) continue;
    if (def.only && def.only !== (over > 0 ? 'more' : 'less')) continue;
    const dir = over > 0 ? def.more : def.less;
    const hint = profile.reasons.find((p) => p.verdict === 'rejected' && p.differs.some((d) => d.metric === r.metric && d.direction === dir));
    gaps.push({
      metric: r.metric,
      distance: Math.abs(over) / width,
      message: `${dir[0].toUpperCase()}${dir.slice(1)} than you like: ${say(r.metric, v)}; your liked ${isCoverOption(doc) ? 'covers' : plural(profile.kind)} sit at ${def.fmt(r.low) === def.fmt(r.high) ? def.fmt(r.low) : `${def.fmt(r.low)}–${def.fmt(r.high)}`} (${r.n} rows).${hint ? ` Rows you set aside as “${hint.reason}” looked like this.` : ''}`,
    });
  }
  gaps.sort((a, b) => b.distance - a.distance);
  return { profile, metrics, gaps: gaps.slice(0, max) };
}

/** The taste gaps as lint issues (rule 'taste'). */
export function lintTaste(doc: Doc, layout: LayoutMap | undefined, project: string): LintIssue[] {
  return compareToTaste(doc, layout, project).gaps.map((g) => ({ severity: 'warn', rule: 'taste', message: g.message, page: null, ids: [], keys: [] }));
}
