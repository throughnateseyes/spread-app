#!/usr/bin/env node
// Spread MCP server — lets Claude (Claude Code, the Claude desktop app, any MCP client) drive the
// running Spread desktop app.
//
// The Electron app exposes a local JSON-RPC bridge and writes its address to
// ~/.spread/bridge.json ({ port, token, pid }). Every tool call re-reads that file
// (the app may have restarted) and POSTs { method, params } to /rpc. The app also writes
// ~/.spread/app.json ({ command, args, cwd }) so spread_launch can start it from anywhere,
// including from the packaged Claude Desktop extension, which doesn't live in the repo.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// stdout carries the MCP protocol; anything a dependency logs (pdf.js warns via console.log) goes to stderr.
console.log = console.error;

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(HERE, '..');
// SPREAD_HOME points this server at a dev copy of the app (see electron/paths.cjs).
const SPREAD_DIR = process.env.SPREAD_HOME || join(homedir(), '.spread');
const BRIDGE_FILE = join(SPREAD_DIR, 'bridge.json');
const APP_FILE = join(SPREAD_DIR, 'app.json');
// What finished work taught Claude about this user's taste (spacing, type, detail), kept across projects.
const NOTES_FILE = join(SPREAD_DIR, 'design-notes.md');
const NOTE_AREAS = ['hierarchy', 'spacing', 'type', 'color', 'layout', 'detail', 'copy', 'process'];
async function readNotes() {
  try {
    return (await readFile(NOTES_FILE, 'utf8')).trim();
  } catch {
    return '';
  }
}
// The packaged connector has its version stamped in here by scripts/build-connector.mjs. Run from the
// repo it stays as written, and is always current.
const STAMP = '__SPREAD_CONNECTOR_VERSION__';
const CONNECTOR_VERSION = /^\d/.test(STAMP) ? STAMP : null;
/** Set once the app answers with a different version: said once, on the next tool result. */
let outdated = null;
let outdatedSaid = false;

const NOT_RUNNING = `Spread isn't running. Call spread_launch, or ask the user to open the Spread app.`;

class BridgeError extends Error {}

async function readBridge() {
  try {
    const info = JSON.parse(await readFile(BRIDGE_FILE, 'utf8'));
    if (!info.port || !info.token) throw new Error('incomplete');
    return info;
  } catch {
    throw new BridgeError(NOT_RUNNING);
  }
}

async function rpc(method, params = {}, timeoutMs = 120_000) {
  const { port, token } = await readBridge();
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-spread-client': clientName(), ...(CONNECTOR_VERSION ? { 'x-spread-connector': CONNECTOR_VERSION } : {}), ...(process.env.SPREAD_PROJECT ? { 'x-spread-project': encodeURIComponent(process.env.SPREAD_PROJECT) } : {}) },
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e?.name === 'TimeoutError') throw new BridgeError(`Spread took longer than ${timeoutMs / 1000}s to answer "${method}".`);
    throw new BridgeError(NOT_RUNNING);
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw new BridgeError(`Spread bridge returned HTTP ${res.status} with a non-JSON body.`);
  }
  if (CONNECTOR_VERSION && body.appVersion && body.appVersion !== CONNECTOR_VERSION) outdated = body.appVersion;
  if (body.error) throw new BridgeError(typeof body.error === 'string' ? body.error : body.error.message ?? JSON.stringify(body.error));
  if (!res.ok) throw new BridgeError(`Spread bridge returned HTTP ${res.status}.`);
  return body.result;
}

async function isRunning() {
  try {
    const { port } = await readBridge();
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Which MCP client is talking to us (e.g. 'claude-code', 'claude-ai'), so the app can show it. */
const clientName = () => server.server.getClientVersion()?.name ?? 'unknown';

/** How to start the app: what the app last recorded in app.json, else `npm run app` in the repo. */
async function launchSpec() {
  try {
    const a = JSON.parse(await readFile(APP_FILE, 'utf8'));
    if (a.command) return { command: a.command, args: a.args ?? [], cwd: a.cwd, shell: false };
  } catch {
    // never opened yet, fall through
  }
  if (existsSync(join(REPO_DIR, 'package.json'))) return { command: 'npm', args: ['run', 'app'], cwd: REPO_DIR, shell: true };
  return null;
}

// Design guides: the same text as the Claude Code skills, served as a tool and as prompts so any
// client (Claude Desktop has no skills folder) gets the workflow and the quality bar. The packaged
// extension carries copies in ./guides; in the repo they're read from .claude/skills.
const GUIDES = {
  director: { skill: 'spread-director', title: 'Creative director', about: 'how to run any new job: a short brief with options, a strategy line, direction concepts approved before building, then presenting and deciding', prompt: 'Start any new piece with Spread’s creative director: a short brief with options, direction concepts to approve, then the work.' },
  document: { skill: 'spread-document', title: 'Pages', about: 'resumes, one-pagers, flyers, posters, presentation slides, LinkedIn/X banners, thumbnails, business cards, single posts' },
  carousel: { skill: 'spread-carousel', title: 'Carousel', about: 'Instagram carousels and seamless multi-slide posts, design directions and variations' },
  eblast: { skill: 'spread-eblast', title: 'Email', about: 'e-blasts and newsletters built as email boards, exported as inbox-safe HTML' },
  craft: { skill: 'spread-craft', title: 'Design foundations', about: 'hierarchy and gestalt, color theory, typography, and what stays readable and accessible in each format, with the review loop; the medium guides include it', prompt: 'Design or critique with Spread’s design foundations: hierarchy, color, type and accessibility for the format.' },
};
/** Medium guides carry the foundations under them, so every design job reads both. */
const WITH_CRAFT = new Set(['document', 'carousel', 'eblast']);

async function readSkill(skill) {
  for (const p of [join(HERE, 'guides', `${skill}.md`), join(REPO_DIR, '.claude', 'skills', skill, 'SKILL.md')]) {
    try {
      return (await readFile(p, 'utf8')).replace(/^---\n[\s\S]*?\n---\n+/, '');
    } catch {
      // try the next location
    }
  }
  return null;
}

async function readGuide(topic) {
  if (REFERENCE[topic]) return REFERENCE[topic].text;
  let guide = await readSkill(GUIDES[topic].skill);
  if (guide === null) throw new BridgeError(`The ${topic} guide is missing from this install.`);
  if (WITH_CRAFT.has(topic)) {
    const craft = await readSkill('spread-craft');
    if (craft) guide = `${guide}\n\n---\n\n${craft.replace(/^# .*\n+/, '# The foundations (spread-craft)\n\n')}`;
  }
  if (topic === 'eblast') guide += `\n\n---\n\n# Email boards\n\n${EMAIL}`;
  // Every guide ends with what this user's finished work has taught so far.
  const notes = await readNotes();
  return notes
    ? `${guide}\n\n## This user's design notes\n\nLearned from their finished work and hand edits. Follow them: where they disagree with the defaults above, they decide what is biggest, the ratios between levels and the taste. Spacing values still land on the board's scale: a note that says "about 42pt" becomes the nearest step (48 on a Letter page), and the first time you round one, say so in a line.\n\n${notes}\n`
    : guide;
}

// Results go to Claude as compact JSON: pretty-printing a big board's node tree costs about a third more tokens.
const text = (t) => {
  const content = [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t) }];
  if (outdated && !outdatedSaid) {
    outdatedSaid = true;
    content.push({ type: 'text', text: `Note for the user: this Spread connector is version ${CONNECTOR_VERSION}, but the Spread app is ${outdated}, so newer tools may be missing or behave differently. Ask them to open Spread → Connect Claude and click Update for this Claude app, then restart it. Carry on with the task meanwhile.` });
  }
  return { content };
};
const fail = (msg) => ({ content: [{ type: 'text', text: msg }], isError: true });

/** Wraps a handler so bridge failures come back as readable tool errors. */
const handle = (fn) => async (args) => {
  try {
    return await fn(args ?? {});
  } catch (e) {
    return fail(e instanceof BridgeError ? e.message : `Spread error: ${e?.message ?? e}`);
  }
};

/** Simple pass-through tool: params → rpc(method) → JSON text. */
const passthrough = (method, timeoutMs) => handle(async (args) => text(await rpc(method, args, timeoutMs)));

// ---------------------------------------------------------------------------
// Shared descriptions
// ---------------------------------------------------------------------------

const STACKS = `LAYOUT: build in nested auto layout stacks on the board's spacing scale, and let spacing show the hierarchy. The user tweaks by hand afterwards: in a stack they change one gap instead of dragging four layers, and spacing is how a reader sees what belongs together. Every board has a unit (4 on a 600px email or a Letter page, 8 on a 1080px slide; spread_set_document spaceUnit overrides it) and six named distances: inside (1u: parts of one element), related (2u: lines of one unit, e.g. eyebrow and headline, label and value), item (3u: equals in a list), group (6u: between groups, e.g. the heading unit and the body), section (12u: between sections), page (8u: the outer inset). Pass the names as gap and padding. Each level is at least twice the one inside it, and a frame has one gap, so things that deserve different distances go in different stacks. Bad: one column, gap 24: eyebrow, headline, body, CTA all 24 apart (four equals). Good: [[eyebrow · related · headline] · group · body] · section · CTA (16, 48, 96 on a slide): a headline belongs to the copy under it more than to the photo above it, and the action stands apart from both. A flat list of role-tagged children in a stack with gap 'auto' builds exactly that. Only pictures and deliberate exceptions float free, marked free: 'bleed' | 'seam' | 'overlay' | 'art'. spread_lint holds you to it (off-scale, free-layer, uniform-gap, grouping, card-padding, gap-count, type-steps): fix every spacing warning before the user sees the work. The medium guide has the worked examples.`;

const COORDS = `COORDINATES (for photos, backgrounds and seam-crossing elements; type goes in stacks, anchored with place): Each board lays its slides side by side on one horizontal "strip". All x/y are that board's strip-space pixels at 1x export size (per board — the board's position on the shared canvas never matters). Slide i (0-based) spans x ∈ [i*slideWidth, (i+1)*slideWidth), y ∈ [0, slideHeight). Default slides are 1080×1350 (Instagram 4:5 portrait). Anything that crosses a seam at x = k*slideWidth is split across consecutive slides — that is how seamless carousels work (a photo or headline straddling the seam continues when the viewer swipes); mark such a layer free: 'seam'. Children of frames use coordinates relative to their parent frame; inside auto layout frames x/y are computed and ignored.`;

const BOARDS = `BOARDS: A project holds several boards stacked as rows on one canvas (emails next to each other share one row, side by side, so variations compare at a glance), lettered by position (row A at the top, then B, C…; "row C" = boards[2]). Each board has a status: 'rejected' (the user set it aside; the app says "Set aside"), 'picked' (a chosen cover option or direction) or null. A row is DONE when the user exports the whole piece or marks it done (finishedAt set, locked: true): it's saved to the library as a reference for later work. Never edit a done row's design; tools that would change it are refused. Links and send settings can still change on it (where a click goes isn't the design): spread_update_nodes with only { id, link } per update, and spread_update_board caption / platform / imageUrls / phoneLayout. To build on one, spread_duplicate_board and edit the copy. The user opens it again just by editing it. Your own exports never mark a row done. Each board is one design — kind 'carousel' (a strip of slides), 'email' (600px wide, height grows with content) or 'document' (pages of any size for any medium: resume, flyer, poster, one-pager, banner, single post; units are points, pages never bleed into each other, exports to PDF with real text or PNG) — with its own id, name, note, slide size and layers; the photo tray is shared by all boards. Board-scoped tools act on the ACTIVE board unless you pass boardId (the app then switches to that board, which the user sees highlighted). Board ids are stable; node ids are unique per board.`;

const BOARDS_SHORT = `Rows are lettered A, B, C… from the top; "row C" = boards[2]. locked: true is a done row: never edit it, duplicate it. Tools act on the active row unless you pass boardId. More in spread_guide 'start'.`;

const BOARD_ID_DESC = 'Board to act on (from spread_list_boards / spread_get_state boards[].id). Omit for the active board. The user stays on the row they are on.';
const boardId = z.string().optional().describe(BOARD_ID_DESC);

const COLORS = `COLORS: '#RRGGBB' or '#RRGGBBAA'. Text 'fill' is a color string. Shape/frame 'fill' is a Paint: {kind:'solid', color} or {kind:'linear', angle (deg), from, to, grain?} (gradient — great for darkening a photo behind text), {kind:'radial', cx, cy (0-1), radius (1 = the longer side), from, to, grain?}, or {kind:'mesh', points:[{x, y (0-1), color}, ...2-6], softness (0-1), grain?} (colors melting together). grain is 0-1; 0.2-0.4 keeps a gradient from looking digital. Angle is CSS-style, the direction the gradient runs from 'from' to 'to': 0 = to top, 90 = to right, 180 = to bottom, 270 = to left. A scrim that darkens toward the bottom of a slide is {kind:'linear', angle:180, from:'#00000000', to:'#000000B3'}.`;

const LAYERS = `Layer fields, colors, keys and coordinates are in spread_guide 'layers': read it once before your first call. Colors: '#RRGGBB' or '#RRGGBBAA'; a shape or frame fill is a Paint, e.g. {kind:'solid', color} or {kind:'linear', angle, from, to}.`;

const NODE_SPEC = `NODE SPEC fields (all optional except type). Build words as stacks, then use frames for boxes and cards, then raw layers for pictures and shapes:
- stack (spread_add_nodes only; becomes an ordinary auto layout frame that hugs, with no fill and no clipping): dir ('v' column, default | 'h' row), gap (role name | number | 'auto', default 'auto'), pad (role | number | {x,y} | {t,r,b,l}, each side a role or number; default 0), align ('start'|'center'|'end'), justify, width (number | 'fill'; omitted = hug; a 'v' stack inside a 'v' stack with a width fills it), fill, radius/cornerRadius and other frame props, place ({ slide (0-based), at: 'top-left'|'top'|'top-right'|'left'|'center'|'right'|'bottom-left'|'bottom'|'bottom-right', inset: role | number, default 'page' }: top-level only, ignored on email boards), children (stack | text | image | rect | frame specs). gap 'auto' reads the children in two levels: the lines of a heading unit (eyebrow, headline, subhead, meta) sit at related; heading unit to body is item after a one-line heading, group after two or more lines (together, the copy); leading pictures (media), the copy and a trailing action (cta, price) sit one level further out, group when the copy gap is item and section when it is group (no body: group). A one-line heading + body pair gets item; label+value and heading-family pairs get related; like items (same role, or keys differing by a trailing number) get item. Generated stacks are keyed <stackKey>-media, -copy, -heading, -body, -action and reported in nested. On a slide, [eyebrow, headline, body, cta] becomes [[eyebrow · 16 · headline] · 48 · body] · 96 · cta. lint's uniform-gap uses the same rule, so a flat list of role-tagged children in an auto stack is the easy way to pass; name every gap when you nest by hand.
- role (on text; what the layer is in the hierarchy): eyebrow, headline, subhead, meta, body, caption, fine, label, value, price, cta; null removes it. A text child with a role and no type props of its own gets the project text style of the same name, if there is one. In a stack with a width, body/caption/fine text fills and wraps; other roles hug, and text with no role always hugs, so long copy needs role: 'body'.
- frame: space ({ gap, padding, paddingX, paddingY } naming spacing tokens; sets those values and follows later changes to the token; null unlinks), fill (Paint|null; default null, so a frame is see-through until you give it one), radius, clip, stroke, strokeWidth, backdropBlur, layout ('none'|'row'|'column' = auto layout), gap (default 0), padding (number, {x,y} or {t,r,b,l}; default 0; sides left out of an object keep their value), gap and padding values may be spacing role names instead of numbers (inside, related, item, group, section, page; get_state scale.roles gives their values on this board), alignItems ('start'|'center'|'end'), justify ('start'|'center'|'end'|'between'), children (NodeSpec[]). A filled or stroked frame needs padding at least its gap. Email boards only: phoneStack on a row ('stack' | 'side-by-side' | null): whether it stacks on phones when the email's phoneLayout is 'stack' (spread_update_board); by default (phoneLayout 'same') every row keeps its desktop layout on phones, so the email looks the same everywhere. phoneFullWidth (as for images).
- common: key (stable role name, see KEYS), role (above), free ('bleed' | 'seam' | 'overlay' | 'art': why it deliberately sits outside a stack: a full-bleed photo or background, something crossing a slide seam, a scrim or badge, decoration; null removes it), name, link (email boards: the URL this layer and everything inside it goes to; null removes it), x, y, w, h, rotation (deg), opacity (0–1), visible, locked, sizingH/sizingV ('fixed'|'hug'|'fill'; 'fill' only inside auto layout; 'hug' for text and auto layout frames), shadow {enabled, color, x, y, blur}.
- text: text (use \\n for line breaks), fontFamily (call spread_list_fonts; bundled: 'Inter Variable', 'DM Sans Variable', 'Space Grotesk Variable', 'Archivo Variable', 'Playfair Display Variable', 'Fraunces Variable', 'DM Serif Display', 'Instrument Serif', 'Bebas Neue'), fontWeight (100–900; default 600, so always set it for body copy; on email boards new text starts as Arial 16px regular, which every inbox has), italic, fontSize (px), lineHeight (multiplier, e.g. 1.1), letterSpacing (percent of size, Figma-style, e.g. -2), align ('left'|'center'|'right'|'justify'), fill (color), uppercase, decoration ('none'|'underline'|'line-through'). Text hugs its content by default; in a stack with a width, role 'body' wraps to it; elsewhere set sizingH:'fixed' and w to wrap at a width. textStyle: a style's name (see spread_list_styles) sets its font, weight, size, line height, letter spacing and case, and the layer follows later changes to it; values passed beside it stay as that layer's own; null unlinks. Color and alignment are never part of a style. spans: style part of the text, like one bold word in a sentence: [{ match: 'Resident Services', fontWeight: 700 }] (match = a piece of the text, first occurrence; all: true for every one), or [{ start, end, ... }] offsets. Each span sets any of fontWeight, italic, fill, decoration; the rest comes from the layer. Spans follow the words when the text changes; pass spans: null to clear them. Use this instead of splitting a sentence into several text layers.
- image: assetId (from spread_list_photos, spread_get_state photos (this row's) or spread_import_photos; null = empty placeholder), fit ('fill' crops to cover | 'fit'), crop {zoom ≥1, cx, cy} (focal point 0–1), radius, flipX, flipY, adjust {brightness, contrast, saturation} (each -1..1), phoneFullWidth (email boards: true = spans the phone screen edge to edge, whatever the padding around it; desktop unchanged), effects (array, run in order, non-destructive, omitted fields use defaults): [{ type:'dither', pattern 'ordered'|'diffusion'|'noise', size (cell in layer px, 1-24), levels (2-8), mode 'duotone'|'photo', ink, paper, enabled, name }, { type:'grain', amount 0-1, size (1-8), enabled, name }, { type:'blur', mode 'even'|'progressive', amount (radius in layer px, 1-120), direction 'top'|'bottom'|'left'|'right' (side the blur grows towards), start 0-0.9 (how much stays sharp), enabled, name }]. Send the whole array when changing it, stroke, strokeWidth.
- rect / ellipse: fill (Paint), stroke, strokeWidth, radius, backdropBlur (blurs what's behind it, layer px 0-120; needs a see-through fill, e.g. '#FFFFFF33').`;

