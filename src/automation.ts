import { normaliseSpans, remapSpans, resolveSpanInput } from './richtext';
import { emailHandlers } from './email/automation';
import { listingHandlers } from './email/listingcards';
import { emailRootOf } from './email/boards';
import { emailTextDefaults } from './email/templates';
import { boardHosting, emailPlatform, hostingStatus, imageUrlProblem } from './email/hosting';
import { linkClashes, linkItems } from './email/linkmap';
import { collectEmailImages } from './email/html';
import { BODY_ROLES, computeLayout, getLayout, inferStacks, planUnits, type StackBox, type StackPlan, type UnitItem, type UnitPlan } from './layout';
import { isOnScale, isSpaceRole, resolveSpace, roleOf, roleValue, scaleSteps, snapToScale, spaceUnit, type SpaceRole } from './scale';
import { createFromTemplate, libraryForClaude, markDone, saveReference, saveTemplate, useLibrary } from './library';
import { useStore, currentLayout, boardFrames, asClaude, fitVariations, handEditedIds, userDoneTyping, type BoardEditLog } from './store';
import { collectLinks, nodeLink, setNodeLink, withTracking } from './links';
import { cleanTag, cleanTags, cloneBoard, cloneWithNewIds, collectAssetIds, deepClone, findNode, findParent, locate, makeDoc, makeDocumentBoard, makeEmailBoard, makeFrame, makeImage, makeProject, makeShape, makeText, pathTo, uid, walk } from './tree';
import { absoluteBoxes } from './render';
import { makeEffect } from './effects';
import { normalizePaint } from './gradients';
import { assetStats, clearAssets, isFontFile, isHeic, isImageFile, registerFont, registerImage, guessMime } from './assets';
import { applyArrange, arrangeBoxes, ARRANGE_MODES, type ArrangeMode } from './arrange';
import { captionFile, exportSlides, renderBoardStripBase64, renderSlidesBase64, type RenderView } from './exporter';

/** What to look for in each render view (returned with the images). */
const VIEW_LOOK: Record<Exclude<RenderView, 'normal'>, string> = {
  squint: 'Blurred like a squint. The first thing you notice should be the one thing the slide is for (the headline or the photo), then the next level. If a logo, a decoration or two things at once win, fix the hierarchy (size, weight, contrast, space), not the copy.',
  grayscale: 'Color removed. The lead must still be the strongest light-against-dark contrast, and text must stand clear of what is behind it. If parts merge into one gray, the colors were doing the work: change lightness, not hue.',
  phone: 'Shown at the size a phone shows it. Every word you need must be readable here: small labels, meta lines and prices most of all. If you have to strain, make it bigger or cut it.',
  grid: 'The cover as a profile-grid tile (center 3:4 crop, about 130pt wide). It should read as one bold idea at a glance: one shape, one short line at most. Fine print and edge content vanish here.',
};
import { exportPdf } from './pdf';
import { describeBoardEdits, filterChanges, timeAgo } from './history';
import { lintBoard, summarize, type LintIssue } from './lint';
import { lintPhotoContrast } from './legibility';
import { compareToTaste, lintTaste, loadTaste, tasteEntries, tasteProfile } from './taste';
import { projectKey as tasteProject } from './tasteRecorder';
import { emailHeader, FORMAT_IDS, FORMATS, isFormatId, lastCta, paletteOf, readIdea, type FormatId } from './formats';
import { addFormatRows, subjectsFor } from './formatRows';
import { cleanNumbers, FIELDS, keepRate, numbersLine, parseInsights, performanceReport } from './performance';
import { compareOverlay, overlayFromBoard, overlayFromLibrary, overlayFromPath, overlaySummary, patchOverlay, removeOverlay } from './overlay';
import { photoCell } from './importer';
import { applySwap, planSwap, rowsWith, type SwapItem } from './photoswap';
import { fillFromListing, listingChanges, listingPhotos, planListing, readListingPage } from './listing';
import { captionProblems, captionStart, factsTable } from './facts';
import { parseListingLinks } from './email/listings';
import { contactSheet, fillsSlide, readPhoto, SHEET_PHOTOS } from './photosheet';
import { coverFacts, coverProblems, isCoverOption, postFromCover, swapCover, tooAlike, type CoverFacts } from './covers';
import { fieldNamed, photoFields, repeatHost, setRows, startRepeat, stopRepeat } from './repeat';
import { STYLE_PROPS, addSpace, addTextStyle, applyStyle, freeName, linkMatches, linkSpace, spaceNamed, styleDiffs, styleUses, styleValues, textStyleNamed, unstyledGroups } from './tokens';
import { activeBrand, brandById, normalizeBrand, saveBrand, setProjectBrand, slugify, useBrands, type LibraryBrand } from './brand';
import { exportBrandFile, importBrandFile, isBrandFile } from './brandfile';
import { clearAutosave, loadProjectBytes, safeFileName, saveProjectTo } from './project';
import { consumeStarter, currentProjectForClaude, focusForClaude, newProjectForClaude, openProjectForClaude, projectsForClaude, renameProjectForClaude, resolveProject, sendBoard } from './workspace';
import { BUNDLED_FONTS, SYSTEM_FONTS, uploadedFonts } from './fonts';
import { fetchImage, homeDir, isElectron, listFiles, onAutomationRequest, picturesDir, readFile, respondAutomation, writeFiles, writeToPath } from './platform';
import { PAGE_PRESETS, type AssetMeta, type Doc, type FrameNode, type ImageNode, type Paint, type SceneNode, type SpaceSlot, type TextNode } from './types';

// Renderer side of the local automation bridge (electron/main.cjs ⇄ mcp/server.mjs).
// Each method takes JSON params and returns JSON. Coordinates are strip-space px.

type Params = Record<string, any>;

function toPaint(v: unknown): Paint | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === 'none') return null;
  if (typeof v === 'string') return { kind: 'solid', color: v };
  return normalizePaint(v as Paint);
}

function toEffect(e: Params) {
  if (e.type !== 'dither' && e.type !== 'grain' && e.type !== 'blur') throw new Error(`Unknown effect "${e.type}". Use 'dither', 'grain' or 'blur'.`);
  return makeEffect(e as Parameters<typeof makeEffect>[0]);
}

// ---------- spacing on the board's scale ----------
// Gap and padding take numbers or role names (src/scale.ts). On Claude's add/update path a raw
// number off the scale snaps to the nearest step and is reported, unless the call says
// spacing: 'free' or the layer was edited by hand. The user's own edits never go through here.

type Pad = FrameNode['padding'];
const NO_PAD: Pad = { t: 0, r: 0, b: 0, l: 0 };
const ROLE_LIST: SpaceRole[] = ['inside', 'related', 'item', 'group', 'section', 'page'];
const FREE_MARKS = ['bleed', 'seam', 'overlay', 'art'];

interface Snap {
  key?: string;
  id?: string;
  prop: string;
  from: number;
  to: number;
  role: SpaceRole | null;
}

/** One tool call's way of building and patching layers. */
interface Build {
  /** The board whose scale and slides apply. */
  board: Doc;
  /** Snap raw gap/padding numbers that are off the scale. */
  snap: boolean;
  /** Layers the user edited by hand: never snapped. */
  protect: Set<string>;
  snapped: Snap[];
  nested: { key: string; into: string[] }[];
  notes: string[];
  /** Specs at depth 0 land at the board's top level (place and a top-level width 'fill' read the slide). */
  top: boolean;
}

const looseBuild = (board: Doc = useStore.getState().doc): Build => ({ board, snap: false, protect: new Set(), snapped: [], nested: [], notes: [], top: true });

/** Whose value it is, for the snapped report. */
type Who = { key?: string; id?: string };

const rolesLine = (board: Doc) => ROLE_LIST.map((r) => `${r} ${roleValue(r, board)}`).join(', ');

