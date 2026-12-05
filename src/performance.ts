import { fingerprint, loadTaste, METRICS, say, storedPosts, storePosts, type Fingerprint, type Metric } from './taste';
import type { LayoutMap } from './layout';
import type { Doc, PostNumbers } from './types';

// What actually performs. The user pastes a post's numbers from Instagram's insights onto its row
// (reach, saves, shares…, no Instagram login). Each post is kept with its row's fingerprint in
// ~/.spread/taste.json beside the taste log, across projects, so Spread can say which series
// (tags) and which kinds of design get saved and shared, and which post did best last week, the
// one a weekly run starts from.

// ---------- reading pasted insights ----------

type Field = Exclude<keyof PostNumbers, 'postedAt' | 'url' | 'at'>;
export const FIELDS: { key: Field; label: string }[] = [
  { key: 'reach', label: 'Reach' },
  { key: 'views', label: 'Views' },
  { key: 'likes', label: 'Likes' },
  { key: 'comments', label: 'Comments' },
  { key: 'saves', label: 'Saves' },
  { key: 'shares', label: 'Shares' },
  { key: 'follows', label: 'Follows' },
];

/** Label words for each number, as Instagram, Meta Business Suite and people write them. Order matters: "accounts reached" before "reach". */
const LABELS: [Field, RegExp][] = [
  ['reach', /\b(accounts reached|reach(ed)?)\b/i],
  ['views', /\b(views|impressions|plays)\b/i],
  ['likes', /\b(likes?|hearts?)\b/i],
  ['comments', /\b(comments?|replies)\b/i],
  ['saves', /\b(saves?|saved)\b/i],
  ['shares', /\b(shares?|shared|sends|sent)\b/i],
  ['follows', /\b(follows|new followers|followers gained)\b/i],
];

/** "12,345", "3.2K", "1.1M", "  845 " → a whole number; a percentage is not a count. */
function numberIn(s: string): number | null {
  const m = s.match(/(^|[^\d.,%])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([km])?(?![\d%]|\.\d)/i);
  if (!m) return null;
  let v = Number(m[2].replace(/,/g, ''));
  const k = m[3]?.toLowerCase();
  if (k === 'k') v *= 1e3;
  if (k === 'm') v *= 1e6;
  return Number.isFinite(v) ? Math.round(v) : null;
}

const labelIn = (s: string): Field | null => LABELS.find(([, re]) => re.test(s))?.[0] ?? null;

/** Every label in a piece of text, in order, overlaps resolved to the earlier (longer) one. */
function labelsIn(s: string): { f: Field; start: number; end: number }[] {
  const hits: { f: Field; start: number; end: number }[] = [];
  for (const [f, re] of LABELS) {
    const g = new RegExp(re.source, 'gi');
    for (let m = g.exec(s); m; m = g.exec(s)) hits.push({ f, start: m.index, end: m.index + m[0].length });
  }
  hits.sort((x, y) => x.start - y.start || y.end - x.end);
  return hits.filter((h, i) => !hits.slice(0, i).some((o) => h.start < o.end));
}

/** The last count in a piece of text. */
function lastNumberIn(s: string): number | null {
  const all = [...` ${s}`.matchAll(/(?<=[^\d.,%])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([km])?(?![\d%]|\.\d)/gi)];
  const last = all[all.length - 1];
  return last ? numberIn(` ${last[0]}`) : null;
}

/**
 * The numbers in pasted insights text. Reads "Saves 89", "89 saves", "reach 1.2K, saves 40" on one
 * line, and a label with its number on the next line, or on the line before when the paste puts
 * numbers first (Instagram's icon row copies as "96" then "Saves").
 */
export function parseInsights(text: string): Partial<Record<Field, number>> {
  // Split on lines, and on commas that aren't thousands separators, semicolons and bullets.
  const parts = text
    .split(/\r?\n|;|[·•|]|,(?!\d{3}\b)/)
    .map((x) => x.trim())
    .filter(Boolean);
  const out: Partial<Record<Field, number>> = {};
  const lone = (i: number) => parts[i] !== undefined && !labelIn(parts[i]) && numberIn(parts[i]) !== null;
  // Numbers first: the paste opens with a lone number followed by a bare label.
  const numbersFirst = lone(0) && parts[1] !== undefined && !!labelIn(parts[1]) && numberIn(parts[1]) === null;
  const used = new Set<number>();
  parts.forEach((p, i) => {
    const hits = labelsIn(p);
    if (!hits.length) return;
    let bare = true;
    hits.forEach((h, k) => {
      if (out[h.f] !== undefined) return;
      // The number right after the label (up to the next label), else just before it.
      const after = numberIn(p.slice(h.end, hits[k + 1]?.start ?? p.length));
      const before = lastNumberIn(p.slice(hits[k - 1]?.end ?? 0, h.start));
      const v = after ?? before;
      if (v !== null) {
        out[h.f] = v;
        bare = false;
      }
    });
    if (!bare || hits.length !== 1 || out[hits[0].f] !== undefined) return;
    const order = numbersFirst ? [i - 1, i + 1] : [i + 1, i - 1];
    const j = order.find((x) => lone(x) && !used.has(x));
    if (j !== undefined) {
      out[hits[0].f] = numberIn(parts[j])!;
      used.add(j);
    }
  });
  return out;
}

