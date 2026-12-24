---
name: spread-carousel
description: Design, explore and export Instagram carousels in the Spread app using the spread_* MCP tools. Use whenever the user wants to make, lay out, or design a carousel or seamless carousel, put a folder of listing photos into slides, set type on carousel slides, explore design directions or variations ("give me some directions", "a few options", "push row C further", "go with B"), or export carousel PNGs from Spread.
---

# Spread carousel workflow

**Foundations.** Under this guide sits `spread-craft`: hierarchy and gestalt, color, typography, and what stays readable in each format, with the review loop that checks them. `spread_guide` appends it; if you loaded this as a skill, load `spread-craft` too.

Spread is the user's local carousel studio. The `spread_*` tools drive the running app live while the user watches.

**Roles.** You are the designer: you read the brief, compose directions, critique your own work hard, and iterate. The user is the creative director: they pick, set aside, comment, export and make the final hand tweaks. Bring them a few strong, genuinely different options, not many safe ones. Never fight their hand edits.

The output must not look generated. The tell is always the same: one formula (dark fade, white serif headline bottom-left, small tracked caps above it) applied to every slide and every option. This skill replaces that formula with a vocabulary of **moves**, a **Floor** (hygiene) and a **Bar** (quality), and a **critic** pass before anything reaches the user.

## The boards model

A project holds several **boards** stacked as **rows** on one canvas, lettered by position: A at the top, then B, C… Each board is one design with its own id, name, **note**, **status** and layers. The photo tray is shared. The project has its own name, separate from the rows': for recurring posts, one project per series ("Daily social posts") with each row named for its piece (the unit or the day).

- Board-scoped tools (`get_state`, `arrange`, `add_nodes`, `update_nodes`, `delete_nodes`, `set_document`, `select`, `render_slides`, `export_slides`) act on the **active** board unless you pass `boardId`. When working on several rows, always pass `boardId`.
- Coordinates are per board: slide `i` spans `x ∈ [i*W, (i+1)*W)` where `W` is the slide width (default 1080×1350). Anything crossing `x = k*W` continues on the next slide.
- Letters follow position and change when rows move: re-read before acting on a letter.
- **Status** is `picked` (a chosen cover option, or the direction they told you to go with: set it for them), `rejected` (set aside with ⌘/Ctrl+Backspace, kept but muted), or null. Picked is the in-progress choice among directions.
- **Done** rows (`finishedAt` set, `locked: true`) went out: the user exported the whole piece, or marked it done, which saved it to the library as a reference. Your own exports never mark a row done. Never edit one; the tools refuse. To build on it, `spread_duplicate_board` and edit the copy. The user opens it again just by editing it. Before designing, look at earlier done rows of the same kind (here: `spread_list_boards { finished: true, kind: 'carousel', limit: 5 }`; elsewhere: library references with `finishedAt`). They are the bar.
- **Recurring series from a template row** (a weekly post, a monthly roundup): the template is a done row with a cover, an item and a CTA slide whose text layers are keyed (`eyebrow`, `headline`, `body`, `meta`, `cta`) and whose picture is keyed `photo`. `spread_duplicate_board` the template, then `spread_fill_slides { boardId, slides: [{ role, headline, body, meta, photo }] }` lays the whole carousel out in one call (photo can be an https link; `spread_import_photos { urls }` does the same for the tray). Read `unfilled` and `noLayer` in the answer, then lint and look. The template is the design: fix fit by editing the copy first, and don't restyle it.
- **Keys.** Give every important layer a stable `key`: `headline`, `kicker`, `address`, `price`, `terms`, `cta`, `fact-1…n`, `caption-1…n`, `photo-1…n`. Keys survive copies, so `update_nodes`, `delete_nodes` and `make_variants` can address the same layer on any row.

## 0. Start every turn