/** A gap or padding value as a number on the board: role names resolve, raw numbers may snap. */
function spaceNum(v: unknown, b: Build, prop: string, who: Who): number {
  if (typeof v === 'string') {
    if (isSpaceRole(v)) return roleValue(v, b.board);
    throw new Error(`Unknown spacing role "${v}" for ${prop}. The roles on this board (unit ${spaceUnit(b.board)}) are ${rolesLine(b.board)}; or pass a number.`);
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${prop} takes a number or a spacing role (${rolesLine(b.board)}), not ${JSON.stringify(v)}.`);
  if (!b.snap || (who.id && b.protect.has(who.id)) || isOnScale(v, b.board)) return v;
  const to = snapToScale(v, b.board);
  if (to !== v) b.snapped.push({ ...(who.key ? { key: who.key } : who.id ? { id: who.id } : {}), prop, from: v, to, role: roleOf(to, b.board) });
  return to;
}

/** Padding as a number, role, {x, y} or {t, r, b, l} (sides may mix numbers and roles). Sides not given keep `base`. */
function padNum(v: unknown, base: Pad, b: Build, who: Who): Pad {
  if (typeof v === 'number' || typeof v === 'string') {
    const n = spaceNum(v, b, 'padding', who);
    return { t: n, r: n, b: n, l: n };
  }
  if (!v || typeof v !== 'object') throw new Error('padding takes a number, a spacing role, { x, y } or { t, r, b, l }.');
  const o = v as Record<string, unknown>;
  const out = { ...base };
  if (o.x !== undefined) out.l = out.r = spaceNum(o.x, b, 'padding.x', who);
  if (o.y !== undefined) out.t = out.b = spaceNum(o.y, b, 'padding.y', who);
  for (const side of ['t', 'r', 'b', 'l'] as const) if (o[side] !== undefined) out[side] = spaceNum(o[side], b, `padding.${side}`, who);
  return out;
}

/** role and free set to null in a patch remove them. */
function tidyMarks(n: SceneNode) {
  if (n.role == null) delete n.role;
  if (n.free == null) delete n.free;
}

/**
 * Normalises friendly spec values (fill as a colour string, padding as a number or role…) in place.
 * `basePad` is what a partial padding object keeps for the sides it leaves out.
 */
function normalisePatch(type: SceneNode['type'], p: Params, b: Build = looseBuild(), who: Who = {}, basePad: Pad = NO_PAD) {
  const out: Params = { ...p };
  delete out.id;
  delete out.type;
  delete out.children;
  // Call- and stack-level settings, not layer props.
  delete out.place;
  delete out.spacing;
  delete out.flat;
  if ((type === 'rect' || type === 'ellipse' || type === 'frame') && 'fill' in out) {
    const f = toPaint(out.fill);
    if (type !== 'frame' && f === null) out.fill = { kind: 'solid', color: '#00000000' };
    else out.fill = f;
  }
  if (type === 'frame') {
    if (out.gap !== undefined) out.gap = spaceNum(out.gap, b, 'gap', who);
    if (out.padding === null) delete out.padding;
    else if (out.padding !== undefined) out.padding = padNum(out.padding, basePad, b, who);
  }
  if ('cornerRadius' in out) {
    if (type !== 'text' && out.radius === undefined) out.radius = out.cornerRadius;
    delete out.cornerRadius;
  }
  if (out.free != null && !FREE_MARKS.includes(out.free)) throw new Error(`free is ${FREE_MARKS.map((m) => `'${m}'`).join(', ')} or null, not ${JSON.stringify(out.free)}.`);
  if (out.role != null && typeof out.role !== 'string') throw new Error(`role is a word like headline, body or cta, not ${JSON.stringify(out.role)}.`);
  if (out.shadow && typeof out.shadow === 'object') out.shadow = { enabled: true, color: '#00000040', x: 0, y: 8, blur: 24, ...out.shadow };
  if (type === 'image' && out.crop) out.crop = { zoom: 1, cx: 0.5, cy: 0.5, ...out.crop };
  if (type === 'image' && out.adjust) out.adjust = { brightness: 0, contrast: 0, saturation: 0, ...out.adjust };
  if (type === 'image' && out.effects) out.effects = (out.effects as Params[]).map(toEffect);
  delete out.textStyle;
  delete out.space;
  delete out.spans;
  return out;
}

/**
 * Styled ranges on a text layer after a spec was applied. `spans` in the spec replaces them
 * (located by match text or offsets); otherwise a text change carries them along with the words.
 */
function applySpans(n: SceneNode, spec: Params, before: string | null) {
  if (n.type !== 'text') return;
  if ('spans' in spec) n.spans = spec.spans ? resolveSpanInput(n.text, spec.spans) : undefined;
  else if (before !== null && before !== n.text) n.spans = remapSpans(before, n.text, n.spans);
  n.spans = n.spans ? normaliseSpans(n) : undefined;
  if (!n.spans) delete n.spans;
}

/** Downloads image links into the photo store (not the tray: the caller adds them). sources maps asset id → link. */
async function downloadPhotos(urls: string[]): Promise<{ metas: AssetMeta[]; sources: Record<string, string>; skipped: string[] }> {
  const metas: AssetMeta[] = [];
  const skipped: string[] = [];
  const sources: Record<string, string> = {};
  for (const url of urls) {
    try {
      const r = await fetchImage(url);
      const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || '').replace(/[^\w.-]+/g, '-') || 'photo';
      const ext = (r.type.split('/')[1] || 'jpeg').replace('jpeg', 'jpg').replace(/[^a-z0-9].*$/, '');
      const name = /\.(jpe?g|png|webp|gif|avif|heic)$/i.test(base) ? base : `${base}.${ext}`;
      const m = await registerImage(new Blob([r.data as BlobPart], { type: r.type }), name);
      metas.push(m);
      sources[m.id] = url;
    } catch (e) {
      skipped.push(`${url} (${(e as Error).message})`);
    }
  }
  return { metas, sources, skipped };
}

/** paths and urls of a call, as one list. */
const sourcesParam = (p: Params): string[] => [...(Array.isArray(p.paths) ? p.paths : p.path ? [p.path] : []), ...(Array.isArray(p.urls) ? p.urls : [])].map((v) => String(v).trim()).filter(Boolean);

/** Reads photos and fonts from files, folders and web links (paths, urls). They aren't in the tray yet: the caller adds them. */
async function bringIn(p: Params): Promise<{ metas: AssetMeta[]; sources: Record<string, string>; fonts: string[]; skipped: string[] }> {
  const all = sourcesParam(p);
  // Web links download; everything else is a file or folder on disk.
  const paths = all.filter((v) => !/^https?:\/\//i.test(v));
  const files = paths.length ? await listFiles(paths) : [];
  const { metas, sources, skipped } = await downloadPhotos(all.filter((v) => /^https?:\/\//i.test(v)));
  const fonts: string[] = [];
  for (const f of files) {
    const name = f.split(/[\\/]/).pop()!;
    try {
      const nf = await readFile(f);
      const blob = new Blob([nf.data as BlobPart], { type: guessMime(name) });
      // HEIC is converted to JPEG inside registerImage.
      if (isImageFile({ name }) || isHeic({ name })) metas.push(await registerImage(blob, name));
      else if (isFontFile({ name })) {
        const m = await registerFont(blob, name);
        metas.push(m);
        fonts.push(m.family!);
      } else skipped.push(name);
    } catch (e) {
      skipped.push(`${name} (${(e as Error).message})`);
    }
  }
  return { metas, sources, fonts, skipped };
}

function resolveAssetId(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null;
  const d = useStore.getState().doc;
  if (d.assets[v]) return v;
  // "#14": its number on the photo sheets (spread_view_photos).
  const num = /^#(\d+)$/.exec(v.trim());
  if (num) {
    const id = trayPhotos(d)[Number(num[1]) - 1];
    if (id) return id;
    throw new Error(`There is no photo ${v}: the tray has ${trayPhotos(d).length}. Numbers are the ones on the spread_view_photos sheets.`);
  }
  const byName = Object.values(d.assets).find((a) => a.name === v || a.name.replace(/\.[^.]+$/, '') === v);
  if (byName) return byName.id;
  throw new Error(`Unknown photo "${v}" — use an id or file name from spread_list_photos (or get_state.photos for the ones on this row)`);
}

const namesOf = (list: { name: string }[] | undefined) => list?.map((x) => x.name).join(', ') || 'none yet';

function textStyleOf(ref: string) {
  const p = useStore.getState().project;
  const s = textStyleNamed(p, ref);
  if (!s) throw new Error(`Unknown text style "${ref}". This project has: ${namesOf(p.textStyles)}. Add it with spread_save_styles.`);
  return s;
}

function spaceOf(ref: string) {
  const p = useStore.getState().project;
  const t = spaceNamed(p, ref);
  if (!t) throw new Error(`Unknown spacing token "${ref}". This project has: ${namesOf(p.spacing)}. Add it with spread_save_styles.`);
  return t;
}

const SPACE_SPEC: Record<string, SpaceSlot[]> = { gap: ['gap'], padding: ['t', 'r', 'b', 'l'], paddingX: ['l', 'r'], paddingY: ['t', 'b'] };

/** textStyle and space in a spec. They go first, so any value set beside them wins for that layer. */
function linkTokens(n: SceneNode, spec: Params) {
  if (n.type === 'text' && 'textStyle' in spec) {
    if (spec.textStyle) applyStyle(n, textStyleOf(spec.textStyle));
    else delete n.textStyle;
  }
  if (n.type === 'frame' && spec.space && typeof spec.space === 'object') {
    for (const [name, ref] of Object.entries(spec.space as Record<string, string | null>)) {
      const slots = SPACE_SPEC[name];
      if (!slots) throw new Error(`Unknown space "${name}". Use gap, padding, paddingX or paddingY.`);
      for (const slot of slots) linkSpace(n, slot, ref ? spaceOf(ref) : null);
    }
  }
}

/** What a stack's children need to know about it. */
interface StackEnv {
  /** The stack has a width (fixed or fill), so body text can wrap to it. */
  wide: boolean;
  dir: 'v' | 'h';
}

const TYPE_PROPS = ['fontFamily', 'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing', 'italic', 'uppercase'];

/** What the hierarchy rules read from a child spec. */
function itemOf(c: Params): UnitItem {
  return { type: c?.type === 'stack' ? 'frame' : String(c?.type), role: typeof c?.role === 'string' ? c.role : undefined, key: typeof c?.key === 'string' ? c.key : undefined, fontSize: typeof c?.fontSize === 'number' ? c.fontSize : undefined, group: c?.type === 'stack' || c?.type === 'frame' };
}

/** A child as the nested report names it. */
const labelOf = (c: Params) => String(c?.key ?? c?.role ?? (typeof c?.text === 'string' ? c.text.slice(0, 24) : c?.type));

/** A text child in a stack: its role's text style if the project has one, and the sizing that wraps or hugs. */
function stackChild(c: Params, env: StackEnv): Params {
  if (c?.type !== 'text') return c;
  const out = { ...c };
  if (typeof c.role === 'string' && !('textStyle' in c) && !TYPE_PROPS.some((k) => k in c)) {
    const style = textStyleNamed(useStore.getState().project, c.role);
    if (style) out.textStyle = style.id;
  }
  // Body copy wraps to a stack with a width; everything else (and all text in a hugging stack) hugs,
  // because a fill child in a hugging stack falls back to its stored 200px width.
  if (out.sizingH === undefined && out.w === undefined) out.sizingH = env.wide && BODY_ROLES.includes(c.role) ? 'fill' : 'hug';
  return out;
}

const UNIT_NAMES = { media: 'Media', copy: 'Copy', heading: 'Heading', body: 'Body', action: 'Action' } as const;

/** Child specs regrouped by a unit plan: each unit becomes a stack at its own role's gap. */
function nestSpecs(plan: UnitPlan, kids: Params[], dir: 'v' | 'h', base: string, b: Build): Params[] {
  const unit = (u: UnitPlan): Params => {
    const children = u.children.map((c) => (typeof c === 'number' ? kids[c] : unit(c)));
    const key = `${base}-${u.name ?? 'unit'}`;
    b.nested.push({ key, into: children.map(labelOf) });
    return { type: 'stack', dir, key, name: u.name ? UNIT_NAMES[u.name] : 'Stack', gap: u.role, children };
  };
  return plan.children.map((c) => (typeof c === 'number' ? kids[c] : unit(c)));
}

/**
 * A slide inset per side: a role name or a number on every side. Left out, a document board uses its
 * own page margins (what lint's margin rule checks) and anything else the page role.
 */
function insetOf(v: unknown, board: Doc): Pad {
  if (v === undefined) {
    if (board.kind === 'document' && board.page?.margins) return { ...board.page.margins };
    const n = roleValue('page', board);
    return { t: n, r: n, b: n, l: n };
  }
  const n = resolveSpace(v, board);
  if (n === null) throw new Error(`Unknown inset "${String(v)}". Use a number or a spacing role: ${rolesLine(board)}.`);
  return { t: n, r: n, b: n, l: n };
}

const PLACES: Record<string, ['top' | 'center' | 'bottom', 'left' | 'center' | 'right']> = {
  'top-left': ['top', 'left'],
  top: ['top', 'center'],
  'top-right': ['top', 'right'],
  left: ['center', 'left'],
  center: ['center', 'center'],
  right: ['center', 'right'],
  'bottom-left': ['bottom', 'left'],
  bottom: ['bottom', 'center'],
  'bottom-right': ['bottom', 'right'],
};

/**
 * Puts a top-level layer at a corner or edge of a slide, `inset` in from the slide's edges, using
 * its measured (hugged) size. Resolved once: a later change in size grows it away from the anchor.
 */
function placeNode(n: SceneNode, place: Params, board: Doc) {
  if (!place || typeof place !== 'object') throw new Error("place is { slide, at, inset? }, e.g. { slide: 0, at: 'bottom-left' }.");
  const slide = place.slide ?? 0;
  if (!Number.isInteger(slide) || slide < 0 || slide >= board.slides.length) throw new Error(`place.slide is a 0-based slide index (0–${board.slides.length - 1}), not ${JSON.stringify(place.slide)}.`);
  const at = PLACES[place.at ?? 'top-left'];
  if (!at) throw new Error(`place.at is one of ${Object.keys(PLACES).join(', ')}, not ${JSON.stringify(place.at)}.`);
  const inset = insetOf(place.inset, board);
  const box = computeLayout([n]).get(n.id)!;
  const W = board.slideWidth;
  const H = board.slideHeight;
  n.x = Math.round(slide * W + (at[1] === 'left' ? inset.l : at[1] === 'right' ? W - inset.r - box.w : (W - box.w) / 2));
  n.y = Math.round(at[0] === 'top' ? inset.t : at[0] === 'bottom' ? H - inset.b - box.h : (H - box.h) / 2);
}

/**
 * A stack spec compiled to an ordinary auto layout frame: a column ('v') or row ('h') that hugs
 * unless given a width, with no fill and no clipping. gap 'auto' reads the hierarchy of the
 * children (layout.ts planUnits) and may group them into heading/body/action stacks.
 */
function fromStack(spec: Params, b: Build, depth: number, env?: StackEnv): FrameNode {
  const dir = spec.dir ?? 'v';
  if (dir !== 'v' && dir !== 'h') throw new Error(`A stack's dir is 'v' (a column) or 'h' (a row), not ${JSON.stringify(spec.dir)}.`);
  const top = depth === 0 && b.top;
  // A column inside a column that has a width fills it, so body text in it wraps too.
  const width = spec.width ?? (spec.w === undefined && env?.wide && env.dir === 'v' && dir === 'v' ? 'fill' : undefined);
  if (width !== undefined && width !== 'fill' && !(typeof width === 'number' && width > 0)) throw new Error(`A stack's width is a number or 'fill' (omit it to hug), not ${JSON.stringify(spec.width)}.`);
  let kids: Params[] = Array.isArray(spec.children) ? spec.children : [];
  let gap: unknown = spec.gap ?? 'auto';
  if (gap === 'auto') {
    const plan = planUnits(kids.map(itemOf));
    gap = plan.role;
    if (plan.children.some((c) => typeof c !== 'number')) kids = nestSpecs(plan, kids, dir, String(spec.key ?? 'stack'), b);
  }
  const { type: _type, dir: _dir, pad, padding, align, width: _width, place, children: _children, gap: _gap, ...rest } = spec;
  const frameSpec: Params = { name: 'Stack', ...rest, type: 'frame', layout: dir === 'h' ? 'row' : 'column', gap, padding: pad ?? padding ?? 0, clip: spec.clip ?? false };
  if (align !== undefined) frameSpec.alignItems = align;
  const n = fromSpec(frameSpec, b, depth) as FrameNode;
  if (typeof width === 'number') {
    n.w = width;
    n.sizingH = 'fixed';
  } else if (width === 'fill') {
    if (top) {
      const inset = insetOf(place?.inset, b.board);
      n.w = Math.max(1, b.board.slideWidth - inset.l - inset.r);
      n.sizingH = 'fixed';
    } else n.sizingH = 'fill';
  }
  const childEnv: StackEnv = { wide: width !== undefined || spec.w !== undefined, dir };
  n.children = kids.map((c) => fromSpec(stackChild(c, childEnv), b, depth + 1, childEnv));
  if (place !== undefined) {
    if (!top) b.notes.push(`place on "${spec.key ?? spec.name ?? 'stack'}" was ignored: only a top-level stack is placed.`);
    else if (b.board.kind === 'email') b.notes.push(`place on "${spec.key ?? spec.name ?? 'stack'}" was ignored: on an email the root column positions sections.`);
    else placeNode(n, place, b.board);
  }
  return n;
}

function fromSpec(spec: Params, b: Build = looseBuild(), depth = 0, env?: StackEnv): SceneNode {
  if (spec?.type === 'stack') return fromStack(spec, b, depth, env);
  const x = spec.x ?? 0;
  const y = spec.y ?? 0;
  let n: SceneNode;
  switch (spec.type) {
    case 'text':
      // Email text starts in Arial, which inboxes have; values in the spec still win.
      n = makeText(x, y, spec.text ?? 'Text', useStore.getState().doc.kind === 'email' ? emailTextDefaults() : {});
      if (spec.w !== undefined && spec.sizingH === undefined) n.sizingH = 'fixed';
      break;
    case 'image':
      n = makeImage(x, y, spec.w ?? 540, spec.h ?? 675, null);
      spec = { ...spec, assetId: resolveAssetId(spec.assetId ?? spec.photo) };
      delete spec.photo;
      if (n.type === 'image' && spec.assetId) n.name = useStore.getState().doc.assets[spec.assetId]?.name ?? n.name;
      break;
    case 'rect':
    case 'ellipse':
      n = makeShape(spec.type, x, y, spec.w ?? 200, spec.h ?? 200);
      break;
    case 'frame':
      // The app's Frame tool gives a white card with comfortable spacing. Frames made by spec start
      // empty, so they only look the way the spec asks for.
      n = makeFrame(x, y, spec.w ?? 400, spec.h ?? 400, { fill: null, gap: 0, padding: { t: 0, r: 0, b: 0, l: 0 } });
      if (spec.layout && spec.layout !== 'none') {
        if (spec.w === undefined && spec.sizingH === undefined) n.sizingH = 'hug';
        if (spec.h === undefined && spec.sizingV === undefined) n.sizingV = 'hug';
      }
      break;
    default:
      throw new Error(`Unknown node type "${spec.type}" (use stack, text, image, rect, ellipse, frame)`);
  }
  linkTokens(n, spec);
  Object.assign(n, normalisePatch(n.type, spec, b, spec.key ? { key: spec.key } : { id: n.id }));
  tidyMarks(n);
  applySpans(n, spec, null);
  if (n.type === 'frame' && Array.isArray(spec.children)) n.children = spec.children.map((c: Params) => fromSpec(c, b, depth + 1));
  return n;
}

// ---------- stacks from loose layers ----------

/** A layer as inferStacks sees it. */
function stackBox(n: SceneNode, box: { x: number; y: number; w: number; h: number }): StackBox {
  return { id: n.id, x: box.x, y: box.y, w: box.w, h: box.h, type: n.type, role: n.role, key: n.key, fontSize: n.type === 'text' ? n.fontSize : undefined, group: n.type === 'frame' };
}

/**
 * Frames for an inferred stack plan. `take` hands over each layer (moved, or a copy); `boxOf` is its
 * box in the parent, so it keeps a sensible x/y inside the frame. Position is relative to `origin`.
 */
function framesFromPlan(plan: StackPlan, take: (id: string) => SceneNode, boxOf: (id: string) => { x: number; y: number }, origin: { x: number; y: number }, keys?: { base: string; taken: Set<string> }): FrameNode {
  const f = makeFrame(plan.box.x - origin.x, plan.box.y - origin.y, plan.box.w, plan.box.h, {
    name: plan.name ? UNIT_NAMES[plan.name] : 'Stack',
    fill: null,
    clip: false,
    layout: plan.layout,
    gap: plan.gap,
    padding: { ...NO_PAD },
    alignItems: plan.alignItems,
  });
  f.sizingH = 'hug';
  f.sizingV = 'hug';
  // Heading, body and action units are keyed after the wrapper, as the stack spec names them.
  if (plan.name && keys) f.key = freeKey(`${keys.base}-${plan.name}`, keys.taken);
  f.children = plan.children.map((c) => {
    if (typeof c !== 'string') return framesFromPlan(c, take, boxOf, plan.box, keys);
    const n = take(c);
    const bx = boxOf(c);
    n.x = bx.x - plan.box.x;
    n.y = bx.y - plan.box.y;
    return n;
  });
  return f;
}

/** A key nothing on the board has yet. */
function freeKey(base: string, taken: Set<string>) {
  let k = base;
  for (let i = 2; taken.has(k); i++) k = `${base}-${i}`;
  taken.add(k);
  return k;
}

/**
 * After grouping changes a wrapper's size, keeps it on the slide edge its layers were nearest:
 * the bottom edge if the layers sat closer to the slide bottom than to its top, else the top;
 * across, the edge (or centre) a column's layers shared, or for a row the nearer side.
 */
function anchorWrapper(f: FrameNode, plan: StackPlan, board: Doc) {
  if (board.kind !== 'carousel' && board.kind !== 'document') return;
  const size = computeLayout([f]).get(f.id)!;
  const o = plan.box;
  const W = board.slideWidth;
  const sx = Math.floor((o.x + o.w / 2) / W) * W;
  if (board.slideHeight - (o.y + o.h) < o.y) f.y = Math.round(o.y + o.h - size.h);
  const across = plan.layout === 'column' ? plan.alignItems : sx + W - (o.x + o.w) < o.x - sx ? 'end' : 'start';
  if (across === 'end') f.x = Math.round(o.x + o.w - size.w);
  else if (across === 'center') f.x = Math.round(o.x + (o.w - size.w) / 2);
}

function keysOf(nodes: SceneNode[], into = new Set<string>()) {
  walk(nodes, (n) => void (n.key && into.add(n.key)));
  return into;
}

/**
 * Loose text from one add_nodes call on a carousel or document slide goes into a stack: two or more
 * top-level text layers (or text and frames) on the same slide, not marked free, hidden or rotated, not
 * crossing a seam and not placed, are wrapped by inferStacks. Pictures, shapes and a lone text
 * layer stay where they are.
 */
function autoWrap(nodes: SceneNode[], specs: Params[], board: Doc) {
  const wrapped: { key: string; id: string; children: string[] }[] = [];
  if (board.kind !== 'carousel' && board.kind !== 'document') return { nodes, wrapped };
  const map = computeLayout(nodes);
  const W = board.slideWidth;
  const bySlide = new Map<number, SceneNode[]>();
  nodes.forEach((n, i) => {
    if ((n.type !== 'text' && n.type !== 'frame') || n.free || n.rotation || !n.visible || specs[i]?.place !== undefined) return;
    const bx = map.get(n.id)!;
    const s0 = Math.floor(bx.x / W);
    if (s0 !== Math.floor((bx.x + Math.max(1, bx.w) - 0.5) / W) || s0 < 0 || s0 >= board.slides.length) return;
    bySlide.set(s0, [...(bySlide.get(s0) ?? []), n]);
  });
  let out = nodes;
  const taken = keysOf(board.nodes, keysOf(nodes));
  for (const [slide, members] of [...bySlide].sort((a, b) => a[0] - b[0])) {
    if (members.length < 2 || !members.some((n) => n.type === 'text')) continue;
    const plan = inferStacks(members.map((n) => stackBox(n, map.get(n.id)!)), board);
    const byId = new Map(members.map((n) => [n.id, n]));
    // Named by the 0-based slide index, the same number place.slide takes.
    const key = freeKey(`slide-${slide}-stack`, taken);
    const frame = framesFromPlan(plan, (id) => byId.get(id)!, (id) => map.get(id)!, { x: 0, y: 0 }, { base: key, taken });
    frame.key = key;
    anchorWrapper(frame, plan, board);
    // The stack takes the place of its top-most layer in the stacking order.
    const last = Math.max(...members.map((n) => out.indexOf(n)));
    const at = out.slice(0, last + 1).filter((n) => !byId.has(n.id)).length;
    out = out.filter((n) => !byId.has(n.id));
    out.splice(at, 0, frame);
    wrapped.push({ key: frame.key, id: frame.id, children: members.map((n) => n.key ?? n.id) });
  }
  return { nodes: out, wrapped };
}

// ---------- the structure Claude built, echoed back ----------

const TREE_LIMIT = 80;
const short = (s: string, max = 24) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Padding in its shortest form: a number when even, {x, y} when paired, else all four sides. Undefined when 0. */
function compactPad(p: Pad) {
  if (!p.t && !p.r && !p.b && !p.l) return undefined;
  if (p.t === p.r && p.t === p.b && p.t === p.l) return p.t;
  if (p.t === p.b && p.l === p.r) return { x: p.l, y: p.t };
  return { ...p };
}

/** A compact tree of layers: auto layout, gaps with their roles, padding and boxes. No styles. */
function echoTree(ids: string[]): unknown[] {
  const d = useStore.getState().doc;
  const abs = absoluteBoxes(d.nodes, currentLayout());
  let budget = TREE_LIMIT;
  const rec = (n: SceneNode, depth: number): Params => {
    budget--;
    const base: Params = { ...(n.key ? { key: n.key } : {}), id: n.id };
    const box = roundBox(abs.get(n.id));
    const marks = { ...(n.role ? { role: n.role } : {}), ...(n.free ? { free: n.free } : {}) };
    if (n.type === 'text') return { ...base, ...marks, fontSize: n.fontSize, box, text: short(n.text) };
    if (n.type !== 'frame') return { ...base, type: n.type, ...marks, box };
    const kids = n.repeat ? n.children.slice(0, 1) : n.children;
    const children: Params[] = [];
    for (const c of kids) {
      if (budget <= 0 || depth >= 5) break;
      children.push(rec(c, depth + 1));
    }
    const pad = compactPad(n.padding);
    return {
      ...base,
      ...(n.free ? { free: n.free } : {}),
      layout: n.layout,
      ...(n.layout !== 'none' ? { gap: n.gap, role: roleOf(n.gap, d) } : {}),
      ...(pad !== undefined ? { pad } : {}),
      box,
      children,
      ...(children.length < kids.length ? { more: kids.length - children.length } : {}),
    };
  };
  return ids.map((id) => findNode(d.nodes, id)).filter((n): n is SceneNode => !!n).map((n) => rec(n, 0));
}

/** The board's spacing scale, so Claude always has it in view. */
function scaleBrief(d: Doc) {
  return { unit: spaceUnit(d), steps: scaleSteps(d), roles: Object.fromEntries(ROLE_LIST.map((r) => [r, roleValue(r, d)])) };
}

/** spacing: 'free' on a call turns off snapping and auto-wrapping, for a deliberate off-scale value. */
function spacingFree(p: Params) {
  if (p.spacing !== undefined && p.spacing !== 'free') throw new Error(`spacing is 'free' (keep raw gap and padding values and loose layers as sent) or left out, not ${JSON.stringify(p.spacing)}.`);
  return p.spacing === 'free';
}

/** Optional result fields, left out when empty. */
const some = <T,>(name: string, list: T[]) => (list.length ? { [name]: list } : {});

function findByKey(nodes: SceneNode[], key: string): SceneNode[] {
  const out: SceneNode[] = [];
  walk(nodes, (n) => {
    if (n.key === key) out.push(n);
  });
  return out;
}

function nodeBrief(n: SceneNode) {
  return { id: n.id, key: n.key ?? null, name: n.name, type: n.type, text: n.type === 'text' ? n.text : undefined };
}

function serialiseNodes(nodes: SceneNode[]): unknown[] {
  const abs = absoluteBoxes(nodes, currentLayout());
  const rec = (list: SceneNode[]): unknown[] =>
    list.map((n) => {
      const { ...rest } = n as any;
      const out: any = { ...rest, box: roundBox(abs.get(n.id)) };
      if (n.type === 'frame') out.children = rec(n.children);
      return out;
    });
  return rec(nodes);
}

/**
 * The tree with only what's needed to find a layer: ids, names and boxes, not every stored prop.
 * `depth` 1 stops at the top level: frames then say how many children they have instead of listing them.
 */
function outlineNodes(nodes: SceneNode[], depth = Infinity): unknown[] {
  const abs = absoluteBoxes(nodes, currentLayout());
  const d = useStore.getState().doc;
  const rec = (list: SceneNode[], level = 1): unknown[] =>
    list.map((n) => ({
      id: n.id,
      ...(n.key ? { key: n.key } : {}),
      name: n.name,
      type: n.type,
      ...(n.role ? { role: n.role } : {}),
      ...(n.free ? { free: n.free } : {}),
      ...(n.type === 'frame' ? { layout: n.layout, ...(n.layout !== 'none' ? { gap: n.gap, gapRole: roleOf(n.gap, d) } : {}) } : {}),
      box: roundBox(abs.get(n.id)),
      ...(n.type === 'text' ? { text: n.text.length > 60 ? `${n.text.slice(0, 60)}…` : n.text } : {}),
      ...(n.type === 'text' && n.textStyle ? styleBrief(n) : {}),
      ...(n.visible ? {} : { hidden: true }),
      ...(nodeLink(n) !== undefined ? { link: nodeLink(n) } : {}),
      // A repeat is one card and a table. The other cards are copies of it, so they'd only add noise.
      ...(n.type === 'frame' && level >= depth
        ? { ...(n.repeat ? { repeat: { fields: n.repeat.fields, columns: n.repeat.columns, cards: n.repeat.rows.length } } : {}), childCount: n.children.length }
        : n.type === 'frame' && n.repeat
          ? { repeat: { fields: n.repeat.fields, columns: n.repeat.columns, cards: n.repeat.rows.length }, children: rec(n.children.slice(0, 1).map((l) => (l.type === 'frame' ? { ...l, children: l.children.slice(0, 1) } : l)), level + 1) }
          : n.type === 'frame'
            ? { children: rec(n.children, level + 1) }
            : {}),
    }));
  return rec(nodes);
}

function styleBrief(n: TextNode) {
  const s = useStore.getState().project.textStyles?.find((x) => x.id === n.textStyle);
  if (!s) return {};
  const differs = styleDiffs(n, s);
  return { style: s.name, ...(differs.length ? { differs } : {}) };
}

function stylesReport() {
  const p = useStore.getState().project;
  const uses = styleUses(p);
  return {
    textStyles: (p.textStyles ?? []).map((s) => ({ ...s, layers: uses.get(s.id) ?? 0 })),
    spacing: (p.spacing ?? []).map((t) => ({ ...t, frames: uses.get(t.id) ?? 0 })),
    unstyled: unstyledGroups(p).slice(0, 20),
  };
}

function roundBox(b?: { x: number; y: number; w: number; h: number }) {
  return b ? { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) } : null;
}