const KEYS = `KEYS: any node may carry key (a stable role name). Unlike ids, keys survive board duplication, so the same layer has the same key on every variation row. Give important layers keys like headline, subhead, address, price, cta, scrim-1, photo-1… so you can restyle the same layer across rows in one call (spread_make_variants changes, update/delete by key).`;

/** Row letter by position: A, B, … Z, AA … (matches the chip in each board header). */
const rowLetter = (i) => (i < 26 ? String.fromCharCode(65 + i) : rowLetter(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)));

const nodeSpec = z
  .object({ type: z.enum(['stack', 'text', 'image', 'rect', 'ellipse', 'frame']) })
  .passthrough()
  .describe('A node: { type, ...props }. See the tool description for fields. Frames may nest `children`.');

const LINT_RULES = `LINT RULES (spread_lint): off-page, crosses-page (documents) / crosses-seam (carousels), margin (inside the page margins; carousels use 60, which a stack placed at the page inset clears), overflow (text cut off by a fixed-height box), tiny-text, line-length (body lines outside ~25–95 characters), widow (one word alone on a paragraph's last line), baseline (text top off the document baseline grid), contrast (below 4.5:1, or 3:1 for large type, against a solid background), photo-contrast (text over a photo, gradient or see-through shape: the slide is drawn without text and the pixels under each line are measured; it fails when the worst tenth of the line is under target, and the message says whether white or black text would pass, or to add a scrim or move the text), leading (display type above 1.25 line height, body text under 1.3), tracking (small all-caps under +3% letter spacing; big lowercase type with positive tracking), caps-body (three or more lines of all-caps), focal-point (two texts competing to lead a slide, or a lead under 1.4x the next size without a heavier weight), safe-zone (on 9:16 posts, text in the strips Stories, Reels and TikTok cover: top 250, bottom 380, right 140 of the lower half, at 1080 wide), palette (without a brand: three or more distinct accent hues), overlap (text blocks colliding), text-style (layers that differ from their style), alignment (left edges 0.5–3 units apart: a near miss; right-aligned blocks are judged by their right edge), spacing (with a baseline grid: stacked gaps off the grid; without one: gaps that differ by ≤2 units), type-system (more than 2 families or 6 sizes), empty-page, soft-photo (a photo enlarged past 115% of its own pixels, or under 150 dpi on a print page: zoom the crop out, shrink the frame or use a larger photo; on boards of every kind). Spacing and hierarchy rules (warnings; each message names the frame, the numbers and the fix): off-scale (a gap or padding not on the board's spacing scale), free-layer (two or more text or frame layers floating outside auto layout on one slide; mark deliberate ones free), uniform-gap (three or more unlike children at one gap, where a stack's gap 'auto' would have grouped them), grouping (a stack inside a stack whose gap is not tighter than the outer one; a heading unit needs at most half), card-padding (a filled or stroked frame whose padding is smaller than its gap), gap-count (more than five distinct gaps on a board), type-steps (two font sizes less than 1.2x apart). Taste (warnings, once the user has picked or finished 3+ rows of this kind): taste (where this board sits outside the middle half of what the user liked: busier, wordier, a smaller lead, more accents…, with the fix and the reject reason it matches; spread_taste has the whole profile). Fix taste warnings or say in one line why this one breaks the pattern on purpose. On email boards only the spacing rules (not free-layer or type-steps), soft-photo, text-style, repeat, link, narrow-text, tiny-text (body under 14px or labels under 12px, small on a phone) and the brand rules run; spread_email_html checks the rest.`;

// How to work in Spread. Too long for the server's instructions or a tool description, which Claude
// Code cuts at about 2,000 characters (scripts/test-mcp.mjs checks them), so it's served as guides.
const START = `# Working in Spread

${STACKS}
CRAFT: decide in order: one job per slide → one lead (at least 1.5x the next size) → value (works in grayscale) → color (neutrals plus one accent, spent on the action) → type (a real scale, tight display, open small caps) → space. spread_guide craft has the foundations (the medium guides include it). Before showing work, look like a designer: spread_lint, then spread_render_slides normal, view 'squint' (the lead wins?) and view 'phone' (every word readable?); 'grayscale' when color carries contrast, 'grid' for a carousel cover. TASTE: Spread measures every row the user picks, rejects or finishes; spread_taste { kind } is what they like in numbers (read it before proposing directions), and lint's 'taste' rule flags a draft outside it. FORMATS: spread_make_formats lays a carousel out again as a Story, Reel cover or email header (one idea, every format). PERFORMANCE: spread_record_performance puts a post's Instagram numbers on its row; spread_performance ranks posts by saves and shares and names last week's best, the one a weekly post starts from.
STYLES: every board has a spacing scale (get_state returns scale { unit, steps, roles }); every gap and padding is a role name or a step on it, and raw numbers off it snap to the nearest step (reported in snapped) unless the call says spacing: 'free'. Layers the user edited by hand are never snapped. On top of the scale, a project can have named text styles and spacing tokens (spread_list_styles). When it has them, use them: a text child with a role picks up the text style of the same name, set textStyle on other text and space on frames, and to change a type or spacing decision change the style once with spread_save_styles rather than editing layers.
BRAND: every project uses one brand kit or none (get_state/get_feedback report it). With a brand, call spread_get_brand and design with only its fonts, colors, type scale, spacing and rules; spread_lint flags anything off-brand. With none (a personal project), use no brand's assets. Never switch a project's brand unless the user asks.
PROJECTS: board tools act on ONE project, the open one; get_state, list_boards and get_feedback name it in project. When the user means a different project, spread_list_projects (ids, names, which is active) → spread_open_project {project: id or name} BEFORE building; it waits until that project is loaded and returns it, and your later calls stay there. To put a row in another project, use spread_move_board (or copy: true) rather than rebuilding it by hand. When the user pastes a .spread path (the project name's right-click menu has "Copy project path"), pass it as is to spread_open_project.
NAMES: a project has its own name (its file's, shown at the top of the window, on its tab and on Home), separate from its rows' names. Name the project for the whole series and each row for its piece: "Daily social posts" with a row per unit ("123 Main #4"), "SF e-blasts" with a row per month ("SF monthly / December"). Never name a project after its first row, and never rename a row to name the project.
FEWER CALLS: chain steps with spread_batch (e.g. update_nodes → lint → render_slides in one call). Each call may cost the user a permission click.
BIG PROJECTS: a project can hold hundreds of rows and thousands of photos, so project-wide answers are windowed. Past 12 rows, get_state and the board tools list the active row, 3 either side and rows whose status changed since your last change (boardCount says how many there are); spread_list_boards { query, status, finished, kind, since, offset, limit } finds any other row. get_state photos lists only the photos on the active row (photoCount, unusedPhotoCount for the tray); spread_list_photos { query, unused, boardId, offset, limit } pages the tray. get_feedback lists the active row and rows changed since your last change, with counts for the rest (boardIds or all: true to widen). render_overview without boardIds renders at most 8 rows around the active one. get_state detail 'summary' is the cheapest look at a board (top-level outline and counts).
NEW WORK: act as the user's senior designer and marketing lead. Call spread_guide('director') first and run its brief: one round of questions with options (how many directions, which territory), a strategy line, and direction concepts the user approves before you build. Skip the questions only when the brief is already complete or the user says "just make it".
BEFORE DESIGNING ANYTHING, call spread_guide with the medium (document = any page-based work, carousel, eblast) and follow it: it is the workflow and the quality bar (setup, the lint Floor, the Bar, directions, export). If a guide is already loaded as a skill, you don't need to call it.
PHOTOS FIRST: never place a photo you haven't seen. spread_view_photos shows the tray as numbered sheets, with which photos can fill a slide and where there's room for type; look before you plan any post.
COVERS: the cover and the closing slide decide the post, and they are what users send back most. Before building a carousel, make 3–4 different covers with their closing slides (spread_make_covers), fix what the review finds, recommend one, and let the user pick; spread_use_cover then starts the post from it or puts it into an existing one.
LISTINGS: given a listing link, start with spread_use_listing: it reads the rent, size and features, and brings in the photos full size, so never retype facts off a page. The next post in a series: { boardId: <last good row>, url, fill: true, copy: true }, then rewrite stillToWrite and choose the photos by looking.
SHARPER PHOTOS: when the high-res set arrives, spread_swap_photos { paths: [folder] } replaces the draft's photos with every crop kept. Never rebuild the slides for it.
CAPTION: a carousel isn't done without its caption. Write it with the user's own caption skill or brand voice when there is one, and save it on the row with spread_update_board { caption }; it exports beside the slides.
Quick post ("just make it"): spread_get_state → spread_import_photos(folder) → spread_view_photos → spread_arrange → spread_add_nodes (typography as placed stacks: { type: 'stack', place: { slide, at }, children with roles }) → spread_lint + spread_render_slides (LOOK at the images) → spread_update_nodes to fix → spread_export_slides.
Ideation ("give me 3 directions"): plan each direction's idea first, then build each as its own board (spread_create_board with a name and note, then spread_add_nodes with keyed layers: photos marked free, type in stacks) → spread_render_overview to self-review → present rows with a recommendation → wait for the user's pick. spread_make_variants copies one board: use it for takes within one direction ("push C further"), never to fake different directions.
E-blast: spread_list_email_templates (the user's saved: templates first) → spread_create_email {template} → fill every {{TOKEN}} with spread_update_nodes → spread_update_board {subject, preheader} → spread_render_slides (look) → spread_preview_email (the real HTML on desktop and phone; fix its checks) → spread_email_html (fix warnings, stay under 100 KB) → spread_export_email {host: 'wordpress'} (or, without WordPress, export → user uploads → export again with baseUrl).
LIBRARY: the user's saved templates and references (spread_list_library). Before designing something new, look at the references of the same kind (Read their images) and follow what the user said makes them good. A done row is saved as a reference too (finishedAt on the reference), and earlier done rows in the project are the bar for the next piece of the same kind (spread_list_boards { finished: true, kind, limit: 5 } gives the newest): look at them first, and never edit one. Rows can carry tags naming the series they belong to ("listing", "sf-monthly"): in a big project, find earlier done rows of the same series with spread_list_boards { finished: true, tag }, and tag the new row to match (spread_create_board / spread_update_board tags). When the user loves a result, offer once to save it as a reference (spread_save_reference) or a template (spread_save_template).
When something looks unexpected, spread_history says who changed it and when.
DESIGN NOTES: the user's taste, learned from finished work, rides along at the end of every spread_guide. When a project wraps (a row is done, or "we're done"), read get_feedback's handEdits on that row: they are the corrections the user made to your work. Turn the ones that generalize into rules with spread_add_design_notes and say in a line what you saved.
Follow-up turns: call spread_get_feedback FIRST, unless a <spread-context> block (Spread's own chat panel) shows nothing changed since your last turn (rows picked, set aside or done, current selection, hand edits). Never overwrite layers listed in userTouched without asking; leave rows set aside (status 'rejected') alone.
When the user says "this", "the selected text" or "this row", the selection and activeBoardId from spread_get_feedback (or spread_get_state) are the referent. Rows are lettered A, B, C… from the top.
${BOARDS}
${COORDS}
${LINT_RULES}`;
const REFERENCE = {
  start: { about: 'how to work in Spread, read once per chat before building or editing: layout and spacing, styles, brand, projects and big projects, photos, covers, listings, captions, the usual flows, the library, rows, coordinates, lint rules', text: START },
  layers: { about: 'every field a layer takes (stack, frame, text, image, shape), roles, keys, colors, effects and coordinates; read before the first spread_add_nodes', text: `# Layers\n\n${NODE_SPEC}\n${KEYS}\n${COLORS}\n${COORDS}` },
};

// ---------------------------------------------------------------------------
// Server + tools
// ---------------------------------------------------------------------------

const server = new McpServer(
  { name: 'spread', version: CONNECTOR_VERSION ?? 'dev' },
  {
    instructions: `Spread is the user's local design canvas (a Figma replacement): carousels, emails and pages of any size. These tools drive the running app live: the user sees every change and tweaks by hand afterwards. You design and iterate; the user directs and decides.
FIRST, once per chat, before building or editing: spread_guide 'start' (how to work in Spread: layout, photos, covers, listings, captions, projects, the library), then the guide for the medium (carousel, eblast, document). For a new job also 'director'. Before your first spread_add_nodes: 'layers' (every layer field). Skip a guide that is already loaded as a skill.
The rules that matter most:
- Follow-up turns start with spread_get_feedback: what the user picked, changed by hand and has selected. "This" means their selection. Never overwrite layers in userTouched without asking.
- Rows with locked: true are done and locked. Never edit one: spread_duplicate_board and edit the copy.
- Type goes in auto layout stacks on the board's spacing scale (inside, related, item, group, section, page). Only pictures and deliberate exceptions float, marked free.
- Look at photos (spread_view_photos) before placing them. For a carousel, offer 3-4 covers first (spread_make_covers). A listing link: spread_use_listing, never retyped facts. A carousel ends with its caption saved (spread_update_board).
- Use the project's brand (spread_get_brand) and text styles (spread_list_styles) when it has them.
- Tools act on the open project. For another: spread_list_projects, then spread_open_project.
- Chain steps with spread_batch. Before showing work: spread_lint, then look at spread_render_slides (normal, then 'squint' and 'phone') and fix what you see.
- If something looks unexpected, spread_history says who changed it.`,
  },
);

// Safety hints on every tool, so clients can ask less often: looking is read-only, and only a few
// tools can lose work (deleting rows or layers, replacing the open project).
const READ_ONLY_TOOLS = new Set(['spread_view_photos', 'spread_review_covers', 'spread_design_notes', 'spread_send_check', 'spread_history', 'spread_compare_overlay', 'spread_preview_email', 'spread_list_styles', 'spread_list_links', 'spread_list_projects', 'spread_list_library', 'spread_guide', 'spread_get_state', 'spread_list_boards', 'spread_list_photos', 'spread_get_feedback', 'spread_taste', 'spread_performance', 'spread_render_overview', 'spread_render_slides', 'spread_list_email_templates', 'spread_email_html', 'spread_list_fonts', 'spread_lint', 'spread_pdf_text', 'spread_list_brands', 'spread_get_brand']);
const DESTRUCTIVE_TOOLS = new Set(['spread_delete_board', 'spread_delete_nodes', 'spread_new_project', 'spread_open_project']);
function tool(name, config, cb) {
  const readOnly = READ_ONLY_TOOLS.has(name);
  const annotations = { readOnlyHint: readOnly, destructiveHint: !readOnly && DESTRUCTIVE_TOOLS.has(name), idempotentHint: readOnly, openWorldHint: false, ...config.annotations };
  return server.registerTool(name, { ...config, annotations }, cb);
}

