---
name: spread-document
description: Design page-based work of any medium in the Spread app with the spread_* MCP tools — resumes and CVs, one-pagers, flyers, posters, leave-behinds, letterheads, business cards, presentation slides, LinkedIn/X banners, YouTube thumbnails, single social posts — and export them as PDF with real text or as PNG. Use whenever the user wants to make, redo, lay out or refine a resume/CV or any single- or multi-page design "in Spread", wants precise control over spacing and alignment, or asks for a PDF from Spread. For Instagram carousels use spread-carousel; for e-blasts use spread-eblast.
---

# Spread pages workflow

**Foundations.** Under this guide sits `spread-craft`: hierarchy and gestalt, color, typography, and what stays readable in each format, with the review loop that checks them. `spread_guide` appends it; if you loaded this as a skill, load `spread-craft` too.

Spread is the user's local design canvas. A **document board** (`kind: 'document'`) holds pages of any size for any medium. You do the design work and iterate; the user directs, refines by hand and makes the final call. The goal is work that looks deliberately designed: exact spacing, clear hierarchy, nothing generic.

## How document boards work

- Pages sit side by side like slides: page `i` spans `x ∈ [i*W, (i+1)*W)`, `y ∈ [0, H)`. Unlike carousel slides, **pages never continue into each other**. Nothing may cross a page edge.
- **Units.** Print sizes are in **points** (72 per inch): Letter is 612×792, `fontSize: 10` is 10pt, 36pt is half an inch. Screen sizes (presentation, banners, thumbnails) are in **px**. `spread_get_state` reports `page.units`.
- `page.margins` (t, r, b, l) and `page.baseline` (grid step, 0 = off) live on the board. The layout grid is on by default and shows the live area inside the margins. For column structure, set it with `spread_set_document { grid: { columns: { count: 12, gutter: 12 } } }`. Everything snaps to the grid.
- Board-scoped tools act on the active board unless you pass `boardId`. Key every important layer (`name`, `contact`, `summary`, `section-experience`, `role-1`, `dates-1`, …) so edits and variations can find it again.
- Exports: `spread_export_pdf` gives vector PDF with real, selectable text and embedded fonts, with line breaks identical to the canvas. Photos are embedded at 300 dpi. `spread_export_slides` gives PNG per page (pass `scale: 300/72` for 300 dpi on print sizes).

## 0. Start every turn

Follow-up turn: `spread_get_feedback` first. Read the selection, the hand edits (`userTouched`) and the picks before changing anything. Otherwise `spread_get_state`. If Spread isn't running, `spread_launch`. Never wipe existing work. Add a board, or ask.

## 1. Brief first

Before touching the canvas, settle these. Ask only for what's missing, in one message.

1. **What and where.** The medium, the size, and where it's seen: printed, attached to an application, shown on a screen, posted.
2. **Audience and goal.** Who reads it and what they should do or remember. For a resume: the target role and industry.
3. **Content source.** Where the words come from. Keep the canonical copy in a text file in the user's project folder (for a resume, `resume.md`) and lay it out from there. Never invent facts, numbers, titles or dates. If something is missing, ask or leave a visible `{{TODO}}`.
4. **Constraints.** Page count, must-keep elements, and the output: PDF, PNG or both. Fonts and colors come from the project's brand kit when it has one (see "Brand" below).
5. **References.** 2–5 examples the user loves. If the Spread repo has a `taste/` folder, read the references that fit, and everything in `taste/anti/`.

Write the brief in one or two sentences as the board's `note`.

## Brand: the project's design system

Every project uses one brand kit or none, and the user switches it in the top bar. `spread_get_state` and `spread_get_feedback` report it as `brand`.