type Detail = 'full' | 'outline' | 'summary';

/** Rows with more than this many boards are listed as a window (active row, neighbours, recent verdicts). */
const ALL_ROWS_UP_TO = 12;
/** Neighbours shown either side of the active row in a window. */
const ROW_WINDOW = 3;
/** Notes in row listings are cut to this many characters. */
const NOTE_CHARS = 140;
/** render_overview without boardIds renders at most this many rows. */
const OVERVIEW_ROWS = 8;

/** Every photo in the tray (fonts left out), in tray order. */
function trayPhotos(d: Doc = useStore.getState().doc) {
  return d.assetOrder.filter((id) => d.assets[id] && d.assets[id].kind !== 'font');
}

/** Which rows use each photo: asset id → row indices, across the whole project. */
function photoUse(): Map<string, number[]> {
  const out = new Map<string, number[]>();
  useStore.getState().project.boards.forEach((b, i) => {
    walk(b.nodes, (n) => {
      if (n.type !== 'image' || !n.assetId) return;
      const rows = out.get(n.assetId);
      if (!rows) out.set(n.assetId, [i]);
      else if (rows[rows.length - 1] !== i) rows.push(i);
    });
  });
  return out;
}

/** Photos on the active row, plus how big the tray is. The rest of the tray is paged by spread_list_photos. */
function photosBrief(d: Doc) {
  const onRow = new Map<string, number>();
  walk(d.nodes, (n) => {
    if (n.type === 'image' && n.assetId) onRow.set(n.assetId, (onRow.get(n.assetId) ?? 0) + 1);
  });
  const tray = trayPhotos(d);
  const use = photoUse();
  const unused = tray.filter((id) => !use.has(id)).length;
  return {
    photos: tray
      .filter((id) => onRow.has(id))
      .map((id) => {
        const a = d.assets[id];
        return { id, name: a.name, width: a.width, height: a.height, usedCount: onRow.get(id)! };
      }),
    photoCount: tray.length,
    unusedPhotoCount: unused,
    ...(tray.length > onRow.size ? { photosNote: `photos lists the ${onRow.size} photo${onRow.size === 1 ? '' : 's'} on this row. spread_list_photos { query, unused, boardId, offset, limit } pages the whole tray (${tray.length}).` } : {}),
  };
}

function summary(detail: Detail = 'full') {
  const s = useStore.getState();
  const d = s.doc;
  let nodeCount = 0;
  let images = 0;
  let texts = 0;
  if (detail === 'summary') {
    walk(d.nodes, (n) => {
      nodeCount++;
      if (n.type === 'image') images++;
      if (n.type === 'text') texts++;
    });
  }
  const head = {
    project: currentProjectForClaude(),
    boardId: d.id,
    kind: d.kind,
    note: d.note ?? null,
    ...(d.finished ? { finished: { at: new Date(d.finished.at).toISOString(), why: d.finished.why ?? null, note: 'This row is done, so its design is locked for you. Read it; to build on it, spread_duplicate_board and edit the copy. Links and send settings can still change: spread_update_nodes with only { id, link }, and spread_update_board caption / platform / imageUrls / phoneLayout.' } } : {}),
    ...(d.caption ? { caption: d.caption } : {}),
    ...(d.listing ? { listing: { url: d.listing.url, address: d.listing.address, unit: d.listing.unit, price: d.listing.price, neighborhood: d.listing.neighborhood, readAt: new Date(d.listing.readAt).toISOString() } } : {}),
    ...rowsField(),
    brand: brandBrief(),
    ...(s.project.textStyles?.length || s.project.spacing?.length ? { styles: { text: s.project.textStyles?.map((x) => ({ id: x.id, name: x.name })) ?? [], spacing: s.project.spacing ?? [] } } : {}),
    name: d.name,
    slideWidth: d.slideWidth,
    slideHeight: d.slideHeight,
    slideCount: d.slides.length,
  };
  if (detail === 'summary') {
    return {
      ...head,
      detail: 'summary',
      ...(d.page ? { page: d.page, units: d.page.units } : {}),
      scale: scaleBrief(d),
      selection: s.selection,
      counts: { nodes: nodeCount, topLevel: d.nodes.length, images, text: texts },
      nodes: outlineNodes(d.nodes, 1),
      ...photosBrief(d),
      hint: "Top-level layers only (frames give childCount). detail 'outline' lists every layer with ids, names and boxes; 'full' (the default) every stored prop.",
    };
  }
  return {
    ...head,
    background: d.background,
    ...(d.kind === 'email' ? { email: { subject: d.email?.subject ?? null, preheader: d.email?.preheader ?? null, platform: emailPlatform(d) } } : {}),
    ...(d.overlay ? { overlay: { name: d.overlay.name, mode: d.overlay.mode, visible: d.overlay.visible } } : {}),
    slides: d.slides.map((sl, index) => ({ index, background: sl.background ?? d.background })),
    ...(d.page ? { page: d.page, units: d.page.units } : {}),
    scale: scaleBrief(d),
    grid: d.grid,
    selection: s.selection,
    filePath: s.filePath,
    nodes: detail === 'outline' ? outlineNodes(d.nodes) : serialiseNodes(d.nodes),
    ...photosBrief(d),
  };
}

/** The project's brand in one line, so every turn knows whether to design on-brand. */
function brandBrief() {
  const b = activeBrand();
  const doc = b?.guidelines ? 'Read its guidelines (brand.guidelines in spread_get_brand) first.' : b?.designDoc ? 'Read its design doc first.' : '';
  if (b) return { id: b.id, name: b.name, ...(b.guidelines ? { guidelines: true } : b.designDoc ? { designDoc: b.designDoc } : {}), hint: `This project uses a brand: call spread_get_brand and design with only its fonts, colors, scale and rules.${doc ? ' ' + doc : ''}` };
  const n = useBrands.getState().brands.length;
  return { id: null, hint: `No brand: a personal project. Don't use any brand's fonts, colors or rules.${n ? ` (${n} brand${n > 1 ? 's' : ''} in the library; switch only if the user asks.)` : ''}` };
}

/** The verdict and dates every row listing carries. A done row is locked: read it, never edit it. */
function boardDates(b: Doc) {
  return {
    status: b.status ?? null,
    finishedAt: b.finished ? new Date(b.finished.at).toISOString() : null,
    ...(b.finished ? { finishedWhy: b.finished.why ?? null, locked: true } : {}),
    createdAt: b.createdAt ? new Date(b.createdAt).toISOString() : null,
  };
}

/** A row as get_state and the board tools describe it. */
/** A row's tags, only when it has any (they name the series it belongs to). */
const tagsOf = (b: Doc) => (b.tags?.length ? { tags: b.tags } : {});
/** Where a row came from in another format, and how it did when posted. */
const postedOf = (b: Doc) => ({ ...(b.adaptedFrom ? { adaptedFrom: b.adaptedFrom } : {}), ...(b.performance ? { performance: numbersLine(b.performance) } : {}) });

/** tags from a call: a list of strings, or one comma-separated string. Cleaned by the store. */
function tagsParam(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'string') return v.split(',');
  return undefined;
}

function boardSummary(b: Doc, index: number, activeId: string, frames: ReturnType<typeof boardFrames>) {
  const f = frames.get(b.id);
  return {
    id: b.id,
    index,
    name: b.name,
    kind: b.kind,
    note: b.note ?? null,
    ...tagsOf(b),
    ...postedOf(b),
    active: b.id === activeId,
    slideCount: b.slides.length,
    slideWidth: b.slideWidth,
    slideHeight: b.slideHeight,
    nodeCount: b.nodes.length,
    ...boardDates(b),
    canvasOrigin: f ? { x: f.x, y: f.y } : null,
  };
}

/** Every row, as get_state listed them before projects grew to hundreds of rows. */
function boardsSummary() {
  const p = useStore.getState().project;
  const frames = boardFrames(p);
  return p.boards.map((b, index) => boardSummary(b, index, p.activeBoardId, frames));
}

/**
 * The rows worth showing with a board result. Up to ALL_ROWS_UP_TO rows: all of them. Beyond that: the
 * active row, ROW_WINDOW neighbours either side, and rows whose status or finish changed since Claude's
 * last change (before Claude has changed anything this session: picked or done rows among the 10
 * newest), with boardCount and how to find the rest.
 */
function rowsField() {
  const p = useStore.getState().project;
  if (p.boards.length <= ALL_ROWS_UP_TO) return { boards: boardsSummary() };
  const frames = boardFrames(p);
  const ai = Math.max(0, p.boards.findIndex((b) => b.id === p.activeBoardId));
  const show = new Set<number>();
  for (let i = Math.max(0, ai - ROW_WINDOW); i <= Math.min(p.boards.length - 1, ai + ROW_WINDOW); i++) show.add(i);
  const changed = verdictChanges();
  const recent = changed === null ? recentVerdicts() : null;
  p.boards.forEach((b, i) => {
    if (changed ? changed.verdict.has(b.id) : recent!.has(b.id)) show.add(i);
  });
  const shown = [...show].sort((a, b) => a - b);
  return {
    boardCount: p.boards.length,
    boards: shown.map((i) => boardSummary(p.boards[i], i, p.activeBoardId, frames)),
    boardsNote: `Showing ${shown.length} of ${p.boards.length} rows: the active row (${rowLetter(ai)}), ${ROW_WINDOW} either side, and ${changed ? 'rows whose status or finish changed since your last change' : 'picked or done rows among the 10 newest'}. spread_list_boards { query, status, finished, kind, since, offset, limit } finds the rest.`,
  };
}

// ---------- what changed since Claude's last change ----------
// Each Claude call that changes something records every row's verdict (status, finish, reason) and
// its count of hand edits. Reads compare against that record, so all of Claude's reads in a turn see
// the same changes, and the record moves on once Claude acts. It lives in memory: after a restart (or
// before Claude's first change) there is no record, and callers fall back to recent picks.

interface Seen {
  verdict: string;
  edits: number;
}

const seenRows = new Map<string, Map<string, Seen>>();
const projectKey = () => useStore.getState().filePath ?? `unsaved:${useStore.getState().project.boards[0]?.id ?? ''}`;
const verdictOf = (b: Doc) => `${b.status ?? ''}|${b.finished?.at ?? ''}|${b.statusReason ?? ''}`;

/** Records the rows as they are now: called after each Claude call that changed something. */
function markSeen() {
  const s = useStore.getState();
  const m = new Map<string, Seen>();
  for (const b of s.project.boards) m.set(b.id, { verdict: verdictOf(b), edits: s.editLog[b.id]?.userEditsSinceClaude ?? 0 });
  seenRows.set(projectKey(), m);
}

/** Rows whose verdict, or whose hand edits, changed since Claude's last change. Null when there's no record yet. */
export function verdictChanges(): { verdict: Set<string>; edits: Set<string> } | null {
  const m = seenRows.get(projectKey());
  if (!m) return null;
  const s = useStore.getState();
  const verdict = new Set<string>();
  const edits = new Set<string>();
  for (const b of s.project.boards) {
    const was = m.get(b.id);
    if (was ? was.verdict !== verdictOf(b) : !!(b.status || b.finished)) verdict.add(b.id);
    if ((s.editLog[b.id]?.userEditsSinceClaude ?? 0) > (was?.edits ?? 0)) edits.add(b.id);
  }
  return { verdict, edits };
}

/** Picked or done rows among the 10 newest (by when they were made or finished). */
function recentVerdicts(): Set<string> {
  const boards = useStore.getState().project.boards;
  const when = (b: Doc, i: number) => Math.max(b.createdAt ?? 0, b.finished?.at ?? 0) || i;
  return new Set(
    boards
      .map((b, i) => ({ b, t: when(b, i) }))
      .sort((x, y) => y.t - x.t)
      .slice(0, 10)
      .filter(({ b }) => b.status === 'picked' || b.finished)
      .map(({ b }) => b.id),
  );
}

/** A row as list_boards returns it: enough to choose, nothing more. */
function boardRow(b: Doc, index: number, activeId: string) {
  const note = b.note ? (b.note.length > NOTE_CHARS ? `${b.note.slice(0, NOTE_CHARS - 1)}…` : b.note) : null;
  return {
    id: b.id,
    index,
    letter: rowLetter(index),
    name: b.name,
    kind: b.kind,
    note,
    ...tagsOf(b),
    status: b.status ?? null,
    finishedAt: b.finished ? new Date(b.finished.at).toISOString() : null,
    createdAt: b.createdAt ? new Date(b.createdAt).toISOString() : null,
    slideCount: b.slides.length,
    nodeCount: b.nodes.length,
    ...(b.id === activeId ? { active: true } : {}),
    ...(b.finished ? { locked: true } : {}),
    ...postedOf(b),
  };
}

/** list_boards: filters and a page of compact rows, top row first. */
function listBoards(p: Params) {
  const proj = useStore.getState().project;
  if (p.status !== undefined && p.status !== 'picked' && p.status !== 'rejected' && p.status !== 'none') throw new Error(`status is 'picked', 'rejected' or 'none', not ${JSON.stringify(p.status)}.`);
  if (p.kind !== undefined && p.kind !== 'carousel' && p.kind !== 'email' && p.kind !== 'document') throw new Error(`kind is 'carousel', 'email' or 'document', not ${JSON.stringify(p.kind)}.`);
  let since: number | null = null;
  if (p.since !== undefined) {
    since = Date.parse(String(p.since));
    if (!Number.isFinite(since)) throw new Error(`since is an ISO date like '2026-11-01', not ${JSON.stringify(p.since)}.`);
  }
  const q = typeof p.query === 'string' && p.query.trim() ? p.query.trim().toLowerCase() : null;
  const tag = typeof p.tag === 'string' && cleanTag(p.tag) ? cleanTag(p.tag) : null;
  const offset = Math.max(0, Math.floor(Number(p.offset ?? 0)) || 0);
  const limit = Math.max(1, Math.min(200, Math.floor(Number(p.limit ?? 30)) || 30));
  const hits: number[] = [];
  proj.boards.forEach((b, i) => {
    if (p.status === 'none' ? !!b.status : p.status && b.status !== p.status) return;
    if (p.finished === true && !b.finished) return;
    if (p.finished === false && b.finished) return;
    if (p.kind && b.kind !== p.kind) return;
    if (tag && !(b.tags ?? []).includes(tag)) return;
    if (q && !b.name.toLowerCase().includes(q) && !(b.note ?? '').toLowerCase().includes(q) && !(b.tags ?? []).some((t) => t.includes(q))) return;
    if (since !== null && !((b.createdAt ?? 0) >= since || (b.finished?.at ?? 0) >= since)) return;
    hits.push(i);
  });
  // Done rows come newest first: "the last 5 finished" is the usual question.
  if (p.finished === true) hits.sort((a, b) => (proj.boards[b].finished?.at ?? 0) - (proj.boards[a].finished?.at ?? 0));
  const page = hits.slice(offset, offset + limit);
  return {
    project: currentProjectForClaude(),
    activeBoardId: proj.activeBoardId,
    boardCount: proj.boards.length,
    total: hits.length,
    offset,
    limit,
    boards: page.map((i) => boardRow(proj.boards[i], i, proj.activeBoardId)),
    ...(offset + page.length < hits.length ? { next: { offset: offset + page.length, limit } } : {}),
  };
}

/** list_photos: a page of the tray, with which rows use each photo. */
/** The tray photos a call asks for: { query, unused, boardId, ids, offset, limit }. */
function photoHits(p: Params, limit0: number, max: number) {
  const proj = useStore.getState().project;
  const d = useStore.getState().doc;
  const use = photoUse();
  const q = typeof p.query === 'string' && p.query.trim() ? p.query.trim().toLowerCase() : null;
  const row = p.boardId ? proj.boards.findIndex((b) => b.id === requireBoard(p.boardId)) : -1;
  const offset = Math.max(0, Math.floor(Number(p.offset ?? 0)) || 0);
  const limit = Math.max(1, Math.min(max, Math.floor(Number(p.limit ?? limit0)) || limit0));
  const tray = trayPhotos(d);
  const only = Array.isArray(p.photos) && p.photos.length ? new Set((p.photos as unknown[]).map((v) => resolveAssetId(String(v)))) : null;
  const hits = tray.filter((id) => {
    const rows = use.get(id);
    if (only && !only.has(id)) return false;
    if (p.unused === true && rows) return false;
    if (p.unused === false && !rows) return false;
    if (row >= 0 && !rows?.includes(row)) return false;
    if (q && !d.assets[id].name.toLowerCase().includes(q)) return false;
    return true;
  });
  return { proj, d, use, tray, hits, offset, limit };
}

function listPhotos(p: Params) {
  const { proj, d, use, tray, hits, offset, limit } = photoHits(p, 50, 500);
  const page = hits.slice(offset, offset + limit);
  return {
    photoCount: tray.length,
    unusedPhotoCount: tray.filter((id) => !use.has(id)).length,
    total: hits.length,
    offset,
    limit,
    photos: page.map((id) => {
      const a = d.assets[id];
      const rows = use.get(id) ?? [];
      return { id, name: a.name, width: a.width, height: a.height, used: rows.length > 0, ...(rows.length ? { rows: rows.slice(0, 12).map((i) => ({ letter: rowLetter(i), boardId: proj.boards[i].id })), ...(rows.length > 12 ? { moreRows: rows.length - 12 } : {}) } : {}) };
    }),
    ...(offset + page.length < hits.length ? { next: { offset: offset + page.length, limit } } : {}),
  };
}

/**
 * The tray as pictures: numbered contact sheets, and for each photo whether it can fill a slide of
 * the active row's size and where on it there is room for type.
 */
async function viewPhotos(p: Params) {
  const { proj, d, use, tray, hits, offset, limit } = photoHits(p, SHEET_PHOTOS * 2, SHEET_PHOTOS * 4);
  const page = hits.slice(offset, offset + limit);
  const nOf = new Map(tray.map((id, i) => [id, i + 1]));
  const social = d.kind !== 'email';
  const W = social ? d.slideWidth : 1080;
  const H = social ? d.slideHeight : 1350;
  const sheets = [];
  for (let i = 0; i < page.length; i += SHEET_PHOTOS) sheets.push(await contactSheet(page.slice(i, i + SHEET_PHOTOS).map((id) => ({ id, n: nOf.get(id)! }))));
  const photos = await Promise.all(
    page.map(async (id) => {
      const a = d.assets[id];
      const rows = use.get(id) ?? [];
      const fit = fillsSlide(a, W, H);
      const read = await readPhoto(id, W / H).catch(() => null);
      return { n: nOf.get(id)!, id, name: a.name, width: a.width, height: a.height, shape: a.width > a.height * 1.1 ? 'landscape' : a.height > a.width * 1.1 ? 'portrait' : 'square', fills: { slide: fit.one, spread: fit.two }, ...(read ? { crop: read.crop, room: read.room.map((r) => `${r.band} (${r.text} text${r.shade ? ', with a soft shade' : ''})`) } : {}), ...(rows.length ? { rows: rows.slice(0, 8).map(rowLetter) } : {}) };
    }),
  );
  return { photoCount: tray.length, total: hits.length, offset, limit, slide: `${W}x${H}`, sheets, photos, rowCount: proj.boards.length, ...(offset + page.length < hits.length ? { next: { offset: offset + page.length, limit } } : {}) };
}

// ---------- covers ----------

const loadBitmap = async (b64: string) => createImageBitmap(await (await fetch(`data:image/jpeg;base64,${b64}`)).blob());