tool(
  'spread_launch',
  {
    title: 'Launch Spread',
    description: `Starts the Spread desktop app if it isn't already running (first launch can take ~30s). Call this only after another spread_ tool reported that Spread isn't running.`,
    inputSchema: {},
  },
  handle(async () => {
    if (await isRunning()) return text('Spread is already running.');
    const spec = await launchSpec();
    if (!spec) return fail(`Spread has never been opened on this computer, so I don't know where it is. Ask the user to open the Spread app once.`);
    const child = spawn(spec.command, spec.args, { cwd: spec.cwd, detached: true, stdio: 'ignore', shell: spec.shell, windowsHide: true });
    child.on('error', () => {});
    child.unref();
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await isRunning()) return text('Spread launched and the bridge is up.');
    }
    return fail(`Started Spread but the bridge didn't come up within 90s. Ask the user to check the Spread window.`);
  }),
);

tool(
  'spread_guide',
  {
    title: 'Design guide',
    description: `Returns Spread's design workflow and quality bar for a medium. Call it before designing anything and follow it. Topics: ${Object.entries({ ...REFERENCE, ...GUIDES })
      .map(([k, g]) => `'${k}' (${g.about})`)
      .join('; ')}. Read-only; works without the app running.`,
    inputSchema: { topic: z.enum([...Object.keys(REFERENCE), ...Object.keys(GUIDES)]).describe('start first, then the medium to design for; director for running any new job; layers before adding layers') },
    annotations: { readOnlyHint: true },
  },
  handle(async ({ topic }) => text(await readGuide(topic))),
);

tool(
  'spread_design_notes',
  {
    title: 'Design notes',
    description: "Returns the user's design notes: what their finished work and hand edits have taught about their taste in spacing, hierarchy, type and detail, kept across every project. spread_guide already appends them; call this to review them before writing new ones. Read-only; works without the app running.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  handle(async () => text((await readNotes()) || 'No design notes yet.')),
);

tool(
  'spread_add_design_notes',
  {
    title: 'Save design notes',
    description: `Saves lessons from a finished design to the user's design notes, which every later design turn reads (spread_guide appends them). Use it when a project wraps up (a row is done, or the user says so) or when the user asks you to remember a design lesson. Source the notes from what actually happened: get_feedback's handEdits on the final row (what they corrected by hand after you), their pick and reject reasons, and what they said. Write each note as a rule with numbers that transfers to the next job ("Title and its meta line related, the body a group below, the CTA a section away; hierarchy groups, not one even gap"), in spacing roles where you can, since values land on the board's scale anyway, not a description of this one piece. One idea per note, no duplicates of notes already saved (read spread_design_notes first). Tell the user in a line what you saved. Pass rewrite instead to replace the whole file when merging or pruning notes the user asked to change. Returns the saved notes.`,
    inputSchema: {
      notes: z
        .array(z.object({ area: z.enum(NOTE_AREAS), note: z.string().min(8), from: z.string().optional().describe('The project or piece it came from') }))
        .optional(),
      rewrite: z.string().optional().describe('Replaces every note with this markdown (one "- [area] note" per line)'),
    },
  },
  handle(async ({ notes, rewrite }) => {
    await mkdir(SPREAD_DIR, { recursive: true });
    if (typeof rewrite === 'string') {
      await writeFile(NOTES_FILE, rewrite.trim() + '\n');
      return text(await readNotes());
    }
    if (!notes?.length) return fail('Pass notes: [{ area, note }] or rewrite.');
    const have = await readNotes();
    const day = new Date().toISOString().slice(0, 10);
    const fresh = notes.filter((n) => !have.toLowerCase().includes(n.note.trim().toLowerCase()));
    if (!fresh.length) return text('Those notes are already saved.');
    const lines = fresh.map((n) => `- [${n.area}] ${n.note.trim().replace(/\s+/g, ' ')}${n.from ? ` (${n.from.trim()}, ${day})` : ` (${day})`}`);
    await appendFile(NOTES_FILE, (have ? '\n' : '# Design notes\n\n') + lines.join('\n'));
    return text(await readNotes());
  }),
);

// The same guides as prompts, so a newcomer can pick "Spread: Pages" from the client's prompt menu.
for (const [topic, g] of Object.entries(GUIDES)) {
  server.registerPrompt(
    `spread-${topic}`,
    {
      title: `Spread: ${g.title}`,
      description: g.prompt ?? `Design ${g.about} in Spread, following Spread's workflow and quality bar.`,
      argsSchema: { brief: z.string().optional().describe('What to make, for whom, and where the content is') },
    },
    async ({ brief }) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: `${await readGuide(topic)}\n\n---\n\nFollow the guide above to design this in Spread: ${brief?.trim() || 'ask me what to make (one short message), then start.'}` },
        },
      ],
    }),
  );
}

tool(
  'spread_get_state',
  {
    title: 'Get Spread document',
    description: `Returns one board (the active one, or boardId): boardId, kind, note, name, slideWidth, slideHeight, slideCount, background, slides [{index, background}], layout grid, selection (node ids the user has selected on the active board), the full node tree (every stored prop plus \`box\` {x,y,w,h} = resolved absolute strip coordinates, and children for frames), photos [{id, name, width, height, usedCount}] (the photos placed on THIS board only) with photoCount and unusedPhotoCount for the whole shared tray (page it with spread_list_photos), and boards[] (id, index, name, kind, note, tags (when it has any), active, slideCount, nodeCount, status, finishedAt, createdAt): every row when the project has 12 or fewer; beyond that the active row, 3 rows either side and rows whose status or finish changed since your last change, plus boardCount and boardsNote (spread_list_boards finds the rest). When the board itself is finished, finished { at, why } says so: read it, don't edit it. scale { unit, steps, roles: { inside, related, item, group, section, page } } is this board's spacing scale: use role names or steps for every gap and padding. Call this first and again whenever you need fresh ids or positions (the user may have edited by hand). When the user says "this", "the selected text", "this row", etc., call this and treat the current selection / active board as what they mean (pass no boardId, so you read the board they are on). Read it BEFORE anything that switches boards — switching (another boardId, render_overview) clears the selection.
${BOARDS_SHORT}`,
    inputSchema: {
      boardId,
      detail: z
        .enum(['full', 'outline', 'summary'])
        .optional()
        .describe("'full' (the default): every stored prop. 'outline' trims the node tree to id, key, name, type, role, free, box, text (first 60 characters), link, children, and on frames layout plus gap and gapRole (the role the gap matches on this board, or null): use it to find layers on a big board, then 'full' when you need their props. 'summary': the cheapest look: name, kind, size, page, scale, selection, counts { nodes, topLevel, images, text } and only the top-level layers in outline form (frames give childCount instead of children), plus photos and rows as above."),
    },
    annotations: { readOnlyHint: true },
  },
  passthrough('get_state'),
);

// ---------------------------------------------------------------------------
// Boards (rows of variations)
// ---------------------------------------------------------------------------

tool(
  'spread_list_links',
  {
    title: 'List every link and picture on a board',
    description: "Lists every linked layer on a board, top to bottom: { tracking, needAttention, links: [{ id, key, name, type, url, shipsAs (url with tracking), issue }] }. issue is null, 'empty', 'placeholder' (still a {{TOKEN}}) or 'invalid'. Email boards also get what the user's Links panel shows: { pictureHosting (the board's saved choice: mode 'wordpress' | 'base' with baseUrl | 'each' with urls), toFix, items: [{ id, section, name, link, suggested (looks like a button but has no link: ask the user, don't invent a URL), fix, status, pictures: [{ nodeId, fileName, status, text }] }] }. Fix links with spread_update_nodes { updates: [{ id, link }] }.",
    inputSchema: { boardId },
  },
  passthrough('list_links'),
);

tool(
  'spread_list_styles',
  {
    title: 'List text styles and spacing',
    description: "Lists the project's named styles, shared by every board: { textStyles: [{ id, name, fontFamily, fontWeight, italic, fontSize, lineHeight, letterSpacing, uppercase, layers }], spacing: [{ id, name, value, frames }], unstyled: [{ ...look, layers, sample }] }. unstyled groups text with no style by how it looks, most used first: the styles the project is already using without names. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: {},
  },
  passthrough('list_styles'),
);

tool(
  'spread_save_styles',
  {
    title: 'Save text styles and spacing',
    description: "Adds or changes named styles in one undo step. One change here replaces editing every layer: all linked layers on every board follow, except a value set by hand on a layer, which stays (get_state detail 'outline' shows those as differs; spread_lint flags them under text-style). textStyles match by id or name: an existing style changes only the fields you pass; a new one needs fontFamily and fontSize, or from (a text layer's id or key on the active board, or boardId, to copy its look). linkMatching: true also links every layer on every board that already looks exactly like it, which is how to name what spread_list_styles reports as unstyled. spacing tokens need a value when new. rename gives either a new name. delete takes names or ids; layers keep their values and just stop following. Link layers with textStyle and space on spread_add_nodes / spread_update_nodes. Returns the same as spread_list_styles, plus linked.",
    inputSchema: {
      boardId,
      textStyles: z
        .array(
          z.object({
            name: z.string(),
            id: z.string().optional(),
            rename: z.string().optional(),
            from: z.string().optional().describe("A text layer's id or key to copy the look from."),
            linkMatching: z.boolean().optional(),
            fontFamily: z.string().optional(),
            fontWeight: z.number().optional(),
            italic: z.boolean().optional(),
            fontSize: z.number().positive().optional(),
            lineHeight: z.number().positive().optional().describe('Multiplier, e.g. 1.4.'),
            letterSpacing: z.number().optional().describe('Percent of the size.'),
            uppercase: z.boolean().optional(),
          }),
        )
        .optional(),
      spacing: z.array(z.object({ name: z.string(), id: z.string().optional(), rename: z.string().optional(), value: z.number().min(0).optional() })).optional(),
      delete: z.array(z.string()).optional().describe('Names or ids of styles and tokens to remove.'),
    },
  },
  passthrough('save_styles'),
);

tool(
  'spread_repeat',
  {
    title: 'Repeat a card from a table',
    description: "Fills a grid from data: build ONE card, then pass rows instead of building each card by hand. Pass the card's id or key. It stays as the first card, wrapped in a repeat frame in the same spot. Without fields, every text and photo in the card changes per card, each named after its layer's key or name. To choose, pass fields { field: layer key or id } for text and photos and links { field: layer key or id } for links, and write {{field}} inside any text or link in the card, like '{{beds}} bed · {{baths}} bath', to build a line from several fields, and in a photo's layer name for alt text per card ('Photo [alt:{{unit}} living room]'). Layers with no field stay the same on every card. rows: [{ field: value }], one per card, replacing the table; a field left out of a row keeps the first row's value. Photo values can be a photo id or name, a web link or a file path; Spread downloads them. Call again on the repeat frame or any card to change rows, columns or gap, or with stop: true to keep the cards as plain layers. After that, change the design with spread_update_nodes on any card: style changes reach every card, a value change goes to that card's row. get_state detail 'outline' shows a repeat as one card plus its fields. Returns { id, cardId, fields, columns, cards, failed }, where failed lists photos that couldn't be fetched.",
    inputSchema: {
      boardId,
      id: z.string().optional(),
      key: z.string().optional(),
      columns: z.number().int().min(1).max(6).optional().describe('Cards per line (default 1).'),
      gap: z.number().optional().describe('Space between cards, both ways (default 16).'),
      fields: z.record(z.string()).optional(),
      links: z.record(z.string()).optional(),
      rows: z.array(z.record(z.any())).optional(),
      stop: z.boolean().optional(),
    },
    annotations: { openWorldHint: true }, // photo values can be web links
  },
  passthrough('repeat'),
);

tool(
  'spread_fill_listing_cards',
  {
    title: 'Fill listing cards from listing links',
    description:
      "Fills the listing cards on an email board (active, or boardId) from listing page links alone, e.g. a rental site's /listing/… pages. Spread reads each page (address, unit, price, beds, baths, neighborhood, photos), sorts them (sort 'price' = cheapest first, the default; 'as-given' keeps your order) and fills the cards in order: price, 'Address Unit N' (Street/Avenue dropped, like the user's cards), 'Neighborhood | N BD | N BA' (keeping the card's own separator), a link to the listing on the card and its photo, and the first listing photo cropped by the photo host to the frame's exact size at 2x. That cropped URL becomes the picture's own web address (email.imageUrls), so nothing is uploaded, and the same file goes in the photo tray so the canvas matches. Cards are a repeat whose fields are named like price, address, details/meta, photo, link, or layers keyed unit-1-price, unit-1-address, unit-1-meta, unit-1-photo (unit-2-…). More links than cards adds cards; fewer leaves the extra cards as they were and lists them. A fact the page doesn't have becomes a {{TOKEN}} (or an empty photo) so export catches it. One undo step. preview: true reads the links and returns what it found without changing the board. Returns { cards: [{ card, url, price, address, details, photo, problems }], added, extras, failed, summary }. Tell the user about every problem and failed link.",
    inputSchema: {
      boardId,
      urls: z.array(z.string()).min(1).describe('Listing page links, one per card.'),
      sort: z.enum(['price', 'as-given']).optional().describe("'price' (default): cheapest first. 'as-given': the order of urls."),
      preview: z.boolean().optional().describe('Only read the links and report what each page says.'),
    },
    annotations: { openWorldHint: true }, // reads listing pages and photos from the web
  },
  passthrough('fill_listing_cards', 180_000),
);

tool(
  'spread_wrap_nodes',
  {
    title: 'Wrap layers in a frame',
    description: "Wraps existing layers in a new frame without rebuilding them; they keep their ids, keys and content. Pass ids and/or keys of layers that share a parent. Auto layout keeps the hierarchy: the layers split at their biggest gaps into nested stacks (tight things stay together, groups stay apart), each level's gap snapped to the board's scale with an inner gap at most half the one around it, and evenly spaced but unlike layers grouped by the same rule as a stack's gap 'auto' (media / copy / action) instead of sharing one gap. The direction comes from how the layers are stacked (or pass layout 'row' or 'column' for the outer stack) and each stack's cross alignment is the edge its layers share. flat: true gives the old single frame with one even gap (as the user's Shift+A does). layout 'none' makes a plain frame that keeps them where they are. The outer frame starts with no fill and padding 0; pass gap, padding (numbers or role names) or any other frame props to override. Returns { id, wrapped, tree } (tree: the frames built, with gaps, their roles and boxes).",
    inputSchema: {
      boardId,
      ids: z.array(z.string()).optional(),
      keys: z.array(z.string()).optional(),
      layout: z.enum(['none', 'row', 'column']).optional(),
      flat: z.boolean().optional().describe('true: one frame with one even gap (the old wrap, and what Shift+A does), instead of nested stacks that keep the hierarchy.'),
      gap: z.union([z.number(), z.string()]).optional().describe('Number or spacing role name; sets the outer gap.'),
      padding: z.union([z.number(), z.string(), z.object({}).passthrough()]).optional().describe('Number, role name, {x,y} or {t,r,b,l}.'),
      fill: z.any().optional().describe('Paint, a color string, or null.'),
      name: z.string().optional(),
      key: z.string().optional(),
      alignItems: z.enum(['start', 'center', 'end']).optional(),
      justify: z.enum(['start', 'center', 'end', 'between']).optional(),
      radius: z.number().optional(),
      link: z.string().optional(),
    },
  },
  passthrough('wrap_nodes'),
);

tool(
  'spread_list_boards',
  {
    title: 'List boards (rows)',
    description: `Lists the project's rows, top row first, a page at a time, with filters: { activeBoardId, boardCount (all rows), total (rows matching), offset, limit, boards: [{ id, index (0-based row), letter, name, kind, note (first 140 characters), tags? (only when the row has any), status ('picked'|'rejected'|null), finishedAt (ISO date or null), createdAt (ISO date, or null for older rows), slideCount, nodeCount, active?: true, locked?: true (done) }], next?: { offset, limit } (the next page) }. Filters combine: status 'picked' | 'rejected' | 'none' (no verdict); finished true | false; kind; tag (rows carrying that tag); query (case-insensitive, in the name, note or tags); since (ISO date: made or finished on or after it). finished: true sorts newest finished first, so { finished: true, kind: 'carousel', limit: 5 } is "the last five finished carousels", the bar for the next one. limit defaults to 30 (max 200). Row letter = index (A = 0); "row 3" = index 2. Tags name the series a row belongs to (e.g. "listing", "sf-monthly"): when starting a new piece in a big project, look up earlier done rows of the same series with spread_list_boards { finished: true, tag } and tag the new row to match. Read-only.
${BOARDS_SHORT}`,
    inputSchema: {
      status: z.enum(['picked', 'rejected', 'none']).optional().describe("Only rows with this verdict; 'none' = no verdict."),
      finished: z.boolean().optional().describe('true: only done (locked) rows, newest first. false: only open rows.'),
      kind: z.enum(['carousel', 'email', 'document']).optional(),
      tag: z.string().optional().describe("Only rows carrying this tag, e.g. 'listing'."),
      query: z.string().optional().describe('Case-insensitive text to find in the row name, note or tags.'),
      since: z.string().optional().describe("ISO date, e.g. '2026-11-01': rows made or finished on or after it."),
      offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
      limit: z.number().int().min(1).max(200).optional().describe('Rows to return (default 30).'),
    },
    annotations: { readOnlyHint: true },
  },
  passthrough('list_boards'),
);