// ---------- measures ----------

/** Saved or shared per account reached: the numbers that say a post was worth keeping or passing on. */
export function keepRate(p: PostNumbers | undefined): number | null {
  if (!p?.reach || p.reach <= 0 || (p.saves === undefined && p.shares === undefined)) return null;
  return ((p.saves ?? 0) + (p.shares ?? 0)) / p.reach;
}

/** Likes, comments, saves and shares per account reached. */
export function engagementRate(p: PostNumbers | undefined): number | null {
  if (!p?.reach || p.reach <= 0) return null;
  return ((p.likes ?? 0) + (p.comments ?? 0) + (p.saves ?? 0) + (p.shares ?? 0)) / p.reach;
}

export const pct = (v: number) => `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`;
export const count = (v: number) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e4 ? `${Math.round(v / 1e3)}K` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(v));

/** "Reach 3.2K · 4.1% saved or shared", the row header's badge. */
export function numbersLine(p: PostNumbers): string {
  const k = keepRate(p);
  const bits = [p.reach ? `Reach ${count(p.reach)}` : p.views ? `${count(p.views)} views` : null, k !== null ? `${pct(k)} saved or shared` : null];
  return bits.filter(Boolean).join(' · ') || 'Numbers added';
}

/** Cleans numbers given by hand or by Claude: whole, non-negative counts; dates as ms. */
export function cleanNumbers(raw: Record<string, unknown>, now = Date.now()): PostNumbers {
  const out: PostNumbers = { at: now };
  for (const { key } of FIELDS) {
    const v = raw[key];
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? numberIn(` ${v}`) : null;
    if (n !== null && Number.isFinite(n) && n >= 0) out[key] = Math.round(n);
  }
  const posted = raw.postedAt;
  const t = typeof posted === 'number' ? posted : typeof posted === 'string' && posted.trim() ? Date.parse(posted) : NaN;
  if (Number.isFinite(t)) out.postedAt = t;
  if (typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url.trim())) out.url = raw.url.trim();
  return out;
}

// ---------- the log ----------

export interface PostEntry {
  boardId: string;
  project: string;
  boardName: string;
  note?: string;
  kind: Doc['kind'];
  size: string;
  tags: string[];
  /** The row it was laid out from, for a Story or Reel cover made from a carousel. */
  adaptedFrom?: string;
  numbers: PostNumbers;
  metrics: Fingerprint;
}

export const postEntries = (): PostEntry[] => storedPosts() as PostEntry[];

/** Records (or drops) a row's numbers in the cross-project log. */
export function recordPost(b: Doc, project: string, layout?: LayoutMap) {
  const posts = postEntries().filter((e) => !(e.project === project && e.boardId === b.id));
  if (b.performance) {
    posts.push({
      boardId: b.id,
      project,
      boardName: b.name,
      ...(b.note ? { note: b.note } : {}),
      kind: b.kind,
      size: `${b.slideWidth}x${b.slideHeight}`,
      tags: b.tags ?? [],
      ...(b.adaptedFrom ? { adaptedFrom: b.adaptedFrom } : {}),
      numbers: b.performance,
      metrics: fingerprint(b, layout),
    });
  } else if (posts.length === postEntries().length) return;
  storePosts(posts);
}

// ---------- what performs ----------

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const DAY = 864e5;
const when = (e: PostEntry) => e.numbers.postedAt ?? e.numbers.at;

export interface PostBrief {
  boardId: string;
  project: string;
  boardName: string;
  tags: string[];
  size: string;
  postedAt: string | null;
  reach: number | null;
  saves: number | null;
  shares: number | null;
  keepRate: number | null;
  engagement: number | null;
  line: string;
}

function brief(e: PostEntry): PostBrief {
  const k = keepRate(e.numbers);
  const g = engagementRate(e.numbers);
  return {
    boardId: e.boardId,
    project: e.project,
    boardName: e.boardName,
    tags: e.tags,
    size: e.size,
    postedAt: e.numbers.postedAt ? new Date(e.numbers.postedAt).toISOString().slice(0, 10) : null,
    reach: e.numbers.reach ?? null,
    saves: e.numbers.saves ?? null,
    shares: e.numbers.shares ?? null,
    keepRate: k === null ? null : Math.round(k * 10000) / 10000,
    engagement: g === null ? null : Math.round(g * 10000) / 10000,
    line: `“${e.boardName}”: ${numbersLine(e.numbers)}`,
  };
}