- **Brand set:** call `spread_get_brand` and design with only its fonts (by role), colors (by role), type scale and spacing. Follow its rules. Rules marked `learned` are the user's own taste, so weigh them highest. `spread_lint` flags `brand-font`, `brand-color` and `brand-scale`; fix every one, or say why one is deliberate. A brand is a system, not a template: a strong idea still beats a safe layout in brand colors.
- **No brand:** this is a personal project. Never use any brand kit's fonts, colors or rules here, even if the library has some. Choose a look for this piece and say what it is in the board note.
- **Never switch** the project's brand (`spread_use_brand`) unless the user asks.
- **Importing a brand:** when the user asks to bring one in from a Claude design system, `DESIGN.md`, brand CSS or a style guide, read the source yourself. Then call `spread_save_brand` with colors and their roles, fonts (families Spread has, or `fontFiles`), `typeScale` (`px` for screens, `pt` for print), `spacing`, `voice`, a short `description`, and the guideline's do's and don'ts as rules with `source: 'brand'`. Ask before passing `use: true`.

## 2. Set up the page before any design

- `spread_create_board { kind: 'document', preset, pageCount, margins, baseline, name, note }`. Presets: `letter`, `legal`, `tabloid`, `a5`, `a4`, `a3`, `poster-18x24`, `poster-24x36`, `business-card`, `presentation`, `instagram-post`, `story`, `linkedin-post`, `linkedin-banner`, `x-header`, `youtube-thumbnail`. Add `landscape: true` to rotate. Custom sizes: `slideWidth`/`slideHeight` plus `units`.
- **Type scale.** Pick 4–5 sizes before building and use only those. Example for a resume: 9.5 / 11 / 13 / 24. Example for a poster: 14 / 24 / 48 / 144.
- **Spacing scale.** The board already has one (see §3): `spread_get_state` returns `scale` with its unit. It is 4 on Letter and A4, 8 on a 1080px post or a 1920 slide, 2 on very small formats such as a business card; a dense one-page resume reads better at `spread_set_document { spaceUnit: 2 }`. Set `margins` to a step too (32 or 48 on Letter; the default is 54) and place each page's stack with the same `inset`: the default inset is `page` (32 on Letter), which sits inside 54pt margins and trips lint's `margin` check. With a baseline grid, set `baseline` to the unit and make line heights land on it (11pt × 1.4545 = 16pt; 9.5pt × 1.4737 = 14pt), so `spread_lint` can hold you to it.
- **Grid.** Decide the structure: one column, a left rail plus main column, or two columns. Turn on a 12-column grid for anything with more than one column: a rail of 3 columns and a main of 9, or a main of 8 and a side of 4.

## 3. Build in stacks, on one scale

The user refines every page by hand after you. When the page is nested auto layout stacks, opening up the space above a section is one gap in the right panel instead of nudging every layer below it, and whatever they set lands on the same steps you used. Spacing is also how a reader sees what belongs together: a dateline tucked under its heading reads as part of it, and a bigger step to the body says a new thought starts. One even gap for everything makes every line an equal and the page reads as a list.

**The scale.** Every board has a unit; on Letter it is 4, so every gap and padding is one of 0 2 4 8 12 16 24 32 48 64 96 (pt). Six names cover nearly every decision, and you pass the name, not the number:

| Name | What it's for | On Letter (unit 4) | Dense resume (unit 2) |
|---|---|---|---|
| `inside` | parts of one element: the lines of a sign-off or contact block | 4 | 2 |
| `related` | lines of one unit: eyebrow and heading, role and dates | 8 | 4 |
| `item` | equals in a list: paragraphs, bullets, entries | 12 | 6 |
| `group` | between groups: the heading unit and the body | 24 | 12 |
| `section` | between sections | 48 | 24 |
| `page` | the outer inset | 32 | 16 |

Each level is at least twice the one inside it. A frame has exactly one gap, so things that deserve different distances can't share a frame: they go in different stacks, nested. Before you send a stack, ask whether its children really are equals; if they aren't, they need stacks of their own. A raw number off the scale is snapped to the nearest step and reported in `snapped`; treat that as a sign you were measuring by eye.

**Bad:** one column, gap 12, four children: eyebrow · 12 · heading · 12 · body · 12 · CTA. Four equals, no hierarchy.

**Good:** [[eyebrow · 8 · heading] · 24 · body] · 48 · CTA, that is [[eyebrow · related · heading] · group · body] · section · CTA. The eyebrow belongs to the heading, the copy reads as one thought, the action stands apart.