tool(
  'spread_list_photos',
  {
    title: 'List photos in the tray',
    description: `Pages the project's shared photo tray, in tray order: { photoCount (whole tray), unusedPhotoCount (on no row), total (matching), offset, limit, photos: [{ id, name, width, height (px), used, rows?: [{ letter, boardId }] (the rows it's placed on, up to 12; moreRows counts the rest) }], next?: { offset, limit } }. query matches the file name (case-insensitive); unused: true lists photos on no row (false: only placed ones); boardId lists the photos placed on that row (it does not switch rows). limit defaults to 50 (max 500). spread_get_state photos already lists the photos on the active row. Names and sizes only: spread_view_photos shows the pictures. Read-only.`,
    inputSchema: {
      query: z.string().optional().describe('Case-insensitive text to find in the file name.'),
      boardId: z.string().optional().describe('Only photos placed on this row. Does not change the active row.'),
      unused: z.boolean().optional().describe('true: only photos on no row. false: only photos placed somewhere.'),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(500).optional().describe('Photos to return (default 50).'),
    },
    annotations: { readOnlyHint: true },
  },
  passthrough('list_photos'),
);

tool(
  'spread_view_photos',
  {
    title: 'Look at the photos',
    description: `LOOK at the photo tray before designing with it: numbered contact sheets (up to 25 photos each) you can see, then a line per photo: number, name, pixel size, shape; whether it fills one slide and a two-slide spread sharp at the active row's size ("too small" goes soft: never the cover); crop (the center, cx/cy, that keeps its subject when it fills a slide); room (the thirds of that crop with room for type, quietest first, which text color reads there, and whether it needs a soft shade under it; none = busy everywhere, so it needs a scrim, a panel, or another photo); and the rows it's on. The number works as a photo reference anywhere: photo: '#14'.
Call it at the start of every post, and again after importing. Then decide from what you SEE: the strongest photo (usually the exterior, the view or the best room) for the cover, which rooms must be shown, which photos repeat each other. File names say nothing.
query, unused, boardId and photos (ids, names or '#n') narrow it; it pages like spread_list_photos (limit default 50, max 100). Read-only.`,
    inputSchema: {
      photos: z.array(z.string()).optional().describe("Only these: ids, file names or '#n'."),
      query: z.string().optional().describe('Case-insensitive text to find in the file name.'),
      boardId: z.string().optional().describe('Only photos placed on this row.'),
      unused: z.boolean().optional().describe('true: only photos on no row.'),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(100).optional().describe('Photos to return (default 50).'),
    },
  },
  handle(async (args) => {
    const r = await rpc('view_photos', args, 180_000);
    const line = (p) =>
      `#${p.n} ${p.name} · ${p.width}×${p.height} ${p.shape} · fills a slide: ${p.fills.slide}, a two-slide spread: ${p.fills.spread}${p.crop ? ` · crop cx ${p.crop.cx} cy ${p.crop.cy}` : ''}${p.room ? ` · room for type: ${p.room.join(', ') || 'none, it is busy'}` : ''}${p.rows ? ` · on row ${p.rows.join(', ')}` : ''} · id ${p.id}`;
    const content = [{ type: 'text', text: r.total ? `${r.photos.length} of ${r.total} photos${r.total !== r.photoCount ? ` (${r.photoCount} in the tray)` : ''}, judged for a ${r.slide} slide.${r.next ? ` More: offset ${r.next.offset}.` : ''}` : `No photos match (${r.photoCount} in the tray).` }];
    for (const s of r.sheets) content.push({ type: 'image', data: s.base64, mimeType: s.mime });
    if (r.photos.length) content.push({ type: 'text', text: r.photos.map(line).join('\n') });
    return { content };
  }),
);

/** Cover options as Claude reads them: the line-up, then each option's pictures and problems. */
const coverContent = (r, intro) => {
  const content = [{ type: 'text', text: intro }];
  if (r.lineup) content.push({ type: 'text', text: 'All the covers next to each other:' }, { type: 'image', data: r.lineup.base64, mimeType: r.lineup.mime });
  if (r.tooAlike?.length) content.push({ type: 'text', text: `TOO ALIKE:\n${r.tooAlike.map((x) => `- ${x}`).join('\n')}` });
  for (const o of r.options) {
    const c = o.cover;
    const facts = [c.lead ? `headline "${c.lead.text}" ${c.lead.px}px ${c.lead.font}, ${c.at}` : 'no headline', `${c.words} words`, c.smallest ? `smallest text ${c.smallest}px` : null, `photo on ${c.photoCover}% of the cover${c.photo ? ` (${c.photo})` : ''}`].filter(Boolean).join(' · ');
    content.push({ type: 'text', text: `Row ${o.letter} — ${o.name} — ${o.boardId}\n${facts}\n${o.problems.length ? `FIX:\n${o.problems.map((x) => `- ${x}`).join('\n')}` : 'No problems found.'}\nBelow, at phone size: the cover, the closing slide, and the cover as a profile-grid tile.` });
    content.push({ type: 'image', data: o.image.base64, mimeType: o.image.mime });
  }
  return content;
};

tool(
  'spread_make_covers',
  {
    title: 'Offer covers and closing slides (cover round)',
    description: `The cover round, BEFORE a carousel is built (or when its cover is sent back): makes 3–4 different covers, each with its closing slide, as short rows of their own, and returns them at phone size and as profile-grid tiles, all covers side by side, with what's wrong with each. The user picks one; spread_use_cover then puts it into the post. The cover decides whether anyone sees the rest, so this is where the thinking goes.
Each option: name (the idea in 2–4 words), note (why someone would stop, and the tradeoff), nodes (NODE SPECs as in spread_add_nodes, on a two-slide strip: slide 0 is the cover, slide 1 the closing slide, so x from slideWidth or place: { slide: 1 }). Pictures: { type: 'image', photo: '#14', x: 0, y: 0, w: 1080, h: 1350, free: 'bleed' }; without a crop they are centered on their subject. Type in placed stacks with roles and keys (headline, cta…), as always.
Options must be different IDEAS, not one layout restyled: vary at least two of photo, hook (the words), where the type sits, typeface, scale. TOO ALIKE lists pairs that aren't. boardId = the carousel these are for (rows land below it and take its size, tags and background); leave it out for a post that doesn't exist yet.
Then: look at every picture as a stranger scrolling past, fix each FIX line and anything you'd call generic with spread_update_nodes { boardId }, and look again with spread_review_covers. Only then show the user, with a recommendation.
${LAYERS}`,
    inputSchema: {
      boardId: z.string().optional().describe('The carousel these covers are for, when it already exists.'),
      options: z
        .array(
          z.object({
            name: z.string().describe('The idea in 2–4 words, e.g. "Dusk facade, masthead".'),
            note: z.string().describe('Why someone stops for it + the tradeoff.'),
            nodes: z.array(nodeSpec).describe('Layers on the two-slide strip (cover at slide 0, closing slide at slide 1).'),
            background: z.string().optional().describe('Slide color behind the layers.'),
            closerBackground: z.string().optional().describe("The closing slide's own color."),
            closer: z.boolean().optional().describe('false: a cover only, no closing slide.'),
          }),
        )
        .min(1)
        .max(6),
      slideWidth: z.number().int().optional().describe("Default: the carousel's (1080)."),
      slideHeight: z.number().int().optional().describe("Default: the carousel's (1350)."),
      tags: z.array(z.string()).optional(),
      spacing: z.enum(['scale', 'free']).optional(),
    },
  },
  handle(async (args) => {
    const r = await rpc('make_covers', args, 300_000);
    return { content: coverContent(r, `Made ${r.boardIds.length} cover option(s): ${r.options.map((o) => `row ${o.letter}`).join(', ')}.${r.notes ? `\nNotes:\n${r.notes.map((n) => `- ${n}`).join('\n')}` : ''}${r.starterRemoved ? `\n${r.starterRemoved}` : ''}`) };
  }),
);

tool(
  'spread_review_covers',
  {
    title: 'Look at the covers again',
    description: `Covers and closing slides the way followers meet them: phone size, profile-grid tile, all covers side by side, with what's wrong with each (headline too small for the grid, small print, empty strips, photos side by side, text lost on a photo, options that are too alike). Default: every open cover option; pass boardIds for others, including finished posts, to compare a new cover with the ones the user approved. Read-only.`,
    inputSchema: { boardIds: z.array(z.string()).max(8).optional() },
  },
  handle(async (args) => {
    const r = await rpc('review_covers', args, 300_000);
    return { content: coverContent(r, `${r.options.length} cover(s).`) };
  }),
);

tool(
  'spread_use_cover',
  {
    title: 'Use the picked cover',
    description: `Puts the cover option the user picked (fromBoardId) to work, in one undo step. With toBoardId: replaces that carousel's cover and closing slide (parts: ['cover'] or ['closer'] for one of them); its photo slides are untouched, and it refuses if the user edited the slide being replaced, unless they agreed (replaceEdited: true), or if a layer there runs onto the next slide. Without toBoardId: starts the post, a new row with this cover first, its closing slide last and empty slides between (slides = how many in all, default 8; empty lists the ones to fill). To mix, e.g. "B's cover with C's closer": use B, then C with parts: ['closer'] into the same row. The option rows stay. Only the user picks: wait for their word or a picked status (spread_get_feedback).`,
    inputSchema: {
      fromBoardId: z.string().describe('The picked option.'),
      toBoardId: z.string().optional().describe('The carousel to put it into. Leave out to start the post from it.'),
      parts: z.array(z.enum(['cover', 'closer'])).optional().describe('Default: both.'),
      slides: z.number().int().min(2).max(20).optional().describe('Without toBoardId: slides in the new post (default 8).'),
      name: z.string().optional().describe('Without toBoardId: the new row name.'),
      note: z.string().optional(),
      replaceEdited: z.boolean().optional(),
    },
  },
  passthrough('use_cover'),
);

tool(
  'spread_activate_board',
  {
    title: 'Activate board',
    description: 'Makes a board the active one (the app highlights it and fits it in view). Tools called without boardId then act on it. Useful to point the user at the row you are talking about. Returns { activeBoardId }.',
    inputSchema: { boardId: z.string().describe('Board id to activate.') },
  },
  passthrough('activate_board'),
);

tool(
  'spread_create_board',
  {
    title: 'Create board',
    description: `Adds a new, empty board as a row — right after afterBoardId, or at the bottom when omitted — and makes it active. kind 'carousel' (default; slideWidth/slideHeight default 1080×1350, slideCount default 3), 'email' (600px wide, height grows with content; slide size params ignored) or 'document' (pages: preset 'letter' 612×792 by default, or slideWidth/slideHeight in pt; pageCount; margins in pt, default 54 = 0.75in; baseline grid step in pt, 0 = off). Document units are points (72/in): fontSize 10 = 10pt. Screen sizes work too (e.g. 1584×396 for a LinkedIn banner): units then map 1:1 to PNG pixels at 1x. The shared photo tray carries over. Use this for a genuinely different design; for variations of an existing one prefer spread_duplicate_board. Always give a name and, for a variation or alternative, a note. Returns { boardId, boards }.
${BOARDS_SHORT}`,
    inputSchema: {
      kind: z.enum(['carousel', 'email', 'document']).optional(),
      name: z.string().optional(),
      preset: z.enum(['letter', 'legal', 'tabloid', 'a5', 'a4', 'a3', 'poster-18x24', 'poster-24x36', 'business-card', 'presentation', 'instagram-post', 'story', 'linkedin-post', 'linkedin-banner', 'x-header', 'youtube-thumbnail']).optional().describe("Document page size (kind 'document'). Print presets are in points; screen presets in px."),
      landscape: z.boolean().optional().describe('Document: swap the preset to landscape.'),
      units: z.enum(['pt', 'px']).optional().describe("Document units: 'pt' for print (default; PDF page = size/72 in), 'px' for screen (default for screen presets)."),
      pageCount: z.number().int().min(1).max(40).optional().describe('Document: number of pages (default 1).'),
      margins: z.union([z.number(), z.object({ t: z.number().optional(), r: z.number().optional(), b: z.number().optional(), l: z.number().optional() })]).optional().describe('Document margins in pt (one number for all sides).'),
      baseline: z.number().optional().describe('Document baseline grid step in pt (e.g. 4 or 6). Text tops and gaps should land on multiples of it; spread_lint checks.'),
      note: z.string().optional().describe('One or two sentences explaining the idea of this board.'),
      slideWidth: z.number().optional(),
      slideHeight: z.number().optional(),
      slideCount: z.number().int().min(1).max(40).optional(),
      background: z.string().optional().describe("Board background color, e.g. '#FFFFFF'."),
      afterBoardId: z.string().optional().describe('Insert the new row right after this board.'),
      tags: z.array(z.string()).optional().describe('The series this row belongs to, e.g. ["listing"]: match earlier rows of the same series.'),
    },
  },
  passthrough('create_board'),
);

tool(
  'spread_duplicate_board',
  {
    title: 'Duplicate board (make variations)',
    description: `Copies a board (boardId, default the active one) count times (1–10). Copies land as rows directly below the source, in order, and the last copy becomes active. For takes on a direction prefer spread_make_variants (copies AND restyles in one call without moving the user's focus); use this for a plain copy. Copies share the photo tray; every layer gets a NEW id but keeps its key — address layers by key, or call spread_get_state {boardId} on each copy for ids.
Name each copy for its direction (names[i], e.g. "B — Collage, Bebas + Inter, warm") and ALWAYS give each a note (notes[i]) explaining the idea in one or two sentences — the user compares rows by these notes. For a single copy you may use name/note instead of names/notes. Returns { boardIds (in row order), boards }.`,
    inputSchema: {
      boardId: z.string().optional().describe('Board to copy (default: the active board).'),
      count: z.number().int().min(1).max(10).optional().describe('Number of copies (default 1).'),
      name: z.string().optional().describe('Name for a single copy.'),
      note: z.string().optional().describe('Note for a single copy.'),
      names: z.array(z.string()).optional().describe('One name per copy, in order.'),
      notes: z.array(z.string()).optional().describe('One note per copy, in order.'),
      tags: z.array(z.string()).optional().describe("Tags for every copy (default: the source row's tags)."),
    },
  },
  passthrough('duplicate_board'),
);

tool(
  'spread_update_board',
  {
    title: 'Rename board / edit note / set status / mark done',
    description: "Sets a board's name, note, status, and for email boards the subject, preheader, link tracking, pictures' own web addresses (imageUrls), the sending tool (platform) and the phone layout (phoneLayout) (boardId, default the active board). Update the note whenever you change a variation's direction so it still describes what the row shows. status: 'picked' | 'rejected' | null. Set status only when the user tells you to (\"go with C\" → picked, \"drop B\" → rejected, shown as Set aside). finished: true marks the row done, as the user's own export of the whole piece does: it keeps your tools off the design and saves it to the library as a reference (why = what makes it good, in the user's words). Use it ONLY when the user says it's done (\"we're done with C\"), never on your own judgment or because you exported it. finished: false is refused: the user opens a done row by editing it. tags replaces the row's tags (lowercase, at most 8; [] clears them); they are metadata, so a done row can be tagged. Tags name the series a row belongs to (e.g. 'listing', 'sf-monthly'): when starting a new piece in a big project, look up earlier done rows of the same series with spread_list_boards { finished: true, tag } and tag the new row to match. On a done row only name, note, tags, finished and, for email boards, imageUrls, platform and phoneLayout are accepted (they say how it's sent, not what it shows). Returns { boards } (and { finished, referenceId } when marking it done).",
    inputSchema: {
      boardId,
      name: z.string().optional(),
      note: z.string().optional(),
      tags: z.array(z.string()).optional().describe('Replaces the row\'s tags, e.g. ["listing", "pac heights"]. [] clears them. Allowed on a done row.'),
      status: z.enum(['picked', 'rejected']).nullable().optional().describe("'picked', 'rejected', or null to clear."),
      caption: z.string().nullable().optional().describe('The words that go up with the post, kept on the row: shown in Preview and the right panel, saved as <prefix>-caption.txt beside the exported slides. Plain text with line breaks. The answer lists problems (too long, a "#306" that would become a hashtag, a rent or address that is not the listing\'s). null or "" clears it. Allowed on a done row.'),
      statusReason: z.string().nullable().optional().describe('Why the user picked it or set it aside, in their words. Normally the user sets this in the row header.'),
      finished: z.boolean().optional().describe('true: mark the row done and save it to the library. Only when the user says so. false is refused: the user opens a done row by editing it.'),
      why: z.string().optional().describe('With finished: true, what makes it good, in the user\'s words (saved on the library reference).'),
      subject: z.string().optional().describe('Email boards: the subject line (under ~60 characters; also the HTML title).'),
      preheader: z.string().optional().describe('Email boards: the inbox preview text after the subject (40–90 characters, not repeating the subject).'),
      tracking: z.string().optional().describe('Email boards: tags added to every web link at export, e.g. "utm_source=newsletter&utm_campaign=october". Layers keep their plain URLs; tags a URL already has, mailto:, tel:, placeholders and unsubscribe links are left alone. "" clears it.'),
      imageUrls: z.record(z.string().nullable()).optional().describe("Email boards: pictures' own web addresses, { nodeId: 'https://…' }, merged into the saved ones (\"\" or null clears one). They win over the board's picture hosting, and those pictures aren't rendered, uploaded or written to the export folder. Must be full public https addresses (not Drive/Dropbox share links). The user sets the same thing in the right panel's Web address field."),
      phoneLayout: z.enum(['same', 'stack']).nullable().optional().describe("Email boards: how it lays out on phones. 'same' (the default; null clears to it): every row keeps its desktop layout, shrunk to the screen. 'stack': rows set to stack (phoneStack 'stack' or an older [stack] tag) go one under another. Fine on a done row. Use 'stack' only when the user asks."),
      platform: z.enum(['rentcafe', 'other']).nullable().optional().describe("Email boards: the tool that sends it. 'rentcafe': RentCafe adds the unsubscribe link and mailing address (the send check stops flagging them) and the Export window offers Copy for RentCafe. null clears it."),
    },
  },
  passthrough('update_board', 120_000),
);

