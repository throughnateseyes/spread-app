---
name: spread-eblast
description: Build e-blasts and newsletters as email boards in the Spread app using the spread_* MCP tools, then export inbox-safe HTML plus images. Use whenever the user wants an email, e-blast, newsletter, resident notice, event invite or listing blast made "in Spread", wants to lay out or edit an email visually on the Spread canvas, or asks to export an email board's HTML.
---

# E-blasts in Spread

**Foundations.** Under this guide sits `spread-craft`: hierarchy and gestalt, color, typography, and what stays readable in each format, with the review loop that checks them. `spread_guide` appends it; if you loaded this as a skill, load `spread-craft` too.

Spread has **email boards**: rows on the same canvas as the carousels, 600px wide, height growing with the content. You build the email from templates, fill in the facts, look at it, and Spread compiles it to table-based, inline-styled HTML plus image files. The user sees every change live and can fix things by hand.

**House rules come from the project.** Follow the project's brand kit if it has one, and if the user has their own email skill or style guide, read it before writing copy or delivering. The built-in templates use a neutral style (Georgia + Arial, one accent colour, 32px side padding, square corners, one underlined text-link CTA). Don't restyle them unless asked, but do bring their spacing onto the scale (see "Spacing"). The rules broken most often:

- Sentence case on headings and the CTA. No superlatives.
- For housing, never describe who a place suits (fair housing).
- Never invent square footage, rent, availability, amenities or walk times. Pull facts from listing pages the user gives you, or ask.
- One CTA per email. Live text for anything that matters (dates, addresses, CTAs), never baked into an image.
- Footer keeps the mailing address and the unsubscribe link.

## How an email board is built

- One root auto-layout column frame, 600px wide. Its children are **sections**: frames named `Section / …` (masthead, hero, listing, story, CTA, footer…).
- Edit with the normal tools: `spread_get_state { boardId }` for ids, `spread_update_nodes` to change text and props, `spread_add_nodes { parentId }` to add inside a section (or the root), `spread_delete_nodes` to remove a section.
- Template copy marks every fact as a `{{TOKEN}}` (`{{ADDRESS}}`, `{{BEDS}}`, `{{LISTING_URL}}`, `{{HERO_ALT}}`…). Tokens appear in **text** and in **layer names**.
- The compiler reads tags in **layer names**:
  - `[link:URL]` in a template layer's name is its link (the CTA is `See the listing > [link:{{LISTING_URL}}]`). Replace it with the `link` prop.
  - `[alt:…]` sets an image's alt text. Describe the content ("Sunny living room with bay windows"), not the file.
  - `[button]` marks a bulletproof button. The templates use text links instead.
  - `[raster]` flattens a frame into one picture. Avoid it for anything with words.