The idea underneath: a heading belongs to the copy under it more than to the picture above it, and the action stands apart from both. The easy way to build it is a flat list of role-tagged children, letting `gap: 'auto'` (the default) do the nesting:

```js
spread_add_nodes { boardId, nodes: [
  { type: 'stack', key: 'notice', width: 516,                  // 612 − 2 × 48 margins
    place: { slide: 0, at: 'top-left', inset: 48 },
    children: [
      { type: 'text', key: 'eyebrow', role: 'eyebrow', text: 'Parking notice' },
      { type: 'text', key: 'heading', role: 'headline', text: 'Garage closed Nov 14' },
      { type: 'text', key: 'body', role: 'body', text: 'Cars left in the garage after 7am will be towed.' },
      { type: 'text', key: 'cta', role: 'cta', text: 'Questions? Call the office.' } ] } ] }
```

That comes back as exactly the Good tree, with the new stacks keyed `notice-copy`, `notice-heading` and so on and listed in `nested`. How `auto` decides, in two levels: the lines of a heading unit (eyebrow, headline, subhead, meta) sit at `related`; heading to body is `item` after a one-line heading and `group` after two or more lines (that pair is the copy); leading pictures, the copy and a trailing action (cta, price) sit one level further out, `group` when the copy's gap is `item` and `section` when it is `group`. Label and value get `related`, like items (same role, or keys like `role-1`, `role-2`) get `item`. `spread_lint`'s `uniform-gap` uses the same rule and flags a frame only where the builder would have grouped it differently, so a flat role-tagged list passes. Nest by hand when you want a different distance (a resume's entries, below), and then name every gap.

A text child with a `role` and no type props of its own takes the project text style of the same name when there is one; otherwise set the type as usual. In a stack with a `width`, `body`, `caption` and `fine` text fills and wraps, and a column inside it fills too; every other role hugs, and text with no role always hugs, so long copy needs `role: 'body'`. Read the `tree` that `add_nodes` returns: every stack with its gap, gap role and box.

**What floats free.** Pages rarely need anything outside a stack: a full-bleed photo or background (`free: 'bleed'`), a scrim or badge (`free: 'overlay'`), decoration (`free: 'art'`). Mark them so; they keep their `x`/`y`. Loose text added to one page in one call is wrapped into a stack for you (`wrapped`), which is a safety net, not the way to build. `spacing: 'free'` on a call keeps raw values exactly as sent, for a deliberate exception you name in your report.

**Lint holds you to it** (§4): `off-scale`, `free-layer`, `uniform-gap`, `grouping`, `card-padding`, `gap-count` and `type-steps`. Fix every spacing warning before the user sees the page.

How the pieces go together:

- One stack per column (a page column, or a rail and a main column), sections inside as stacks, entries inside those. Sections sit `section` apart; a section head sits with its entries.
- An entry heading with the dates flush right is a `dir: 'h'` stack with `justify: 'between'`: role and organisation on the left, dates on the right.
- On a dense resume (unit 2): the lines of an entry heading `related` (4), bullets `item` (6), the heading to its bullets 8, entry to entry `group` (12), section to section `section` (24).
- A sign-off or contact block is its own tight stack at `inside`.
- **Emphasis inside a sentence** is a span, not a second text layer: `spans: [{ match: 'will be towed', fontWeight: 700 }]`. Bold the few words that carry the consequence or the action, never a whole paragraph of body.
- **Restraint by default.** Every rule, accent bar, eyebrow and label has to earn its place. If the content already says it (the garage name in the body), don't repeat it as an eyebrow. When in doubt, leave the ornament out: users delete these more than they add them.
- **Display type gets tightened.** A serif or sans headline at 32pt and up reads better with negative tracking (−2% to −4%) and a line height of 1.0–1.15; body text stays at 0 to −1%.
- **Rescuing loose layers.** `spread_wrap_nodes` wraps layers that are already on the page into nested stacks that keep their hierarchy (split at the bigger gaps, each gap on the scale); `flat: true` gives one frame with one even gap.
- Keep body lines at 45–90 characters: set the stack's `width` to get there.
- Unless a text style covers it, set `fontFamily`, `fontWeight` (text defaults to 600, too heavy for body copy), `fontSize`, `lineHeight` and `fill` on every text layer.
- Give every stack and text layer a `key`. Build a whole section in one `spread_add_nodes` call with nested `children`.

## 4. The Floor: run `spread_lint`, fix every error

After every build pass, run `spread_lint { boardId }`. Fix every **error** (off-page, crosses-page, overflow). Fix every spacing warning (`off-scale`, `free-layer`, `uniform-gap`, `grouping`, `card-padding`, `gap-count`, `type-steps`): those are what the user would otherwise fix by hand. Fix the other **warnings** unless there is a stated reason to keep one: margin, alignment near-misses, spacing that's a hair off, widows, line length, baseline, contrast, overlap, tiny text, type system. Re-run until it's clean or every remaining warning is deliberate. Mention any deliberate ones in your report.

Then **look**: `spread_render_slides { boardId, scale }` at 1 for Letter (612px wide) or 0.5 for big formats. Check what lint can't: optical alignment of big type, rag (the ragged right edge of left-aligned text), awkward breaks, and visual weight. Then `view: 'squint'` (does the page lead with the right thing?) and, for anything read on a screen (social posts, banners, thumbnails), `view: 'phone'`. If lint reports `taste` gaps (the page sits outside what the user has liked), close them or say why one stays.

## 5. The Bar: what makes it good

Answer each in a sentence while looking at the render. Pass 5 of 6 before showing the user anything.

1. **Scan path:** in 6 seconds, does the eye go to the right three things in order? For a resume: name, then current or target role, then the section heads.
2. **Hierarchy:** one dominant element, with clear steps down in size, weight or color. No two things compete.
3. **Alignment:** one or two strong vertical axes that everything hangs from. No near misses.
4. **Proximity and rhythm:** spacing makes the groups obvious (heading with its meta, then a bigger step to the body), and identical things are styled identically.
5. **Restraint:** at most two families, one accent color, no decoration without a job.
6. **One distinctive move:** something a template wouldn't do, that serves the content. For example: hanging dates in the left margin, an oversized name set small and tracked, a hairline rule system, a strong left rail, a bold use of white space.

**Never ship:**
- skill bars or percentages
- icons on every contact line
- a two-tone sidebar template look
- centered everything
- three or more accent colors
- justified text with rivers
- body text under 8pt
- a photo on a US resume, unless asked
- text baked into images
- clip-art dividers
- a heading, its subtitle and the body spaced by one even gap
- headings that cost more space than they save

## 6. Directions, the critic, and iteration

- **New designs:** offer up to **3 directions** that differ in **structure**, not just font. Before building, write each direction's **idea as one sentence** (what it bets on and why it suits this audience), and start the board note with it. The critic judges the board against that sentence, and a board that doesn't deliver its idea fails, however clean it is. For a resume: (a) single column, editorial and type-led; (b) left rail for contact and skills with a main column for experience; (c) a centered or asymmetric header with hanging dates. Build each as its own board from the same content. All three must pass lint first.
- **Critic pass:** before showing anything, run a critic subagent if you can (Claude Code's Agent/Task tool). Use the prompt from the `spread-carousel` skill, but swap in this skill's Bar and never-ship list, and add: "Check the PDF text order with spread_pdf_text." Without subagents, do the critique yourself as a separate step and assume each design is weaker than it looks. Fix or rebuild what fails; at most two rounds.
- **Report:** a short table per direction (structure, type pairing, the distinctive move, the critic's main note), then your pick and why. "Pick one with Ctrl+Enter, or tell me what to change."
- **Follow-ups:** act exactly on the selection ("make this tighter", "this up a bit"). Change spacing through the stack's `gap`/`padding`, one role step at a time, not by nudging children. Never overwrite a `userTouched` layer without asking. Learn from hand edits: "You tightened the gap between entries to 8. Apply that everywhere?"
- **Reasons become rules.** `boards[].statusReason` is why the user picked a row or set it aside ("Too busy", "Love the type", or their own words). Apply it now. When the same reason comes up twice, or the user makes the same hand edit twice, offer once to make it a rule. For example: "You've set two rows aside as too busy. Add 'One focal point per slide' to the brand's rules?" Only on a yes, call `spread_save_brand { id, addRules: [{ kind, text, source: 'learned' }] }`. Without a brand, apply it for this project only.
- **Fewer calls.** Chain the steps of one change with `spread_batch`, for example `update_nodes`, then `lint`, then `render_slides`. Every call can cost the user a permission click.
- **Words vs layout:** content edits go to the source file first (`resume.md`), then to the canvas by `key`. That way the words and the layout never drift apart.

## 7. Export and verify

1. `spread_lint`: clean.
2. `spread_export_pdf { boardId, path }`. Use a dated path the user will find, for example `~/Documents/Resume/2026-10-29-resume.pdf`.
3. `spread_pdf_text { path }`: every word from the source is present, nothing is garbled, and the reading order makes sense: name, contact, then sections top to bottom. Two-column layouts can interleave, so check that a rail doesn't land between experience entries. If the order is wrong, restructure (put the rail after the main column in the layer tree, or go single-column) and export again.
4. Tell the user the path and page count, and anything deliberate in the lint report.

## Resume playbook

**Content (do first, in `resume.md`)**
- Section names applicant-tracking systems recognise: *Experience*, *Education*, *Skills*, *Projects*, *Selected work*. Contact details go in the body, not a header or footer.
- One page under ~10 years of experience; two pages maximum.
- Bullets: verb + what you did + result, with a number when it's real. 1–2 lines each, 3–5 per recent role, fewer for older ones. Cut anything the target role won't care about.
- A 1–2 line summary only if it says something specific about the person. Skip generic objectives.
- Links as readable text (`yourname.com`, an email address), not "Click here".

**Typography (Letter or A4)**
- Margins 48pt (two thirds of an inch), or 32 when space is tight: both are on the scale. `spaceUnit: 2` for a dense page. Baseline 2 or 4pt.
- Body 9.5–11pt, leading 1.3–1.45. Section heads 10–12pt, set apart by weight, small caps or tracking (+4–8%) rather than size. Name 18–32pt. Dates and locations one step down, in a muted ink, never smaller than 8pt.
- One family in two or three weights, or a display face for the name only plus one text face. Prefer the user's brand or portfolio fonts so the resume matches their site.
- Dates align on one right edge, or hang in a left column. Never let them float.
- Ink: near-black (#1A1A1A–#222) on white. One accent at most, used for the name or the rules, not both.

**Layout patterns that work**
- *Editorial single column:* name large at the top left; contact on one line under it; sections stacked with a hairline rule; dates flush right in each entry's heading row. Safest for applicant-tracking systems.
- *Left rail:* a 3-column rail (contact, skills, education, links) and a 9-column main (summary, experience). The rail starts at the same baseline as the main. Check `spread_pdf_text` order.
- *Hanging dates:* a narrow date column in the left margin area (2 columns), with the content aligned on one strong axis. Very clear scanning.

## Other mediums: quick rules

- **Flyer or poster:** one message at 3m/10ft; headline 8–15% of the page height; the facts (date, place, URL or QR code) grouped in one block; 0.25in safe margin (print may trim).
- **One-pager or leave-behind:** an executive summary up top, 3–5 scannable blocks, one call to action, contact at the bottom.
- **Presentation slide (1920×1080 px):** one idea per slide, at least 32px body and 72px+ titles, 96px margins, and the same title position on every slide. Export a PDF for the deck.
- **LinkedIn banner (1584×396):** the profile photo covers the bottom left (about 0–400px × 200–396px on desktop). Keep text right of x≈450 and vertically centered.
- **YouTube thumbnail (1280×720):** 3–5 words max, readable at 160px wide, high contrast, and the subject's face large if there is one.
- **Business card:** 9pt minimum, generous margins (at least 12pt), front with the name and back with details if two-sided (use 2 pages).