tool(
  'spread_get_feedback',
  {
    title: 'Get user feedback (picks, set aside, done, selection, hand edits)',
    description: `What the user has said with the mouse since your last change. Call this FIRST on every follow-up turn of an ideation loop, before changing anything. Returns { activeBoardId, selection: [{ id, key, name, type, text }] (layers selected on the active row — what "this" means), boards: [{ id, row (1-based; letter A = row 1), letter, name, note, tags? (when it has any), status ('picked'|'rejected'|null), statusReason, finishedAt (ISO date or null: a done row is locked; its handEdits are the lessons to save as design notes), createdAt, claudeLastEditedAt, userEditsSinceClaude, userTouched: [{ id, key, name, type, text }], handEdits: ['“Title block”: Gap 16 → 12', …] (the net changes the user made by hand since your last edit) }] }. With 12 rows or fewer, boards lists every row. With more, boards lists the active row and every row whose status, finish, reason or hand edits changed since your last change (before your first change in this session: rows hand-edited this session and picked or done rows among the 10 newest), plus boardCount, others { rows, picked, rejected, finished, withHandEdits } counting the rows not listed, and note. boardIds: [...] lists exactly those rows (plus the active one); all: true lists every row.
Rules: treat picked rows as the direction to push; leave rejected rows (set aside) alone unless asked; never edit a done row (duplicate it instead); never overwrite a userTouched layer (or redo a row with userEditsSinceClaude > 0) without asking. Learn from hand edits — e.g. if the user moved the price on B, offer to apply that to the other rows; when a row is done, save what they teach with spread_add_design_notes. Read-only: does not move the user's focus.`,
    inputSchema: {
      boardIds: z.array(z.string()).optional().describe('Rows to report on (the active row is always included). Use it for a done row whose handEdits you want, or rows the user names.'),
      all: z.boolean().optional().describe('true: every row, as in a small project. Large on a big project.'),
    },
    annotations: { readOnlyHint: true },
  },
  passthrough('get_feedback'),
);

tool(
  'spread_taste',
  {
    title: "Read the user's measured taste",
    description: `What the user likes, measured. Spread fingerprints every row they get done, pick or set aside, across all their projects (lead size and lead ÷ body ratio, smallest text, things and words per slide, how much is under text or photos, accent colors, typefaces, body line height, all-caps, centered text, tightest margin), and matches the reasons they give ("Too busy", "Type too small", their own words) to those numbers. Returns { kind, profile: { liked, rejected, size (the shape it narrowed to, when there are 3+ liked rows of it), ranges: [{ metric, label, median, low, high }] (the middle half of what they liked), reasons: [{ reason, verdict 'liked'|'rejected', rows, differs: [{ label, value, versus, direction }] }] (what rows given that reason measure, against the rest), summary: [plain lines] }, rows }. With boardId (or no kind: the active row) it also measures that row and returns draft (its numbers) and gaps (where it sits outside their liked range, each with the fix and the matching reject reason, if any). Call it in "read the room" before proposing directions (with kind), and on a draft before showing it; lint's 'taste' rule reports the same gaps. Fewer than 3 liked rows of a kind: the profile says so and judges nothing. Read-only.`,
    inputSchema: {
      boardId: z.string().optional().describe('A row to measure against the profile (default: the active row, unless kind is given).'),
      kind: z.enum(['carousel', 'email', 'document']).optional().describe('The profile for a medium, without judging a row.'),
      size: z.string().optional().describe('With kind: narrow to one shape, e.g. "1080x1350".'),
    },
    annotations: { readOnlyHint: true },
  },
  passthrough('taste'),
);

tool(
  'spread_make_formats',
  {
    title: 'Make other formats from a carousel (Story, Reel cover, email header)',
    description: `One idea, every format: reads a carousel (boardId, default the active row; a done row is fine, it isn't changed) as an idea per slide (its words and what each is for: eyebrow, headline, subhead, body, cta…; the main photo and where its subject sits; a card or scrim; the colors) and lays it out again, as new rows right below it, on each format's own spacing scale instead of shrinking it:
- story: 1080×1920, one frame per slide (slides picks which), copy kept clear of the top 256px, bottom 384px and the lower right buttons; split layouts give the photo what the copy leaves. A photo never fills more than stays sharp: one too short for 1920px fills a band on the copy's side (notes say so).
- reel-cover: 1080×1920, the cover's heading only (eyebrow, headline, subhead), scaled up so the headline reads in the profile grid, inside the feed and grid crops.
- email-header: a 600px email with a header section (a 3:2 photo, eyebrow, headline, one line and a button), the carousel's type proportions, case, weight and emphasis at email sizes, inbox-safe fonts (Georgia/Arial when the carousel's aren't in inboxes), subject and preheader filled from the headline. The button links to link if given, else the carousel's call-to-action link, another link on it, an address in its copy or note, or the post's Instagram link (notes say which). intoBoardId puts the section into an existing email instead (after its masthead, or at index).
Each new crop is centered on the photo's subject.
Page counters, "swipe" hints and decoration are left out (listed in notes). New rows carry the source's tags plus the format's and adaptedFrom. Returns { from, created: [{ format, boardId, name, size, slides, notes? }], boards }. Each row is a first layout: lint it, render it with view 'phone' ('grid' for a Reel cover) and fix what they find, then show the user. Reach for it when a carousel is picked or finished and the user wants it on Stories, as a Reel cover or in the next e-blast.`,
    inputSchema: {
      boardId: z.string().optional().describe('The carousel to adapt (default: the active row).'),
      formats: z.array(z.enum(['story', 'reel-cover', 'email-header'])).optional().describe('Which formats (default: all three).'),
      slides: z.array(z.number().int()).optional().describe('0-based slides: which ones a Story uses (default all); a Reel cover and email header use the first given (default the cover, 0).'),
      intoBoardId: z.string().optional().describe("With formats ['email-header']: an email board to put the header section into, instead of a new row."),
      index: z.number().int().optional().describe('With intoBoardId: where in the email the section goes (default: after the masthead).'),
      name: z.string().optional().describe('Name for the new row, when making one format.'),
      link: z.string().optional().describe("The email header button's link (the listing or event page). Default: found on the carousel, see above."),
    },
  },
  passthrough('make_formats'),
);

tool(
  'spread_record_performance',
  {
    title: "Record a post's Instagram numbers",
    description: `Puts how a post did on Instagram onto the row it was made from (boardId, default the active row): reach (accounts reached), views, likes, comments, saves, shares, follows, postedAt (ISO date) and url, given as fields, or paste: the insights text the user copied from Instagram or Meta Business Suite ("Accounts reached 3,204 · Saves 96 · Shares 41", one per line, "3.2K" and "1,204" are read). Fields given win over what the paste says. Numbers added later (a week on) replace the earlier ones; fields not given stay. clear: true removes them. Works on done rows (it isn't design). There's no Instagram login: only what the user gives you. Returns { numbers, line, keepRate (saved or shared ÷ reach), readFromPaste? }. Use it when the user pastes or tells you a post's numbers; say which row they went on.`,
    inputSchema: {
      boardId: z.string().optional().describe('The row that was posted (default: the active row).'),
      paste: z.string().optional().describe('Insights text as the user copied it.'),
      reach: z.number().optional(),
      views: z.number().optional(),
      likes: z.number().optional(),
      comments: z.number().optional(),
      saves: z.number().optional(),
      shares: z.number().optional(),
      follows: z.number().optional(),
      postedAt: z.string().optional().describe('When it went up, e.g. "2026-12-01".'),
      url: z.string().optional().describe("The post's address."),
      clear: z.boolean().optional().describe('true: remove the numbers from the row.'),
    },
  },
  passthrough('record_performance'),
);

tool(
  'spread_performance',
  {
    title: 'What performs (posts ranked by saves and shares)',
    description: `Every post the user has given numbers (spread_record_performance, or the row menu's Add Instagram numbers…), across all projects, ranked by how many of the people reached saved or shared it. Returns { posts, ranked, top: [{ boardId, project, boardName, tags, size, postedAt, reach, saves, shares, keepRate, engagement, line }], bottom, byTag: [{ tag, posts, medianKeepRate }] (series and formats with 2+ posts, best first), patterns: [{ metric, better, rest, line }] (how the better half of posts measure against the rest, with 4+ ranked posts: lead size, words per slide, photo cover…), recentBest (the best post of the last days, default 7, widening to 14 then 30, with why: what stands out), summary }. Call it before a weekly or series post and start from recentBest: open its project, read its row and build the new one in its direction (its layout, type and photo treatment, not its words), and say in one line that this is what did best last week and why. Use the series in byTag and the patterns alongside spread_taste: taste is what the user likes, this is what their audience keeps. Filters: kind, tag. Read-only.`,
    inputSchema: {
      kind: z.enum(['carousel', 'email', 'document']).optional(),
      tag: z.string().optional().describe('Only posts with this tag (a series, e.g. "daily socials", or a format, "story").'),
      days: z.number().optional().describe('How far back recentBest looks (default 7).'),
    },
    annotations: { readOnlyHint: true },
  },
  passthrough('performance'),
);

const changeSpec = z
  .object({ key: z.string().optional(), id: z.string().optional() })
  .passthrough()
  .describe('{ key | id, ...props }: a NODE SPEC patch. key hits every layer with that key on the copy; id = a layer id from the SOURCE board (remapped to the copy).');

tool(
  'spread_make_variants',
  {
    title: 'Make variations (ideation batch)',
    description: `Makes takes on ONE direction: copies a source board (boardId, default the active one) once per variant and restyles each copy, all in one call. Copies land as rows directly below the source, in order. The user's active row and selection are untouched; each variant is one undo step.
Per variant, applied in this order: name + note → arrange (re-lays out the copy's existing photos in place: mode 'one-per-slide'|'panorama'|'collage'|'brick', gap, margin, radius, slides; keys, crops and text survive. The slide count becomes what the layout needs (or slides). Captions inside a photo on a middle slide follow that photo; layers on the last slide (price, CTA) move to the new last slide with its background; everything else keeps its slide. Still render and check: a new layout can put type over a busy area) → changes (patches addressed by key, or by source-board id) → add (new layers, NODE SPECs, may carry keys).
Build the base with keyed layers first (headline, subhead, price, cta, photo-1…), then vary on purpose: layout, type pairing, color, crop emphasis, text placement. Name rows "<idea in 2–4 words>" (e.g. "Brick, Fraunces, warm"); note = one sentence of intent + one of the tradeoff.
Returns { boardIds, boards: [{ boardId, row, letter, name }], missing: [{ boardId, variant, refs }] } — missing lists keys/ids that matched nothing (fix with spread_update_nodes {boardId}). Follow with spread_render_overview.
${LAYERS}`,
    inputSchema: {
      boardId: z.string().optional().describe('Source board (default: the active board). It is not modified.'),
      variants: z
        .array(
          z.object({
            name: z.string().describe('Row name, e.g. "Collage, Bebas + Inter, warm".'),
            note: z.string().describe('Intent + tradeoff, one sentence each.'),
            arrange: z
              .object({
                mode: z.enum(['one-per-slide', 'panorama', 'collage', 'brick']),
                gap: z.number().optional(),
                margin: z.number().optional(),
                radius: z.number().optional(),
                slides: z.number().int().min(1).max(20).optional().describe('Target slide count (panorama, collage, brick). Default: what the photos need.'),
              })
              .optional(),
            changes: z.array(changeSpec).optional(),
            add: z.array(nodeSpec).optional(),
          }),
        )
        .min(1)
        .max(10),
    },
  },
  passthrough('make_variants', 180_000),
);

tool(
  'spread_delete_board',
  {
    title: 'Delete board',
    description: "Deletes a board (row) and its layers; the shared photo tray is kept. The last remaining board can't be deleted, and a done row is refused (only the user can delete it). Undoable in the app, but confirm with the user before deleting a row they made or edited by hand. Returns { boards }.",
    inputSchema: { boardId: z.string().describe('Board id to delete.') },
    annotations: { destructiveHint: true },
  },
  passthrough('delete_board'),
);

tool(
  'spread_render_overview',
  {
    title: 'Render rows overview (compare variations)',
    description: `Renders each board as one full-strip image (all slides side by side) so you can compare variations at a glance — use it after building a set of variations to self-review (consistency, which rows are weak or too similar), and to show the user what each row looks like. boardIds = the rows to render. Without it: every row when the project has 8 or fewer; otherwise the active row and its neighbours, 8 rows in all, and the result says which rows and how many there are (pass boardIds for others; spread_list_boards finds them). maxSide = longest side of each image in px (default 2000; use ~1400 when comparing many rows, render single slides with spread_render_slides for fine type). Each image is preceded by "Row <letter> (n) — name — [status] — note — boardId".`,
    inputSchema: {
      boardIds: z.array(z.string()).optional(),
      maxSide: z.number().int().min(200).max(4000).optional(),
    },
    annotations: { readOnlyHint: true },
  },
  handle(async (args) => {
    const r = await rpc('render_overview', args, 300_000);
    const images = r?.images ?? [];
    // Each image carries its own row index and status (older apps didn't: fall back to the order).
    const content = [{ type: 'text', text: `Rendered ${images.length} board(s)${r?.boardCount ? ` of ${r.boardCount}` : ''}.${r?.note ? ` ${r.note}` : ''}` }];
    images.forEach((img, i) => {
      const idx = typeof img.index === 'number' && img.index >= 0 ? img.index : i;
      const note = img.note ? img.note : '(no note)';
      const status = img.finished ? ' [finished]' : img.status ? ` [${img.status}]` : '';
      content.push({ type: 'text', text: `Row ${rowLetter(idx)} (${idx + 1}) — ${img.name}${status} — ${note} — ${img.boardId} (${img.slideCount} slide${img.slideCount === 1 ? '' : 's'}, ${img.width}×${img.height})` });
      content.push({ type: 'image', data: img.base64, mimeType: img.mime ?? 'image/jpeg' });
    });
    return { content };
  }),
);

tool(
  'spread_import_photos',
  {
    title: 'Import photos / folders',
    description: `Imports image files and/or whole folders (recursive), and/or images from web links (urls), into the Spread photo tray, plus font files (.ttf/.otf/.woff/.woff2), which become usable fontFamily values. Use absolute paths — e.g. the folder of listing photos another skill produced. Returns { assetIds (in natural filename order), fonts (family names), skipped (unsupported files) }. iPhone HEIC photos are converted to JPEG automatically. The tray is shared by every board, so import once and reuse the same assetIds on all variations. Importing does NOT place photos on slides or show them to you: LOOK at them with spread_view_photos, then follow with spread_arrange or spread_add_nodes (type:'image', assetId).`,
    inputSchema: {
      paths: z.array(z.string()).optional().describe('Absolute file or folder paths.'),
      urls: z.array(z.string()).optional().describe("Image links (https) to download into the tray, e.g. a venue's press photo. Each photo in the answer carries its url, so you can credit or check it. Only use pictures the user has the right to post."),
    },
  },
  passthrough('import_photos', 300_000),
);