- Follow-up turn in an ongoing session: if the context shows hand edits or a new status or reason since your last turn (or there's no context block), call `spread_get_feedback` **first** (see §6); otherwise work from the context.
- Otherwise `spread_get_state`. If Spread isn't running, `spread_launch`, then retry.
- If the canvas has work on it, don't wipe it. Add boards. Only `spread_new_project` when the user wants a fresh start, and never `discard: true` without asking.

## 1. Brief, brand and references

Before placing anything, have these. Ask only for what's missing, in one message.

- **Facts**: what must appear (address, price, beds/baths, date, CTA, contact). Never invent facts or house copy.
- **Goal**: lease fast, build the brand, announce, educate. It decides how loud the cover is.
- **Slide count**: default 7–9 for a listing.
- **Brand**: the project's brand kit, if it has one (see "Brand" below). With no brand, **derive a palette from the photos**: render them, pick one paper tone, one ink tone and one accent from the materials actually in the shots (brick, wood, facade, sky). Note it in the board note.
- **References**: if the user attached or named references, borrow one named move from them per direction; otherwise skip.
- **Photos: look at every one before you plan.** Import, then `spread_view_photos`: numbered sheets of the whole tray, with each photo's size, whether it fills a slide sharp (or a two-slide spread), and which parts are quiet enough for type. Never place a photo you haven't seen, and never judge one by its file name. Then sort them: the one that sells it (often the exterior, the view or the best room), the ones that must appear (for a home, the kitchen always does), the ones that repeat each other (keep one, and never two of the same room back to back), and the weak or too-small ones to leave out. Using fewer, better photos is a design decision. The numbers work as references: `photo: '#14'`.

## Brand: the project's design system

Every project uses one brand kit or none, and the user switches it in the top bar. `spread_get_state` and `spread_get_feedback` report it as `brand`.

- **Brand set:** call `spread_get_brand` and design with only its fonts (by role), colors (by role), type scale and spacing. Follow its rules. Rules marked `learned` are the user's own taste, so weigh them highest. `spread_lint` flags `brand-font`, `brand-color` and `brand-scale`; fix every one, or say why one is deliberate. A brand is a system, not a template: a strong idea still beats a safe layout in brand colors.
- **No brand:** this is a personal project. Never use any brand kit's fonts, colors or rules here, even if the library has some. Choose a look for this piece and say what it is in the board note.
- **Never switch** the project's brand (`spread_use_brand`) unless the user asks.
- **Importing a brand:** when the user asks to bring one in from a Claude design system, `DESIGN.md`, brand CSS or a style guide, read the source yourself. Then call `spread_save_brand` with colors and their roles, fonts (families Spread has, or `fontFiles`), `typeScale` (`px` for screens, `pt` for print), `spacing`, `voice`, a short `description`, and the guideline's do's and don'ts as rules with `source: 'brand'`. Ask before passing `use: true`.

## Layout: stacks on one scale

The user tweaks every carousel by hand after you. When the type on a slide sits in nested auto layout stacks, moving the CTA further from the copy is one gap in the right panel instead of dragging four layers and re-measuring, and whatever they nudge lands on the same steps you used. Spacing is also how a reader sees what belongs together before reading a word: an eyebrow tucked against its headline reads as one unit, and the copy set well apart from the action reads as a separate thought. Three blocks at one even distance read as three unrelated things.

**The scale.** Every board has a unit. On a 1080px slide it is 8, so every gap and padding is one of 0 4 8 16 24 32 48 64 96 128 192. Six names cover nearly every decision, and you pass the name, not the number:

| Name | What it's for | On a 1080 slide |
|---|---|---|
| `inside` | parts of one element: an icon and its label, the lines of a sign-off | 8 |
| `related` | lines of one unit: eyebrow and headline, label and value, price and terms | 16 |
| `item` | equals in a list: fact rows, captions, paragraphs | 24 |
| `group` | between groups: the heading unit and the body | 48 |
| `section` | between sections, or the copy and a CTA that must stand apart | 96 |
| `page` | the outer inset from the slide edge, the same on every slide | 64 |

Each level is at least twice the one inside it. A frame has exactly one gap, so things that deserve different distances can't share a frame: they go in different stacks, nested. Before you send a stack, ask whether its children really are equals; if they aren't, they need stacks of their own. `spread_get_state` returns `scale` with the unit, steps and role values for the active board. A raw number that's off the scale is snapped to the nearest step and reported in `snapped`; treat that as a sign you were measuring by eye.

**Bad:** one column, gap 24, four children: eyebrow · 24 · headline · 24 · body · 24 · CTA. Four equals, no hierarchy.

**Good:** [[eyebrow · 16 · headline] · 48 · body] · 96 · CTA, that is [[eyebrow · related · headline] · group · body] · section · CTA. The eyebrow belongs to the headline, the copy reads as one thought, the action stands apart.

The idea underneath: a headline belongs to the copy under it more than to the photo above it, and the action stands apart from both. The easy way to build it is a flat list of role-tagged children, letting `gap: 'auto'` (the default) do the nesting:

```js
spread_add_nodes { boardId, nodes: [
  { type: 'stack', key: 'cover', width: 720,
    place: { slide: 0, at: 'bottom-left' },              // inset defaults to 'page' (64)
    children: [
      { type: 'text', key: 'kicker', role: 'eyebrow', text: 'Now leasing' },
      { type: 'text', key: 'headline', role: 'headline', text: 'Light,\nall day.' },
      { type: 'text', key: 'body', role: 'body', text: 'Two bay windows and a sunroom on the quiet side of the block.' },
      { type: 'text', key: 'cta', role: 'cta', text: 'Tour Saturday 1–3' } ] } ] }
```

That comes back as exactly the Good tree above, with the new stacks keyed `cover-copy`, `cover-heading` and so on and listed in `nested`. How `auto` decides, in two levels:

- The lines of a heading unit (eyebrow, headline, subhead, meta) sit at `related`.
- Heading unit to body is `item` when the heading is one line (just a headline), `group` when it has two or more (eyebrow and headline). That pair is the copy.
- Leading pictures (media), the copy and a trailing action (cta, price) sit one level further out: `group` when the copy's gap is `item`, `section` when it is `group`. With no body (eyebrow, headline, an address as `meta`, then price) the outer gap is `group`: [eyebrow · 16 · headline · 16 · address] · 48 · price.
- A pair of a one-line heading and body gets `item`; label and value, or two heading lines, get `related`; like items (same role, or keys like `fact-1`, `fact-2`) get `item`.

`spread_lint`'s `uniform-gap` uses this same rule and flags a frame only where the builder would have grouped it differently, so a flat role-tagged list in an `auto` stack passes. Nest by hand when you want a different distance, and then name every gap.

Type props are left out above: a text child with a `role` and no type props of its own takes the project text style of the same name when there is one; otherwise set `fontFamily`, `fontWeight`, `fontSize`, `lineHeight` and `fill` as usual. In a stack with a `width`, `body`, `caption` and `fine` text fills and wraps; every other role hugs, so break headlines with `\n`, and give long copy `role: 'body'` (text with no role always hugs).

`place: { slide, at, inset }` anchors a top-level stack once, from its measured size (`at`: `top-left`, `top`, `top-right`, `left`, `center`, `right`, `bottom-left`, `bottom`, `bottom-right`). After you change its text, send `place` again in `spread_update_nodes` to re-anchor it. Read the `tree` that `add_nodes` and `update_nodes` return: it shows every stack's gap and gap role and its box, so you can check the hierarchy before rendering.

**What floats free.** Coordinates are for pictures and for the deliberate seam move; words go in stacks. Photos, full-bleed backgrounds, scrims and type that crosses a seam keep their `x`/`y`, and you mark why: `free: 'bleed'` (a full-bleed photo or background), `free: 'seam'` (anything that crosses a slide seam), `free: 'overlay'` (a scrim, a badge), `free: 'art'` (decoration). If you add two or more loose text layers to one slide in one call, Spread wraps them into a stack for you (reported in `wrapped`); that's a safety net, not the way to build. `spacing: 'free'` on a call keeps raw values and loose layers exactly as sent, for a deliberate exception you name in your report. Layers the user edited by hand are never snapped.

**Lint holds you to it.** `spread_lint` reports `off-scale` (a gap or padding off the scale), `free-layer` (two or more text layers floating outside auto layout on one slide), `uniform-gap` (three or more unlike children at one gap), `grouping` (an inner stack not tighter than the one around it; a heading unit needs at most half), `card-padding` (a filled frame whose padding is smaller than its gap), `gap-count` (more than five distinct gaps on a board) and `type-steps` (two font sizes less than 1.2x apart). They are warnings, but they are exactly what the user would otherwise fix by hand: fix every spacing warning before the user sees the work. Each message names the frame, the numbers and the fix.

## 2. Moves: the vocabulary

A carousel is a **sequence of moves**. Compose with these. Pictures are placed with coordinates: `X = i*W` is slide `i`'s left edge, `W`×`H` the slide size. Type is built as placed stacks (above), always `page` (64) in from the edge, the same on every slide.

| Move | Build it | Use it for |
|---|---|---|
| **Type cover** | Slide background = paper or ink (`spread_set_document { slideBackgrounds }`). A placed stack: headline 180–320px, lineHeight 0.85–0.95, one to three words per line, with one small label (22–28px) `related` to it. Nothing else, or a photo entering from the right edge (see Seam bridge). | Openers when the idea is strong in words |
| **Hero bleed** | One image `x=X, y=0, w=W, h=H` (or `w=2W` across two slides), `free: 'bleed'`. Set `crop {zoom, cx, cy}` on purpose. At most one line of type, as a placed stack where the photo is quiet. | The best photo, full volume |
| **Seam bridge** | A photo or headline that spans `x = k*W`, `free: 'seam'`, placed by `x`/`y`. The seam must land on a quiet part of the image (sky, wall, floor), never through a face, window edge or key feature. A headline breaks between words. | Pull the swipe: the reason a carousel is seamless |
| **Punch-in** | Paper background. A tight crop (`zoom` 1.6–2.5) of a detail from a photo already shown, inset by `section` (96). One sentence (30–38px, lineHeight 1.3, `role: 'body'`) below it, `group` away. | Texture, craft, a specific feature |
| **Breather** | Paper or ink background. One line, one number, or a folio. At least 70% empty. | Rhythm after loud slides |
| **Fact sheet** | Typographic table: a stack of `h` rows at `item`, each row label and value with `justify: 'between'`, 2px rules (thin `rect`s) between them. No icons, no pills. | Beds, baths, sq ft, terms |
| **Panorama run** | One image across 2–3 slides (`w = k*W`, `free: 'seam'`), or `spread_arrange { mode:'panorama', slides }` for a photo-led stretch. | Views, long rooms, outdoor space |
| **Stacked pair** | Two landscape photos on one slide, one above the other, each the full slide width, meeting in the middle or with one gutter from the scale. Not side by side: two halves next to each other are thin strips on a phone, and most rooms lose their sides. Four small ones in a 2×2 only for details that read small. | Two rooms that belong together, or landscape photos that would lose too much as a full slide |
| **Closing photo** | A second strong photo, full bleed, with the ask in its quiet part: one line that gives a reason, then what to do ("Link in bio for details"). The same typefaces and anchor as the cover, so the post ends where it began. | The close for photo-led posts |
| **Finale** | A color field (ink or the accent). A placed stack: price as the hero (160–260px) with terms (30–36px) `related` to it, one rule, then the CTA (28–32px) a `group` below. | The close |

**Sequencing rules**

- Open loud: the cover the user picked in the cover round (§5). Slide 1 has to stop the thumb on its own.
- Change density as you go: loud, wide, close, quiet, wide, resolve. Never more than two of the same move in a row, except a panorama run.
- At least one quiet slide (Breather, Punch-in or Fact sheet) in anything over 6 slides.
- End on a Closing photo or a Finale: one ask, matched to the cover.
- On a photo-led post, let the photos be photos: type on the cover, a facts slide and the closing slide, no captions on the rooms between unless the user wants them. Photos fill the slide to its edges; none stops partway across a slide.
- `spread_arrange` is for photo-led runs and quick posts. Don't arrange a board built from moves: it refills every slide with photos and buries the type slides.

**Type system**: one display face and one text face, at most. Make the pairing do something: extreme scale contrast, italic against upright, condensed against wide. Prefer the user's brand fonts. The bundled faces (Instrument Serif, Fraunces, Playfair, DM Serif, Bebas, Inter, DM Sans, Space Grotesk, Archivo) are fine, but are the faces generated designs reach for, so don't use one by reflex. Pick a size scale before building, for example 24 / 34 / 72 / 260, and stick to it.

Emphasis inside a sentence is a span (`spans: [{ match: '2 months free', fontWeight: 700 }]`), not a second text layer.

## 3. The Floor (hygiene: fix silently)

Run `spread_lint { boardId }` after every build pass and fix what it finds, then check the render for what lint can't see. Never report these as design decisions.

- Every error, and every spacing warning (`off-scale`, `free-layer`, `uniform-gap`, `grouping`, `card-padding`, `gap-count`, `type-steps`). The one that may stay is `crosses-seam` on a deliberate Seam bridge marked `free: 'seam'` that breaks between words; say so.
- Type sits `page` (64) in from every slide edge, the same on every slide: placed stacks do this for you (lint's own `margin` check is 60).
- Contrast: type on a photo sits on a quiet, even area. If you need a scrim, use `{kind:'linear', angle:180, from:'#00000000', to:'#000000B3'}` (angle 180 = darkens toward the bottom; 0 = top, 90 = right), marked `free: 'overlay'`. A scrim is a choice, not the default.
- Slide 1 survives Instagram's 3:4 profile-grid crop: keep cover type and the subject at least 40px inside the left and right edges on 1080×1350 (more on wider formats).
- No empty slides, no stranded layers, no layer off the strip, no text overflowing its box.
- Repeated elements (captions, folios) share one anchor across slides: the same `place` on each.
- Every fact on the board matches the brief exactly.

## 4. The Bar (quality: what makes it good)

Answer each in one sentence while looking at the render. A board must pass five of six before the user sees it.

1. **Idea:** What's the one thought, in five words or fewer? ("Light, all day." "A 1926 building, rebuilt.")
2. **Lead:** On each slide, what is the single dominant element? If two things compete, one shrinks.
3. **Scale contrast:** Is the biggest type at least 4× the smallest? Timid scale is the most common failure.
4. **Rhythm:** Does density change across the swipe, with at least one quiet beat?
5. **Gestalt:** Do slides group into beats that read as a sequence, through one margin, repeated anchors, a consistent palette and a bridge across at least one seam? And on each slide, does the spacing alone show which lines belong together and what stands apart?
6. **One surprise:** What would make someone stop or swipe back? If nothing, add one (an unexpected crop, a type cover, a color finale, a headline on the seam).

**Never ship the template look**: a dark fade, a white serif headline bottom-left and a tracked caps eyebrow on the cover; every slide photo-only at the same density; three text blocks of equal weight; centered everything; tracked caps labels on every slide; text shadows as the legibility fix; web UI on a poster (pills, icons, buttons). Emoji only when the user or their brand uses them.

## 5. Modes

### The cover round (every carousel, first)

The cover decides whether anyone sees the rest, and the closing slide decides whether they act. They are also what gets sent back most, usually as "generic", "boring" or "hard to read". So they are designed first, as real options, before any other slide exists. Skip the round only when the user hands you the cover or says "just make it"; then still sketch three for yourself and build the best.

1. **Look.** `spread_view_photos`. Then `spread_review_covers { boardIds }` on two or three finished posts of the same kind (`spread_list_boards { finished: true, kind: 'carousel' }`): those covers are what this user approves. Read `spread_taste`: `covers` is how they judged earlier rounds. Read the brand's rules and guidelines; a rule there beats anything in this guide.
2. **Find the hooks.** Write six cover lines and keep the best three. A hook is about the reader or the place, specific enough that it could only be this post: a neighborhood people want, the thing in the photo, a number that surprises. "Now leasing" and "Your new home awaits" fit every listing, so they stop nobody. Two to six words. Facts come from the brief, never invented.
3. **Pick a shape for each**, three or four, no two alike:

| Shape | Build it | Best when |
|---|---|---|
| **Masthead** | The name (neighborhood, building, issue) set across the top at nearly the full width, 180px or more, one small line at the foot. The photo fills the slide and its subject stands below the name. | The photo has quiet sky or wall on top |
| **Low title** | The hook in two or three tight lines, 110–170px, in the photo's quiet lower part; one line of facts `related` to it. | The subject sits high |
| **The number** | One figure (price, square feet, minutes to somewhere) at 220px or more with a few words that make it matter. | The number is the news |
| **Close-up** | A tight crop of one detail, big and a little strange, with a short line that needs the swipe to be answered. | A detail is better than the wide shot |
| **Panel** | Photo to three edges, a flat panel in a brand color for the rest (at least a quarter of the slide), type set large in it. | Every photo is busy, so type has nowhere quiet |
| **Type only** | Paper or ink, the hook at 200px or more, nothing else. | The words are stronger than any photo you have |

4. **Match the closing slide** to its cover: same faces, same anchor, a different strong photo (or the panel color), one reason and one ask.
5. **Set type for the photo, not on top of it.** Put it in a band the photo sheet calls quiet, in the color that reads there. Busy everywhere: choose another photo or the Panel before reaching for a scrim. Large type at tight line height (0.9–1.0), slightly negative letter spacing, one weight contrast; the second line at most a third of the headline's size. No outlines, boxes, badges, floating rules or labels that say nothing.
6. **Make them**: `spread_make_covers { boardId?, options }`. It returns every cover next to each other, then each at phone size with its profile-grid tile, a FIX list, and any options that are too alike.
7. **Critique as a stranger scrolling past** (the critic pass below, on the covers). For each: do I stop? Do I know what it is? Could any other account have posted it? Fix with `spread_update_nodes`, rebuild the ones that fail, and look again with `spread_review_covers`. Two rounds at most.
8. **Show and wait.** A line per option (letter, idea, why someone stops), your pick, and offer to mix one's cover with another's closing slide. Build nothing else until they choose.
9. **Use it.** `spread_use_cover { fromBoardId, slides, name }` starts the post: their cover, empty slides, their closing slide. Or `{ fromBoardId, toBoardId }` puts it into a post that exists.

"The cover is boring" or "try other covers" on a finished-looking post is this round again with `boardId`: the photo slides stay as they are.

### A. Quick post (one board)

"Make today's carousel", one clear brief.

1. Brief and photos (§1), then the cover round above.
2. `spread_use_cover` with the picked option. Plan the slides between as a sequence of moves (§2), written down as `1 Cover · 2–3 Panorama · 4 Hero · 5 Stacked pair · 6 Hero · 7 Fact sheet · 8 Closing photo`, with every photo named by its number and used once.
3. Fill the empty slides with **one** `spread_add_nodes { boardId, nodes }`: every layer keyed, photos marked `free`, type in placed stacks. Leave the cover and closing slide alone.
4. `spread_lint { boardId }` and `spread_render_slides { boardId, scale: 0.5 }`, then the same with `view: 'squint'` and `view: 'phone'` (one `spread_batch`). Fix the Floor, and close lint's `taste` gaps (or name why one stays). Score the Bar honestly: in the squint the lead must win; at phone size every word you need must read. Iterate with `spread_update_nodes` until it passes; two or three passes is normal.
5. Point the user at anything they should eyeball by hand (`spread_select`), say what to look at, then export when they're happy (§7).

**From a listing link.** `spread_use_listing { url }` before anything else: it returns the facts (`inWords` is ready for the facts slide) and brings the photos in at full size. Never retype facts off a page or guess one it doesn't have. When the project already has a good post in this series and the user wants the next one, start from it: `spread_use_listing { boardId: <that row>, url, fill: true, copy: true }`. Then rewrite every `stillToWrite` line that is about the old apartment, look at the photos with `spread_view_photos`, and give each slide the photo that suits it (`spread_update_nodes { updates: [{ key, assetId }] }`); the old post's order was chosen for other rooms. Lint, render, look.

### B. Directions (ideation)

"Give me some directions", "show me options", "explore". The default is **3 directions**. The user can ask for more, but more is rarely better. When what they want to choose is the look of one post, the cover round is the quicker way to ask; build whole directions when the sequence itself is in question.

1. **Plan before building.** Before building, write each direction's **idea as one sentence** (what it bets on and why it suits this audience), and start the board note with it. The critic judges the board against that sentence, and a board that doesn't deliver its idea fails, however clean it is. Then write each direction as: idea (≤ 5 words), move sequence, type system, palette, and which reference it borrows from. The three must differ in **structure**: a different cover move and a different sequence. A different font or color alone isn't a direction. Typical spread: one type-led, one photo-led, one that does something unexpected with the seams. Directions converge in the back half unless you stop them, so no two directions may share their lead photo, their first multi-slide photo, or their finale treatment (for example: color-field price, a photo with the price set in it, a fact sheet that closes on the CTA).
2. **Build each direction as its own board.** `spread_create_board` (with a name and a note), `spread_set_document` for color slides, and one `spread_add_nodes` per board. Use `spread_make_variants` only for variations within a direction, never to fake structural difference.
   - Name: the idea in 2–4 words ("Light, all day"). No letters or numbers; the app shows the row letter.
   - Note: one sentence describing **what the row visibly does**, one on the tradeoff, each under 140 characters. Never describe something the render doesn't show.
3. **Floor pass.** Lint and render each board (`spread_lint { boardId }`, `spread_render_slides { boardId, scale: 0.4 }`) and fix every Floor issue.
4. **Critic pass** (below). Fix or rebuild whatever it fails. At most two rounds, then show what you have and say what's still weak.
5. **Report and wait.** `spread_render_overview { boardIds }` for the final look, then present using the director guide's "Presenting" format (table, your pick, next step, one card). Don't export until the user picks.

### The critic pass

The builder grading its own work is how generic designs get approved. Get a second opinion with a different brief. Run it on every cover round, and for 3 or more directions, one round each.

- **If you can start a subagent** (Claude Code's Agent/Task tool), start one with this prompt, filling in the brackets:

  > You are a creative director who has seen ten thousand real-estate and lifestyle carousels and is tired of generic ones. Be blunt. Brief: [facts, goal, brand]. For each board id in [ids], call `spread_render_overview { boardIds: [id], maxSide: 2000 }`, `spread_render_slides { boardId: id, scale: 0.4 }`, the same with `view: 'squint'` and with `view: 'phone'`, and `view: 'grid'` for the cover, and read the board's note from `spread_get_state { boardId: id, detail: 'summary' }`. Score each board against this Bar, one sentence per question: [paste §4 questions and the "never ship" list]. Also say: does the note match what the render shows? Are the boards structurally different from each other, or the same layout restyled? Return per board: pass/fail per question, the single biggest problem, and one concrete fix. When the problem is spacing or grouping, give the fix as stacks, roles and gaps ("put kicker and headline in their own stack at related; raise the gap to the CTA to section"), not coordinates; otherwise give sizes, crops or the move to swap. Don't edit anything.

  For a cover round, give it the same opening and brief, then: "Call `spread_review_covers { boardIds: [ids] }`. You are scrolling fast. For each option: would you stop, and at what exactly? What is it about, from the picture alone? Which words are hard to read at phone size? Could any other account have posted it? Name the single biggest problem and one concrete fix (photo, words, position, size). Then rank them, and say which two are closest to each other. Don't edit anything."

- **Otherwise** (for example in Claude Desktop), do it yourself as a separate, explicit step: re-render, read only the brief and the Bar, and write the critique before looking at your own notes. Assume each board is weaker than you think.

Apply the critic's fixes. A board that fails three or more questions gets rebuilt with a different move sequence, not patched.

## 6. Follow-up turns

Call `spread_get_feedback` **before anything else**. It returns:

- `activeBoardId` and `selection` (`[{ id, key, name, type, text }]`): what "this", "this row" and "make this bigger" mean. Act on exactly those.
- `boards[]` with `status`, `userEditsSinceClaude` and `userTouched` (layers the user edited by hand since your last change). Past 12 rows it lists only the active row and rows changed since your last change, with `others` counting the rest; pass `boardIds` for rows the user names.

Rules:

- **Respect hand edits.** Never overwrite a `userTouched` layer, or rebuild a row with `userEditsSinceClaude > 0`, without asking. Learn from them: "You pushed the headline bigger on B. Do the same on C?" `userTouched` says which layers changed, not how: compare against your last `spread_get_state` before claiming what they did.
- **Picked rows are the direction.** Push them; leave rejected rows alone. Never delete rows on your own; offer to, and only `spread_delete_board` after a yes.
- **Don't move the user's focus.** Don't call `spread_activate_board` or `spread_select` unless they ask to be shown something.
- **"Push C further"**: `spread_make_variants { boardId: C, variants: [2–3 takes] }`. Each take pushes one thing harder: bigger scale contrast, a bolder cover move, a tighter crop rhythm, a riskier seam. Use `changes` (by key), `add` and `arrange` (with `slides`) as needed. Run the Bar on each take before reporting.
- **"Mix them"** ("B's cover, C's type, A's pacing"): say in one line how you read it, then make one new row: duplicate the row whose structure you keep, copy the other rows' layers in by key with `add` (or rebuild those slides), and restyle to the type system and palette they asked for. Present it next to its sources. Borrowing from a rejected row is fine when asked; never rebuild it whole under a new name.
- **"Make the headline smaller everywhere"**: one `spread_update_nodes { boardId, updates: [{ key: 'headline', fontSize }] }` per row, skipping rejected rows and rows where the user touched the headline.
- **"Tighter", "give the CTA more room"**: change the gap of the stack that holds them, one role step at a time (`spread_update_nodes { updates: [{ key: 'cover', gap: 'section' }] }`), never by moving children. If the stack was placed at the bottom, re-send its `place` so it stays anchored.
- **"Here are the high-res photos"**: `spread_swap_photos { boardId, paths: [folder], allRows: true }`. It finds each photo by what it shows and keeps every crop, so don't rebuild or re-crop anything. Look at the `lookFirst` pairs yourself and settle them with `pairs`; tell the user which photos had no match. Render and check.
- **"Go with C"**: if it isn't picked, `spread_update_board { boardId: C, status: 'picked' }`. Then export.
- **"Make it a Story too", "and a Reel cover", "put it in the e-blast"**: `spread_make_formats { boardId, formats: ['story' | 'reel-cover' | 'email-header'], slides? }`. It reads the carousel's words by role and its photos by focal point and lays them out again on 1080×1920 (copy clear of the top 256, bottom 384 and the lower-right buttons; a Reel cover keeps only its heading at grid size) or on a 600px email (`intoBoardId` puts the header into an existing email; pass `link` when you know the page the button should open). Crops center on each photo's subject, and a photo too short to fill 1920px sharp fills a band instead: read the notes and tell the user when a bigger photo would fill the frame. Then lint and render each new row (`view: 'phone'`, `'grid'` for a Reel cover) and fix it like any draft. Never shrink a carousel slide into a Story by hand.
- **"Here are the numbers"** (the user pastes a post's insights): `spread_record_performance { boardId, paste }` on the row that went up; say which row and the saved-or-shared rate it came to.
- **"That's the one, lock it"**: only when the user says the design is final, `spread_update_board { boardId: C, finished: true, why }` with their words for why. That locks the row and saves it to the library. Then read its `handEdits` and save the lessons as design notes.
- **Reasons become rules.** `boards[].statusReason` is why the user picked a row or set it aside ("Too busy", "Love the type", or their own words). Apply it now. When the same reason comes up twice, or the user makes the same hand edit twice, offer once to make it a rule. For example: "You've set two rows aside as too busy. Add 'One focal point per slide' to the brand's rules?" Only on a yes, call `spread_save_brand { id, addRules: [{ kind, text, source: 'learned' }] }`. Without a brand, apply it for this project only.
- **Fewer calls.** Chain the steps of one change with `spread_batch`, for example `update_nodes`, then `lint`, then `render_slides`. Every call can cost the user a permission click.
- Render the affected rows with `spread_render_overview { boardIds }` before reporting back.

## 7. Export

`spread_export_slides { boardId, folder, prefix }`, a 1080px PNG per slide (Instagram's own size; pass `scale: 2` only when the user asks for high-res files), into a dated folder such as `~/Pictures/Spread/2026-10-27-<listing-slug>`, with `prefix` set to the slug. Use today's real date. Tell the user the folder path and the file count. Spread autosaves, so the other rows stay available: don't offer `spread_save_project` (with a path it writes a second copy of the project, which clutters Home). If the row has a listing and was made on an earlier day, read it again first (`spread_use_listing { boardId }`) and say if the rent or availability changed.

**The caption goes with the post.** Before exporting, write it and save it with `spread_update_board { boardId, caption }`; it is exported as `<prefix>-caption.txt` beside the slides and shown in Preview. If the user has a caption skill or a brand voice guide, use it and follow its format exactly. Otherwise: the first 125 characters are all most people see, so open with what makes the place worth a tap; facts only from the listing; one plain call to action. Write "Unit 306", never "#306" (it becomes a hashtag). Fix the `problems` the call returns. If asked, also draft alt text for each slide.

## Emails

Email boards (`kind: 'email'`, 600px wide) have their own skill: use `spread-eblast` for e-blasts and newsletters.