/** Pictures side by side on a neutral ground, tops aligned, with a letter over each when given. */
async function sideBySide(items: { base64: string; width?: number; label?: string }[]): Promise<{ mime: string; base64: string }> {
  const bmps = await Promise.all(items.map((i) => loadBitmap(i.base64)));
  const size = bmps.map((b, i) => ({ w: items[i].width ?? b.width, h: ((items[i].width ?? b.width) * b.height) / b.width }));
  const PAD = 20;
  const head = items.some((i) => i.label) ? 30 : 0;
  const c = document.createElement('canvas');
  c.width = Math.round(size.reduce((s, z) => s + z.w + PAD, PAD));
  c.height = Math.round(Math.max(...size.map((z) => z.h)) + PAD * 2 + head);
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#e8e8e8';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  let x = PAD;
  bmps.forEach((b, i) => {
    if (items[i].label) {
      ctx.fillStyle = '#222222';
      ctx.font = '600 18px Helvetica, Arial, sans-serif';
      ctx.fillText(items[i].label!, x, PAD + 14);
    }
    ctx.drawImage(b, x, PAD + head, size[i].w, size[i].h);
    x += size[i].w + PAD;
    b.close();
  });
  return { mime: 'image/jpeg', base64: c.toDataURL('image/jpeg', 0.88).split(',')[1] };
}

/**
 * Cover options as the user's followers meet them: each cover and closing slide at phone size with
 * the cover's profile-grid tile, all covers next to each other, and what's wrong with each.
 */
async function reviewCovers(ids: string[]) {
  const covers: { letter: string; base64: string }[] = [];
  const options = [];
  const facts: { name: string; facts: CoverFacts }[] = [];
  for (const id of ids) {
    const proj = useStore.getState().project;
    const i = proj.boards.findIndex((b) => b.id === id);
    const b = proj.boards[i];
    const letter = rowLetter(i);
    const last = b.slides.length - 1;
    const phone = await renderSlidesBase64(last > 0 ? [0, last] : [0], 0.4, id, 'phone');
    const [tile] = await renderSlidesBase64([0], 0.4, id, 'grid');
    const f = coverFacts(b, layoutOf(b));
    const checked = (await handlers.lint({ boardId: id }, null)) as { issues: LintIssue[] };
    // On a whole post, only the cover's and the closing slide's own problems.
    const issues = checked.issues.filter((x) => x.page === null || x.page === 0 || x.page === last);
    covers.push({ letter, base64: phone[0].base64 });
    facts.push({ name: b.name, facts: f });
    const { photo, ...rest } = f;
    options.push({
      boardId: id,
      letter,
      name: b.name,
      cover: { ...rest, photo: photo ? (b.assets[photo]?.name ?? photo) : null },
      problems: [...coverProblems(f, b.slideWidth), ...issues.map((x) => `${x.page === null ? '' : x.page === 0 ? 'cover, ' : 'closing slide, '}${x.rule}: ${x.message}`)],
      image: await sideBySide([...phone.map((x) => ({ base64: x.base64 })), { base64: tile.base64 }]),
    });
  }
  return {
    options,
    tooAlike: tooAlike(facts),
    ...(covers.length > 1 ? { lineup: await sideBySide(covers.map((c) => ({ base64: c.base64, width: 240, label: c.letter }))) } : {}),
  };
}

/** Every cover option still open: not rejected, not built out. */
const openCovers = () => useStore.getState().project.boards.filter((b) => isCoverOption(b) && b.status !== 'rejected').map((b) => b.id);

/** Methods that act on the project as a whole rather than one board. */
const PROJECT_METHODS = new Set(['view_photos', 'make_covers', 'review_covers', 'use_cover', 'make_formats', 'record_performance', 'performance', 'taste', 'rename_project', 'get_history', 'list_styles', 'list_projects', 'list_library', 'create_from_template', 'save_template', 'save_reference', 'batch', 'list_brands', 'get_brand', 'save_brand', 'export_brand', 'import_brand', 'use_brand', 'make_variants', 'list_email_templates', 'create_email', 'get_feedback', 'list_boards', 'list_photos', 'asset_stats', 'create_board', 'duplicate_board', 'delete_board', 'update_board', 'render_overview', 'new_project', 'open_project', 'save_project', 'undo', 'redo', 'list_fonts', 'import_photos']);

/** Methods whose purpose is to bring a board into focus. */
const ACTIVATES = new Set(['create_email', 'activate_board', 'create_board', 'duplicate_board', 'select']);

/** Methods that take their row by id and draw it where it is, so the user's row never changes. */
const BY_ID = new Set(['render_slides', 'export_slides', 'lint']);

/** Methods that only look: they leave the active board and selection exactly as the user had them. */
const READ_ONLY = new Set(['view_photos', 'review_covers', 'performance', 'taste', 'send_check', 'get_history', 'compare_overlay', 'preview_email', 'list_styles', 'list_links', 'list_projects', 'list_library', 'list_brands', 'get_brand', 'lint', 'email_html', 'list_email_templates', 'get_feedback', 'get_state', 'list_boards', 'list_photos', 'render_slides', 'render_overview', 'list_fonts', 'unused_photos', 'asset_stats']);

function requireBoard(id: unknown): string {
  const p = useStore.getState().project;
  if (typeof id !== 'string' || !p.boards.some((b) => b.id === id)) {
    throw new Error(`Unknown boardId "${String(id)}". Boards: ${p.boards.map((b) => `${b.id} (${b.name})`).join(', ')}`);
  }
  return id;
}

/** The row a call is about: params.boardId, else the active one. */
function boardFor(p: Params): Doc {
  const s = useStore.getState();
  return p?.boardId ? s.project.boards.find((b) => b.id === requireBoard(p.boardId))! : s.doc;
}

const layoutOf = (b: Doc) => getLayout(b.nodes, useStore.getState().fontsVersion);

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function defaultDir() {
  const base = picturesDir ?? homeDir ?? '.';
  return `${base}/Spread`;
}

/** Row letter by position: A, B, … Z, AA … (matches the board header chip). */
function rowLetter(i: number): string {
  return i < 26 ? String.fromCharCode(65 + i) : rowLetter(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26));
}

/** Maps every node id of `src` to the node at the same tree position in `copy` (a cloneBoard of it). */
function idMapOf(src: SceneNode[], copy: SceneNode[], m = new Map<string, string>()) {
  src.forEach((n, i) => {
    const c = copy[i];
    if (!c) return;
    m.set(n.id, c.id);
    if (n.type === 'frame' && c.type === 'frame') idMapOf(n.children, c.children, m);
  });
  return m;
}

/**
 * Re-lays out a detached board's top-level photos in place (keys, crops and type are kept). The slide count
 * becomes what the new layout needs (or `slides`), and every other top-level layer is carried along so nothing
 * is left on an empty slide:
 * - a caption on a middle slide that sits inside a photo follows that photo, at the same relative spot;
 * - anything on the last slide (price, CTA) moves to the new last slide, with that slide's background;
 * - everything else keeps its slide and its offset within it (clamped to the new last slide).
 */
function rearrangeInPlace(d: Doc, a: Params) {
  const mode = (a.mode ?? 'one-per-slide') as ArrangeMode;
  if (!ARRANGE_MODES.some((m) => m.id === mode)) throw new Error(`Unknown arrange mode "${a.mode}" (use ${ARRANGE_MODES.map((m) => m.id).join(', ')})`);
  const tray = useStore.getState().doc.assets;
  const meta = (id: string) => d.assets[id] ?? tray[id];
  const imgs = d.nodes.filter((n): n is ImageNode => n.type === 'image' && !!n.assetId && !!meta(n.assetId));
  if (!imgs.length) return;
  const aspects = imgs.map((n) => meta(n.assetId!).width / Math.max(1, meta(n.assetId!).height));
  const W = d.slideWidth;
  const oldCount = d.slides.length;
  const oldBoxes = new Map(imgs.map((n) => [n.id, { x: n.x, y: n.y, w: n.w, h: n.h }]));
  const { boxes, slides } = arrangeBoxes(mode, aspects, W, d.slideHeight, a.gap ?? 0, a.margin ?? 0, a.slides);
  imgs.forEach((n, i) => {
    const b = boxes[i];
    Object.assign(n, { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h), rotation: 0, sizingH: 'fixed', sizingV: 'fixed' });
    if (typeof a.radius === 'number') n.radius = a.radius;
  });
  const newCount = Math.max(1, slides);
  const last = oldCount - 1;
  const moved = new Set<string>(imgs.map((n) => n.id));
  for (const n of d.nodes) {
    if (moved.has(n.id)) continue;
    const w = Math.max(1, n.w);
    const h = Math.max(1, n.h);
    const s = Math.min(last, Math.max(0, Math.floor((n.x + w / 2) / W)));
    const caption = (n.type === 'text' || n.type === 'frame') && s > 0 && s < last;
    const host = caption ? imgs.find((img) => {
      const o = oldBoxes.get(img.id)!;
      return n.x >= o.x && n.y >= o.y && n.x + w <= o.x + o.w && n.y + h <= o.y + o.h;
    }) : undefined;
    if (host) {
      const o = oldBoxes.get(host.id)!;
      const fx = (n.x - o.x) / Math.max(1, o.w - w);
      const fy = (n.y - o.y) / Math.max(1, o.h - h);
      n.x = Math.round(host.x + Math.max(0, host.w - w) * Math.min(1, Math.max(0, fx)));
      n.y = Math.round(host.y + Math.max(0, host.h - h) * Math.min(1, Math.max(0, fy)));
      continue;
    }
    const to = s === last ? newCount - 1 : Math.min(s, newCount - 1);
    n.x = Math.round(n.x + (to - s) * W);
  }
  const old = d.slides;
  const next = Array.from({ length: newCount }, (_, i) => old[i] ?? { id: uid(), background: null });
  if (newCount !== oldCount && old[last]?.background) {
    next[newCount - 1] = { ...next[newCount - 1], background: old[last].background };
    if (last < newCount) next[last] = { ...next[last], background: null };
  }
  d.slides = next;
}

/** update_nodes semantics on a detached board (by key, or by source-board id via idMap). Returns refs that matched nothing. */
function applyChanges(d: Doc, changes: Params[], idMap: Map<string, string>): string[] {
  const missing: string[] = [];
  for (const u of changes) {
    const targets = u.key ? findByKey(d.nodes, u.key) : u.id ? ([findNode(d.nodes, idMap.get(u.id) ?? u.id)].filter(Boolean) as SceneNode[]) : [];
    if (!targets.length) {
      missing.push(u.key ? 'key:' + u.key : (u.id ?? '(change has no key or id)'));
      continue;
    }
    for (const n of targets) {
      const b = looseBuild(d);
      const patch = normalisePatch(n.type, u, b, {}, n.type === 'frame' ? n.padding : NO_PAD);
      delete patch.key;
      if (n.type === 'image' && ('assetId' in u || 'photo' in u)) {
        patch.assetId = resolveAssetId(u.assetId ?? u.photo);
        delete patch.photo;
      }
      if (n.type === 'text' && 'w' in u && !('sizingH' in u) && n.sizingH === 'hug') patch.sizingH = 'fixed';
      if (n.type === 'frame' && Array.isArray(u.children)) n.children = u.children.map((c: Params) => fromSpec(c, { ...b, top: false }, 1));
      linkTokens(n, u);
      const before = n.type === 'text' ? n.text : null;
      Object.assign(n, patch);
      tidyMarks(n);
      applySpans(n, u, before);
    }
  }
  return missing;
}

/**
 * What the user changed on a board by hand since Claude last touched it, in plain lines. These are
 * corrections to Claude's work (tightened a gap, swapped a weight), the raw material for design notes.
 */
function handEditsOf(b: Doc, log: BoardEditLog | undefined): string[] {
  if (!log?.userEditsSinceClaude) return [];
  if (log.claudeBoard) return describeBoardEdits(log.claudeBoard, b);
  // Reopened since Claude's edit: fall back to the saved change log.
  const s = useStore.getState();
  const mine = s.changes.filter((c) => c.boardId === b.id);
  const lastClaude = mine.map((c) => c.who).lastIndexOf('claude');
  return mine
    .slice(lastClaude + 1)
    .filter((c) => c.who === 'you' && !c.undo)
    .flatMap((c) => c.lines.map((l) => (l.layer ? `${l.layer}: ${l.what}` : l.what)))
    .slice(-60);
}

/** A board's picture web addresses with `changes` applied ('' or null clears one). Checks every id and address. */
function mergeImageUrls(b: Doc, changes: Record<string, string | null>) {
  const root = emailRootOf(b);
  const pictures = new Set(root ? collectEmailImages(root, getLayout(b.nodes, useStore.getState().fontsVersion)).map((im) => im.nodeId) : []);
  const next = { ...b.email?.imageUrls };
  for (const [nodeId, url] of Object.entries(changes)) {
    if (!pictures.has(nodeId)) throw new Error(`imageUrls: "${nodeId}" isn't a picture in this email. Picture ids: ${[...pictures].join(', ') || 'none'}.`);
    const u = url?.trim() ?? '';
    const problem = u ? imageUrlProblem(u) : null;
    if (problem) throw new Error(`imageUrls["${nodeId}"] "${u}": ${problem}`);
    if (u) next[nodeId] = u;
    else delete next[nodeId];
  }
  return Object.keys(next).length ? next : undefined;
}

