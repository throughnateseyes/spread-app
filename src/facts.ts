import type { ListingFacts } from './email/listings';
import type { FrameNode, ListingInfo, SceneNode, TextNode } from './types';

// A listing's facts in the words a post uses, and which words on a row they replace. Pure: no DOM, no
// store, so it runs in a plain node test (scripts/test-facts.mjs).
//
// The usual way a post starts is from the last good one, so the row already says everything once, for
// another apartment. factEdits finds the facts on it (the rows of its facts table, the address, the
// rent, "One bedroom", the neighborhood) and says what each becomes. What it can't be sure of is
// listed, never guessed at: a hook such as "A studio in the Mission" is writing, not a fact.

export interface FactsTable {
  /** "Two Bedroom, Two Bath". */
  title: string | null;
  address: string | null;
  rent: string | null;
  size: string | null;
  unit: string | null;
  building: string | null;
  pets: string | null;
}

const formatPrice = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

const WORDS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
const word = (n: number) => (Number.isInteger(n) && n >= 0 && n < WORDS.length ? WORDS[n] : String(n));

/** What a listing site calls it → what a post calls it. */
const PLAIN: [RegExp, string][] = [
  [/^in[- ]unit washer\s*(\/|and|&)\s*dryer$/i, 'Washer/dryer'],
  [/^walk[- ]in closets?$/i, 'Walk-in closet'],
  [/^shared (common )?backyard$/i, 'Backyard'],
  [/^bbq( area)?$/i, 'BBQ area'],
  [/^(rooftop|roof|garden|patio|courtyard) (space|area)$/i, '$1'],
  [/^common area work ?cent(er|re)$/i, 'Work space'],
  [/^(common area|shared|common) (.+)$/i, '$2'],
];

/** Office services and defaults nobody rents an apartment for. */
const SKIP = /payment|portal|support|resident service|maintenance|smoke|recycl|compost|trash|online|intercom|camera/i;

/** What sells the building, best first; inside a group the page's own order counts. */
const RANK: RegExp[] = [/roof|garden|courtyard|bbq|pool|deck/i, /fitness|gym|sauna|elevator|garage|parking|work space/i, /lounge|bike|backyard/i, /laundry|storage/i];
const rank = (f: string) => {
  const i = RANK.findIndex((re) => re.test(f));
  return i < 0 ? RANK.length : i;
};

export function plainFeature(f: string): string {
  const t = f.trim();
  for (const [re, to] of PLAIN) if (re.test(t)) return sentence(t.replace(re, to));
  return sentence(t);
}
const sentence = (t: string) => (/^[A-Z]{2,}\b/.test(t) ? t : t.charAt(0).toUpperCase() + t.slice(1).toLowerCase());
const lowerFirst = (t: string) => (/^[A-Z]{2,}\b/.test(t) ? t : t.charAt(0).toLowerCase() + t.slice(1));

/** "Washer/dryer, dishwasher, patio": at most `max`, short enough for one line of the table. */
function line(features: string[], max = 3, chars = 32): string | null {
  const out: string[] = [];
  for (const f of features) {
    const next = [...out, out.length ? lowerFirst(f) : f];
    if (next.length > max) break;
    if (out.length && next.join(', ').length > chars) continue;
    out.push(next[next.length - 1]);
  }
  return out.length ? out.join(', ') : null;
}

const isPets = (f: string) => /\b(pets?|dogs?|cats?)\b/i.test(f);

type Facts = Pick<ListingFacts, 'address' | 'unit' | 'price' | 'beds' | 'baths' | 'sqft' | 'neighborhood' | 'unitFeatures' | 'buildingFeatures'> & { city?: string | null };