- **Phone layout lives on the layers, not in names.** By default every row keeps its desktop layout on phones, shrunk to the screen, so an email looks the same everywhere (the user wants that; RentCafe strips the CSS that widens stacked columns). That's the email's `phoneLayout` ('same', the default, or 'stack'; `spread_update_board`, also in Export → On phones). Only with 'stack' do rows marked `phoneStack: 'stack'` (right panel "On phones"; `spread_update_nodes`) stack. Switch it only when the user asks. Older `[stack]` / `[nostack]` tags still work, and the property wins. `phoneFullWidth: true` on a photo takes it edge to edge on phones. Text inside a card should hug its words or fill the card, never a narrow fixed width (`spread_lint` flags it as `narrow-text`). `spread_preview_email` warns when text in a two-across row wraps at phone width: stack that row or shorten the text.
- Bold a few words in a sentence with `spans: [{ match: 'Saturday, November 14', fontWeight: 700 }]`; they compile to inline `<span>` styles every inbox honours.
- Grids of similar cards (listings, events): build ONE card, then `spread_repeat { key: 'card', columns: 2, rows: [...] }` instead of writing each card. Put `{{field}}` in the card's text and links, and `[alt:{{unit}} living room]` in the photo's layer name for alt text per card. Pass `fields: { Photo: 'photo' }` for photo layers. Photo values can be web links; Spread downloads them. To change the design afterwards, update any one card: style reaches them all, values stay in that card's row.
- Repeated type and spacing: name it once with `spread_save_styles` (`linkMatching: true` picks up layers that already look that way), then set `textStyle: 'Body'` on text and `space: { gap: 'Section gap' }` on frames. To change it later, change the style, not the layers.
- To set a link: `spread_update_nodes { updates: [{ id, link: 'https://example.com/…' }] }`. It clears any `[link:…]` tag from the name. `spread_list_links` shows every link and flags empty ones; run it before export.
- Link a whole card, not its pieces: put the link on the card frame (the listing's auto layout) and every part of it (photo, price, address) opens the page. A piece's own link wins over the card's, so don't give pieces their own link unless they go somewhere else on purpose. `spread_list_links` returns `clashes`: `inside` (a piece goes somewhere other than the card around it: remove the piece's link with `{ id, link: null }`), `same` (two listings go to the same page: almost always a pasted link, give each its own URL) and `partial` (only part of a card is clickable: move the link to the card frame and clear the pieces'). Fix every `inside` and `same` before export; the send check holds the email until you do. Links can be set on a done row too. Tracking tags go on the board, once: `spread_update_board { tracking: 'utm_source=…&utm_campaign=…' }`.
- To change alt text, rename the layer and keep the tag.

## Spacing: stacks on one scale

The user tweaks every email by hand after you. When each section is nested auto layout stacks, giving the CTA more room is one gap in the right panel instead of shifting every layer under it, and whatever they set lands on the same steps you used. Spacing is also how a reader sees what belongs together: an eyebrow tucked against its headline reads as one unit, and a CTA set apart reads as the thing to do. One even gap makes every line an equal.

**The scale.** Every board has a unit; on a 600px email it is 4, so every gap and padding is one of 0 2 4 8 12 16 24 32 48 64 96. Six names cover nearly every decision, and you pass the name, not the number:

| Name | What it's for | On an email |
|---|---|---|
| `inside` | parts of one element: an icon and its label, the lines of a sign-off or address | 4 |
| `related` | lines of one unit: eyebrow and headline, price and terms, label and value | 8 |
| `item` | equals in a list: paragraphs, detail rows, cards | 12 |
| `group` | between groups: the heading unit and the body | 24 |
| `section` | between sections (as a section's top padding) | 48 |
| `page` | the side inset of every section | 32 |

Each level is at least twice the one inside it. A frame has exactly one gap, so things that deserve different distances can't share a frame: they go in different stacks, nested. Before you send a stack, ask whether its children really are equals; if they aren't, they need stacks of their own. A raw number off the scale is snapped to the nearest step and reported in `snapped`; treat that as a sign you were measuring by eye.

**Bad:** one column, gap 12, four children: eyebrow · 12 · headline · 12 · body · 12 · CTA. Four equals, no hierarchy.

**Good:** [[eyebrow · 8 · headline] · 24 · body] · 48 · CTA, that is [[eyebrow · related · headline] · group · body] · section · CTA. The eyebrow belongs to the headline, the copy reads as one thought, the action stands apart.

The idea underneath: a headline belongs to the copy under it more than to the photo above it, and the action stands apart from both. The easy way to build it is a flat list of role-tagged children, letting `gap: 'auto'` (the default) do the nesting:

```js
spread_add_nodes { boardId, parentId: '<root column id>', nodes: [
  { type: 'stack', key: 'story', name: 'Section / Story', width: 'fill',
    pad: { t: 'section', r: 'page', b: 0, l: 'page' },
    children: [
      { type: 'image', key: 'story-photo', assetId: '<tray id>', w: 536, h: 300 },
      { type: 'text', key: 'headline', role: 'headline', text: 'The roof deck reopens Saturday' },
      { type: 'text', key: 'body', role: 'body', text: 'New planters, new lights, same view.' },
      { type: 'text', key: 'cta', role: 'cta', text: 'See the new deck >', link: 'https://example.com/deck' } ] } ] }
```

That comes back as photo · 24 · [headline · 12 · body] · 24 · CTA, with the new stack keyed `story-copy` and listed in `nested`. How `auto` decides, in two levels: the lines of a heading unit (eyebrow, headline, subhead, meta) sit at `related`; heading to body is `item` after a one-line heading and `group` after two or more lines (that pair is the copy); leading pictures, the copy and a trailing action (cta, price) sit one level further out, `group` when the copy's gap is `item` and `section` when it is `group`, so add an eyebrow above that headline and the CTA moves out to 48. Label and value get `related`, like items (same role, or keys like `unit-1`, `unit-2`) get `item`. `spread_lint`'s `uniform-gap` uses the same rule and flags a frame only where the builder would have grouped it differently, so a flat role-tagged list passes. Nest by hand when you want a different distance, and then name every gap.

On an email the root column positions the sections (`place` is ignored), and each section carries the space above it in its top padding, so the root's own gap stays 0. A text child with a `role` and no type props of its own takes the project text style of the same name when there is one. In a stack with a width, `body`, `caption` and `fine` text fills and wraps; other roles hug, and text with no role always hugs, so long copy needs `role: 'body'` (lint's `narrow-text` catches fixed-width text in a card). Read the `tree` that `add_nodes` and `update_nodes` return: every stack with its gap, gap role and padding.

**Filling a template.** The built-in sections still space unlike children with one gap of 12 (heading, body and CTA all 12 apart) and carry a few off-scale numbers (6, 10, 20), so `spread_lint` reports `uniform-gap` and `off-scale` on them. Don't ignore those: when you fill a template, regroup each section into heading / body / action stacks (`spread_wrap_nodes` on the heading layers keeps their ids, or rebuild the section as a stack) and move its numbers onto the scale. Saved `saved:` templates the user made are their house look: lint them too, and ask before restructuring one.

**Lint holds you to it.** On email boards `spread_lint` runs the spacing rules: `off-scale`, `uniform-gap`, `grouping` (an inner stack not tighter than the one around it; a heading unit needs at most half), `card-padding` (a filled card whose padding is smaller than its gap) and `gap-count` (more than five distinct gaps). Fix every one before the user sees the email; each message names the frame, the numbers and the fix. `spacing: 'free'` on a call keeps raw values for a deliberate exception you name in your report.

## Brand: the project's design system

Every project uses one brand kit or none, and the user switches it in the top bar. `spread_get_state` and `spread_get_feedback` report it as `brand`.

- **Brand set:** call `spread_get_brand` and design with only its fonts (by role), colors (by role), type scale and spacing. Follow its rules. Rules marked `learned` are the user's own taste, so weigh them highest. `spread_lint` flags `brand-font`, `brand-color` and `brand-scale`; fix every one, or say why one is deliberate. A brand is a system, not a template: a strong idea still beats a safe layout in brand colors.
- **No brand:** this is a personal project. Never use any brand kit's fonts, colors or rules here, even if the library has some. Choose a look for this piece and say what it is in the board note.
- **Never switch** the project's brand (`spread_use_brand`) unless the user asks.
- **Importing a brand:** when the user asks to bring one in from a Claude design system, `DESIGN.md`, brand CSS or a style guide, read the source yourself. Then call `spread_save_brand` with colors and their roles, fonts (families Spread has, or `fontFiles`), `typeScale` (`px` for screens, `pt` for print), `spacing`, `voice`, a short `description`, and the guideline's do's and don'ts as rules with `source: 'brand'`. Ask before passing `use: true`.

## Flow

1. **Intake.** Work out the email type (listing blast, newsletter, resident notice, event) and gather the facts, links and photos. Read listing pages the user links. Ask only for what's genuinely missing, in one short list.
2. **Photos.** `spread_import_photos { paths }` if they aren't in the tray yet. Note the asset ids in the order you want them used.
3. **Create from the right template.** `spread_list_email_templates`, then `spread_create_email { template, name, note, photoIds }`. The user's own templates come first (ids start with `saved:`); prefer them, because they are the house look. Built-in: `listing-spotlight` (one unit), `newsletter`, `resident-notice`, `event`, or `blank`. The board lands below the active row and becomes active. For a recurring send, the project is the series ("SF e-blasts") and each email row is named for its send ("SF monthly / December"); the project's name is its own, so never rename a row to name the project.
   **From a carousel.** When the email carries a carousel the user already made (this week's post, a finished listing carousel), don't rebuild its look by hand: `spread_make_formats { boardId: <carousel>, formats: ['email-header'], intoBoardId: <this email> }` puts a header section in (its photo at 3:2, eyebrow, headline, one line and a button, in inbox-safe type on the email scale), or without `intoBoardId` a new email row starting from it. Pass `link` (the listing or event page) when you have it; otherwise the button takes the carousel's own link, and the notes say where it came from, so check it.
4. **Shape it.** Add sections with `spread_add_email_section { sectionId, index, photoIds }`, again preferring the user's `saved:` sections. Without an index a section lands just above the footer. Delete sections the email doesn't need. One job per email.
   **Listing links → cards.** When the user gives listing links (a rental site's /listing/… pages), fill the listing cards with `spread_fill_listing_cards { urls, sort: 'price' }` instead of reading pages and typing facts yourself. It reads each page, sorts cheapest first, fills price, "Address Unit N" and "Neighborhood | N BD | N BA", links each card to its listing, and sets each photo to the listing photo already cropped to the frame by the photo host (its own web address, nothing to upload). It adds cards when there are more links than cards and lists extras it left alone. Use `preview: true` first if you want to check what the pages say. Read its `problems` and `failed` and tell the user (off the market, missing price or photo); a missing fact is left as a `{{TOKEN}}`.
   **One listing.** For an email about a single apartment, `spread_use_listing { url }` gives the facts and full-size photos; with `fill: true` it updates a copy of an earlier listing email (`copy: true`), its links included, and lists the lines left to write.
5. **Fill every token.** `spread_get_state { boardId }`, find each `{{…}}` in `text` and in `name`, and replace it with `spread_update_nodes` (one call, many updates). Write the copy in the brand's voice. Then regroup the template's sections into heading / body / action stacks on the scale (see "Filling a template").
   **Subject and preview text live on the board.** Propose three subject + preview pairs in your reply, set your pick with `spread_update_board { subject, preheader }` (subject under ~60 characters; preview 40–90, not repeating the subject). The user sees and edits them under Inbox in the right panel, and the export uses them.
6. **Lint and look.** `spread_lint { boardId }` and fix every spacing warning, then `spread_render_slides { boardId, scale: 0.6 }` renders the email as one tall image, and `view: 'phone'` shows it at phone width (one `spread_batch`). Check hierarchy, spacing rhythm, crops, that every word reads at phone size, and that nothing reads as a template.
   **Matching a past send?** Lay it over the board with `spread_set_overlay { path }`, then `spread_compare_overlay` gives the difference in pixels: fix `drift` from the top down, then `regions`.
7. **Look at the inbox view.** `spread_preview_email { boardId }` shows the real HTML on desktop and phone. Fix every `fix` check (sideways scrolling, words lost with images off, linked pictures with no alt text), and look again with `views: [{ images: false }]` if pictures carry the message.
8. **Check the compile.** `spread_send_check { boardId }` should come back `ready`, then `spread_email_html { boardId }`. Fix every warning you can: unfilled tokens, missing alt text, links to `#`, missing unsubscribe, unsupported effects (shadows, gradients, rotation). Keep `bytes` under about 100 KB (Gmail clips at 102 KB). Then check that dates match their weekdays and every link works.
9. **Export with hosting.** `spread_export_email { boardId, host: 'wordpress' }` renders the images, uploads them to the user's WordPress media library (pictures that haven't changed are reused, so iterating is cheap) and writes `email.html` with the hosted URLs into a dated folder under `~/Pictures/Spread`. Subject and preview text come from the board.
10. **If WordPress isn't connected,** the export says so. Ask the user to connect it once (Export → Upload to WordPress: site, username, an Application Password from Users → Profile). Without it, export without `host`, have them upload the image files to a public host (not Drive or Box), ask for the base URL, and export again with `baseUrl` (saved on the board, so every later export and the user's Copy HTML use it). File names stay the same between the two exports and change only when a picture changes (readable names for a folder, a short hash for WordPress). Pictures already online (listing photos) get their own address with `spread_update_board { imageUrls: { nodeId: url } }` and are left out of the export. The HTML only comes back once every picture has a full web address (`ready: true`).
11. **Sending through RentCafe?** Set `spread_update_board { platform: 'rentcafe' }` once; other emails in the project follow it. RentCafe adds the unsubscribe link and mailing address, so the send check stops asking for them, and RentCafe hosts the pictures, so skip WordPress: `spread_export_email { boardId }` saves the pictures with readable names into the send's folder (`~/Downloads/<board name>`). Tell the user the folder path, ask them to drag the files into a RentCafe folder and send you that folder's link, then `spread_export_email { boardId, baseUrl }` and `spread_send_check { boardId, live: true }` to confirm every picture loads. When ready the export returns the final HTML (also copied) plus paste steps (Source view → select all → paste → switch back → test to your phone); pass them on. If a picture changes after the upload, its next export gets a -v2 name: tell the user which file to upload. The user can do all of it in Export, which shows the same three steps.
12. Check `warnings` once more. The user can also do all of this themselves in Export → Upload & copy HTML.
13. **Need a PDF too** (to print, attach, or send for approval)? `spread_export_pdf { boardId }` writes the email as one long page with real text and clickable links; `pages: 'letter'` splits it across US Letter pages without cutting through a line. The user can do the same from Export → Save as PDF.

## Delivering

In this order, and nothing more:

1. One line on what was built, with the folder path and `email.html`.
2. Anything unverified, flagged plainly: dates, prices, walk times, links.
3. Placeholders still needing real values (the export's warnings list them).

The user pastes `email.html` into their email tool. Spread autosaves, so the email board stays editable: don't offer `spread_save_project` (with a path it writes a second copy of the project, which clutters Home).

## The system: templates and references

- **Templates.** When an email (or one section of it: a masthead, an event list, a footer) is right, the user saves it from the row's ⋯ menu or by right-clicking the section. With their OK you can do it too: `spread_save_template { boardId | sectionId, name, description }`. Saved templates appear in New board, the Section menu and `spread_list_email_templates`, with their photos and fonts.
- **References.** Before a new email, `spread_list_library { boardKind: 'email' }` and open the references' images with Read. Their `why` is the quality bar: match it.
- **Done rows are locked references.** A done row (`finishedAt` set, `locked: true`: the user copied its HTML out, or marked it done) is the email as it went out. Before a new email, look at earlier done email rows (`spread_list_boards { finished: true, kind: 'email', limit: 5 }`, and library references with `finishedAt`). Never edit one; the tools refuse. To reuse it (next week's blast), `spread_duplicate_board` and edit the copy. Mark a row done yourself (`spread_update_board { finished: true, why }`) only when the user says so; they open one again just by editing it. When the user loves a result, offer once to save it as a reference, with a specific why (`spread_save_reference`).

## Iterating

- Follow-up turns: call `spread_get_feedback` first. The user may have edited the email by hand (`userTouched`); don't overwrite those layers without asking. `selection` says what "this" means.
- For alternative versions (subject angle, hero choice, section order), `spread_make_variants { boardId, variants }` copies the email board below itself. Address layers by `key`, or by the source board's ids.
- Re-run `spread_email_html` after every round of changes before exporting again.
- **Reasons become rules.** `boards[].statusReason` is why the user picked a row or set it aside ("Too busy", "Love the type", or their own words). Apply it now. When the same reason comes up twice, or the user makes the same hand edit twice, offer once to make it a rule. For example: "You've set two rows aside as too busy. Add 'One focal point per slide' to the brand's rules?" Only on a yes, call `spread_save_brand { id, addRules: [{ kind, text, source: 'learned' }] }`. Without a brand, apply it for this project only.
- **Fewer calls.** Chain the steps of one change with `spread_batch`, for example `update_nodes`, then `lint`, then `render_slides`. Every call can cost the user a permission click.