/** "2026-11-30" for a timestamp, in local time. */
function dayOf(at: number | undefined) {
  if (!at) return null;
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * spread_list_library: the library as libraryForClaude gives it, newest first, narrowed by query
 * (every word in the name, description, why or note) and cut to limit per list, with each item's
 * dates and source project when its meta has them.
 */
function listLibrary(p: Params) {
  const base = libraryForClaude({ boardKind: p.boardKind });
  const lib = useLibrary.getState();
  const limit = Math.max(1, Math.min(200, Math.round(Number(p.limit) || 20)));
  const words = typeof p.query === 'string' ? p.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
  const matches = (...fields: (string | null | undefined)[]) => {
    const hay = fields.filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  };
  const templates = base.templates
    .map((t) => {
      const meta = lib.templates.find((x) => `saved:${x.id}` === t.id);
      return { ...t, createdAt: dayOf(meta?.createdAt), _at: meta?.createdAt ?? 0 };
    })
    .filter((t) => matches(t.name, t.description, t.boardKind))
    .sort((a, b) => b._at - a._at);
  const references = base.references
    .map((r) => {
      const meta = lib.references.find((x) => x.id === r.id);
      const at = meta?.createdAt ?? meta?.savedAt;
      const source = meta?.source?.projectName ?? meta?.project ?? null;
      return { ...r, createdAt: dayOf(at), ...(meta?.finishedAt ? { finishedAt: dayOf(meta.finishedAt) } : {}), ...(source ? { sourceProject: source } : {}), _at: meta?.finishedAt ?? at ?? 0 };
    })
    .filter((r) => matches(r.name, r.why, r.note, r.boardKind, r.sourceProject))
    .sort((a, b) => b._at - a._at);
  const strip = <T extends { _at: number }>({ _at: _x, ...rest }: T) => rest;
  return {
    templates: templates.slice(0, limit).map(strip),
    references: references.slice(0, limit).map(strip),
    totals: { templates: templates.length, references: references.length },
    ...(templates.length > limit || references.length > limit ? { more: `Showing the newest ${limit} of each. Pass query to narrow, or a higher limit.` } : {}),
    note: base.note,
  };
}

/** Methods that make a real row: the first one in a new project takes its blank starter row out. */
const MAKES_ROW = new Set(['make_covers', 'create_board', 'create_email', 'create_from_template']);

/** The project Claude is now in, after opening or starting one. */
function openedProject() {
  const p = useStore.getState().project;
  return { project: currentProjectForClaude(), activeBoardId: p.activeBoardId, ...rowsField(), brand: brandBrief() };
}

/** caller: the project an in-app Claude's chat belongs to (null for other clients), for project switches. */
const handlers: Record<string, (p: Params, caller?: string | null) => Promise<unknown> | unknown> = {
  get_state: (p) => {
    if (p.detail !== undefined && p.detail !== 'full' && p.detail !== 'outline' && p.detail !== 'summary') throw new Error(`detail is 'full' (the default), 'outline' or 'summary', not ${JSON.stringify(p.detail)}.`);
    return summary(p.detail ?? 'full');
  },

  async list_links() {
    const d = useStore.getState().doc;
    const links = collectLinks(d.nodes).map((l) => ({ ...l, shipsAs: withTracking(l.url, d.email?.tracking) }));
    const root = emailRootOf(d);
    // The same list the Links panel shows: each link with its picture, and where pictures are hosted.
    const hosting = boardHosting(d);
    const items = root ? linkItems(d, root, currentLayout(), hosting, await hostingStatus()) : [];
    return {
      tracking: d.email?.tracking ?? null,
      links,
      needAttention: links.filter((l) => l.issue).length,
      pictureHosting: root ? hosting : undefined,
      imageUrls: root ? d.email?.imageUrls ?? {} : undefined,
      items: items.map(({ id, section, name, link, suggested, fix, status, pictures, clash }) => ({ id, section, name, link, suggested, fix, status, pictures: pictures.map(({ assetId: _a, ...p }) => p), ...(clash ? { clash } : {}) })),
      toFix: items.filter((i) => i.fix).length,
      // Links that cross: a part of a card going somewhere other than the card, two listings going to one
      // page, or a card only partly clickable. Fix: put the link on the card frame (update_nodes { id, link })
      // and remove the parts' own links ({ id, link: null }), or give each listing its own URL.
      clashes: root ? linkClashes(root, d.email?.linkClashOk) : [],
    };
  },

  // ---------- boards (rows of variations) ----------
  list_boards: (p) => listBoards(p),

  list_photos: (p) => listPhotos(p),

  view_photos: (p) => viewPhotos(p),

  /**
   * Read-only debug: decoding state of the open project's photos (how many have a decoded preview,
   * the bytes they use against the budget, thumbnails known and read from the file, decodes queued).
   * Lets a test check that opening a file decodes only what is near the view. No MCP tool.
   */
  asset_stats: () => {
    const ids = new Set<string>();
    for (const b of useStore.getState().project.boards) for (const m of Object.values(b.assets)) if (m.kind === 'image') ids.add(m.id);
    return assetStats(ids);
  },

  activate_board(p) {
    useStore.getState().setActiveBoard(requireBoard(p.boardId));
    window.dispatchEvent(new Event('spread:fit'));
    return { activeBoardId: p.boardId };
  },

  create_board(p) {
    const s = useStore.getState();
    const kind = p.kind === 'email' || p.kind === 'document' ? p.kind : 'carousel';
    if (kind === 'document') {
      const preset = p.preset ? PAGE_PRESETS.find((x) => x.id === p.preset) : undefined;
      if (p.preset && !preset) throw new Error(`Unknown preset "${p.preset}" (use ${PAGE_PRESETS.map((x) => x.id).join(', ')}, or pass slideWidth/slideHeight)`);
      let w = p.slideWidth ?? preset?.w ?? 612;
      let h = p.slideHeight ?? preset?.h ?? 792;
      if (p.landscape && h > w) [w, h] = [h, w];
      const m = typeof p.margins === 'number' ? { t: p.margins, r: p.margins, b: p.margins, l: p.margins } : p.margins;
      const units = p.units === 'px' || p.units === 'pt' ? p.units : preset?.group === 'Screen' ? 'px' : 'pt';
      const b = makeDocumentBoard({ name: p.name, w, h, units, pages: p.pageCount ?? p.slideCount, margins: m, baseline: p.baseline });
      if (p.note) b.note = p.note;
      if (p.background) b.background = p.background;
      const docTags = cleanTags(tagsParam(p.tags));
      if (docTags.length) b.tags = docTags;
      const id = s.addBoard(b, p.afterBoardId);
      window.dispatchEvent(new CustomEvent('spread:fit', { detail: 'all' }));
      return { boardId: id, slideWidth: b.slideWidth, slideHeight: b.slideHeight, page: b.page, ...rowsField() };
    }
    const b = kind === 'email' ? makeEmailBoard(p.name ?? 'Untitled email') : makeDoc();
    if (kind === 'carousel') {
      b.name = p.name ?? 'Untitled carousel';
      if (p.slideWidth) b.slideWidth = Math.round(p.slideWidth);
      if (p.slideHeight) b.slideHeight = Math.round(p.slideHeight);
      if (p.slideCount) b.slides = Array.from({ length: Math.max(1, Math.min(40, Math.round(p.slideCount))) }, () => ({ id: uid(), background: null }));
    }
    if (p.note) b.note = p.note;
    if (p.background) b.background = p.background;
    const tags = cleanTags(tagsParam(p.tags));
    if (tags.length) b.tags = tags;
    const id = s.addBoard(b, p.afterBoardId);
    window.dispatchEvent(new CustomEvent('spread:fit', { detail: 'all' }));
    return { boardId: id, ...rowsField() };
  },

  duplicate_board(p) {
    const s = useStore.getState();
    const src = p.boardId ? requireBoard(p.boardId) : s.project.activeBoardId;
    const count = Math.max(1, Math.min(10, Math.round(p.count ?? 1)));
    const names: string[] = Array.isArray(p.names) ? p.names : [];
    const notes: string[] = Array.isArray(p.notes) ? p.notes : [];
    const ids: string[] = [];
    let after = src;
    for (let i = 0; i < count; i++) {
      const id = useStore.getState().duplicateBoard(src, names[i] ?? (count === 1 ? p.name : undefined), notes[i] ?? (count === 1 ? p.note : undefined));
      // Keep variations in order right below the source.
      if (after !== src) {
        const st = useStore.getState();
        const from = st.project.boards.findIndex((b) => b.id === id);
        const to = st.project.boards.findIndex((b) => b.id === after) + 1;
        if (from !== to) st.changeProject((pr) => {
          const [b] = pr.boards.splice(from, 1);
          pr.boards.splice(to > from ? to - 1 : to, 0, b);
        });
      }
      // A copy keeps its source's tags; tags passed here replace them.
      const tags = tagsParam(p.tags);
      if (tags) useStore.getState().updateBoard(id, { tags });
      after = id;
      ids.push(id);
    }
    fitVariations();
    return { boardIds: ids, ...rowsField() };
  },

  /**
   * The ideation batch: one copy of the source board per variant, in order right below it. Each copy
   * gets its name/note, then arrange (photos re-laid out in place), then changes by key (or by source
   * id), then added nodes, applied as ONE undo step per variant. The user's active row and selection
   * are left alone.
   */
  make_variants(p) {
    const s0 = useStore.getState();
    const srcId = p.boardId ? requireBoard(p.boardId) : s0.project.activeBoardId;
    const variants: Params[] = Array.isArray(p.variants) ? p.variants : [];
    if (!variants.length || variants.length > 10) throw new Error('Pass variants: [{ name, note, changes?, add?, arrange? }] (1–10)');
    const boardIds: string[] = [];
    const missing: { boardId: string; variant: number; refs: string[] }[] = [];
    let after = srcId;
    variants.forEach((v, vi) => {
      const src = useStore.getState().project.boards.find((b) => b.id === srcId)!;
      const copy = cloneBoard(src, typeof v.name === 'string' && v.name ? v.name : `${src.name} — v${vi + 2}`);
      const idMap = idMapOf(src.nodes, copy.nodes);
      delete copy.status;
      if (typeof v.note === 'string') copy.note = v.note;
      if (v.arrange && typeof v.arrange === 'object') rearrangeInPlace(copy, v.arrange);
      const refs = Array.isArray(v.changes) ? applyChanges(copy, v.changes, idMap) : [];
      if (Array.isArray(v.add) && v.add.length) copy.nodes.push(...v.add.map((sp: Params) => fromSpec(sp, looseBuild(copy))));
      if (refs.length) missing.push({ boardId: copy.id, variant: vi, refs });
      const anchor = after;
      useStore.getState().changeProject((pr) => {
        // Copies share the photo tray, like boards made with duplicate_board.
        const tray = pr.boards.find((b) => b.id === pr.activeBoardId) ?? pr.boards[0];
        copy.assets = { ...tray.assets, ...copy.assets };
        copy.assetOrder = [...new Set([...tray.assetOrder, ...copy.assetOrder])];
        pr.boards.splice(pr.boards.findIndex((b) => b.id === anchor) + 1, 0, copy);
      });
      after = copy.id;
      boardIds.push(copy.id);
    });
    fitVariations();
    const boards = useStore.getState().project.boards;
    return {
      boardIds,
      boards: boardIds.map((id) => {
        const i = boards.findIndex((b) => b.id === id);
        return { boardId: id, row: i + 1, letter: rowLetter(i), name: boards[i].name };
      }),
      missing,
    };
  },

  async update_board(p) {
    const id = p.boardId ? requireBoard(p.boardId) : useStore.getState().project.activeBoardId;
    if (p.finished === false) throw new Error(REOPEN_ONLY_USER);
    const patch: Params = {};
    if (typeof p.name === 'string') patch.name = p.name;
    if (typeof p.note === 'string') patch.note = p.note;
    const tags = tagsParam(p.tags);
    if (tags) patch.tags = tags;
    if (typeof p.caption === 'string' || p.caption === null) patch.caption = p.caption?.trim() || undefined;
    if (p.status === 'picked' || p.status === 'rejected' || p.status === null) {
      patch.status = p.status;
      if (p.status === null) patch.statusReason = null;
    }
    if (typeof p.statusReason === 'string' || p.statusReason === null) patch.statusReason = p.statusReason;
    if (typeof p.subject === 'string' || typeof p.preheader === 'string' || typeof p.tracking === 'string' || p.imageUrls || p.platform !== undefined || p.phoneLayout !== undefined) {
      const b = useStore.getState().project.boards.find((x) => x.id === id)!;
      if (b.kind !== 'email') throw new Error('subject, preheader, tracking, imageUrls, platform and phoneLayout are for email boards.');
      patch.email = { ...b.email, ...(typeof p.subject === 'string' ? { subject: p.subject } : {}), ...(typeof p.preheader === 'string' ? { preheader: p.preheader } : {}), ...(typeof p.tracking === 'string' ? { tracking: p.tracking } : {}) };
      if (p.platform !== undefined) patch.email.platform = p.platform === 'rentcafe' || p.platform === 'other' ? p.platform : undefined;
      if (p.imageUrls) patch.email.imageUrls = mergeImageUrls(b, p.imageUrls);
      if (p.phoneLayout !== undefined) patch.email.phoneLayout = p.phoneLayout === 'stack' ? 'stack' : undefined;
    }
    if (Object.keys(patch).length) useStore.getState().updateBoard(id, patch);
    if (p.finished === true) {
      // The user said it's done. Claude's own exports never get here.
      const r = await markDone(id, { why: typeof p.why === 'string' ? p.why : undefined });
      return { finished: true, referenceId: r.referenceId, ...(r.error ? { referenceError: r.error } : {}), ...rowsField() };
    }
    const row = useStore.getState().project.boards.find((x) => x.id === id)!;
    const warn = patch.caption ? captionProblems(patch.caption, row.listing) : [];
    return { ...(patch.caption ? { caption: { characters: patch.caption.length, showsBeforeMore: captionStart(patch.caption), ...(warn.length ? { problems: warn } : {}) } } : {}), ...rowsField() };
  },

  list_library: (p) => listLibrary(p),

  async create_from_template(p) {
    const boardId = await createFromTemplate(String(p.templateId ?? ''), { name: p.name, note: p.note, photoIds: p.photoIds });
    return { boardId, ...rowsField() };
  },

  async save_template(p) {
    const t = await saveTemplate({ boardId: p.boardId ? requireBoard(p.boardId) : undefined, sectionId: p.sectionId, name: String(p.name ?? ''), description: p.description });
    return { templateId: `saved:${t.id}`, name: t.name, scope: t.scope };
  },

  async save_reference(p) {
    if (!String(p.why ?? '').trim()) throw new Error('Say why it is good (why): that is what makes a reference useful later.');
    const r = await saveReference({ boardId: p.boardId ? requireBoard(p.boardId) : undefined, name: p.name, why: String(p.why) });
    return { referenceId: r.id, name: r.name, images: r.images.map((f) => `${r.dir}/${f}`) };
  },

  delete_board(p) {
    const s = useStore.getState();
    const id = requireBoard(p.boardId);
    if (s.project.boards.length <= 1) throw new Error("Can't delete the only board");
    s.deleteBoard(id);
    return { ...rowsField() };
  },

  /**
   * What the user has said with the mouse: selection, picks/rejects, notes and hand edits since Claude's
   * last change. Up to ALL_ROWS_UP_TO rows (or all: true) every row is listed; beyond that the active row,
   * rows whose verdict or hand edits changed since Claude's last change, and boardIds, with counts for the rest.
   */
  get_feedback(p) {
    const s = useStore.getState();
    const proj = s.project;
    const rowOf = (b: Doc, index: number) => {
      const log = s.editLog[b.id];
      return {
        id: b.id,
        row: index + 1,
        letter: rowLetter(index),
        name: b.name,
        note: b.note ?? null,
        ...tagsOf(b),
        ...boardDates(b),
        statusReason: b.statusReason ?? null,
        claudeLastEditedAt: log?.claudeAt ? new Date(log.claudeAt).toISOString() : null,
        userEditsSinceClaude: log?.userEditsSinceClaude ?? 0,
        userTouched: (log?.userTouchedIds ?? []).map((id) => findNode(b.nodes, id)).filter(Boolean).map((n) => nodeBrief(n as SceneNode)),
        handEdits: handEditsOf(b, log),
      };
    };
    const base = {
      project: currentProjectForClaude(),
      activeBoardId: proj.activeBoardId,
      brand: brandBrief(),
      selection: s.selection.map((id) => findNode(s.doc.nodes, id)).filter(Boolean).map((n) => nodeBrief(n as SceneNode)),
    };
    const wanted = Array.isArray(p.boardIds) ? new Set((p.boardIds as unknown[]).map(requireBoard)) : null;
    if (p.all === true || (proj.boards.length <= ALL_ROWS_UP_TO && !wanted)) return { ...base, boards: proj.boards.map(rowOf) };
    const changed = verdictChanges();
    const recent = changed ? null : recentVerdicts();
    const listed: number[] = [];
    const counts = { picked: 0, rejected: 0, finished: 0, withHandEdits: 0 };
    proj.boards.forEach((b, i) => {
      const edits = s.editLog[b.id]?.userEditsSinceClaude ?? 0;
      const fresh = changed ? changed.verdict.has(b.id) || changed.edits.has(b.id) : edits > 0 || recent!.has(b.id);
      if (b.id === proj.activeBoardId || wanted?.has(b.id) || (!wanted && fresh)) listed.push(i);
      else {
        if (b.status === 'picked') counts.picked++;
        if (b.status === 'rejected') counts.rejected++;
        if (b.finished) counts.finished++;
        if (edits > 0) counts.withHandEdits++;
      }
    });
    // A long session of hand edits with no Claude change in between: the newest rows matter most.
    const MAX = 40;
    const cut = !wanted && listed.length > MAX ? listed.length - MAX : 0;
    const shown = cut ? [...new Set([proj.boards.findIndex((b) => b.id === proj.activeBoardId), ...listed.slice(-MAX + 1)])].filter((i) => i >= 0).sort((a, b) => a - b) : listed;
    return {
      ...base,
      boardCount: proj.boards.length,
      boards: shown.map((i) => rowOf(proj.boards[i], i)),
      others: { rows: proj.boards.length - shown.length, ...counts, ...(cut ? { changedNotListed: cut } : {}) },
      note: wanted
        ? 'The active row and the rows you asked for. all: true lists every row.'
        : `The active row and ${changed ? 'every row whose status, finish, reason or hand edits changed since your last change' : 'rows with hand edits this session, and picked or done rows among the 10 newest (no change of yours to compare against yet)'}. others counts the rest. Pass boardIds: [...] for particular rows, or all: true for every row.`,
    };
  },

  async render_overview(p) {
    const s = useStore.getState();
    const all = s.project.boards;
    let ids: string[];
    let note: string | undefined;
    if (p.boardIds?.length) ids = p.boardIds.map(requireBoard);
    else if (all.length <= OVERVIEW_ROWS) ids = all.map((b) => b.id);
    else {
      // The active row and its neighbours, OVERVIEW_ROWS in all, kept inside the project.
      const ai = Math.max(0, all.findIndex((b) => b.id === s.project.activeBoardId));
      const from = Math.max(0, Math.min(ai - Math.floor((OVERVIEW_ROWS - 1) / 2), all.length - OVERVIEW_ROWS));
      ids = all.slice(from, from + OVERVIEW_ROWS).map((b) => b.id);
      note = `Rendered rows ${rowLetter(from)}–${rowLetter(from + OVERVIEW_ROWS - 1)} (${OVERVIEW_ROWS} of ${all.length}): the active row ${rowLetter(ai)} and its neighbours. Pass boardIds for others (spread_list_boards finds them).`;
    }
    const images = [];
    for (const id of ids) {
      const proj = useStore.getState().project;
      const index = proj.boards.findIndex((x) => x.id === id);
      const b = proj.boards[index];
      const img = await renderBoardStripBase64(id, p.maxSide ?? 2000);
      images.push({ ...img, index, letter: rowLetter(index), name: b.name, status: b.status ?? null, ...(b.finished ? { finished: true } : {}), note: b.note ?? null, slideCount: b.slides.length });
    }
    return { images, boardCount: all.length, ...(note ? { note } : {}) };
  },

  async import_photos(p) {
    if (!sourcesParam(p).length) throw new Error('Pass paths: [file or folder paths] and/or urls: [image links]');
    const { metas, sources, fonts, skipped } = await bringIn(p);
    const s = useStore.getState();
    s.addAssets(metas);
    if (fonts.length) s.bumpFonts();
    s.set({ leftTab: 'photos' });
    return { assetIds: metas.filter((m) => m.kind === 'image').map((m) => m.id), photos: metas.filter((m) => m.kind === 'image').map((m) => ({ id: m.id, name: m.name, width: m.width, height: m.height, ...(sources[m.id] ? { url: sources[m.id] } : {}) })), fonts, skipped };
  },

  /**
   * Puts a better set of the same photos on a row: each is found by what it shows and keeps its crop.
   * Sure matches go in; doubtful ones are reported for a look, and `pairs` settles them.
   */
  async swap_photos(p) {
    const boardId = useStore.getState().project.activeBoardId;
    const got = sourcesParam(p).length ? await bringIn(p) : null;
    const fresh = got ? got.metas.filter((m) => m.kind === 'image') : [];
    // In the tray first, so the doubtful ones can be looked at and named in the next call.
    if (got?.metas.length) useStore.getState().addAssets(got.metas);
    const named = (Array.isArray(p.photos) ? p.photos : []).map(resolveAssetId).filter((v: string | null): v is string => !!v);
    const forced: { from: string; to: string }[] = Object.entries((p.pairs ?? {}) as Record<string, unknown>).map(([a, b]) => ({ from: resolveAssetId(a)!, to: resolveAssetId(b)! }));
    const d = () => useStore.getState().doc;
    const set = [...fresh.map((m) => m.id), ...named];
    const everything = !set.length && !forced.length;
    const plan = set.length || everything ? await planSwap(boardId, everything ? trayPhotos(d()) : set, { sharper: everything }) : null;
    const items = (plan?.items ?? []).filter((i) => !forced.some((f) => f.from === i.from));
    const go = [...forced, ...items.filter((i) => i.match === 'same').map((i) => ({ from: i.from, to: i.to! }))];
    const tray = trayPhotos();
    const say = (id: string) => ({ n: tray.indexOf(id) + 1, name: d().assets[id]?.name ?? id, size: `${d().assets[id]?.width}x${d().assets[id]?.height}` });
    const line = (i: SwapItem) => ({ slides: i.slides.map((x) => x + 1), old: say(i.from), ...(i.to ? { new: say(i.to), alike: Math.round(i.score * 100) / 100 } : {}) });
    const maybe = items.filter((i) => i.match === 'maybe');
    const smaller = items.filter((i) => i.match === 'smaller');
    const none = items.filter((i) => i.match === 'none');
    const already = items.filter((i) => i.match === 'already');
    const swapped = go.map((g) => ({ old: say(g.from), new: say(g.to) }));
    const rows = p.allRows ? [boardId, ...rowsWith(go.map((g) => g.from), boardId)] : [boardId];
    const res = p.preview || !go.length ? null : await applySwap(rows, go);
    const others = p.allRows ? [] : rowsWith(go.map((g) => g.from), boardId);
    const letters = (ids: string[]) => ids.map((id) => rowLetter(useStore.getState().project.boards.findIndex((b) => b.id === id)));
    return {
      ...(p.preview ? { preview: true, wouldSwap: swapped } : { swapped, layers: res?.layers ?? 0 }),
      ...(res && p.allRows ? { rows: letters(res.boards) } : {}),
      ...(res?.moved.length ? { cropMoved: res.moved.map((m) => ({ row: letters([m.boardId])[0], slide: m.slide + 1 })), cropMovedNote: 'The new photo shows less at that edge than the old one, so the crop slid to stay inside it. Look at these slides.' } : {}),
      ...(maybe.length ? { lookFirst: maybe.map(line), lookFirstNote: "Alike, but not surely the same picture (another angle, a retouch, or two near twins). Look at both with spread_view_photos { photos: ['#old', '#new'] }, then settle them with pairs: { '#old': '#new' }." } : {}),
      ...(smaller.length ? { notSharper: smaller.map(line), notSharperNote: 'The new copy is smaller than the one on the row, so the old one stays.' } : {}),
      ...(none.length ? { noMatch: none.map(line), ...(everything ? { noMatchNote: 'There is no larger copy of these in the project.' } : {}) } : {}),
      ...(already.length ? { alreadyOnRow: already.map(line), alreadyOnRowNote: 'The new set holds these exact files, so there is nothing to change.' } : {}),
      ...(plan?.unused.length && !everything ? { unusedNew: plan.unused.map(say) } : {}),
      ...(plan?.linked.length ? { ownAddress: plan.linked, ownAddressNote: "These email pictures load from their own web address, so a photo swap wouldn't change what is sent. Change the address instead (spread_update_board imageUrls)." } : {}),
      ...(others.length ? { alsoOnRows: letters(others), alsoOnRowsNote: 'These rows show the same old photos. allRows: true swaps them there too.' } : {}),
      ...(got?.skipped.length ? { skipped: got.skipped } : {}),
    };
  },

  /**
   * Reads a listing page and, with fill, puts its facts on the row (or a copy). Without a url it reads
   * the row's own listing again and says what changed.
   */
  async use_listing(p) {
    const s = useStore.getState();
    const b = s.doc;
    const url = typeof p.url === 'string' && p.url.trim() ? (parseListingLinks(p.url)[0] ?? p.url.trim()) : b.listing?.url;
    if (!url) throw new Error('Pass url: the listing page. (This row has no listing saved on it to read again.)');
    if (p.fill && b.finished && !p.copy) throw new Error(`"${b.name}" is done, so its design is locked. Pass copy: true to start the new post from it.`);
    const f = await readListingPage(url);
    const plan = planListing(b, f);
    const wantPhotos = p.photos ?? !(plan.same && b.listing);
    const photos = wantPhotos ? await listingPhotos(f) : null;
    const facts = { address: f.address, unit: f.unit, price: f.price, beds: f.beds, baths: f.baths, sqft: f.sqft, neighborhood: f.neighborhood, city: f.city, available: f.available, unitFeatures: f.unitFeatures, buildingFeatures: f.buildingFeatures, about: f.about };
    const changes = b.listing && plan.same ? listingChanges(b.listing, f) : null;
    let filled: Params = {};
    if (p.fill) {
      if (plan.several.length) throw new Error(`This row names several listings (${plan.several.join(', ')}), so one page can't fill it. For a roundup use spread_fill_slides; for email cards spread_fill_listing_cards.`);
      const r = await fillFromListing(b.id, f, { copy: !!p.copy, photos, place: !!p.placePhotos });
      const tray = trayPhotos();
      filled = {
        boardId: r.boardId,
        changed: r.plan.edits.map(({ id, what, from, to }) => ({ id, what, from, to })),
        ...(r.plan.check.length ? { stillToWrite: r.plan.check, stillToWriteNote: 'Words that may still be about the other apartment. Rewrite each one that is, from the facts.' } : {}),
        ...(r.plan.missing.length ? { notOnThePage: r.plan.missing } : {}),
        ...(r.placed ? { photosPlaced: r.placed } : {}),
        ...(r.oldPhotos.length ? { oldPhotosStillOn: r.oldPhotos.map((id) => ({ n: tray.indexOf(id) + 1, name: useStore.getState().doc.assets[id]?.name })) } : {}),
        ...(r.links ? { linksChanged: r.links } : {}),
        ...(r.captionProblems.length ? { captionProblems: r.captionProblems } : {}),
        ...rowsField(),
      };
      if (p.copy) window.dispatchEvent(new CustomEvent('spread:fit', { detail: 'all' }));
    } else if (photos?.metas.length) s.addAssets(photos.metas);
    const tray = trayPhotos();
    return {
      url: f.url,
      facts,
      inWords: factsTable(f),
      ...(f.available === false ? { warning: 'The page says this apartment is off the market.' } : {}),
      ...(changes ? { sinceLastRead: changes.length ? changes : 'Nothing changed.' } : {}),
      ...(photos ? { photos: photos.metas.map((m) => ({ n: tray.indexOf(m.id) + 1, name: m.name, size: `${m.width}x${m.height}`, ...(photos.floorPlans.includes(m.id) ? { floorPlan: true } : {}) })), ...(photos.skipped.length ? { skipped: photos.skipped } : {}) } : {}),
      ...filled,
      ...(!p.fill && plan.same && plan.edits.length ? { rowIsBehind: plan.edits.map(({ what, from, to }) => ({ what, from, to })), rowIsBehindNote: 'fill: true changes these on the row.' } : {}),
    };
  },

  /**
   * Lays a carousel out from a slide list: each slide copies the template slide for its role
   * (cover / item / cta, taken from this board's own slides) and gets its words and photo. One undo step.
   */
  async fill_slides(p) {
    const list: Params[] = Array.isArray(p.slides) ? p.slides : [];
    if (!list.length) throw new Error('Pass slides: [{ role: "cover" | "item" | "cta", headline, body, photo }, …] in order.');
    if (list.length > 40) throw new Error('At most 40 slides.');
    const s = useStore.getState();
    const d0 = s.doc;
    if (d0.kind && d0.kind !== 'carousel') throw new Error('spread_fill_slides fills carousel boards. This board is a ' + d0.kind + '.');
    const n0 = d0.slides.length;
    // Which slide is the template for each role: given, else first = cover, last = cta, second = item.
    const given: Params = p.template && typeof p.template === 'object' ? p.template : {};
    const tpl: Record<string, number> = {
      cover: given.cover ?? 0,
      item: given.item ?? (n0 >= 3 ? 1 : n0 - 1),
      cta: given.cta ?? n0 - 1,
    };
    for (const [role, i] of Object.entries(tpl)) if (!Number.isInteger(i) || i < 0 || i >= n0) throw new Error(`template.${role} = ${i} isn't a slide on this board (0–${n0 - 1}).`);
    const roleOf = (sl: Params, i: number) => {
      const r = String(sl.role ?? (i === 0 ? 'cover' : i === list.length - 1 && list.length > 2 ? 'cta' : 'item')).toLowerCase();
      if (!(r in tpl)) throw new Error(`Slide ${i + 1}: role "${sl.role}" — use cover, item or cta.`);
      return r;
    };
    const roles = list.map(roleOf);

    // Photos given as web links download first, so the board changes in one step.
    const urls = [...new Set(list.map((sl) => sl.photo).filter((v): v is string => typeof v === 'string' && /^https?:\/\//i.test(v)))];
    const got = await downloadPhotos(urls);
    if (got.metas.length) s.addAssets(got.metas);
    const byUrl = new Map(Object.entries(got.sources).map(([id, url]) => [url, id]));
    const photoFor = (sl: Params, i: number): string | null | undefined => {
      if (!('photo' in sl)) return undefined;
      if (sl.photo === null || sl.photo === '') return null;
      if (typeof sl.photo === 'string' && /^https?:\/\//i.test(sl.photo)) {
        const id = byUrl.get(sl.photo);
        if (!id) throw new Error(`Slide ${i + 1}: couldn't download its photo — ${got.skipped.find((x) => x.startsWith(sl.photo)) ?? sl.photo}. Nothing was changed.`);
        return id;
      }
      return resolveAssetId(sl.photo);
    };
    const photos = list.map(photoFor);

    // The template's layers, per slide: top-level layers that sit inside one slide. Layers that cross a seam stay put.
    const layout = currentLayout();
    const W = d0.slideWidth;
    const slideOf = (n: SceneNode) => {
      const b = layout.get(n.id) ?? { x: n.x, w: n.w };
      const i = Math.floor((b.x + 0.5) / W);
      return b.x >= i * W - 0.5 && b.x + b.w <= (i + 1) * W + 0.5 ? i : -1;
    };
    const crossing = d0.nodes.filter((n) => slideOf(n) < 0).map((n) => n.name);
    const report: Params[] = [];

    s.change((d) => {
      const bySlide = new Map<number, SceneNode[]>();
      const keep: SceneNode[] = [];
      for (const n of d.nodes) {
        const i = slideOf(n);
        if (i < 0) keep.push(n);
        else bySlide.set(i, [...(bySlide.get(i) ?? []), n]);
      }
      const slides = list.map((_, i) => ({ id: d.slides[i]?.id ?? uid(), background: d.slides[tpl[roles[i]]]?.background ?? null }));
      const out: SceneNode[] = [...keep];
      list.forEach((sl, i) => {
        const src = tpl[roles[i]];
        const layers = (bySlide.get(src) ?? []).map((n) => {
          const c = cloneWithNewIds(n);
          c.x += (i - src) * W;
          return c;
        });
        const texts: Record<string, string> = { ...(sl.text && typeof sl.text === 'object' ? sl.text : {}) };
        for (const k of ['eyebrow', 'headline', 'subhead', 'body', 'cta', 'caption', 'meta']) if (typeof sl[k] === 'string') texts[k] = sl[k];
        const filled = new Set<string>();
        const textKeys = new Set<string>();
        let photoSet: string | null = null;
        let firstImage: ImageNode | null = null;
        let keyedImage = false;
        walk(layers, (n) => {
          if (n.type === 'text') {
            const k = n.key ?? n.role;
            if (!k) return;
            textKeys.add(k);
            if (k in texts) {
              n.text = texts[k];
              n.spans = undefined;
              filled.add(k);
            }
          } else if (n.type === 'image') {
            if (!firstImage) firstImage = n;
            if (photos[i] !== undefined && (n.key === 'photo' || n.key === 'photo-1' || n.name.toLowerCase() === 'photo')) {
              n.assetId = photos[i]!;
              n.crop = { zoom: 1, cx: 0.5, cy: 0.5 };
              keyedImage = true;
              photoSet = photos[i]!;
            }
          }
        });
        if (photos[i] !== undefined && !keyedImage && firstImage) {
          const img = firstImage as ImageNode;
          img.assetId = photos[i]!;
          img.crop = { zoom: 1, cx: 0.5, cy: 0.5 };
          photoSet = photos[i]!;
        }
        out.push(...layers);
        report.push({
          n: i + 1,
          role: roles[i],
          from: src,
          filled: [...filled],
          ...([...textKeys].some((k) => !filled.has(k)) ? { unfilled: [...textKeys].filter((k) => !filled.has(k)) } : {}),
          ...(Object.keys(texts).some((k) => !filled.has(k)) ? { noLayer: Object.keys(texts).filter((k) => !filled.has(k)) } : {}),
          ...(photos[i] !== undefined ? { photo: photoSet ?? 'no image layer on this slide' } : {}),
        });
      });
      d.nodes = out;
      d.slides = slides;
    });
    return {
      boardId: useStore.getState().doc.id,
      slideCount: list.length,
      slides: report,
      ...(got.metas.length ? { downloaded: got.metas.map((m) => ({ id: m.id, url: got.sources[m.id] })) } : {}),
      ...(crossing.length ? { note: `Layers that cross a slide seam were left where they were: ${crossing.join(', ')}.` } : {}),
    };
  },

  arrange(p) {
    const s = useStore.getState();
    const ids: string[] = (p.assetIds?.length ? p.assetIds : s.doc.assetOrder).map((v: string) => resolveAssetId(v)!);
    if (!ids.length) throw new Error('No photos — import_photos first');
    const before = s.doc.nodes.length;
    applyArrange(ids, {
      mode: (p.mode ?? 'one-per-slide') as ArrangeMode,
      gap: p.gap ?? 0,
      margin: p.margin ?? 0,
      radius: p.radius ?? 0,
      addText: !!p.addText,
      slides: typeof p.slides === 'number' ? p.slides : undefined,
      where: p.replace === false ? 'append' : p.replace === true || before === 0 ? 'replace' : 'append',
    });
    const d = useStore.getState().doc;
    return { slideCount: d.slides.length, nodeIds: d.nodes.map((n) => n.id) };
  },

  /**
   * Builds every spec (stacks compile to auto layout frames), snaps Claude's raw spacing to the
   * board's scale, wraps loose text on a slide into stacks, then adds it all in ONE change (one undo step).
   */
  add_nodes(p) {
    const specs: Params[] = Array.isArray(p.nodes) ? p.nodes : [];
    if (!specs.length) throw new Error('Pass nodes: [...]');
    const free = spacingFree(p);
    const s = useStore.getState();
    if (p.parentId && findNode(s.doc.nodes, p.parentId)?.type !== 'frame') throw new Error('parentId must be a frame');
    const b: Build = { board: s.doc, snap: !free, protect: new Set(), snapped: [], nested: [], notes: [], top: !p.parentId };
    const nodes = specs.map((sp) => fromSpec(sp, b));
    const { nodes: placed, wrapped } = free || p.parentId ? { nodes, wrapped: [] } : autoWrap(nodes, specs, s.doc);
    s.addNodes(placed, p.parentId ?? null);
    const ids: string[] = [];
    walk(placed, (n) => void ids.push(n.id));
    return {
      ids: nodes.map((n) => n.id),
      allIds: ids,
      tree: echoTree(placed.map((n) => n.id)),
      ...some('snapped', b.snapped),
      ...some('nested', b.nested),
      ...some('wrapped', wrapped),
      ...some('notes', b.notes),
    };
  },

  update_nodes(p) {
    const ups: Params[] = Array.isArray(p.updates) ? p.updates : [];
    const s = useStore.getState();
    let updated = 0;
    const missing: string[] = [];
    const b: Build = { board: s.doc, snap: !spacingFree(p), protect: handEditedIds(s.doc.id), snapped: [], nested: [], notes: [], top: false };
    const touched: string[] = [];
    s.change((d) => {
      const places: { n: SceneNode; place: Params; ref: string }[] = [];
      for (const u of ups) {
        // Address a layer by id, or by its stable key (same key in every variation row).
        const targets = u.id ? [findNode(d.nodes, u.id)].filter(Boolean) as SceneNode[] : u.key ? findByKey(d.nodes, u.key) : [];
        if (!targets.length) {
          missing.push(u.id ?? 'key:' + u.key);
          continue;
        }
        for (const n of targets) {
        const patch = normalisePatch(n.type, u, b, u.key ? { key: u.key, id: n.id } : { id: n.id }, n.type === 'frame' ? n.padding : NO_PAD);
        delete patch.key;
        if (n.type === 'image' && ('assetId' in u || 'photo' in u)) {
          patch.assetId = resolveAssetId(u.assetId ?? u.photo);
          delete patch.photo;
        }
        if (n.type === 'text' && 'w' in u && !('sizingH' in u) && n.sizingH === 'hug') patch.sizingH = 'fixed';
        if (n.type === 'frame' && Array.isArray(u.children)) n.children = u.children.map((c: Params) => fromSpec(c, b, 1));
        linkTokens(n, u);
        const before = n.type === 'text' ? n.text : null;
        Object.assign(n, patch);
        tidyMarks(n);
        applySpans(n, u, before);
        if ('link' in u) setNodeLink(n, u.link ?? null);
        if (u.place !== undefined) places.push({ n, place: u.place, ref: u.key ?? u.id });
        touched.push(n.id);
        updated++;
        }
      }
      // Re-anchoring waits for every change in the call, so it measures the final size.
      for (const { n, place, ref } of places) {
        if (d.kind === 'email') b.notes.push(`place on "${ref}" was ignored: on an email the root column positions sections.`);
        else if (n.type !== 'frame' || !d.nodes.some((x) => x.id === n.id)) b.notes.push(`place on "${ref}" was ignored: only a top-level frame or stack is placed.`);
        else placeNode(n, place, d);
      }
    });
    // Echo each changed layer once, leaving out layers inside another one that changed.
    const set = new Set(touched);
    const d = useStore.getState().doc;
    const roots = [...set].filter((id) => !pathTo(d.nodes, id).slice(0, -1).some((a) => set.has(a)));
    return { updated, missing, tree: echoTree(roots), ...some('snapped', b.snapped), ...some('notes', b.notes) };
  },

  /**
   * Claude's wrap keeps the hierarchy: inferStacks splits the layers at their biggest gaps into
   * nested stacks, gaps on the scale. flat: true (or layout 'none') is the old single frame, which
   * is also exactly what the user's Shift+A does.
   */
  wrap_nodes(p) {
    const s = useStore.getState();
    const { ids: wanted = [], keys = [], flat, ...spec } = p as Params;
    const nodes: SceneNode[] = [...(wanted as string[]).map((id) => findNode(s.doc.nodes, id)).filter((n): n is SceneNode => !!n), ...(keys as string[]).flatMap((k) => findByKey(s.doc.nodes, k))];
    if (!nodes.length) throw new Error('Pass ids or keys of the layers to wrap.');
    const ids = [...new Set(nodes.map((n) => n.id))];
    const parents = new Set(ids.map((id) => findParent(s.doc.nodes, id)?.id ?? null));
    if (parents.size > 1) throw new Error('These layers have different parents. Wrap layers that sit side by side in the same frame.');
    const auto = spec.layout !== 'none';
    delete spec.boardId;
    delete spec.spacing;
    const patch = normalisePatch('frame', { padding: 0, ...spec }, looseBuild(s.doc)) as Partial<FrameNode>;
    if (flat || !auto || ids.length < 2) {
      const id = s.wrapNodes(ids, auto, patch);
      return { id, wrapped: ids.length, tree: id ? echoTree([id]) : [] };
    }
    const layout = currentLayout();
    const force = spec.layout === 'row' || spec.layout === 'column' ? spec.layout : undefined;
    const plan = inferStacks(nodes.filter((n, i) => nodes.findIndex((m) => m.id === n.id) === i).map((n) => stackBox(n, layout.get(n.id)!)), s.doc, force);
    let id = '';
    s.change((d) => {
      const loc = locate(d.nodes, ids[0])!;
      const picked = new Map(loc.list.filter((n) => ids.includes(n.id)).map((n) => [n.id, n]));
      const base = typeof patch.key === 'string' ? patch.key : 'stack';
      const frame = framesFromPlan(plan, (nid) => deepClone(picked.get(nid)!) as SceneNode, (nid) => layout.get(nid)!, { x: 0, y: 0 }, { base, taken: keysOf(d.nodes) });
      frame.name = 'Auto layout';
      Object.assign(frame, patch);
      // Only layers at the top of the board sit on a slide; inside a frame the stack keeps its top-left.
      if (!loc.parent) anchorWrapper(frame, plan, d);
      id = frame.id;
      // The frame takes the place of the top-most wrapped layer; the layers themselves move into it.
      const last = Math.max(...ids.map((nid) => loc.list.findIndex((n) => n.id === nid)));
      const at = loc.list.slice(0, last + 1).filter((n) => !picked.has(n.id)).length;
      for (let i = loc.list.length - 1; i >= 0; i--) if (picked.has(loc.list[i].id)) loc.list.splice(i, 1);
      loc.list.splice(at, 0, frame);
    });
    return { id, wrapped: ids.length, tree: echoTree([id]) };
  },

  async repeat(p) {
    const s = useStore.getState();
    const target = p.key ? findByKey(s.doc.nodes, p.key)[0] : findNode(s.doc.nodes, p.id ?? '');
    if (!target) throw new Error('Pass the id or key of the card, or of a repeat frame.');
    const host = target.type === 'frame' && target.repeat ? target : repeatHost(s.doc.nodes, target.id);
    if (p.stop) {
      if (!host) throw new Error("That layer isn't in a repeat.");
      s.change((d) => stopRepeat(findNode(d.nodes, host.id) as FrameNode));
      return { id: host.id, stopped: true };
    }
    let id = host?.id ?? '';
    if (!host) {
      const layers = (m?: Record<string, string>) => {
        if (!m) return undefined;
        return (d: Doc) =>
          Object.fromEntries(
            Object.entries(m).map(([field, ref]) => {
              const n = findByKey(d.nodes, ref)[0] ?? findNode(d.nodes, ref);
              if (!n) throw new Error(`No layer "${ref}" for the field "${field}".`);
              return [field, n];
            }),
          );
      };
      s.change((d) => {
        id = startRepeat(d, target.id, { columns: p.columns, gap: p.gap, fields: layers(p.fields)?.(d), links: layers(p.links)?.(d) });
      });
    }
    const frame = () => findNode(useStore.getState().doc.nodes, id) as FrameNode;
    const failed: { card: number; field: string; value: string; why: string }[] = [];
    let rows: Record<string, string>[] | undefined;
    if (Array.isArray(p.rows)) {
      if (!p.rows.length) throw new Error('A repeat needs at least one row. Pass stop: true to end it.');
      const spec = frame().repeat!;
      const unknown = [...new Set((p.rows as Params[]).flatMap((r) => Object.keys(r)))].filter((k) => !fieldNamed(spec, k));
      if (unknown.length) throw new Error(`No field called ${unknown.join(', ')}. This repeat has: ${spec.fields.join(', ')}.`);
      const photos = photoFields(frame());
      const seen = new Map<string, string>();
      rows = [];
      for (const [i, row] of (p.rows as Params[]).entries()) {
        const out: Record<string, string> = {};
        for (const [k, raw] of Object.entries(row)) {
          const field = fieldNamed(spec, k)!;
          const value = String(raw ?? '');
          out[field] = value;
          if (!photos.includes(field)) continue;
          try {
            if (!seen.has(value)) seen.set(value, await photoCell(value));
            out[field] = seen.get(value)!;
          } catch (e) {
            out[field] = '';
            failed.push({ card: i + 1, field, value, why: (e as Error).message });
          }
        }
        rows.push(out);
      }
    }
    useStore.getState().change((d) => {
      const f = findNode(d.nodes, id) as FrameNode;
      if (p.columns !== undefined) f.repeat!.columns = p.columns;
      if (p.gap !== undefined) f.gap = p.gap;
      if (rows) setRows(f.repeat!, rows);
    });
    const done = frame();
    return { id, cardId: done.children[0]?.type === 'frame' ? done.children[0].children[0]?.id : null, fields: done.repeat?.fields, columns: done.repeat?.columns, cards: done.repeat?.rows.length, failed };
  },

  delete_nodes(p) {
    const s = useStore.getState();
    const ids: string[] = [...(p.ids ?? [])];
    for (const k of (p.keys ?? []) as string[]) ids.push(...findByKey(s.doc.nodes, k).map((n) => n.id));
    s.select(ids.filter((id) => findNode(s.doc.nodes, id)));
    const n = useStore.getState().selection.length;
    s.deleteSelection();
    return { deleted: n };
  },

  duplicate_nodes(p) {
    const s = useStore.getState();
    const ids: string[] = [];
    const nodes = (p.ids as string[]).map((id) => findNode(s.doc.nodes, id)).filter(Boolean) as SceneNode[];
    const copies = nodes.map((n) => {
      const c = cloneWithNewIds(n);
      c.x += p.dx ?? 0;
      c.y += p.dy ?? 0;
      ids.push(c.id);
      return c;
    });
    s.addNodes(copies, null);
    return { ids };
  },

  set_document(p) {
    const s = useStore.getState();
    s.change((d) => {
      if (typeof p.name === 'string') d.name = p.name;
      if (p.slideWidth) d.slideWidth = Math.round(p.slideWidth);
      if (p.slideHeight) d.slideHeight = Math.round(p.slideHeight);
      if (p.background) d.background = p.background;
      if (p.spaceUnit === null || p.spaceUnit === 0) delete d.spaceUnit;
      else if (p.spaceUnit !== undefined) {
        if (typeof p.spaceUnit !== 'number' || !(p.spaceUnit > 0) || p.spaceUnit > 16) throw new Error('spaceUnit is the base of the spacing scale, a number above 0 up to 16 (e.g. 2 for a dense resume), or null for the size-based default.');
        d.spaceUnit = p.spaceUnit;
      }
      if (p.grid) d.grid = { ...d.grid, ...p.grid, columns: { ...d.grid.columns, ...p.grid.columns }, rows: { ...d.grid.rows, ...p.grid.rows } };
      if (p.slideCount) {
        const n = Math.max(1, Math.min(40, Math.round(p.slideCount)));
        while (d.slides.length < n) d.slides.push({ id: uid(), background: null });
        d.slides.length = n;
      }
      if (Array.isArray(p.slideBackgrounds)) p.slideBackgrounds.forEach((c: string | null, i: number) => d.slides[i] && (d.slides[i].background = c));
      if (d.kind === 'document' && (p.margins !== undefined || p.baseline !== undefined)) {
        const page = d.page ?? { units: 'pt' as const, margins: { t: 54, r: 54, b: 54, l: 54 }, baseline: 0 };
        if (typeof p.margins === 'number') page.margins = { t: p.margins, r: p.margins, b: p.margins, l: p.margins };
        else if (p.margins) page.margins = { ...page.margins, ...p.margins };
        if (typeof p.baseline === 'number') page.baseline = Math.max(0, p.baseline);
        d.page = page;
        d.grid.columns.margin = page.margins.l;
        d.grid.rows.margin = page.margins.t;
      }
    });
    window.dispatchEvent(new Event('spread:fit'));
    const { nodes, ...rest } = summary();
    return rest;
  },

  select(p) {
    useStore.getState().select(p.ids ?? []);
    if (p.ids?.length) window.dispatchEvent(new Event('spread:zoom-selection'));
    return {};
  },

  /** Who changed what, newest first. */
  get_history(p) {
    const s = useStore.getState();
    const ids: string[] = p.layerId ? [p.layerId] : [];
    if (p.key) {
      for (const b of s.project.boards) {
        walk(b.nodes, (n) => {
          if (n.key === p.key) ids.push(n.id);
        });
      }
      if (!ids.length) throw new Error(`No layer has the key "${p.key}".`);
    }
    const all = filterChanges(s.changes, { who: p.who, boardId: p.boardId, layerIds: ids.length ? ids : undefined, query: p.query });
    return {
      total: all.length,
      entries: all.slice(0, p.limit ?? 30).map(({ id: _id, at, lines, ...e }) => ({ at: new Date(at).toISOString(), ago: timeAgo(at), ...e, lines: lines.map(({ ids: layerIds, ...l }) => ({ ...l, ...(layerIds?.length === 1 ? { layerId: layerIds[0] } : {}) })) })),
    };
  },

  async set_overlay(p) {
    const id = useStore.getState().doc.id;
    if (p.remove) {
      removeOverlay(id);
      return { overlay: null };
    }
    if (p.path) await overlayFromPath(id, p.path);
    else if (p.fromBoardId) await overlayFromBoard(id, p.fromBoardId);
    else if (p.referenceId) await overlayFromLibrary(id, p.referenceId);
    if (!useStore.getState().doc.overlay) throw new Error('This board has no reference yet. Pass path, fromBoardId or referenceId.');
    const patch = Object.fromEntries((['x', 'y', 'scale', 'opacity', 'mode', 'visible'] as const).filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
    if (Object.keys(patch).length) patchOverlay(id, patch);
    return { overlay: useStore.getState().doc.overlay };
  },

  async compare_overlay() {
    const { url: _url, ratio: _ratio, key: _key, base64, ...report } = await compareOverlay(useStore.getState().doc.id, { picture: true });
    return { ...report, summary: overlaySummary({ ...report, url: '', ratio: 1, key: '' }), images: base64 ? [{ base64, mime: 'image/jpeg' }] : [] };
  },

  async render_slides(p) {
    const board = boardFor(p);
    const n = board.slides.length;
    const idx: number[] = (p.slides?.length ? p.slides : [...Array(n).keys()]).filter((i: number) => i >= 0 && i < n);
    const view: RenderView = ['squint', 'grayscale', 'phone', 'grid'].includes(p.view) ? p.view : 'normal';
    // The grid tile is the cover's job: slide 1 unless slides were named.
    const which = view === 'grid' && !p.slides?.length ? [0] : idx;
    return { view, images: await renderSlidesBase64(which, p.scale ?? 0.4, board.id, view), ...(view !== 'normal' ? { look: VIEW_LOOK[view] } : {}) };
  },

  async export_slides(p) {
    const board = boardFor(p);
    const folder: string = p.folder ?? `${defaultDir()}/${safeFileName(board.name)}-${today()}`;
    // 1× when the slide is already full social size (1080 wide: Instagram shows exactly that, so a bigger
    // file only gets resized by Instagram and comes out softer), 2× for anything smaller.
    const files = await exportSlides({
      boardId: board.id,
      scale: p.scale ?? (board.slideWidth >= 1080 ? 1 : 2),
      format: p.format === 'jpeg' || p.format === 'jpg' ? 'jpeg' : 'png',
      quality: p.quality,
      slides: p.slides,
      prefix: p.prefix ?? safeFileName(board.name),
      includeStrip: !!p.includeStrip,
    });
    // The caption goes up with the post, so it is saved beside the whole set.
    if (board.caption && !p.slides) files.push(captionFile(board.caption, p.prefix ?? safeFileName(board.name)));
    await writeFiles(folder, files.map((f) => ({ name: f.name, data: f.blob })));
    useStore.getState().toast(`Exported ${files.length} files`, 'success');
    return { folder, files: files.map((f) => f.name) };
  },

  async lint(p) {
    const s = useStore.getState();
    const d = boardFor(p);
    const layout = layoutOf(d);
    const base = lintBoard(d, layout, activeBrand(), s.project);
    // Text over photos and gradients needs the pixels: draw the slides without text and measure.
    let photo: LintIssue[] = [];
    try {
      photo = await lintPhotoContrast(d, layout);
    } catch {
      // The canvas isn't ready (or the render failed): the rest of the check still stands.
    }
    // Against what this user liked before (picked and done rows of the same kind, any project).
    let taste: LintIssue[] = [];
    try {
      await loadTaste();
      taste = lintTaste(d, layout, tasteProject());
    } catch {
      // No taste log on this computer: nothing to compare with.
    }
    const extra = [...photo, ...taste];
    const out = extra.length ? summarize([...base.issues, ...extra]) : base;
    return { boardId: d.id, brand: activeBrand()?.name ?? null, ...out };
  },

  /**
   * The user's measured taste for a kind of work, from every row they picked, rejected or finished
   * in any project, and (for a board) where that board falls outside it.
   */
  async taste(p) {
    await loadTaste();
    const s = useStore.getState();
    const board = p.boardId ? s.project.boards.find((b) => b.id === requireBoard(p.boardId)) : p.kind ? null : s.doc;
    const kind = (board?.kind ?? p.kind ?? 'carousel') as Doc['kind'];
    if (board) {
      const { profile, metrics, gaps } = compareToTaste(board, board.id === s.doc.id ? currentLayout() : undefined, tasteProject(), 6);
      return { kind, boardId: board.id, profile, draft: metrics, gaps: gaps.map((g) => g.message), rows: tasteEntries().length };
    }
    // Covers the user picked or rejected in a cover round are their own profile.
    const covers = kind === 'carousel' ? tasteProfile(kind, p.size, undefined, true) : null;
    return { kind, profile: tasteProfile(kind, p.size), ...(covers && covers.liked + covers.rejected ? { covers } : {}), rows: tasteEntries().length };
  },

  // ---------- covers ----------

  /**
   * The cover round: each option becomes a short row of its own (cover, then closing slide), all in
   * one undo step, and comes back as pictures at phone and profile-grid size with what's wrong.
   */
  async make_covers(p) {
    const s = useStore.getState();
    const list: Params[] = Array.isArray(p.options) ? p.options : [];
    if (list.length < 1 || list.length > 6) throw new Error('Pass options: [{ name, note, nodes }] (1–6; 3 or 4 different ones is a good round).');
    const forRow = p.boardId ? s.project.boards.find((b) => b.id === requireBoard(p.boardId))! : null;
    if (forRow && forRow.kind !== 'carousel') throw new Error(`"${forRow.name}" isn't a carousel.`);
    const src = forRow ?? (s.doc.kind === 'carousel' ? s.doc : null);
    const W = Math.round(p.slideWidth ?? src?.slideWidth ?? 1080);
    const H = Math.round(p.slideHeight ?? src?.slideHeight ?? 1350);
    const tags = cleanTags(tagsParam(p.tags) ?? forRow?.tags ?? []);
    const notes: string[] = [];
    const rows: Doc[] = [];
    for (const [i, o] of list.entries()) {
      const nodes: Params[] = Array.isArray(o.nodes) ? o.nodes : [];
      if (!nodes.length) throw new Error(`Option ${i + 1} has no nodes.`);
      const b = makeDoc();
      b.name = typeof o.name === 'string' && o.name ? o.name : `Cover ${i + 1}`;
      if (typeof o.note === 'string') b.note = o.note;
      b.slideWidth = W;
      b.slideHeight = H;
      b.coverOption = forRow ? { for: forRow.id } : {};
      if (forRow?.spaceUnit) b.spaceUnit = forRow.spaceUnit;
      if (tags.length) b.tags = tags;
      b.background = o.background ?? forRow?.background ?? b.background;
      const closer = o.closer !== false;
      b.slides = [{ id: uid(), background: null }, ...(closer ? [{ id: uid(), background: typeof o.closerBackground === 'string' ? o.closerBackground : null }] : [])];
      const build: Build = { board: b, snap: !spacingFree(p), protect: new Set(), snapped: [], nested: [], notes: [], top: true };
      const made = nodes.map((sp) => fromSpec(sp, build));
      // A photo given no crop of its own is centered on its subject, not on its middle.
      for (const [k, n] of made.entries()) {
        if (n.type !== 'image' || !n.assetId || nodes[k].crop) continue;
        const read = await readPhoto(n.assetId, n.w / n.h).catch(() => null);
        if (read) n.crop = { ...n.crop, ...read.crop };
      }
      b.nodes = spacingFree(p) ? made : autoWrap(made, nodes, b).nodes;
      if (closer && !b.nodes.some((n) => n.x + (n.type === 'frame' ? 1 : n.w / 2) >= W)) notes.push(`"${b.name}" has nothing on its closing slide (x from ${W}, or place: { slide: 1 }).`);
      notes.push(...build.notes.map((x) => `${b.name}: ${x}`));
      rows.push(b);
    }
    const keep = s.project.activeBoardId;
    const after = forRow?.id;
    useStore.getState().changeProject((pr) => {
      const tray = pr.boards.find((b) => b.id === pr.activeBoardId) ?? pr.boards[0];
      let at = after ? pr.boards.findIndex((b) => b.id === after) : pr.boards.length - 1;
      for (const b of rows) {
        b.assets = { ...tray.assets, ...b.assets };
        b.assetOrder = [...new Set([...tray.assetOrder, ...b.assetOrder])];
        pr.boards.splice(++at, 0, b);
      }
      pr.activeBoardId = forRow ? keep : rows[0].id;
    });
    fitVariations();
    const review = await reviewCovers(rows.map((b) => b.id));
    return { boardIds: rows.map((b) => b.id), ...review, ...(notes.length ? { notes } : {}), ...rowsField() };
  },

  /** Another look at cover options (default: every open one), or at any carousel's cover and closing slide. */
  async review_covers(p) {
    const ids = Array.isArray(p.boardIds) && p.boardIds.length ? (p.boardIds as unknown[]).map(requireBoard) : openCovers();
    if (!ids.length) throw new Error('No open cover options in this project. Make some with spread_make_covers, or pass boardIds to look at the covers of finished posts.');
    if (ids.length > 8) throw new Error('Up to 8 rows at a time: pass boardIds.');
    const bad = ids.find((id) => useStore.getState().project.boards.find((b) => b.id === id)!.kind !== 'carousel');
    if (bad) throw new Error(`Row ${bad} isn't a carousel.`);
    return reviewCovers(ids);
  },

  /**
   * Puts a picked option to work: into an existing post (toBoardId) in place of its cover and/or
   * closing slide, or as the start of a new post with empty slides between the two. One undo step;
   * the option row stays as it is.
   */
  use_cover(p) {
    const s = useStore.getState();
    const from = s.project.boards.find((b) => b.id === requireBoard(p.fromBoardId))!;
    if (from.kind !== 'carousel') throw new Error(`"${from.name}" isn't a carousel.`);
    const parts = (Array.isArray(p.parts) && p.parts.length ? p.parts : ['cover', 'closer']).filter((x: unknown) => x === 'cover' || x === 'closer') as ('cover' | 'closer')[];
    if (!p.toBoardId) {
      const slides = Math.max(from.slides.length, Math.min(20, Math.round(Number(p.slides ?? 8)) || 8));
      const b = postFromCover(from, slides, typeof p.name === 'string' && p.name ? p.name : undefined);
      if (typeof p.note === 'string') b.note = p.note;
      s.addBoard(b, from.id);
      fitVariations();
      return { boardId: b.id, slides: b.slides.length, empty: b.slides.map((_, i) => i).slice(1, -1), ...rowsField() };
    }
    const toId = requireBoard(p.toBoardId);
    if (toId === from.id) throw new Error('fromBoardId and toBoardId are the same row.');
    const to = s.project.boards.find((b) => b.id === toId)!;
    if (to.kind !== 'carousel') throw new Error(`"${to.name}" isn't a carousel.`);
    if (to.finished) throw new Error(`"${to.name}" is done, so its design is locked. Duplicate it with spread_duplicate_board and use the copy. ${REOPEN_ONLY_USER}`);
    const done = swapCover(from.id, toId, parts, { edited: handEditedIds(toId), replaceEdited: p.replaceEdited === true });
    return { boardId: toId, ...done, ...rowsField() };
  },

  /**
   * One idea, every format: new rows below a carousel, each laid out again for another format on its
   * own spacing scale (formats.ts). intoBoardId puts the email header into an existing email instead.
   */
  async make_formats(p) {
    const s = useStore.getState();
    const srcId = p.boardId ? requireBoard(p.boardId) : s.project.activeBoardId;
    const src = s.project.boards.find((b) => b.id === srcId)!;
    if (src.kind === 'email' || (src.kind === 'document' && src.page?.units !== 'px')) throw new Error(`make_formats reads a carousel (or a screen-size page), not ${src.kind === 'email' ? 'an email' : 'a print page'}.`);
    const list: unknown[] = Array.isArray(p.formats) ? p.formats : p.format !== undefined ? [p.format] : FORMAT_IDS;
    const bad = list.filter((f) => !isFormatId(f));
    if (bad.length || !list.length) throw new Error(`formats are ${FORMAT_IDS.map((f) => `'${f}'`).join(', ')}, not ${JSON.stringify(bad)}.`);
    const formats = [...new Set(list as FormatId[])];
    const slides: number[] | undefined = Array.isArray(p.slides) ? p.slides.filter((n: unknown) => Number.isInteger(n)) : typeof p.slide === 'number' ? [p.slide] : undefined;
    const layout = src.id === s.doc.id ? currentLayout() : undefined;
    if (p.intoBoardId !== undefined) {
      if (formats.length !== 1 || formats[0] !== 'email-header') throw new Error("intoBoardId is for formats: ['email-header'] (the header goes into that email).");
      const target = s.project.boards.find((b) => b.id === requireBoard(p.intoBoardId))!;
      const root = emailRootOf(target);
      if (!root) throw new Error(`Board ${target.id} "${target.name}" isn't an email with a root column.`);
      if (target.finished) throw new Error(`"${target.name}" is done, so its design is locked. Duplicate it and put the header in the copy.`);
      const notes: string[] = [];
      const ideas = readIdea(src, layout);
      const idea = ideas[slides?.[0] ?? 0];
      if (!idea) throw new Error(`slide is a 0-based slide index (0–${ideas.length - 1}).`);
      const subjects = await subjectsFor(src, [idea.index]);
      const section = emailHeader(idea, target, notes, { fallbackCta: lastCta(ideas), palette: paletteOf(ideas), subjects, link: typeof p.link === 'string' && p.link.trim() ? p.link.trim() : { src } });
      const at = typeof p.index === 'number' ? p.index : Math.max(0, root.children.findIndex((c) => !/masthead/i.test(c.name)));
      s.setActiveBoard(target.id);
      useStore.getState().change((d) => {
        const r = emailRootOf(d);
        if (!r) return;
        for (const id of collectAssetIds([section])) if (!d.assets[id] && src.assets[id]) d.assets[id] = src.assets[id];
        r.children.splice(Math.max(0, Math.min(at, r.children.length)), 0, section);
      });
      return { boardId: target.id, sectionId: section.id, index: at, notes, next: 'Lint and preview the email (spread_preview_email) before showing it.' };
    }

    const made = (await addFormatRows(srcId, formats, { slides, name: typeof p.name === 'string' && p.name ? p.name : undefined, link: typeof p.link === 'string' && p.link.trim() ? p.link.trim() : undefined })).map((m) => ({ ...m, label: FORMATS[m.format].label, ...(m.notes.length ? {} : { notes: undefined }) }));
    return {
      from: { boardId: src.id, name: src.name },
      created: made,
      next: "Each row is a first layout, not a finished one: spread_lint each, then spread_render_slides view 'phone' (and 'grid' for a Reel cover, which the profile crops to 3:4) and fix what they find before showing.",
      ...rowsField(),
    };
  },

  /** A post's Instagram numbers onto its row: given as fields, or pasted insights text (paste). */
  record_performance(p) {
    const s = useStore.getState();
    const id = p.boardId ? requireBoard(p.boardId) : s.project.activeBoardId;
    const b = s.project.boards.find((x) => x.id === id)!;
    if (p.clear === true) {
      s.updateBoard(id, { performance: undefined });
      return { boardId: id, cleared: true };
    }
    const read = typeof p.paste === 'string' ? parseInsights(p.paste) : {};
    const given = cleanNumbers({ ...read, ...p });
    const fields = FIELDS.filter((f) => given[f.key] !== undefined);
    if (!fields.length) throw new Error(`No numbers found. Pass ${FIELDS.map((f) => f.key).join(', ')} (whole numbers), or paste: the insights text.`);
    // Later numbers (a week on) update the ones given before; anything not given stays.
    const numbers = { ...b.performance, ...given, at: Date.now() };
    s.updateBoard(id, { performance: numbers });
    const k = keepRate(numbers);
    return {
      boardId: id,
      name: b.name,
      numbers,
      line: numbersLine(numbers),
      keepRate: k,
      ...(typeof p.paste === 'string' ? { readFromPaste: read } : {}),
      ...(numbers.reach ? {} : { note: 'Without reach the post can’t be ranked against others: add reach (accounts reached).' }),
    };
  },

  /** What performs: posts ranked by saved or shared per account reached, by series, and last week's best. */
  async performance(p) {
    const kind = p.kind === 'carousel' || p.kind === 'email' || p.kind === 'document' ? p.kind : undefined;
    return performanceReport({ kind, tag: typeof p.tag === 'string' ? p.tag : undefined, days: typeof p.days === 'number' && p.days > 0 ? p.days : undefined });
  },

  list_styles() {
    return stylesReport();
  },

  save_styles(p) {
    const s = useStore.getState();
    const texts: Params[] = Array.isArray(p.textStyles) ? p.textStyles : [];
    const spaces: Params[] = Array.isArray(p.spacing) ? p.spacing : [];
    const drop: string[] = Array.isArray(p.delete) ? p.delete : [];
    if (!texts.length && !spaces.length && !drop.length) throw new Error('Pass textStyles, spacing or delete.');
    // Layers to copy a look from, found before anything changes.
    const looks = new Map<Params, TextNode>();
    for (const t of texts) {
      if (!t.from) continue;
      const n = findNode(s.doc.nodes, t.from) ?? findByKey(s.doc.nodes, t.from)[0];
      if (n?.type !== 'text') throw new Error(`"${t.from}" isn't a text layer on this board.`);
      looks.set(t, n);
    }
    let linked = 0;
    s.changeProject((pr) => {
      for (const t of texts) {
        if (typeof t.name !== 'string' || !t.name.trim()) throw new Error('Every text style needs a name.');
        const values = { ...(looks.has(t) ? styleValues(looks.get(t)!) : {}), ...Object.fromEntries(STYLE_PROPS.filter((k) => t[k] !== undefined).map((k) => [k, t[k]])) };
        let style = textStyleNamed(pr, t.id ?? t.name);
        if (style) Object.assign(style, values);
        else {
          if (values.fontFamily === undefined || values.fontSize === undefined) throw new Error(`New style "${t.name}" needs fontFamily and fontSize, or from: a text layer to copy.`);
          style = addTextStyle(pr, t.name, { ...styleValues(makeText(0, 0)), fontWeight: 400, ...values });
        }
        if (t.rename) style.name = freeName(pr.textStyles!.filter((x) => x !== style), t.rename);
        if (t.linkMatching) linked += linkMatches(pr, style);
      }
      for (const t of spaces) {
        if (typeof t.name !== 'string' || !t.name.trim()) throw new Error('Every spacing token needs a name.');
        let token = spaceNamed(pr, t.id ?? t.name);
        if (token) {
          if (typeof t.value === 'number') token.value = t.value;
        } else {
          if (typeof t.value !== 'number') throw new Error(`New token "${t.name}" needs a value.`);
          token = addSpace(pr, t.name, t.value);
        }
        if (t.rename) token.name = freeName(pr.spacing!.filter((x) => x !== token), t.rename);
      }
      for (const ref of drop) {
        const style = textStyleNamed(pr, ref);
        const token = spaceNamed(pr, ref);
        if (!style && !token) throw new Error(`Nothing named "${ref}" to delete.`);
        if (style) pr.textStyles = pr.textStyles!.filter((x) => x.id !== style.id);
        if (token) pr.spacing = pr.spacing!.filter((x) => x.id !== token.id);
      }
    });
    return { ...stylesReport(), linked };
  },

  async export_pdf(p) {
    const s = useStore.getState();
    if (p.pages !== undefined && p.pages !== 'one' && p.pages !== 'letter') throw new Error(`pages is 'one' or 'letter', not "${String(p.pages)}".`);
    if (p.pages === 'letter' && s.doc.kind !== 'email') throw new Error(`pages: 'letter' is for email boards. A ${s.doc.kind} board prints its own pages.`);
    const { bytes, pages, name } = await exportPdf(s.doc.id, { pages: p.pages });
    const path: string = p.path ?? `${defaultDir()}/${safeFileName(name)}-${today()}.pdf`;
    await writeToPath(path, bytes);
    s.toast(`Saved ${pages}-page PDF`, 'success');
    return { path, pages, bytes: bytes.byteLength };
  },

  async save_project(p) {
    const s = useStore.getState();
    const path: string = p.path ?? s.filePath ?? `${defaultDir()}/${safeFileName(s.doc.name)}.spread`;
    // The same quick save the app makes: only what changed is written, and work done meanwhile stays unsaved.
    await saveProjectTo(path);
    return { path };
  },

  async open_project(p, caller) {
    const ref = p.project ?? p.path;
    if (!ref) throw new Error('Pass project: an id, name or path from spread_list_projects');
    if (isElectron) {
      await openProjectForClaude(String(ref), caller ?? null);
      return openedProject();
    }
    const f = await readFile(String(ref));
    await loadProjectBytes(f.data, String(ref));
    return {};
  },

  /** Renames the open project's file in place (its tab, Home card, chat and Project.name follow). */
  async rename_project(p) {
    if (!isElectron) throw new Error('Renaming a project needs the desktop app.');
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name) throw new Error('Pass name: the new project name, e.g. "Pac Heights open house".');
    return renameProjectForClaude(name);
  },

  list_projects(_p, caller) {
    const projects = projectsForClaude(caller ?? null);
    const active = projects.find((x) => x.active);
    return { activeProject: active ? { id: active.id, name: active.name, path: active.path } : currentProjectForClaude(), projects };
  },

  async new_project(p, caller) {
    if (isElectron) {
      await newProjectForClaude(p.name ? String(p.name) : undefined, caller ?? null, p.kind === 'email' || p.kind === 'document' ? p.kind : 'carousel');
      return openedProject();
    }
    const s = useStore.getState();
    if (s.dirty && s.doc.nodes.length && !p.discard) throw new Error('The open project has unsaved changes. Call save_project first, or pass discard: true.');
    clearAssets();
    s.replaceProject(makeProject());
    if (p.name) useStore.setState({ project: { ...useStore.getState().project, name: String(p.name) } });
    await clearAutosave();
    window.dispatchEvent(new Event('spread:fit'));
    return {};
  },

  // ---------- brands ----------

  list_brands() {
    const s = useStore.getState();
    return {
      projectBrandId: s.project.brandId ?? null,
      brands: useBrands.getState().brands.map((b) => ({ id: b.id, name: b.name, description: b.description ?? null, colors: b.colors.length, fonts: b.fonts.map((f) => f.family), rules: b.rules.length, guidelines: !!b.guidelines, source: b.source ?? null, ...(b.newProjects?.length ? { newProjects: b.newProjects } : {}) })),
    };
  },

  get_brand(p) {
    const id = p.brandId ?? useStore.getState().project.brandId;
    if (!id) return { brand: null, note: 'This project has no brand (a personal project). Design without any brand.' };
    const b = brandById(id);
    if (!b) throw new Error(`No brand "${id}" in the library. Brands: ${useBrands.getState().brands.map((x) => x.id).join(', ') || 'none'}`);
    const { dir: _dir, ...brand } = b;
    return { brand, inUse: useStore.getState().project.brandId === b.id };
  },

  async save_brand(p) {
    if (!p.id && !p.name) throw new Error('Pass name (new brand) or id (existing brand)');
    if (typeof p.guidelinesFile === 'string' && p.guidelinesFile) {
      // A Markdown or text file on this computer becomes the brand's guidelines (PDFs: spread_pdf_text first).
      if (!/\.(md|markdown|txt)$/i.test(p.guidelinesFile)) throw new Error('guidelinesFile must be a .md or .txt file. For a PDF, read it with spread_pdf_text and pass the text as guidelines.');
      p = { ...p, guidelines: new TextDecoder().decode((await readFile(p.guidelinesFile)).data) };
    }
    const prev = p.id ? brandById(p.id) : brandById(slugify(p.name));
    if (p.id && !prev && !p.name) throw new Error(`No brand "${p.id}" to update`);
    const base = normalizeBrand({ ...p, name: p.name ?? prev!.name }, prev);
    const now = Date.now();
    const removed = new Set<string>(p.removeRuleIds ?? []);
    base.rules = [
      ...base.rules.filter((r) => !removed.has(r.id)),
      ...(Array.isArray(p.addRules) ? p.addRules : []).map((r: Params) => ({ id: uid(), kind: r.kind === 'dont' ? 'dont' : 'do', text: String(r.text ?? '').trim(), source: r.source === 'brand' ? 'brand' : 'learned', addedAt: now })).filter((r: Params) => r.text),
    ] as typeof base.rules;
    const saved = await saveBrand(base, Array.isArray(p.fontFiles) ? p.fontFiles : undefined);
    if (p.use) await setProjectBrand(saved.id);
    const { dir: _dir, ...brand } = saved;
    return { brand, inUse: useStore.getState().project.brandId === saved.id };
  },

  async export_brand(p) {
    const id = p.brandId ?? useStore.getState().project.brandId;
    if (!id) throw new Error('Pass brandId: this project has no brand.');
    if (typeof p.path !== 'string' || !p.path) throw new Error('Pass path: an absolute folder or .spreadbrand file path.');
    const r = await exportBrandFile(id, p.path);
    return { ...r, note: 'One file with the rules, fonts and guidelines. Opening it on another computer (double-click, or drop it on Spread’s Home) adds or updates the brand there.' };
  },

  async import_brand(p) {
    if (typeof p.path !== 'string' || !isBrandFile(p.path)) throw new Error('Pass path: an absolute path to a .spreadbrand file.');
    const r = await importBrandFile(p.path);
    const { dir: _dir, ...brand } = r.brand as LibraryBrand;
    return { brand: { ...brand, guidelines: brand.guidelines ? `${brand.guidelines.length} characters` : null }, replaced: r.replaced, fonts: r.fonts, keptRules: r.keptRules };
  },

  async use_brand(p) {
    const id = p.brandId ?? null;
    if (id && !brandById(id)) throw new Error(`No brand "${id}". Brands: ${useBrands.getState().brands.map((x) => x.id).join(', ') || 'none'}`);
    await setProjectBrand(id);
    return { brand: brandBrief() };
  },

  /** Moves or copies a row to another project (open in a tab, closed on disk, or new). */
  async move_board(p, caller) {
    if (!isElectron) throw new Error('Moving rows between projects needs the desktop app.');
    const s = useStore.getState();
    const boardId = p.boardId ? requireBoard(p.boardId) : s.project.activeBoardId;
    const fresh = typeof p.newProject === 'string' ? p.newProject : null;
    if (!fresh && !p.toProject) throw new Error('Pass toProject (an id, name or path from spread_list_projects), or newProject: "Name" to start a project with this row.');
    const r = await sendBoard({ boardId, to: fresh !== null ? null : resolveProject(String(p.toProject)), newName: fresh ?? undefined, move: !p.copy, activate: !!p.activate, caller: caller ?? null });
    return {
      ...r,
      activeProject: currentProjectForClaude(),
      hint: r.activated
        ? `You're now working in ${r.to.name}; the row is its active board (${r.board.id}).`
        : `You're still working in ${r.from.name}. To work on the row there, call spread_open_project { project: '${r.to.id ?? r.to.path}' } (or pass activate: true next time).`,
    };
  },

  /** Several methods in one call (one permission prompt, one round trip). Stops at the first error. */
  async batch(p, caller) {
    if (!Array.isArray(p.steps) || !p.steps.length) throw new Error('Pass steps: [{ method, params }]');
    const results: unknown[] = [];
    for (const [i, step] of (p.steps as Params[]).entries()) {
      if (!step?.method || step.method === 'batch') throw new Error(`Step ${i + 1}: pass a method (not batch)`);
      try {
        results.push({ method: step.method, result: await runAutomation(step.method, step.params ?? {}, caller) });
      } catch (e) {
        return { completed: i, results, error: { step: i + 1, method: step.method, message: (e as Error).message } };
      }
    }
    return { completed: results.length, results };
  },

  undo: () => (useStore.getState().undo(), {}),
  redo: () => (useStore.getState().redo(), {}),

  list_fonts() {
    const d = useStore.getState().doc;
    return { families: [...BUNDLED_FONTS, ...uploadedFonts(d), ...SYSTEM_FONTS].map((f) => f.family) };
  },

  unused_photos() {
    const d = useStore.getState().doc;
    const used = collectAssetIds(d.nodes);
    return { ids: d.assetOrder.filter((id) => !used.has(id)) };
  },
};

// Email-board methods live with the email engine.
Object.assign(handlers, emailHandlers);

// Listing cards filled from listing links (src/email/listingcards.ts).
Object.assign(handlers, listingHandlers);

// ---------- done rows ----------

const REOPEN_ONLY_USER = 'Only the user can open a done row again (they just edit it).';

/** Methods that change the design of the board they act on (params.boardId, else the active board). */
const DESIGN_WRITES = new Set(['add_nodes', 'fill_slides', 'swap_photos', 'update_nodes', 'delete_nodes', 'duplicate_nodes', 'wrap_nodes', 'repeat', 'arrange', 'set_document', 'add_email_section', 'fill_listing_cards', 'delete_board']);
/** update_board params that are fine on a done row. */
const FINISHED_BOARD_OK = new Set(['boardId', 'name', 'note', 'tags', 'caption', 'finished', 'why', 'platform', 'imageUrls', 'phoneLayout']);

/** Whether this call would change a done row's design. */
/** An update_nodes call that only sets or removes links: where a click goes, not the design. */
const linksOnly = (p: Params) =>
  Array.isArray(p.updates) && p.updates.length > 0 && p.updates.every((u: Params) => u && 'link' in u && Object.keys(u).every((k) => k === 'id' || k === 'key' || k === 'link'));

function writesFinished(method: string, p: Params): boolean {
  if (method === 'update_nodes' && linksOnly(p)) return false;
  if (DESIGN_WRITES.has(method)) return true;
  if (method === 'move_board') return !p.copy;
  if (method === 'update_board') return Object.keys(p).some((k) => p[k] !== undefined && !FINISHED_BOARD_OK.has(k));
  return false;
}

/** Refuses a call that would change a done row, before anything runs. */
function guardFinished(method: string, p: Params) {
  if (!writesFinished(method, p)) return;
  const proj = useStore.getState().project;
  const id = typeof p.boardId === 'string' ? p.boardId : proj.activeBoardId;
  const i = proj.boards.findIndex((b) => b.id === id);
  const b = proj.boards[i];
  if (!b?.finished) return;
  const d = new Date(b.finished.at);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  throw new Error(`Row ${rowLetter(i)} "${b.name}" (boardId ${b.id}) is done, so its design is locked (${day}). Nothing was changed. To build on it, call spread_duplicate_board { boardId: "${b.id}" } and edit the copy. ${REOPEN_ONLY_USER}`);
}

/**
 * Runs one automation method exactly as the bridge does (focus restore, Claude attribution) and
 * returns its result (throws on error). Also handy for dev testing from the page:
 *   (await import('/src/automation.ts')).runAutomation('get_feedback', {})
 */
export async function runAutomation(method: string, params: Params = {}, caller: string | null = null): Promise<unknown> {
  const fn = handlers[method];
  if (!fn) throw new Error(`Unknown method "${method}". Known: ${Object.keys(handlers).join(', ')}`);
  // Done rows are locked references: refuse before anything changes (batch stops at this step).
  guardFinished(method, params);
  // Claude never yanks the user's row away. A call aimed at another row works there and hands
  // everything back: the active row, the selection, and the text or crop being edited. A call that
  // finishes in one go (most of them) does that before the screen can redraw, so nothing flickers and
  // a text editor stays open. One that has to wait for something (photos, a web page) lets the user
  // finish typing first.
  const other = !!params.boardId && !PROJECT_METHODS.has(method) && !BY_ID.has(method) && method !== 'activate_board' && requireBoard(params.boardId) !== useStore.getState().project.activeBoardId;
  if (other && ASYNC.has(method)) await userDoneTyping();
  const before = useStore.getState();
  const back = other && !ACTIVATES.has(method) ? { board: before.project.activeBoardId, selection: before.selection, editing: before.editingTextId, cropping: before.croppingId } : null;
  let handedBack = false;
  const handBack = () => {
    if (!back || handedBack) return;
    handedBack = true;
    const st = useStore.getState();
    // The user went to another row while a long call ran: leave them there.
    if (st.project.activeBoardId !== params.boardId) return;
    st.setActiveBoard(back.board);
    const nodes = useStore.getState().doc.nodes;
    const there = (id: string | null) => (id && findNode(nodes, id) ? id : null);
    useStore.setState({ selection: back.selection.filter((id) => there(id)), editingTextId: there(back.editing), croppingId: there(back.cropping) });
  };
  const result =
    (await asClaude(async () => {
      let r: unknown;
      try {
        if (other) useStore.getState().setActiveBoard(params.boardId);
        const out = fn(params, caller);
        r = out instanceof Promise ? await out : out;
      } finally {
        handBack();
      }
      // The first real row in a new project: its untouched blank starter row goes, in the same
      // undo step, and the rows in the answer are read again so the letters are right.
      const gone = MAKES_ROW.has(method) ? consumeStarter() : null;
      return gone && r && typeof r === 'object' ? { ...r, ...rowsField(), starterRemoved: `The blank starter row "${gone}" was removed; row letters moved up.` } : r;
    }, `spread_${method}`)) ?? {};
  // Claude acted: what the user changed before this is now seen (get_feedback, get_state rows).
  if (!READ_ONLY.has(method) && !SWITCHES_PROJECT.has(method) && method !== 'new_project' && method !== 'rename_project' && method !== 'batch' && method !== 'select') markSeen();
  return result;
}

/** Row methods that wait for something (a photo, a page, a render) before they finish. */
const ASYNC = new Set(['list_links', 'swap_photos', 'use_listing', 'fill_slides', 'repeat', 'set_overlay', 'compare_overlay', 'export_pdf', 'add_email_section', 'email_html', 'send_check', 'preview_email', 'export_email', 'fill_listing_cards', 'move_board']);

const SWITCHES_PROJECT = new Set(['open_project', 'new_project', 'list_projects']);

export function installAutomation() {
  return onAutomationRequest(async (req) => {
    try {
      // Opening, starting or listing projects needs no detour through Claude's current project first.
      if (!SWITCHES_PROJECT.has(req.method)) await focusForClaude(req.project ?? null, READ_ONLY.has(req.method));
      respondAutomation({ id: req.id, result: await runAutomation(req.method, req.params ?? {}, req.project ?? null) });
    } catch (e) {
      respondAutomation({ id: req.id, error: (e as Error).message ?? String(e) });
    }
  });
}