/** The facts slide, in house style. Only what the page says: a line it has nothing for is null. */
export function factsTable(f: Facts): FactsTable {
  const inUnit = f.unitFeatures.map(plainFeature);
  const washer = inUnit.some((x) => /\bwasher/i.test(x));
  // The washer is what people ask about first; the rest in the page's order.
  const unit = [...inUnit].sort((a, b) => Number(/\bwasher/i.test(b)) - Number(/\bwasher/i.test(a)));
  const building = [
    ...new Set(
      f.buildingFeatures
        .filter((x) => !SKIP.test(x) && !isPets(x) && !/gated/i.test(x))
        .map(plainFeature)
        .filter((x) => !(washer && /laundry/i.test(x))),
    ),
  ];
  building.sort((a, b) => rank(a) - rank(b));
  const pets = [...f.unitFeatures, ...f.buildingFeatures].find(isPets);
  return {
    title: titleLine(f.beds, f.baths),
    address: f.address ? `${f.address}${f.unit ? ` Unit ${f.unit}` : ''}` : null,
    rent: f.price === null ? null : `${formatPrice(f.price)}/month`,
    size: f.sqft === null ? null : `${f.sqft.toLocaleString('en-US')} sq ft`,
    unit: line(unit),
    building: line(building),
    pets: pets ? sentence(pets) : null,
  };
}

/** "Two Bedroom, Two Bath", "Studio, One Bath". */
export function titleLine(beds: number | null, baths: number | null): string | null {
  if (beds === null) return null;
  const b = beds === 0 ? 'Studio' : `${word(beds)} Bedroom`;
  return baths === null ? b : `${b}, ${word(baths)} Bath`;
}

// ---------- the same apartment? ----------

const STREET = 'Street|St|Avenue|Ave|Boulevard|Blvd|Place|Pl|Court|Ct|Drive|Dr|Terrace|Lane|Ln|Road|Rd|Way|Alley';
const ADDRESS = new RegExp(`\\b\\d{1,5}[A-Z]?\\s+(?:[A-Z0-9][\\w.'’]*\\s+){1,3}?(?:${STREET})\\b\\.?(?:(,?\\s+)Unit\\s+([\\w-]+))?`, 'g');
const squash = (s: string) =>
  s
    .toLowerCase()
    .replace(/\bstreet\b/g, 'st')
    .replace(/\bavenue\b/g, 'ave')
    .replace(/[^a-z0-9]+/g, '');

/** Addresses written on a row ("645 Main Street, Unit 4"). */
export function addressesIn(text: string): string[] {
  return [...text.replace(/\n/g, ' ').matchAll(ADDRESS)].map((m) => m[0]);
}

/** The row's words, leaving out an email's footer: the address there is the sender's own. */
const texts = (nodes: SceneNode[], out: TextNode[] = []): TextNode[] => {
  for (const n of nodes) {
    if (n.type === 'text') out.push(n);
    else if (n.type === 'frame' && !/footer/i.test(n.name ?? '')) texts(n.children, out);
  }
  return out;
};

const street = (address: string) => squash(address.replace(/,?\s+Unit\s+[\w-]+$/, ''));
const places = (list: TextNode[]) => list.flatMap((t) => [...t.text.replace(/\n/g, ' ').matchAll(ADDRESS)]);
/** Different apartments among these words (an address without its unit is no apartment of its own). */
function apartments(list: TextNode[]): string[] {
  const found = places(list);
  const units = found.filter((m) => m[2]);
  const names = new Map(units.map((m) => [squash(m[0]), m[0]]));
  for (const m of found) if (!m[2] && !units.some((u) => street(u[0]) === street(m[0]))) names.set(squash(m[0]), m[0]);
  return [...names.values()];
}

/** Whether the row is about this listing already: its saved listing, else the addresses on it. */
export function sameListing(nodes: SceneNode[], saved: ListingInfo | undefined, f: Pick<ListingFacts, 'address' | 'unit' | 'url'>): boolean {
  if (!f.address) return !!saved && saved.url === f.url;
  const key = (a: string | null, u: string | null) => squash(`${a ?? ''} unit ${u ?? ''}`);
  if (saved) return key(saved.address, saved.unit) === key(f.address, f.unit);
  const want = squash(f.address);
  const unit = f.unit ? squash(f.unit) : '';
  const found = places(texts(nodes));
  if (!found.length) return false;
  // An address with its unit settles it; one without ("One bedroom at 645 Main Street") only does alone.
  const units = found.filter((m) => m[2]);
  return (unit && units.length ? units : found).some((m) => street(m[0]) === want && (!m[2] || !unit || squash(m[2]) === unit));
}