tool(
  'spread_swap_photos',
  {
    title: 'Swap in a better photo set',
    description: `Replaces a row's photos with a better set of the SAME pictures (the high-res originals of a draft laid out with web photos, or the retouched versions) in one step. Each photo is matched by what it shows, not its file name, and every layer keeps showing the same part of it, even when the new file has another shape (3:2 originals of 16:9 crops), so never re-crop or place photos again by hand for this. Pass the new set as paths (files or folders), urls and/or photos (already in the tray: ids, names, '#n'); with none of them it looks through the project's own tray for larger copies.
Clear matches go in at once (swapped). lookFirst: alike but not surely the same picture; look at both with spread_view_photos, then call again with pairs: { '#old': '#new' }. notSharper: the new copy is smaller, so the old one stays. noMatch: nothing like it in the new set; tell the user. alsoOnRows: other rows with the same old photos; allRows: true swaps them everywhere. pairs also forces a different picture into a slot (it is then cropped around its own subject). Done rows are refused. Render the slides afterwards and look.`,
    inputSchema: {
      boardId,
      paths: z.array(z.string()).optional().describe('Absolute file or folder paths of the new set.'),
      urls: z.array(z.string()).optional().describe('Image links of the new set.'),
      photos: z.array(z.string()).optional().describe("New photos already in the tray: ids, file names or '#n'."),
      pairs: z.record(z.string()).optional().describe("Exact swaps you have looked at: { '#old': '#new' } (ids, names or '#n'). Only these are forced; the rest is still matched when a set is given."),
      allRows: z.boolean().optional().describe('true: also swap them on every other unfinished row that shows the same old photos.'),
      preview: z.boolean().optional().describe('Only report the matches; change nothing on the row (new files still go in the tray).'),
    },
    annotations: { openWorldHint: true },
  },
  passthrough('swap_photos', 300_000),
);

tool(
  'spread_use_listing',
  {
    title: 'Read a listing link / fill a row from it',
    description: `Reads ONE listing page (a rental site's /listing/… link) and returns its facts: address, unit, price, beds, baths, sqft, neighborhood, features of the unit and the building, about (the page's own paragraph), available; inWords (the same in house style for a facts slide: "$6,300/month", "Washer/dryer, dishwasher, patio"); and brings its photos into the tray at the largest size the site has, in page order (photos, with numbers; floorPlan marked). Use it at the start of any single-listing post or e-blast instead of reading the page and typing facts yourself.
fill: true also puts the facts on the row. The row must be about one listing: usually a copy of the user's last good post (copy: true makes that copy, named after the listing; a done row always needs it). It changes the facts table (Rent, Size, In the unit, Building, Pets), the address, the rent, bed and bath counts, and the link, and answers with changed, stillToWrite (words that may still be about the old apartment: hooks, neighborhood lines; rewrite them from the facts), notOnThePage (left as it was: ask, don't guess) and oldPhotosStillOn. Then LOOK at the new photos (spread_view_photos) and place the best ones yourself; placePhotos: true drops them in page order, for a rough start only.
Without a url it reads the row's saved listing again: sinceLastRead says what changed (rent, availability). Do that before exporting a post made on an earlier day. For several listings: spread_fill_listing_cards (email cards) or spread_fill_slides.`,
    inputSchema: {
      boardId,
      url: z.string().optional().describe("The listing page. Omit to read the row's own listing again."),
      fill: z.boolean().optional().describe('true: put the facts on the row. Default: only read and report.'),
      copy: z.boolean().optional().describe('With fill: fill a copy of the row and leave the row alone. The answer has its boardId.'),
      photos: z.boolean().optional().describe("Bring the listing's photos into the tray (default true; false when the row is already about this listing)."),
      placePhotos: z.boolean().optional().describe("With fill: put the photos where the old apartment's are, in page order."),
    },
    annotations: { openWorldHint: true },
  },
  passthrough('use_listing', 300_000),
);

tool(
  'spread_fill_slides',
  {
    title: 'Fill a carousel from a slide list',
    description: `Lays out a whole carousel (boardId, default the active one) from an ordered slide list in ONE step, using the board's own slides as templates: by default its first slide is the cover template, its second the item template and its last the CTA template (template overrides, 0-based). Each output slide copies its role's template slide (layers and background), then sets its words on the text layers whose key (or role) matches: headline, body, eyebrow, subhead, cta, caption, meta, plus any key in text { key: words }. photo (a tray asset id or name, or an https image link, which downloads first; null empties it) goes into the image layer keyed "photo" (or "photo-1"), else the slide's first image. Layers that cross a slide seam stay as they are. The board ends with exactly slides.length slides. Use it on a COPY of a series template row (spread_duplicate_board, or spread_create_from_template), never on the template itself. Template layers with no words given keep the template's text: the answer lists them per slide in unfilled (fix or confirm them), and words with no matching layer in noLayer. Follow with spread_lint and spread_render_slides, and LOOK: long headlines may need a smaller size. Returns { boardId, slideCount, slides: [{ n, role, from, filled, unfilled?, noLayer?, photo? }], downloaded? }.`,
    inputSchema: {
      boardId,
      slides: z
        .array(
          z.object({
            role: z.enum(['cover', 'item', 'cta']).optional().describe('Default: cover for the first, cta for the last (3+ slides), item between.'),
            headline: z.string().optional(),
            body: z.string().optional(),
            eyebrow: z.string().optional(),
            subhead: z.string().optional(),
            cta: z.string().optional(),
            caption: z.string().optional(),
            meta: z.string().optional(),
            text: z.record(z.string()).optional().describe('Any other keyed text layers: { "date": "Sat Dec 6", "where": "Ferry Building" }.'),
            photo: z.string().nullable().optional().describe('Tray asset id or file name, or an https image link.'),
          }),
        )
        .min(1)
        .max(40),
      template: z.object({ cover: z.number().int().min(0).optional(), item: z.number().int().min(0).optional(), cta: z.number().int().min(0).optional() }).optional().describe("Which of the board's current slides (0-based) is the template for each role."),
    },
  },
  passthrough('fill_slides', 300_000),
);

tool(
  'spread_arrange',
  {
    title: 'Auto-arrange photos across slides',
    description: `Lays photos out across slides in a seamless carousel pattern and sets the slide count to fit. Modes:
- 'one-per-slide': each photo full-bleed on its own slide.
- 'panorama': photos edge-to-edge in one continuous full-height row, scaled to fill whole slides — seams cut through photos (the classic SCRL look).
- 'collage': full-height tiles with a repeating wide/narrow/medium rhythm so seams land inside photos.
- 'brick': two rows, the second offset by half a slide — strong cross-seam continuity.
assetIds defaults to the whole tray (or the tray selection). gap/margin/radius are px. replace:true clears ALL existing layers on the board first (text too — re-add type afterwards); otherwise new slides are appended after the last one (an empty board is always replaced). Returns { slideCount, nodeIds }. After arranging, add text on top with spread_add_nodes and check with spread_render_slides.`,
    inputSchema: {
      mode: z.enum(['one-per-slide', 'panorama', 'collage', 'brick']),
      assetIds: z.array(z.string()).optional(),
      gap: z.number().optional().describe('Gap between photos in px (default 0).'),
      margin: z.number().optional().describe('Outer margin in px (default 0).'),
      radius: z.number().optional().describe('Corner radius in px (default 0).'),
      slides: z.number().int().min(1).max(20).optional().describe("Target slide count for panorama, collage and brick (photos widen or narrow to fill it). Default: what the photos naturally need — 8 landscape photos in panorama is about 15 slides, so pass this whenever the brief names a count. Ignored by 'one-per-slide'."),
      replace: z.boolean().optional().describe('Replace everything instead of appending.'),
      boardId,
    },
  },
  passthrough('arrange'),
);

tool(
  'spread_add_nodes',
  {
    title: 'Add layers',
    description: `Adds layers (stack, text, image, rect, ellipse, frame) to a board (active, or boardId), top-most last, in one undo step. Optional parentId adds them inside that frame (coordinates then relative to the frame; ignored if it uses auto layout). A stack spec compiles to an auto layout frame: with gap 'auto' (the default) the gap comes from the children's roles, and unlike children are nested into media / copy (heading + body) / action stacks, each level further apart than the one inside it. place anchors a top-level stack to a slide corner or edge (inset default: the page role, or a document's own page margins) once, at creation, from its measured size: a later text change grows it away from that corner, so re-send place with spread_update_nodes to re-anchor. A raw gap or padding number off the board's scale snaps to the nearest step. On carousel and document boards, two or more loose top-level text layers (or text and frames) from this call on the same slide are wrapped into a stack that keeps their hierarchy; mark a layer free to leave it loose. spacing: 'free' keeps raw values and loose layers exactly as sent. Returns { ids (in order), allIds, tree, snapped?, nested?, wrapped?, notes? }.
${LAYERS}
Design tips: build type as stacks with roles, nested so the spacing shows what belongs together (the eyebrow related to its headline, the body a group away, the CTA further still), and anchor each top-level stack with place so it keeps the page inset (64 on a 1080 slide). Give pictures x/y and mark them free. Avoid putting words across a seam unless the split is intentional (then free: 'seam'). Put a linear-gradient rect (free: 'overlay') between a photo and white text for legibility. Run spread_lint after building and fix every spacing warning.`,
    inputSchema: {
      nodes: z.array(nodeSpec).min(1),
      parentId: z.string().optional().describe('Frame id to add into.'),
      spacing: z.enum(['free']).optional().describe("'free': keep off-scale gap/padding numbers as sent and leave loose layers unwrapped (for a deliberate exception)."),
      boardId,
    },
  },
  passthrough('add_nodes'),
);

tool(
  'spread_update_nodes',
  {
    title: 'Update layers',
    description: `Patches existing layers on one board (active, or boardId — ids are per board): updates = [{ id | key, ...props }]. A key patches every layer with that key on the board. Any NODE SPEC prop can be patched (x, y, w, h, text, fontSize, fill, crop, adjust, layout, ...). Nested objects (padding, crop, adjust, shadow, fill) are replaced wholesale — send the full object. Setting w/h on a 'hug' axis has no effect until you set sizingH/sizingV to 'fixed'. Email phone layout: { id, phoneStack: 'stack' | 'side-by-side' | null } on a row, { id, phoneFullWidth: true } on a photo or a frame holding one. gap and padding take numbers or role names; a partial padding object keeps the other sides. A raw gap or padding number off the board's scale snaps to the nearest step, except on layers the user edited by hand or with spacing: 'free'. place { slide, at, inset? } on a top-level frame or stack re-anchors it to a slide corner or edge from its current size (not on email boards). Returns { updated, missing (refs that matched nothing), tree (compact structure of what changed), snapped?, notes? }. One call = one undo step for the user.
${LAYERS}`,
    inputSchema: {
      updates: z.array(z.object({ id: z.string().optional(), key: z.string().optional() }).passthrough()).min(1).describe('[{ id | key, ...props }]'),
      spacing: z.enum(['free']).optional().describe("'free': keep off-scale gap/padding numbers as sent."),
      boardId,
    },
  },
  passthrough('update_nodes'),
);

tool(
  'spread_delete_nodes',
  {
    title: 'Delete layers',
    description: 'Deletes layers by id and/or key on one board (active, or boardId; a key deletes every layer with that key; deleting a frame deletes its children). Photos stay in the tray. To remove a whole row use spread_delete_board. Returns { deleted }.',
    inputSchema: { ids: z.array(z.string()).optional(), keys: z.array(z.string()).optional().describe('Layer keys, e.g. ["subhead"].'), boardId },
    annotations: { destructiveHint: true },
  },
  passthrough('delete_nodes'),
);

tool(
  'spread_set_document',
  {
    title: 'Set document settings',
    description: `Changes one board's settings (active, or boardId): name (also the default export filename prefix), slideWidth/slideHeight (presets: 1080×1350 portrait 4:5 [default], 1080×1440 tall 3:4, 1080×1080 square, 1080×1920 story 9:16, 1080×566 landscape), slideCount (1–40; removing slides drops them from the end), background (color), slideBackgrounds (per-slide color overrides by index, null = use the board background — e.g. a dark finale: [null, null, null, null, null, null, '#1F2A24']), grid ({ visible, columns: {count, gutter, margin}, rows: {count, gutter, margin}, color }). Changing slide size does not move existing layers. Returns a state summary.`,
    inputSchema: {
      name: z.string().optional(),
      slideWidth: z.number().optional(),
      slideHeight: z.number().optional(),
      slideCount: z.number().int().optional(),
      background: z.string().optional(),
      slideBackgrounds: z.array(z.string().nullable()).optional().describe('Per-slide background colors by slide index; null keeps the board background.'),
      margins: z.union([z.number(), z.object({ t: z.number().optional(), r: z.number().optional(), b: z.number().optional(), l: z.number().optional() })]).optional().describe('Document boards: page margins in pt.'),
      baseline: z.number().optional().describe('Document boards: baseline grid step in pt (0 = off).'),
      spaceUnit: z.number().nullable().optional().describe("Base unit of this board's spacing scale (steps are 0, ½, 1, 2, 3, 4, 6, 8, 12, 16, 24 units), e.g. 2 for a dense resume. null = decided by the board's size (4 at 600 wide, 8 at 1080)."),
      grid: z.object({}).passthrough().optional(),
      boardId,
    },
  },
  passthrough('set_document'),
);

tool(
  'spread_select',
  {
    title: 'Select layers',
    description: 'Selects layers on a board (active, or boardId; pass [] to clear) and zooms to them — useful to point the user at something you want them to tweak by hand.',
    inputSchema: { ids: z.array(z.string()), boardId },
  },
  passthrough('select'),
);

tool(
  'spread_render_slides',
  {
    title: 'Render slides (look at your work)',
    description: `Renders slides of one board (active, or boardId) to JPEG images and returns them so you can SEE the result. To compare whole rows use spread_render_overview. Always render after laying out and before exporting: check text legibility and contrast, safe margins, awkward words or faces cut by a seam, crop focal points, alignment across slides. slides = 0-based indices (default all); scale defaults to 0.4 (432px wide for a 1080 slide) — use 0.6–1 to inspect fine typography. Rendering every slide of a long carousel at high scale is large; render a subset when iterating.
view = how to look, one designer's question each (the answer says what to look for): 'normal' (default); 'squint' (blurred: whatever still stands out is the real hierarchy, so the slide's one job should win); 'grayscale' (color removed: the lead must still be the strongest light-against-dark contrast, and text must stand clear of what's behind it); 'phone' (the size a phone shows it, ~390pt wide, or 375 for email: every word you need must still be readable); 'grid' (the cover as a profile-grid tile, center 3:4 crop ~130pt wide; slide 1 unless slides are given). The critic pass on a new design is normal + squint + phone; add grayscale when color carries contrast, grid for a cover.`,
    inputSchema: {
      slides: z.array(z.number().int().min(0)).optional(),
      scale: z.number().min(0.1).max(1).optional(),
      view: z.enum(['normal', 'squint', 'grayscale', 'phone', 'grid']).optional(),
      boardId,
    },
    annotations: { readOnlyHint: true },
  },
  handle(async (args) => {
    const r = await rpc('render_slides', args, 180_000);
    const images = r?.images ?? [];
    const view = r?.view && r.view !== 'normal' ? ` in the ${r.view} view` : '';
    const content = [{ type: 'text', text: `Rendered ${images.length} slide(s)${view}: ${images.map((i) => i.index + 1).join(', ')} (1-based slide numbers, shown in order).${r?.look ? ` Look for: ${r.look}` : ''}` }];
    for (const img of images) {
      content.push({ type: 'text', text: `Slide ${img.index + 1}` });
      content.push({ type: 'image', data: img.base64, mimeType: img.mime ?? 'image/jpeg' });
    }
    return { content };
  }),
);

tool(
  'spread_history',
  {
    title: 'See who changed what',
    description: "The project's change log, newest first: who made each change (you, for the user's hand edits, or claude, with the tool in via), when, on which board, and what it was in plain words. Use it when something looks unexpected (\"where did this effect come from?\") before guessing. Filter with boardId, layerId or key (a layer), who, or query (words in the change, like 'Riso'). limit defaults to 30. Returns { total, entries: [{ at, ago, who, via?, boardId, boardName, undo?, lines: [{ layer?, what, layerId? }], more? }] }. It only knows changes made since it was added, and is kept with the project (the last 1000 changes). Read-only.",
    inputSchema: {
      boardId,
      layerId: z.string().optional(),
      key: z.string().optional(),
      who: z.enum(['you', 'claude']).optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(300).optional(),
    },
    annotations: { readOnlyHint: true },
  },
  passthrough('get_history'),
);

tool(
  'spread_set_overlay',
  {
    title: 'Set a board reference overlay',
    description: "Lays a past design over a board (active, or boardId) to compare against, for any board kind. It sits above the canvas, is saved with the board, and never reaches an export. Give one source: path (a PNG/JPG, or an .html email, photographed at 640px with its pictures found beside the file), fromBoardId (another board), or referenceId (a saved reference from spread_list_library). The picture is fitted to the board's width unless you pass scale. Call again without a source to adjust it: x, y (board px), scale (board px per picture px), opacity 0-1, mode ('fade', 'difference', 'changes'), visible. remove: true takes it off. Returns { overlay }.",
    inputSchema: {
      path: z.string().optional(),
      fromBoardId: z.string().optional(),
      referenceId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      scale: z.number().positive().optional(),
      opacity: z.number().min(0).max(1).optional(),
      mode: z.enum(['fade', 'difference', 'changes']).optional(),
      visible: z.boolean().optional(),
      remove: z.boolean().optional(),
      boardId,
    },
  },
  passthrough('set_overlay'),
);

