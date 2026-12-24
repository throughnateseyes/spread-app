# Spread MCP server

Lets Claude (the Claude desktop app, Claude Code, or any MCP client) drive the running Spread app: import a folder of photos, arrange them seamlessly, set type, look at rendered slides, build rows of variations to compare, and export. Everything happens live on the canvas, so you can take over and tweak by hand at any point. Nothing goes through Figma, so there are no API limits.

## How it connects

```
Claude ──stdio──> mcp/server.mjs ──HTTP (127.0.0.1, bearer token)──> Spread app bridge ──> canvas
```

When the Spread app starts, it writes `~/.spread/bridge.json` (`~/.spread-dev/` for `npm run dev`; set `SPREAD_HOME` to point the server at either) (`{ port, token, pid }`). The MCP server re-reads that file on every call, so restarting the app is fine. The bridge listens on localhost only. The app also writes `~/.spread/app.json` (how to start it), which `spread_launch` uses, so the server can live anywhere.

## Setup

The easy way: in Spread, click **Claude** in the top bar.

- **Claude desktop app → Install** opens `release/Spread.mcpb`, a Claude Desktop extension with the server bundled (Claude runs it on its own Node). Build it yourself with `npm run connector`.
- **Claude Code → Set up** runs `claude mcp add --scope user spread -- node <repo>/mcp/server.mjs`, so it works from every folder.

In this repo `.mcp.json` also registers the server at project scope; approve it the first time Claude Code asks.

To check the bridge by hand while the app is running:

```bash
node mcp/smoke.mjs
```

## Tools

Every tool carries MCP safety hints: looking tools are marked read-only, and only deleting rows or layers and replacing the open project are marked destructive, so clients can ask for permission less often.