/**
 * The neighborhood a row is about, when its listing isn't saved: what follows "Live in" at the end of
 * a line, or what follows "in" and also stands alone as a line of its own.
 */
function hoodOn(list: TextNode[], city?: string | null): string | null {
  const one = (t: string) => t.replace(/\s+/g, ' ').trim();
  const alone = new Set(list.map((t) => one(t.text)));
  for (const t of list) {
    const m = /\b(live\s+)?in\s+((?:the\s+)?[A-Z][\w'’]*(?:\s+[A-Z][\w'’]*){0,3})[.!]?$/i.exec(t.text.trim());
    const name = m && one(m[2]);
    if (name && /^(the )?[A-Z]/.test(name) && name !== city && (/^live\s/i.test(m[1] ?? '') || alone.has(name))) return name;
  }
  return null;
}

/** "Nob Hill" broken over lines the way the old name was ("Buena\nVista" → "Nob\nHill"). */
function brokenLike(old: string, name: string): string {
  const words = name.split(' ');
  if (!/\n/.test(old) || words.length < 2) return name;
  const at = Math.ceil(words.length / 2);
  return `${words.slice(0, at).join(' ')}\n${words.slice(at).join(' ')}`;
}

/** "Two bedrooms at 12 Oak Street": nothing in it but this listing's facts, so nothing is left to write. */
function onlyFacts(text: string, f: Facts): boolean {
  let t = text.replace(/\s+/g, ' ');
  if (!f.address || !t.includes(f.address)) return false;
  // "One bedroom" on a studio's post couldn't be recounted: that one is still wrong.
  if (f.beds === 0 && /bed/i.test(t)) return false;
  t = t.split(f.address).join(' ');
  if (f.neighborhood) t = t.split(f.neighborhood).join(' ');
  t = t.replace(new RegExp(`\\b${COUNT}[ -](bed(room)?s?|bath(room)?s?|BD|BR|BA)\\b`, 'gi'), ' ').replace(/\bUnit [\w-]+/g, ' ');
  return !/[a-z]/i.test(t.replace(/\b(a|at|in|on|the|and|studio)\b/gi, ' '));
}

// ---------- the edits ----------

export interface FactEdit {
  id: string;
  /** What it is: "Rent", "Address", "Bedrooms". */
  what: string;
  from: string;
  to: string;
}

export interface FactPlan {
  /** Already about this listing: only the rent and size are compared, the wording is left alone. */
  same: boolean;
  edits: FactEdit[];
  /** Layers with words that may still be about the other apartment. */
  check: { id: string; text: string }[];
  /** Lines of the facts table the page says nothing about, left as they were. */
  missing: string[];
  /** The apartments it names when there are several (a roundup): one listing can't fill it, so nothing is changed. */
  several: string[];
}

const LABELS: [keyof FactsTable, RegExp, string][] = [
  ['rent', /^(monthly )?(rent|price)$/i, 'Rent'],
  ['size', /^(size|sq\.? ?ft\.?|square feet|area)$/i, 'Size'],
  ['unit', /^(in the unit|in[- ]unit|unit|apartment|unit features)$/i, 'In the unit'],
  ['building', /^(building|the building|in the building|amenities)$/i, 'Building'],
  ['pets', /^pets?( policy)?$/i, 'Pets'],
];

/** Label and value layers of a facts table: a frame with two texts, the first one a label it knows. */
function tableRows(nodes: SceneNode[], out: { field: keyof FactsTable; what: string; label: TextNode; value: TextNode }[] = []) {
  for (const n of nodes) {
    if (n.type !== 'frame') continue;
    const kids = (n as FrameNode).children.filter((c): c is TextNode => c.type === 'text');
    if (kids.length === 2) {
      const hit = LABELS.find(([, re]) => re.test(kids[0].text.trim()));
      if (hit) out.push({ field: hit[0], what: hit[2], label: kids[0], value: kids[1] });
    }
    tableRows(n.children, out);
  }
  return out;
}

const MONEY = /\$\s?\d[\d,]*(?:\.\d+)?/;
const amount = (t: string) => {
  const m = MONEY.exec(t);
  return m ? Number(m[0].replace(/[^\d.]/g, '')) : null;
};