export interface PerformanceReport {
  /** Posts with numbers (in the filter). */
  posts: number;
  /** Posts that have reach and saves or shares, so they can be ranked. */
  ranked: number;
  top: PostBrief[];
  bottom: PostBrief[];
  /** Series and formats (tags) with two or more ranked posts, best first. */
  byTag: { tag: string; posts: number; medianKeepRate: number; line: string }[];
  /** How the better half of posts differ in design from the rest (four or more ranked posts of one shape, the commonest). */
  patterns: { metric: Metric; better: string; rest: string; line: string; betterRaw: number; restRaw: number }[];
  /** The best ranked post of the last `days` (widening to 14 and then 30 when there is none). */
  recentBest: (PostBrief & { days: number; why: string[] }) | null;
  summary: string[];
}

/** Ranks every post with numbers (optionally of one kind or tag) and reads what the better ones share. */
export async function performanceReport(opts: { kind?: Doc['kind']; tag?: string; days?: number; now?: number } = {}): Promise<PerformanceReport> {
  await loadTaste();
  const now = opts.now ?? Date.now();
  const all = postEntries().filter((e) => (!opts.kind || e.kind === opts.kind) && (!opts.tag || e.tags.includes(opts.tag.toLowerCase())));
  const ranked = all.filter((e) => keepRate(e.numbers) !== null).sort((a, b) => keepRate(b.numbers)! - keepRate(a.numbers)!);
  const top = ranked.slice(0, 5).map(brief);
  const bottom = ranked.length > 5 ? ranked.slice(-3).reverse().map(brief) : [];

  const tags = new Map<string, number[]>();
  for (const e of ranked) for (const t of e.tags) tags.set(t, [...(tags.get(t) ?? []), keepRate(e.numbers)!]);
  const byTag = [...tags.entries()]
    .filter(([, v]) => v.length >= 2)
    .map(([tag, v]) => ({ tag, posts: v.length, medianKeepRate: median(v)!, line: `${tag}: ${pct(median(v)!)} saved or shared (median of ${v.length})` }))
    .sort((a, b) => b.medianKeepRate - a.medianKeepRate);

  const patterns: PerformanceReport['patterns'] = [];
  // Design is compared within one shape (a Story isn't measured against carousels): the most common one.
  const sizes = new Map<string, number>();
  for (const e of ranked) sizes.set(e.size, (sizes.get(e.size) ?? 0) + 1);
  const shape = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const alike = ranked.filter((e) => e.size === shape);
  if (alike.length >= 4) {
    const half = Math.ceil(alike.length / 2);
    const better = alike.slice(0, half);
    const rest = alike.slice(half);
    for (const m of Object.keys(METRICS) as Metric[]) {
      const a = median(better.map((e) => e.metrics[m]).filter((v): v is number => typeof v === 'number'));
      const b = median(rest.map((e) => e.metrics[m]).filter((v): v is number => typeof v === 'number'));
      if (a === null || b === null || Math.abs(a - b) < METRICS[m].minGap) continue;
      patterns.push({ metric: m, better: METRICS[m].fmt(a), rest: METRICS[m].fmt(b), betterRaw: a, restRaw: b, line: `${say(m, a)} on the posts that did better, ${METRICS[m].fmt(b)} on the rest` });
    }
  }

  let recentBest: PerformanceReport['recentBest'] = null;
  const typical = median(ranked.map((e) => keepRate(e.numbers)!));
  for (const days of [opts.days ?? 7, 14, 30]) {
    const best = ranked.find((e) => now - when(e) <= days * DAY);
    if (!best) continue;
    const why: string[] = [];
    if (typical !== null && ranked.length > 1) why.push(`${pct(keepRate(best.numbers)!)} saved or shared against a typical ${pct(typical)}`);
    for (const p of patterns) {
      const v = best.metrics[p.metric];
      if (typeof v === 'number' && best.size === shape && Math.abs(v - p.betterRaw) < Math.abs(v - p.restRaw)) why.push(say(p.metric, v));
    }
    recentBest = { ...brief(best), days, why };
    break;
  }

  const summary: string[] = [];
  if (!all.length) summary.push('No posts have numbers yet. Paste a post’s Instagram insights onto its row (row menu › Add Instagram numbers…).');
  else if (!ranked.length) summary.push(`${all.length} post${all.length === 1 ? ' has' : 's have'} numbers, but none with reach and saves or shares, so nothing can be ranked yet.`);
  else {
    summary.push(`${ranked.length} ranked post${ranked.length === 1 ? '' : 's'}, by saved or shared per account reached. Best: ${top[0].line}.`);
    if (byTag.length) summary.push(`By series: ${byTag.slice(0, 4).map((t) => `${t.tag} ${pct(t.medianKeepRate)}`).join(', ')}.`);
    if (patterns.length) summary.push(`The better half: ${patterns.slice(0, 3).map((p) => p.line).join('; ')}.`);
    else if (ranked.length < 4) summary.push('Four or more ranked posts and Spread starts reading what the better ones have in common.');
    if (recentBest) summary.push(`Best of the last ${recentBest.days} days: ${recentBest.line}. Start the next one from it.`);
  }
  return { posts: all.length, ranked: ranked.length, top, bottom, byTag, patterns, recentBest, summary };
}