| Tool | What it does |
| --- | --- |
| `spread_launch` | Start the app if it isn't running |
| `spread_guide` | `start`: how to work in Spread (layout, photos, covers, listings, captions, projects, the library), read once per chat; `layers`: every field a layer takes. They live here because Claude Code cuts a server's instructions and long tool descriptions at about 2,000 characters (`node scripts/test-mcp.mjs` checks). Also the design workflow and quality bar for a medium (`document`, `carousel`, `eblast`), with the design foundations (`craft`: hierarchy, gestalt, color, type, accessibility by format) attached; the same text as the skills. Also offered as the prompts `spread-document`, `spread-carousel`, `spread-eblast`, `spread-craft` |
| `spread_get_state` | One board: slides, node tree with absolute boxes, selection, the photos placed on it (with `photoCount` and `unusedPhotoCount` for the tray), the board's spacing `scale` (`unit`, `steps`, `roles`), plus the rows (all of them up to 12; past that the active row, 3 either side and rows whose status changed since Claude's last change, with `boardCount`). `detail: 'outline'` trims the tree to ids, names and boxes, with each auto layout frame's `layout`, `gap` and `gapRole`; `detail: 'summary'` gives only the top-level layers and counts |
| `spread_list_links` | Every link on a board, with empty, placeholder and invalid ones flagged |
| `spread_wrap_nodes` | Wrap existing layers in auto layout without rebuilding them. Claude's wrap keeps the hierarchy: nested stacks split at the bigger gaps, each gap on the scale; `flat: true` gives one frame with one even gap, like Shift+A |
| `spread_repeat` | Fill a grid from data: one card plus rows, with photos from links or files |
| `spread_list_styles` | Text styles and spacing tokens, plus text that has no style yet |
| `spread_save_styles` | Add or change named styles; every linked layer on every board follows |
| `spread_import_photos` | Import files or folders (images and fonts) by absolute path, or images from web links (`urls`) |
| `spread_swap_photos` | Replace a row's photos with a better set of the same pictures (files, folders, links or the tray). Matched by what they show; every crop is kept. Doubtful matches are reported, `pairs` settles them, `allRows` does every row |
| `spread_use_listing` | Read a listing page: facts, features, and its photos into the tray at full size. `fill` puts the facts on the row (`copy`: on a copy of it) and lists what is left to write; without `url` it re-reads the row's listing and says what changed |
| `spread_fill_slides` | Lay out a whole carousel from a slide list (cover / item / cta), copying the row's template slides and setting words and photos |
| `spread_list_photos` | Page the shared photo tray: `query` (file name), `unused`, `boardId` (photos on that row), `offset`, `limit` (default 50); each photo says whether and on which rows it's used |
| `spread_view_photos` | The tray as pictures: numbered contact sheets, and per photo whether it fills a slide sharp, the crop that keeps its subject, and which parts are quiet enough for type. `'#14'` works as a photo reference in every tool. Read-only |
| `spread_arrange` | Lay photos across slides: `one-per-slide`, `panorama`, `collage`, `brick`; `slides` sets the slide count |
| `spread_add_nodes` | Add layers. `stack` builds nested auto layout with gaps by role name (`related`, `group`…) or `'auto'` (read from the children's `role`s), anchored to a slide with `place`. Raw spacing snaps to the board's scale (`spacing: 'free'` to opt out); loose text on a slide is wrapped into stacks unless marked `free`. Returns a compact `tree`, plus `snapped`, `nested`, `wrapped` and `notes` when they apply |
| `spread_update_nodes` | Patch layers by id or `key` (a key hits every layer with that key on the board); gaps and padding take role names, `place` re-anchors a top-level stack. Returns a `tree` and any `snapped` |
| `spread_delete_nodes` | Delete layers by id or `key` |
| `spread_set_document` | Board name, slide size, slide count, background, per-slide backgrounds, layout grid, `spaceUnit` (the spacing scale's base); page margins and baseline grid on document boards |
| `spread_select` | Select layers in the app |
| `spread_render_slides` | Render one board's slides as images so Claude can check its work. `view` looks the way a designer does: `squint` (blurred: what leads?), `grayscale` (light against dark only), `phone` (real phone size: is every word readable?), `grid` (the cover as a profile-grid tile) |
| `spread_export_slides` | Write one board's slides as PNG or JPEG files to a folder (1x, 2x or 3x) |
| `spread_export_pdf` | Write a board as a PDF with real, selectable text and embedded fonts (one page per page/slide; photos at 300 dpi). Emails print as one long page or US Letter pages, with clickable links |
| `spread_pdf_text` | Read a PDF's text per page in reading order, the way an applicant-tracking system or screen reader sees it |
| `spread_lint` | The app's layout checks: off-page, crosses-page, margin, overflow, tiny text, line length, widows, baseline, contrast, overlap, alignment near-misses, spacing, type sprawl, empty pages, contrast of text over photos and gradients (`photo-contrast`, measured from the pixels, with a passing shade of the same color when there is one), line and letter spacing by size (`leading`, `tracking`, `caps-body`), one lead per slide (`focal-point`), Stories/Reels/TikTok keep-out zones (`safe-zone`), accent discipline without a brand (`palette`), and the spacing system: `off-scale`, `free-layer`, `uniform-gap`, `grouping`, `card-padding`, `gap-count`, `type-steps`. With a project brand, also `brand-font`, `brand-color` and `brand-scale` |
| `spread_batch` | Several methods in one call, stopping at the first error (fewer round trips and permission prompts); rendered images come back as images |
| `spread_list_brands` | The brand kits in the library and which one the project uses |
| `spread_get_brand` | A brand kit in full: colors and roles, fonts and roles, type scale, spacing, voice, rules |
| `spread_save_brand` | Create or update a kit (import from a design system, DESIGN.md, CSS or a style guide; `guidelines` stores the full guidelines in the kit; `addRules` for learned rules; `fontFiles` to copy fonts in) |
| `spread_export_brand` | Save a kit as one `.spreadbrand` file (rules, fonts, guidelines) to move it to another computer |
| `spread_import_brand` | Add or update a kit from a `.spreadbrand` file |
| `spread_use_brand` | Switch the project to a brand, or to none |
| `spread_list_projects` | Every project on Home: id, name, path, which one is active, which are open in tabs, kinds, boards, folder and last change |
| `spread_open_project` | Switch to a project by id, name or path, wait for it to load, and return it; later calls act on it |
| `spread_rename_project` | Rename the open project's file in place (tab, Home card, chat and project name follow); once, early, when the user hasn't named it. Never save a copy to rename |
| `spread_list_library` | The user's saved templates and references, newest first, with dates and source project; `query` and `limit` (default 20) narrow it |
| `spread_move_board` | Move a row to another project (or `copy: true`), open, closed or new, with its photos, fonts and styles |
| `spread_save_project` / `spread_new_project` | Write the `.spread` file (the app autosaves; with a path it writes a separate copy, so only when the user asks for one); start a blank project in its own tab (its blank first row goes when the first real row is created) |
| `spread_undo` / `spread_redo` | History |
| `spread_list_fonts` | Font families you can use |

### Boards (rows)

A project holds several boards stacked as rows on one canvas. Each board is a `carousel` or an `email` (600px wide, height grows with the content) with its own id, name, note, slide size and layers. The photo tray is shared.

A **done** row (`finished`: the user exported the whole piece, or marked it done) is locked for Claude: every tool that would change its design (layers, size, slides, email settings, deleting or moving it) is refused with a message that says to `spread_duplicate_board` and edit the copy. Reading, rendering, exporting, duplicating, `make_variants`, saving it as a template or reference, and overlays still work. The user opens it again just by editing it. Exports made by these tools never mark a row done. Done is the moment to read `handEdits` and save design notes.

| Tool | What it does |
| --- | --- |
| `spread_list_boards` | Rows, top first, a page at a time: id, index, letter, name, kind, note (140 characters), status, `finishedAt`, `createdAt`, slide and layer counts. Filters: `status` (`picked` / `rejected` / `none`), `finished`, `kind`, `query` (name or note), `since` (ISO date); `offset`, `limit` (default 30); returns `total`. `{ finished: true, limit: 5 }` gives the newest finished rows |
| `spread_activate_board` | Make a row active (the app highlights it) |
| `spread_create_board` | Add an empty carousel, email or document row (document: page presets for print and screen, page count, margins, baseline grid) |
| `spread_make_covers` | **The cover round.** 1–6 different covers, each with its closing slide, as short rows (`options: [{ name, note, nodes }]` on a two-slide strip), returned at phone size and as profile-grid tiles, side by side, with a FIX list per option and any two that are too alike. `boardId` = the carousel they're for |
| `spread_review_covers` | The same look again, after fixes, or at any carousels' covers (`boardIds`). Read-only |
| `spread_use_cover` | The picked option (`fromBoardId`) into a post: replaces its cover and/or closing slide (`toBoardId`, `parts`), or starts a new post around it (`slides`, `name`). One undo step |
| `spread_make_variants` | **The ideation tool.** Copy a row once per variant and restyle each copy in one call: `arrange` (re-lay out photos in place; the slide count fits the new layout, captions follow their photo, last-slide layers move to the new last slide), `changes` by key, `add`. Copies land below the source; the user's focus is untouched; one undo step per variant |
| `spread_get_feedback` | What the user said with the mouse: active row, selection, rows picked, set aside or done, hand edits since Claude's last change (`userTouched`, and `handEdits`: the net changes in words). Past 12 rows: the active row and rows changed since Claude's last change, with counts for the rest; `boardIds` or `all: true` to widen |
| `spread_taste` | The user's measured taste: Spread fingerprints every row done, picked or set aside across projects (lead size and ratio, smallest text, words and things per slide, text and photo cover, accents, typefaces, leading, caps, centering, margins) and matches their reasons to the numbers. `kind` for a medium's profile; `boardId` (or the active row) also measures that row and lists its gaps. Lint's `taste` rule reports the same gaps |
| `spread_make_formats` | One idea, every format: lays a carousel out again as a Story (a 1080×1920 frame per slide, copy clear of the platform's buttons), a Reel cover (the heading at grid size, inside the 4:5 and 3:4 crops) and/or an email header (photo, headline, line and button on a 600px email, inbox-safe type), as new rows below it; crops center on each photo's subject and never enlarge it past sharp; the email button links to `link` or the carousel's own link; `intoBoardId` puts the header into an existing email |
| `spread_record_performance` | A post's Instagram numbers onto its row: reach, views, likes, comments, saves, shares, follows, postedAt, url, or `paste` with the insights text. Works on done rows |
| `spread_performance` | Posts ranked by saved or shared per account reached, across projects: top and bottom posts, series (tags), what the better half have in common, and `recentBest` (last week's best, the one a weekly post starts from). Read-only |
| `spread_design_notes` | The user's design notes: lessons from finished work, kept across projects (also appended to every `spread_guide`) |
| `spread_add_design_notes` | Save lessons from a finished piece (or rewrite the notes) |
| `spread_duplicate_board` | Plain copy of a row N times, with `names[]` and `notes[]`; copies land directly below |
| `spread_update_board` | Rename a row, edit its note, save its `caption` (exported beside the slides), set its `status` (`picked` / `rejected` / null), or `finished: true` (only when the user says it's done: locks it for Claude and saves it to the library) |
| `spread_delete_board` | Delete a row (not the last one, and not a done one) |
| `spread_render_overview` | One full-strip image per row, each labelled "Row C (3) — name — [status] — note — boardId". Without `boardIds`, a project with more than 8 rows renders the active row and its neighbours (8 rows) and says so |

Every board-scoped tool (`get_state`, `arrange`, `add_nodes`, `update_nodes`, `delete_nodes`, `set_document`, `select`, `render_slides`, `export_slides`) takes an optional `boardId`. Without it, the tool acts on the active board; with it, the app switches to that board first. Layer ids are per board, and duplicated boards get new layer ids. Layer `key`s (stable role names such as `headline`, `price`, `cta`, `photo-1`) survive duplication, so key the important layers and address them by key across rows.

Rows are lettered A, B, C… by position. The user marks a row done with Ctrl+Enter (or by exporting it) and sets one aside with Ctrl+Backspace (`rejected`; kept, never deleted).

### Email boards

| Tool | What it does |
| --- | --- |
| `spread_list_email_templates` | Email templates and insertable sections |
| `spread_create_email` | New email row from a template (`listing-spotlight`, `newsletter`, `resident-notice`, `event`, `blank`) |
| `spread_add_email_section` | Insert a section into an email row |
| `spread_email_html` | Compile to inbox-safe HTML without writing files: size, warnings, image list |
| `spread_history` | Who changed what and when, filtered by board, layer, person or words |
| `spread_set_overlay` | Lay a past design over a board to compare: a picture, an email's HTML, another board or a saved reference |
| `spread_compare_overlay` | Measure a board against its reference: pixels changed, where, which layers, and what moved up or down |
| `spread_send_check` | Subject, unsubscribe, address, links and alt text: is this email ready to send? With `live: true`, also loads every picture and link and checks listing cards against their pages. |
| `spread_preview_email` | See the real HTML as inboxes show it: desktop, phone, fallback fonts, images off, with checks and pictures |
| `spread_export_email` | Write images plus `email.html` to a folder (readable names for a folder URL, hashed for WordPress; a changed picture always gets a new name); re-export with `baseUrl` once the images are hosted (saved on the board). `platform: 'rentcafe'` puts the pictures in the send's folder and returns the HTML with paste steps |

Claude builds type as nested auto layout stacks on one spacing scale per board (unit 4 on a 600px email or a Letter page, 8 on a 1080px slide; roles `inside`, `related`, `item`, `group`, `section`, `page`), so the user can retune a gap instead of dragging layers. Coordinates are for photos, backgrounds and seam-crossing layers (marked `free`): strip-space pixels, per board. Slide `i` spans `x ∈ [i*slideWidth, (i+1)*slideWidth)`. Anything that crosses `x = k*slideWidth` is split across slides, which is how the seamless effect works.

The Claude Code skill in `.claude/skills/spread-carousel` covers the quick-post and ideation workflows; `.claude/skills/spread-eblast` covers e-blasts. [`docs/claude-workflow.md`](../docs/claude-workflow.md) is the guide for people using it.