const COUNT = `(\\d+(?:\\.\\d)?|${WORDS.slice(1).join('|')})`;
const matchCase = (like: string, w: string) => (/^[A-Z]{2}/.test(like) ? w.toUpperCase() : /^[A-Z]/.test(like) ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase());

/** "One bedroom at…" → "Two bedrooms at…"; the way it was written (digits, case, "Two Bedroom, Two Bath") stays. */
function recount(text: string, unit: 'bed' | 'bath', n: number): string {
  const re = new RegExp(`\\b${COUNT}([ -])(${unit === 'bed' ? 'bedrooms?|beds?|BD|BR' : 'bathrooms?|baths?|BA'})\\b`, 'gi');
  return text.replace(re, (whole, count: string, gap: string, noun: string) => {
    const digits = /\d/.test(count);
    const was = digits ? Number(count) : WORDS.findIndex((w) => w.toLowerCase() === count.toLowerCase());
    if (was === n) return whole;
    const c = digits || !Number.isInteger(n) ? String(n) : matchCase(count, word(n));
    // Titles say "Two Bedroom", sentences "two bedrooms": a plural noun, or a lowercase one, follows the count.
    const title = /^[A-Z][a-z]/.test(noun);
    const base = noun.replace(/s$/i, '');
    const abbr = /^(BD|BR|BA)$/i.test(noun);
    return `${c}${gap}${abbr || title || gap === '-' ? noun : n === 1 ? base : `${base}s`}`;
  });
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What a row's words become for this listing. Nothing is changed here. */
export function factEdits(nodes: SceneNode[], f: Facts & Pick<ListingFacts, 'url'>, saved?: ListingInfo): FactPlan {
  const same = sameListing(nodes, saved, f);
  const table = factsTable(f);
  const all = texts(nodes);
  const now = new Map(all.map((t) => [t.id, t.text]));
  const what = new Map<string, string>();
  const put = (t: TextNode, text: string, label: string) => {
    if (now.get(t.id) === text) return;
    now.set(t.id, text);
    if (!what.has(t.id)) what.set(t.id, label);
  };
  const missing: string[] = [];
  const settled = new Set<string>();

  const rows = tableRows(nodes);
  const named = apartments(all);
  if (named.length > 1 && !saved) return { same: false, edits: [], check: [], missing: [], several: named };
  // Only the old apartment's address changes: another one on the row is there for its own reason.
  const hood = saved?.neighborhood ?? hoodOn(all, f.city);
  const old = saved?.address ? street(saved.address) : named[0] ? street(named[0]) : null;
  const rentRow = rows.find((r) => r.field === 'rent');
  const oldRent = (rentRow && amount(rentRow.value.text)) ?? saved?.price ?? null;
  for (const r of rows) {
    settled.add(r.label.id);
    const to = table[r.field];
    if (same && r.field !== 'rent' && r.field !== 'size') {
      settled.add(r.value.id);
      continue;
    }
    if (to === null) {
      missing.push(r.what);
      continue;
    }
    settled.add(r.value.id);
    const was = r.value.text;
    // The number changes, the way it is written stays ("$5,500/month", "574 sq ft").
    if (r.field === 'rent') put(r.value, MONEY.test(was) ? was.replace(MONEY, formatPrice(f.price!)) : to, r.what);
    else if (r.field === 'size') put(r.value, /\d[\d,]*/.test(was) ? was.replace(/\d[\d,]*/, f.sqft!.toLocaleString('en-US')) : to, r.what);
    else put(r.value, to, r.what);
  }

  for (const t of all) {
    if (settled.has(t.id)) continue;
    const text = () => now.get(t.id)!;
    // The rent, wherever else it is said.
    if (f.price !== null && MONEY.test(t.text)) {
      if (oldRent === null || amount(t.text) === oldRent) put(t, text().replace(MONEY, formatPrice(f.price)), 'Rent');
      if (amount(text()) === f.price && MONEY.exec(t.text)![0] === t.text.trim()) settled.add(t.id);
    }
    if (same) continue;
    const oneLine = !/\n/.test(t.text);
    if (f.address && oneLine) {
      const next = text().replace(ADDRESS, (whole, gap?: string) => (street(whole) === old ? `${f.address}${gap && f.unit ? `${gap}Unit ${f.unit}` : ''}` : whole));
      put(t, next, 'Address');
      if (new RegExp(`^${escape(f.address)}(,?\\s+Unit\\s+[\\w-]+)?$`).test(next)) settled.add(t.id);
    }
    const title = /^(studio|[\w.]+ bedrooms?)(,\s*)([\w.]+ baths?)(\W*)$/i.exec(t.text.trim());
    if (title && f.beds !== null && f.baths !== null) {
      const beds = f.beds === 0 ? 'Studio' : `${word(f.beds)} Bedroom`;
      put(t, `${beds}${title[2]}${word(f.baths)} Bath${title[4]}`, 'Bedrooms');
      settled.add(t.id);
    } else {
      // A studio isn't "0 bedrooms": that sentence is left to be rewritten.
      if (f.beds !== null && f.beds > 0) put(t, recount(text(), 'bed', f.beds), 'Bedrooms');
      if (f.baths !== null) put(t, recount(text(), 'bath', f.baths), 'Baths');
    }
    if (hood && f.neighborhood && hood !== f.neighborhood) {
      const parts = hood.split(/\s+/).map(escape).join('\\s+');
      put(t, text().replace(new RegExp(`\\b${parts}\\b`, 'g'), (was) => brokenLike(was, f.neighborhood!)), 'Neighborhood');
    }
    if (f.neighborhood && [f.neighborhood, `Live in ${f.neighborhood}`].includes(text().replace(/\s+/g, ' ').trim())) settled.add(t.id);
    if (onlyFacts(text(), f)) settled.add(t.id);
  }

  const edits = all.filter((t) => now.get(t.id) !== t.text).map((t) => ({ id: t.id, what: what.get(t.id) ?? 'Text', from: t.text, to: now.get(t.id)! }));
  const generic = /^(link in bio|see the link|tour|details?|\/month|\/mo|per month)\b/i;
  const check = same
    ? []
    : all
        .filter((t) => !settled.has(t.id) && /[a-z]{3}/i.test(t.text) && !generic.test(t.text.trim()))
        .map((t) => ({ id: t.id, text: now.get(t.id)! }));
  return { same, edits, check, missing, several: [] };
}

// ---------- captions ----------

/** How much of a caption shows before "more". */
export const CAPTION_FOLD = 125;
export const CAPTION_MAX = 2200;

/** The part of a caption shown before "more", cut at a word. */
export function captionStart(caption: string): string {
  const t = caption.trim();
  if (t.length <= CAPTION_FOLD) return t;
  const cut = t.slice(0, CAPTION_FOLD);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), CAPTION_FOLD - 20)).trimEnd()}…`;
}

/** What would go wrong with a caption once it's posted. `facts` is the row's listing. */
export function captionProblems(caption: string, facts?: Pick<ListingInfo, 'address' | 'price'> | null): string[] {
  const out: string[] = [];
  if (caption.length > CAPTION_MAX) out.push(`It is ${caption.length.toLocaleString('en-US')} characters; Instagram stops at ${CAPTION_MAX.toLocaleString('en-US')}.`);
  const unit = /(^|\s)#\d+\b/.exec(caption);
  if (unit) out.push(`"${unit[0].trim()}" turns into a hashtag on Instagram. Write "Unit ${unit[0].trim().slice(1)}".`);
  if (/\{\{[^}]*\}\}|\[[A-Z][^\]]{1,40}\]/.test(caption)) out.push('It still has a placeholder to fill in.');
  if (facts?.address) {
    const other = addressesIn(caption).find((a) => street(a) !== street(facts.address!));
    if (other) out.push(`It names ${other}, but this post is about ${facts.address}.`);
  }
  if (facts?.price) {
    const said = amount(caption);
    if (said !== null && said >= 500 && said !== facts.price) out.push(`It says ${formatPrice(said)}; the listing says ${formatPrice(facts.price)}.`);
  }
  return out;
}