tool(
  'spread_compare_overlay',
  {
    title: 'Measure a board against its reference',
    description: 'Compares a board (active, or boardId) with its reference from spread_set_overlay, pixel by pixel. Returns { summary, width, height, referenceHeight, changedPercent, uncoveredPercent, regionCount, regions: [{ x, y, w, h, percent, layers: [{ id, name }] }] (the 12 biggest, in board px), drift: [{ fromY, toY, shift }] (bands of the board that sit shift px lower than the reference, negative for higher) } plus a picture of the board with changes in magenta. A section that moved shows up in drift, so fix the drift from the top down before reading regions. Read-only.',
    inputSchema: { boardId },
    annotations: { readOnlyHint: true },
  },
  handle(async (args) => {
    const { images = [], ...r } = (await rpc('compare_overlay', args, 180_000)) ?? {};
    const content = [{ type: 'text', text: JSON.stringify(r) }];
    for (const img of images) content.push({ type: 'image', data: img.base64, mimeType: img.mime ?? 'image/jpeg' });
    return { content };
  }),
);

tool(
  'spread_export_slides',
  {
    title: 'Export slides',
    description: `Exports one board's slides (active, or boardId — e.g. the variation the user picked) as individual files ready to post (one file per slide, named <prefix>-01.png, -02, ...; prefix defaults to the board name, so pass a clean slug for variations). folder = absolute output folder (created if missing; default: the app asks/uses its last export folder — prefer passing a dated folder like ~/Pictures/Spread/2026-10-26-<post-name>). scale 1 = 1080px wide (Instagram native, the default for 1080-wide slides: Instagram displays 1080, so a bigger file only gets resized by Instagram and looks softer), 2 = 2160px (default for smaller boards; use it on 1080 slides only when the user asks for print or high-res files), 3 = 3240px. format 'png' (default) or 'jpeg'. slides = 0-based subset. A row with a caption also gets <prefix>-caption.txt (not with slides). Returns { folder, files }. Tell the user the folder path afterwards (they back exports up to Box/Monday).`,
    inputSchema: {
      folder: z.string().optional(),
      scale: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
      format: z.enum(['png', 'jpeg']).optional(),
      prefix: z.string().optional(),
      slides: z.array(z.number().int().min(0)).optional(),
      boardId,
    },
  },
  passthrough('export_slides', 300_000),
);

// ---------------------------------------------------------------------------
// Email boards (e-blasts)
// ---------------------------------------------------------------------------

const EMAIL = `EMAIL BOARDS: kind 'email', 600px wide, height grows with content. One root auto-layout column frame whose children are sections (frames named "Section / …"). Edit with the normal node tools (spread_update_nodes by id/key; spread_add_nodes with parentId = a section or the root). Facts in template copy are {{TOKENS}} — replace every one with real values (export warns about leftovers). For grids of similar cards (listings, events), build one card and fill the rest with spread_repeat. Name repeated type (Body, Section heading) with spread_save_styles so one change reaches every layer. Set a layer's link with the link prop on spread_add_nodes / spread_update_nodes, and check them all with spread_list_links. Tracking tags for every link go on the board (spread_update_board tracking). Older [link:URL] name tags still work; setting link replaces them. Phone layout is on the layers: phoneStack on a row ('stack' | 'side-by-side'; unset = rows of photos or cards stack) and phoneFullWidth on a photo (edge to edge on phones). Text inside a card should hug or fill, never a narrow fixed width (spread_lint flags narrow-text). Layer-name tags the compiler reads: [alt:…] (image alt text), [button], [raster] (flatten to a picture); older [stack]/[nostack] tags still work, but phoneStack wins. Images must be on public URLs. The board remembers where (the user sets it in the Links panel; spread_list_links shows it): export with host: 'wordpress' when that's the choice and WordPress is connected (Spread uploads them and fills in the URLs); a saved folder URL or per-picture URLs are used automatically; otherwise export once, the user uploads the image folder, then re-export with baseUrl (saved on the board from then on). A picture that's already online (a listing photo) gets its own address with spread_update_board imageUrls and is left out of the export. HTML is only handed out when every picture has a full web address. For RentCafe, set platform: 'rentcafe' (spread_update_board) once. The board carries the subject and preview text (spread_update_board subject/preheader); export uses them. spread_render_slides shows the canvas; spread_preview_email shows the real HTML on desktop and phone, with fallback fonts and with images off, so run it before export. To match a past email, lay it over the board with spread_set_overlay and measure with spread_compare_overlay instead of writing your own scripts.`;
const EMAIL_SHORT = `Before working on an email, read spread_guide 'eblast' (it ends with how email boards work). In short: one 600px column of sections; replace every {{TOKEN}}; links go in the link prop; pictures need public web addresses before the HTML is handed out; spread_preview_email shows the real HTML on desktop and phone.`;

const emailOpts = {
  baseUrl: z.string().optional().describe("Public https folder URL the exported pictures are uploaded to; src = baseUrl + exported file name. Saved on the board (picture hosting 'One folder URL'), so later exports, Copy HTML and the Export window use it too."),
  urls: z.record(z.string()).optional().describe("Pictures' own web addresses: { nodeId: 'https://…' } (\"\" clears one). Saved on the board (email.imageUrls); they win over any hosting and those pictures aren't rendered, uploaded or written out. Use for pictures already online, e.g. listing photos."),
  allowRelative: z.boolean().optional().describe('Return/write the HTML even when some pictures have no full web address (their src stays a bare file name). Only for a local draft preview; never paste that HTML into a sending tool.'),
  platform: z.enum(['rentcafe', 'other']).optional().describe("The tool that sends it, saved on the board (email.platform). 'rentcafe': RentCafe adds the unsubscribe link and mailing address, so those aren't flagged, and spread_export_email returns the final HTML with paste steps."),
  title: z.string().optional().describe("HTML <title> (default: the board's subject, else its name)."),
  preheader: z.string().optional().describe("Inbox preview text after the subject, 40–90 chars (default: the board's preheader)."),
  links: z.record(z.string()).optional().describe("Link overrides for this export only: { nodeId: href } (otherwise each layer's own link)."),
};

tool(
  'spread_list_email_templates',
  {
    title: 'List email templates and sections',
    description: `Lists email templates (whole emails) and sections (blocks you can insert): the user's saved ones first (ids start with saved:, prefer them: they're the house look), then the built-in ones. { templates: [{ id, name, description, saved? }], sections: [...] }.
${EMAIL_SHORT}`,
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  passthrough('list_email_templates'),
);

tool(
  'spread_create_email',
  {
    title: 'Create email board',
    description: `Adds an email board (row) below the active one from a template ('blank', a built-in id, or a saved:… id from spread_list_email_templates) and makes it active. photoIds = tray asset ids, used in order for the template's photo slots. Returns { boardId }. Then call spread_get_state {boardId} to find the {{TOKEN}} layers and fill them with spread_update_nodes.
${EMAIL_SHORT}`,
    inputSchema: {
      template: z.string().optional().describe("Template id, or 'blank' (default)."),
      name: z.string().optional(),
      note: z.string().optional(),
      photoIds: z.array(z.string()).optional(),
    },
  },
  passthrough('create_email'),
);

tool(
  'spread_add_email_section',
  {
    title: 'Add email section',
    description: 'Inserts a section (id from spread_list_email_templates sections) into an email board (active, or boardId) at index among the root\'s sections (0 = top; default = just above the footer, or the end if there is none). sectionId can be a saved:… section from spread_list_email_templates (the user\'s own). photoIds fill its photo slots in order. Returns { sectionId } (the new section frame).',
    inputSchema: {
      sectionId: z.string(),
      index: z.number().int().min(0).optional(),
      photoIds: z.array(z.string()).optional(),
      boardId,
    },
  },
  passthrough('add_email_section'),
);

tool(
  'spread_email_html',
  {
    title: 'Compile email HTML (check)',
    description: "Compiles an email board (active, or boardId) to inbox-safe HTML without writing files, so you can check it. On a done row baseUrl, host, urls and platform are all fine, since they only say how it's sent. Returns { ready, notReady?, missingAddresses?: [{ nodeId, fileName, name }], bytes, warnings, placeholders, images: [{ nodeId, fileName (the exported name), src (its web address, or null), alt, width, height }], platform, html }. ready means every picture has a full web address; otherwise html is null and notReady says how to fix it (pass allowRelative: true for a draft with bare file names, for reading only). With a saved folder URL the pictures are rendered to work out their names (pass the same scale you'll export with). baseUrl, urls and platform given here are saved on the board. Fix every warning you can (unfilled {{TOKENS}}, missing alt text, links to \"#\", no unsubscribe) and keep bytes under ~100 KB (Gmail clips at 102 KB).",
    inputSchema: { ...emailOpts, scale: z.number().min(1).max(3).optional(), maxChars: z.number().int().optional(), boardId },
    annotations: { readOnlyHint: true },
  },
  passthrough('email_html', 300_000),
);

tool(
  'spread_send_check',
  {
    title: 'Check an email is ready to send',
    description: "The five things that must be right before an email goes out, the same list the user sees pinned in the app: subject (and preview text), unsubscribe, mailing address, links and alt text. Returns { ready, toFix, checks: [{ id, level: 'ok'|'note'|'fix', title, detail, ids }] }, where ids are the layers each check is about. ready means nothing is at 'fix'. The address check reads the footer, or a layer named 'Mailing address'. live: true also runs the Live check the user can run from the checklist (desktop app only, takes a few seconds): loads every picture address in the compiled email (must answer 200 with an image), opens every web link, compares each listing card's unit and street numbers with its linked page (flags only real conflicts, e.g. card says Unit 403, page says Unit 203), and flags photos cut down a lot by their frame or hosted at a different shape than their frame. Adds live: { ready, summary: { pictures, links, shapes }, counts, problems: [{ group: 'pictures'|'links'|'shapes', level: 'note'|'fix', nodeId, name, title, url? }] }, and its 'fix' problems count toward toFix. Run it right before export or send, not after every edit. Read-only.",
    inputSchema: { boardId, live: z.boolean().optional().describe('Also load every picture and link and compare listing cards with their pages (a few seconds).') },
    annotations: { readOnlyHint: true },
  },
  passthrough('send_check'),
);

tool(
  'spread_preview_email',
  {
    title: 'Preview email as an inbox shows it',
    description: "Shows the compiled HTML of an email board (active, or boardId) the way inboxes will, unlike spread_render_slides, which shows the canvas. Lays it out at real widths (desktop 640, phone 375) and returns { subject, preheader, heights, checks: [{ id, level: ok|note|fix, title, detail }] } plus one picture per view. Checks cover the inbox line, sideways scrolling on phones, what the fallback fonts change, and what is lost with images off. views picks what to look at (default desktop and phone, fallback fonts, images on): fonts 'fallback' is what nearly everyone sees, 'design' only people with the font installed; images false draws each picture as the box a blocked image leaves, with its alt text. Fix every 'fix' check. One browser engine, not Outlook or Gmail themselves. Read-only.",
    inputSchema: {
      views: z
        .array(z.object({ device: z.enum(['desktop', 'mobile']).optional(), fonts: z.enum(['fallback', 'design']).optional(), images: z.boolean().optional() }))
        .max(6)
        .optional(),
      boardId,
    },
    annotations: { readOnlyHint: true },
  },
  handle(async (args) => {
    const { images = [], ...r } = (await rpc('preview_email', args, 300_000)) ?? {};
    const content = [{ type: 'text', text: JSON.stringify(r) }];
    for (const img of images) {
      content.push({ type: 'text', text: img.label });
      content.push({ type: 'image', data: img.base64, mimeType: img.mime ?? 'image/jpeg' });
    }
    return { content };
  }),
);

tool(
  'spread_export_email',
  {
    title: 'Export email (HTML + images)',
    description: "Writes the rendered pictures (at scale, default 2x) and email.html for an email board (active, or boardId) into folder (default: for a folder-hosted email, its send folder ~/Downloads/<board name>, kept on the board; otherwise ~/Pictures/Spread/<name>-email-<date>). On a done row baseUrl, host, urls and platform are all fine, since they only say how it's sent. Unchanged pictures keep their file name and changed ones get a new one, so a sending tool never shows an old cached picture: with a folder URL (and every RentCafe email) names are readable, the send's name plus the picture's (sf-monthly-december-03-featured-photo.jpg, then -v2 when that picture changes after it was saved); with WordPress they carry a short hash (07-unit-6-photo-3f9a1c2b4d5e.jpg). Pictures come from the board's saved hosting: WordPress (uploads them; unchanged ones are reused), a folder URL, or each picture's own web address (urls / spread_update_board imageUrls, never exported). host: 'wordpress' uploads and saves that choice; it fails clearly if WordPress isn't connected (the user connects it once in Export → Upload to WordPress). baseUrl/urls/platform are saved on the board. Returns { ready, notReady?, missingAddresses?, folder, htmlFile, images, pictures: [{ nodeId, fileName, src }], bytes, warnings, subject, preheader, platform, hosted? }. email.html is only written when ready (every picture has a full web address), or as a draft with allowRelative. Without hosting: export once, the user uploads the picture files, then export again with baseUrl (the names stay the same). Sending through RentCafe (platform 'rentcafe', saved on the board; a board that hasn't said follows the project's other emails): RentCafe hosts the pictures, so they go to a folder: export once, the user drags the files into a RentCafe folder and gives you its link, then export again with baseUrl. When ready it also returns { html, copiedToClipboard, pasteSteps, note }; give the user the paste steps.",
    inputSchema: { ...emailOpts, host: z.enum(['wordpress']).optional().describe("Upload the pictures to the connected WordPress site, use their URLs, and save WordPress as the board's hosting."), folder: z.string().optional(), scale: z.number().min(1).max(3).optional(), boardId },
  },
  passthrough('export_email', 300_000),
);

// ---------------------------------------------------------------------------
// The library: the user's saved templates and references
// ---------------------------------------------------------------------------

tool(
  'spread_list_library',
  {
    title: 'List saved templates and references',
    description: `The user's design library, kept outside any project, newest first. templates: boards or email sections to start from ({ id: 'saved:…', name, scope: 'board' | 'section', boardKind, description, size, thumb, createdAt }). references: designs the user rates highly ({ id, name, boardKind, why, note, size, images: [absolute paths to renders], layers: path to the board's layers JSON, createdAt, finishedAt? (saved when its row was marked done), sourceProject? }). Dates are YYYY-MM-DD. totals gives each list's full count before limit. Items from other brands are left out. Before designing something new, read the references of the same kind: open 1–3 images with Read, and treat "why" as the brief for quality. Read-only.`,
    inputSchema: {
      boardKind: z.enum(['carousel', 'email', 'document']).optional().describe('Only this kind of board.'),
      query: z.string().optional().describe('Only items whose name, description, why, note or source project contain every word.'),
      limit: z.number().int().min(1).max(200).optional().describe('Most items per list (default 20, newest first).'),
    },
    annotations: { readOnlyHint: true },
  },
  passthrough('list_library'),
);

tool(
  'spread_create_from_template',
  {
    title: 'New board from a saved template',
    description: "Adds a board from one of the user's saved templates (templateId 'saved:…' from spread_list_library, scope 'board') below the active row and makes it active. photoIds (tray asset ids) replace the template's photos in order; the rest keep the template's own. Its fonts come with it. Returns { boardId, boards }.",
    inputSchema: { templateId: z.string(), name: z.string().optional(), note: z.string().optional(), photoIds: z.array(z.string()).optional() },
  },
  passthrough('create_from_template', 120_000),
);

tool(
  'spread_save_template',
  {
    title: 'Save as template',
    description: 'Saves a board (boardId, default active), or one email section (sectionId: a frame in an email board), to the user\'s template library, with its photos and fonts, so any project can start from it. Only when the user asks or agrees. Returns { templateId, name, scope }.',
    inputSchema: { boardId, sectionId: z.string().optional(), name: z.string(), description: z.string().optional().describe('When to use it, in one line.') },
  },
  passthrough('save_template', 120_000),
);

tool(
  'spread_save_reference',
  {
    title: 'Save as reference',
    description: "Saves a board (boardId, default active) as a reference: renders of the whole board and each slide, its layers, and why it's good, so future jobs can match its quality. why is required: the user's words, made specific (what the cover does, the type, the pacing, the finish). Only when the user asks or agrees. Returns { referenceId, name, images }.",
    inputSchema: { boardId, name: z.string().optional(), why: z.string() },
  },
  passthrough('save_reference', 120_000),
);

tool(
  'spread_save_project',
  {
    title: 'Save project',
    description: "Writes the project to a .spread file (zip with the layout + original photos). The app autosaves every project, so you never need this to keep work, and don't offer it at the end of a job. Without path it saves the open project's own file. With a path it writes a SEPARATE COPY of the project, which shows up on Home as another project: only do that when the user asks for a copy or an export of the project file. Returns { path }.",
    inputSchema: { path: z.string().optional() },
  },
  passthrough('save_project', 300_000),
);

tool(
  'spread_rename_project',
  {
    title: 'Rename project',
    description:
      "Renames the open project (its own name, which is its file's) in place: its tab, the name at the top of the window, its Home card, chat and the name Spread reports all follow, nothing is copied, and no row is renamed. The project name is for the whole series, not one row: \"Daily social posts\" whose rows are named per unit, \"SF e-blasts\" whose rows are named per month. Use it once, early, when the user hasn't named the project (a project started from Home's prompt box arrives named from the first words of the prompt; a blank one is \"Untitled…\") and a better name is clear, e.g. \"Pac Heights open house\", or when the user asks. Never rename a project the user named; if its name only fits one row (a listing address on a project of daily posts), suggest a better one and rename only on a yes. Never save a copy (spread_save_project with a path) to rename, and never rename a row to change the project's name. Returns { project: { id, name, path }, renamedFrom, changed }.",
    inputSchema: { name: z.string().describe('The new project name (no extension); characters a file name can\'t hold become "-"') },
  },
  passthrough('rename_project'),
);

tool(
  'spread_list_projects',
  {
    title: 'List projects',
    description:
      "Lists every project on the Home page: { activeProject: { id, name, path } (the one your board tools act on), projects: [{ id, name, path, active, open (in a tab), kinds, boards, folder, updatedAt }] }. name is the project's own name (its file's), not a row's. Use it to find the project the user means before switching with spread_open_project, or to find past work to borrow from. Read-only.",
    inputSchema: {},
  },
  passthrough('list_projects'),
);

tool(
  'spread_open_project',
  {
    title: 'Open project',
    description:
      "Switches Spread to a project, in its own tab, and waits until it has loaded: every later call (get_state, create_board, create_from_template, add_nodes…) acts on it until you open another. project = an id or name from spread_list_projects (a name matches whole, else in part; several matches is an error that lists them) or a .spread path. A path the user pastes works as is, whether or not the project is on Home: the project name's right-click menu in Spread (and each tab's and Home card's) has \"Copy project path\" for exactly this; quotes around it, a file:// link, Terminal-style \"\\ \" and a leading ~ are all fine. Other open projects stay as they are and save themselves. Returns { project: { id, name, path }, activeBoardId, boards, brand }: check project before building.",
    inputSchema: {
      project: z.string().optional().describe('Project id or name (from spread_list_projects), or a .spread path, e.g. one the user pasted from "Copy project path"'),
      path: z.string().optional().describe('Older name for project: an absolute .spread path'),
    },
    annotations: { destructiveHint: true },
  },
  passthrough('open_project', 300_000),
);

tool(
  'spread_move_board',
  {
    title: 'Move a row to another project',
    description:
      "Moves a row (board) to another project as its bottom row, or copies it with copy: true. Everything goes with it: layers, slides, settings, email subject and preheader, note, status, the photos and uploaded fonts it uses (they join that project's photo tray; a photo it already has is reused) and the text styles and spacing tokens it follows. Board and layer ids stay the same unless that project already has the board id (then board.id in the result is the new one). Works whether the other project is open in a tab, closed, or new (newProject: 'Name' starts one with this row). A move takes the row out of this project as one undoable step; the only row in a project can't move (copy it). If the brands differ the result says so in brand: nothing is restyled, so ask the user before changing it. activate: true then switches to that project with the row active; otherwise you stay in this project. Returns { moved, board: { id, name, idChanged }, from, to: { id, name, path, was }, photos: { added, reused }, brand?, activated, activeProject, hint }.",
    inputSchema: {
      boardId: z.string().optional().describe('Row to move (default: the active row)'),
      toProject: z.string().optional().describe('Destination: a project id, name or absolute .spread path from spread_list_projects'),
      newProject: z.string().optional().describe('Instead of toProject: start a new project with this name, holding just this row'),
      copy: z.boolean().optional().describe('Copy the row and leave it here too (default false: move). A done row can only be copied, never moved.'),
      activate: z.boolean().optional().describe('Switch to the destination project afterwards, with the row active (default false)'),
    },
    annotations: { destructiveHint: true },
  },
  passthrough('move_board', 300_000),
);

tool(
  'spread_new_project',
  {
    title: 'New project',
    description:
      'Starts a blank project in a new tab (one carousel board of 3 portrait slides, empty tray) and switches to it: later calls act on it until you open another. Other open projects stay as they are. That blank first row is a placeholder: the first spread_create_board, spread_create_email or spread_create_from_template in the project removes it while it is still empty (the answer says so in starterRemoved, with the rows re-lettered). Returns { project: { id, name, path }, activeBoardId, boards, brand }.',
    inputSchema: {
      name: z.string().optional().describe('The project\'s own name, for the whole series rather than its first row, e.g. "Daily social posts" or "SF e-blasts" (rows get their own names from spread_create_board)'),
      kind: z.enum(['carousel', 'email', 'document']).optional().describe("What the project is for (default carousel). It starts with the brand the user set for new projects of that kind, if any; the answer's brand says which."),
      discard: z.boolean().optional().describe('Discard unsaved changes in the open project'),
    },
    annotations: { destructiveHint: true },
  },
  passthrough('new_project'),
);

tool(
  'spread_undo',
  { title: 'Undo', description: 'Undoes the last change in the app (same as Ctrl/Cmd+Z).', inputSchema: {} },
  passthrough('undo'),
);

tool(
  'spread_redo',
  { title: 'Redo', description: 'Redoes the last undone change in the app.', inputSchema: {} },
  passthrough('redo'),
);

tool(
  'spread_list_fonts',
  {
    title: 'List fonts',
    description: 'Lists font families usable as fontFamily: bundled fonts (always available offline), fonts uploaded into the project (e.g. brand fonts imported via spread_import_photos), system fonts and, when permitted, installed fonts. Use exact family strings.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  passthrough('list_fonts'),
);

tool(
  'spread_lint',
  {
    title: 'Check layout (lint)',
    description: `Runs the app's mechanical layout checks on a board (active, or boardId) and returns { issues: [{ severity 'error'|'warn', rule, message, page, ids, keys }], summary }. Each message names the layers, the numbers and the fix. It checks edges and seams, margins, cut-off, small and colliding text, contrast (on flat colors, and measured in the pixels over photos), line length and leading, competing leads, alignment, palette and type sizes, soft photos, Story safe zones, off-brand values, spacing and grouping (off-scale, free-layer, uniform-gap, grouping, card-padding, gap-count, type-steps), and taste (where this board sits outside what the user liked before: fix it, or say in a line why this one breaks the pattern). Email boards get the rules that apply to them. spread_guide 'start' lists every rule. Run it after every build pass and fix every error and every spacing warning before showing the user; other warnings need a reason to stay. Read-only.`,
    inputSchema: { boardId },
    annotations: { readOnlyHint: true },
  },
  passthrough('lint'),
);

tool(
  'spread_export_pdf',
  {
    title: 'Export PDF',
    description: `Exports a board (active, or boardId) as a PDF with real, selectable text and embedded fonts: one page per page/slide, page size = slide size in points. Emails work too: by default one continuous page the size of the email (600px wide prints 600pt wide, height grows with it), or pages: 'letter' to split it across US Letter pages (fitted to the width, breaks kept out of text lines and, where it costs little, pictures and sections). Linked layers stay clickable (email tracking tags included). Photos are embedded at 300 dpi with their crops and effects. Line breaks match the canvas exactly. path = absolute .pdf path (default: ~/Pictures/Spread/<name>-<date>.pdf). Returns { path, pages, bytes }. Follow with spread_pdf_text to check what an applicant-tracking system or screen reader will read.`,
    inputSchema: {
      boardId,
      path: z.string().optional().describe('Absolute output path ending in .pdf'),
      pages: z.enum(['one', 'letter']).optional().describe("Email boards only: 'one' = one long page the size of the email (default), 'letter' = US Letter pages"),
    },
  },
  passthrough('export_pdf', 180_000),
);

tool(
  'spread_pdf_text',
  {
    title: 'Read text from a PDF',
    description: `Extracts the text of a PDF file per page, in reading order, the way an applicant-tracking system or screen reader sees it. Use after spread_export_pdf to check that every word made it in, nothing is garbled, and the reading order makes sense (for a resume: name, contact, then sections top to bottom; side columns can interleave, so check). Returns { pages: [{ page, text }], fonts }. Read-only; runs locally, no app needed.`,
    inputSchema: { path: z.string().describe('Absolute path to a .pdf file') },
    annotations: { readOnlyHint: true },
  },
  handle(async ({ path: file }) => {
    // pdf.js builds a DOMMatrix at load. Text extraction never renders, so where the optional
    // @napi-rs/canvas isn't installed (the packaged extension) a placeholder is enough.
    globalThis.DOMMatrix ??= class DOMMatrix {};
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const data = new Uint8Array(await readFile(file));
    const doc = await pdfjs.getDocument({ data, useSystemFonts: false, isEvalSupported: false, verbosity: 0 }).promise;
    const pages = [];
    const fonts = new Set();
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let out = '';
      let lastY = null;
      for (const item of content.items) {
        if (!('str' in item)) continue;
        const y = item.transform[5];
        if (lastY !== null && Math.abs(y - lastY) > 1) out += '\n';
        else if (out && !out.endsWith(' ') && !out.endsWith('\n') && item.str && !item.str.startsWith(' ')) out += ' ';
        out += item.str;
        if (item.hasEOL) out += '\n';
        lastY = y;
        if (item.fontName && content.styles[item.fontName]) fonts.add(content.styles[item.fontName].fontFamily);
      }
      pages.push({ page: i, text: out.replace(/\n{2,}/g, '\n').trim() });
    }
    await doc.destroy();
    return text({ pages, fonts: [...fonts] });
  }),
);

// ---------------------------------------------------------------------------
// Brands
// ---------------------------------------------------------------------------

const brandColor = z.object({ name: z.string(), hex: z.string().describe("'#RRGGBB'"), role: z.string().optional().describe('ink, paper, accent, support, muted…') });
const brandFont = z.object({ family: z.string().describe('Family name as Spread knows it (see spread_list_fonts), e.g. "DM Sans"'), role: z.string().optional().describe('display, text, mono…') });
const brandRule = z.object({ kind: z.enum(['do', 'dont']), text: z.string(), source: z.enum(['brand', 'learned']).optional().describe("'brand' = from the brand's guidelines (default for imports); 'learned' = from the user's verdicts and edits") });

tool(
  'spread_list_brands',
  {
    title: 'List brand kits',
    description: "Lists the brand kits in the user's library and which one the open project uses (projectBrandId, null = no brand). Read-only.",
    inputSchema: {},
  },
  passthrough('list_brands'),
);

tool(
  'spread_get_brand',
  {
    title: 'Get brand kit',
    description: "Returns a brand kit in full: colors with roles, fonts with roles, type scale (px for screens and carousels, pt for print), spacing unit, voice, description, rules (do/dont, from the brand or learned from the user) and guidelines (the brand's full guidelines as Markdown, when it has them: read them before designing). Default: the open project's brand. Call it at the start of any design turn on a branded project and follow it exactly. Read-only.",
    inputSchema: { brandId: z.string().optional().describe("Default: the open project's brand") },
  },
  passthrough('get_brand'),
);

tool(
  'spread_save_brand',
  {
    title: 'Create or update a brand kit',
    description: `Creates a brand kit (pass name) or updates one (pass id; only the fields you pass change). Use it to import a brand from the user's design system (a Claude Design System artifact, DESIGN.md, brand CSS, a style guide PDF): read the source yourself, then save colors with roles, fonts, typeScale, spacing, voice, description, the guideline rules (source 'brand') and the full guidelines (guidelines, Markdown; or guidelinesFile). A style guide PDF: spread_pdf_text, then distil it. Fonts must exist in Spread: bundled/system families work as-is; for custom fonts pass fontFiles with absolute paths to .ttf/.otf/.woff/.woff2 files. To record what you learned from the user (a reason they gave when rejecting or picking a row, a hand edit they keep repeating), FIRST ask them, then pass addRules with source 'learned'. use: true also switches the open project to this brand. Returns { brand, inUse }.`,
    inputSchema: {
      id: z.string().optional().describe('Existing brand id to update'),
      name: z.string().optional().describe('Brand name (required for a new brand)'),
      description: z.string().optional(),
      colors: z.array(brandColor).optional().describe('Replaces the palette'),
      fonts: z.array(brandFont).optional().describe('Replaces the font list'),
      fontFiles: z.array(z.object({ path: z.string(), family: z.string() })).optional().describe('Font files to copy into the kit'),
      typeScale: z.object({ px: z.array(z.number()).optional(), pt: z.array(z.number()).optional() }).optional(),
      spacing: z.object({ px: z.number().optional(), pt: z.number().optional() }).optional(),
      voice: z.string().optional(),
      rules: z.array(brandRule).optional().describe('Replaces all rules (prefer addRules/removeRuleIds)'),
      addRules: z.array(brandRule).optional(),
      removeRuleIds: z.array(z.string()).optional(),
      guidelines: z.string().optional().describe("The brand's full guidelines as Markdown (up to 200,000 characters), stored in the brand so they travel with it. Write them from the source: what the brand is, logo use, color and type usage, layout, photography, voice, do's and don'ts. \"\" removes them."),
      guidelinesFile: z.string().optional().describe('Absolute path to a .md or .txt file to store as the guidelines (instead of guidelines). For a PDF, read it with spread_pdf_text and pass the text as guidelines.'),
      source: z.string().optional().describe('Where it came from (file path or link)'),
      newProjects: z.array(z.enum(['carousel', 'email', 'document'])).optional().describe('Kinds of new project that start with this brand ([] = none). One brand per kind. Existing projects never change. Only when the user asks.'),
      use: z.boolean().optional().describe('Also switch the open project to this brand'),
    },
  },
  passthrough('save_brand'),
);

tool(
  'spread_export_brand',
  {
    title: 'Export a brand kit as one file',
    description: "Saves a brand kit (brandId, default the open project's) as one .spreadbrand file: its colors, fonts (with the font files), type scale, spacing, voice, rules and guidelines. path = an absolute folder (the file is named after the brand) or a full .spreadbrand path. Use it to move a brand to another computer: the user double-clicks the file there, or you call spread_import_brand. Returns { path, fonts, missingFonts, guidelines }.",
    inputSchema: { brandId: z.string().optional(), path: z.string().describe('Absolute folder or .spreadbrand file path') },
  },
  passthrough('export_brand', 120_000),
);

tool(
  'spread_import_brand',
  {
    title: 'Import a brand kit file',
    description: "Adds a brand kit from a .spreadbrand file (absolute path) to this computer's library, or updates the brand with the same id (rules learned on this computer are kept). It does not switch any project to it: spread_use_brand does that, only when the user asks. Returns { brand, replaced, fonts, keptRules }.",
    inputSchema: { path: z.string().describe('Absolute path to a .spreadbrand file') },
  },
  passthrough('import_brand', 120_000),
);

tool(
  'spread_use_brand',
  {
    title: 'Switch the project brand',
    description: "Switches the open project to a brand kit (brandId) or to no brand (null: a personal project). Only when the user asks. The design isn't changed; restyle it afterwards if they want it on-brand.",
    inputSchema: { brandId: z.string().nullable() },
  },
  passthrough('use_brand'),
);

// ---------------------------------------------------------------------------
// Batch
// ---------------------------------------------------------------------------

tool(
  'spread_batch',
  {
    title: 'Run several steps',
    description: `Runs several Spread methods in order in ONE call, stopping at the first error: fewer round trips and fewer permission prompts for the user. Use it for every multi-step change, e.g. [{method:'update_nodes', params:{…}}, {method:'lint'}, {method:'render_slides', params:{scale:0.5}}]. method = a tool name without the spread_ prefix (add_nodes, update_nodes, delete_nodes, set_document, arrange, create_board, duplicate_board, update_board, make_variants, lint, render_slides, render_overview, get_feedback, get_state, list_boards, list_photos, export_pdf, export_slides…). Rendered images come back as images. Returns each step's result, or where it stopped and why.`,
    inputSchema: {
      steps: z.array(z.object({ method: z.string(), params: z.record(z.string(), z.any()).optional() })).min(1).max(20),
    },
  },
  handle(async ({ steps }) => {
    const r = await rpc('batch', { steps: steps.map((s) => ({ ...s, method: s.method.replace(/^spread_/, '') })) }, 600_000);
    const content = [];
    for (const [i, step] of (r.results ?? []).entries()) {
      const images = Array.isArray(step.result?.images) ? step.result.images : [];
      const rest = images.length ? { ...step.result, images: images.map(({ base64, ...m }) => m) } : step.result;
      content.push({ type: 'text', text: `${i + 1}. ${step.method}: ${JSON.stringify(rest)}` });
      for (const img of images) if (img.base64) content.push({ type: 'image', data: img.base64, mimeType: img.mime ?? 'image/jpeg' });
    }
    if (r.error) return { content: [...content, { type: 'text', text: `Stopped at step ${r.error.step} (${r.error.method}): ${r.error.message}` }], isError: true };
    return { content: content.length ? content : [{ type: 'text', text: 'Done.' }] };
  }),
);

await server.connect(new StdioServerTransport());
