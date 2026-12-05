---
name: spread-craft
description: The design foundations every Spread job stands on — hierarchy and gestalt, color theory, typography, and what stays readable and accessible in each format (Instagram feed and grid, Stories/Reels/TikTok, email, print, slides) — plus the review loop that checks them with Spread's lint and render views. Load it with the medium guide (spread-carousel, spread-document, spread-eblast) whenever designing or critiquing anything in Spread, and whenever the user asks about color, type, spacing, hierarchy, contrast, legibility or accessibility.
---

# Spread craft: the foundations

The medium guides own each format's workflow. This is the eye underneath all of them: how a senior designer decides what is big, what color it is, how type is set and whether it still works on a phone. Precedence: the user's design notes beat these defaults, the brand kit beats both on fonts and colors, and these beat your instincts.

Every rule here has a number so you can check it, and most are checked for you: `spread_lint` (rules named in brackets) and `spread_render_slides { view }`. Decide in this order, because each step constrains the next: **job → lead → reading order → value → color → type → space → check**.

## 1. Hierarchy: one job, one lead

- **One job per slide or section.** Say it in five words before building ("the light is the product"). Everything else supports it or goes.
- **One lead per slide** [focal-point]. The lead is at least **1.5×** the next size, or clearly heavier (+200 weight) and bigger. Two things at the same top size fight; nothing wins.
- **Three levels, four at most**: lead, support, detail (and a quiet meta line). Every extra level halves the effect of the others.
- **The tools of emphasis, strongest first:** size, value contrast (light against dark), weight, color, space around it, position (top left reads first; the middle stops the eye). Use one or two at a time. A lead that is bigger *and* bolder *and* colored *and* boxed is shouting.
- **Reading order is a path.** Feed slides read top-down in a Z (top left → top right → down → bottom left → bottom right); the CTA sits at the end of the path, not in the middle of it.
- **The squint test** (`view: 'squint'`): blurred, the slide should show its lead first and its next level second. If a logo, a decoration or a busy patch of photo wins, fix size, value or space. Never fix hierarchy by rewriting copy.

## 2. Gestalt: how the eye groups things

- **Proximity.** Space says what belongs together. Use the board's named distances: inside < related < item < group < section, each at least twice the one inside it [uniform-gap, grouping]. A headline is closer to its own body than to the photo above it.
- **Similarity.** Same role, same look, everywhere: every price the same size and weight, every eyebrow the same tracked caps. Use the project's text styles so one change reaches every layer [text-style]. Something that looks different must *be* different.
- **Alignment.** Each group shares one edge. A slide uses two or three alignment lines, not seven [alignment]. Big type aligns optically: quote marks and the round sides of O and C hang slightly past the edge.
- **Figure and ground.** Text needs a ground it can stand on: a calm part of the photo, a scrim, or a solid field. If the ground is busy, the text loses [photo-contrast].
- **Continuity.** On a carousel, a line, a photo or a color crossing the seam pulls the swipe. One deliberate bridge beats three accidental ones.
- **Common region.** Cards and boxes group, but cost weight. Prefer space; use a box only when space can't do it (a price tag on a busy photo).
- **Negative space is a shape.** Leave one large quiet area per slide (about 30–40% on a type slide). Even, timid margins everywhere read as "template".

## 3. Color

**Value first.** Get light against dark right before choosing hues: the design must work in grayscale (`view: 'grayscale'`). If the lead and its background merge into one gray, change lightness, not hue.

**Roles, not swatches.** About **60%** background or dominant tone, **30%** supporting tone (secondary surfaces, body text), **10%** accent. Spend the accent on the one thing to see or tap first (the price, the date, the CTA), never on decoration. Neutrals plus one accent; two accents at most [palette].

**From the photo.** With no brand, take the palette from the photos: a quiet, desaturated tone from the image for fields and backgrounds (the wall, the sky, the shadow side), and the accent either analogous (a deeper version of the photo's main hue: calm, premium) or complementary (the opposite of it: energy, stop-the-scroll). Name what you picked in a line.

**Discipline:**
- Big areas low saturation, small areas high saturation. A saturated full-bleed field is a deliberate move, not a default.
- Tint the neutrals toward the palette (warm gray beside terracotta, cool gray beside navy). Pure #808080 looks dead next to a photo.
- Near-black (#111–#1F1F1F) and off-white (#F5F2EC-ish, or the photo's lightest neutral) beat pure #000 on #FFF for large areas and long reading.
- Warm (reds, oranges, cream) advances and feels inviting; cool (blues, gray-greens) recedes and feels calm. Pick temperature from the photo's light: golden-hour photos want warm type and fields.
- Never: three or more accents, saturated text on a saturated field of another hue, meaning carried by color alone (red/green for good/bad fails for 1 in 12 men; add a word or a shape).

**Contrast targets** (WCAG): body text **4.5:1**, large text (48px+ on a 1080 slide, 18pt+ in print, or bold 38px+/14pt+) **3:1**, buttons and essential icons **3:1** against what's around them [contrast, photo-contrast].

**Text on photos**, in order of preference: (1) place the text on the calm part of the photo (sky, wall, shadow) chosen at the crop; (2) a gradient scrim from 0 to 55–70% black (or the palette's darkest color) under the text's third of the slide; (3) a solid field beside or under the photo. A drop shadow alone is a last resort. Lint measures the worst tenth of each line, not the average: a line that's fine except over the bright window still fails.

## 4. Typography

**A scale with real steps** [type-steps]. Pick a ratio per format and stay on it:

| Format | Ratio | Typical sizes |
|---|---|---|
| Social slide (1080 wide) | 1.5–2 (big jumps) | 28–32 body · 44–56 support · 88–160 lead · 22–26 labels |
| Email (600 wide) | 1.25–1.333 | 16 body · 20 lead-in · 28–36 headline · 14 meta (never below) |
| Letter/A4 print | 1.2–1.333 | 9.5–11pt body · 13–16 subhead · 24–48 head · 7.5–8.5 captions |
| Presentation (1920 wide) | 1.333–1.5 | 32–40 body · 56–72 titles · 24 minimum |

**Pairing.** Contrast on one axis, agree on the rest: a serif display with a sans text face, or one family with strong weight contrast (800 against 400). Never two similar sans-serifs, never more than two families [type-system], rarely more than three weights. Superfamilies (a serif and sans drawn together) pair safely.

**Line spacing changes with size** [leading]:

| Text | Line height |
|---|---|
| Display, 56px+ (24pt+ print) | 0.95–1.15 (tighter as it grows; all-caps can go to 0.9) |
| Subheads | 1.15–1.3 |
| Body | 1.35–1.6 (longer lines want more) |
| Captions and meta | 1.3–1.45 |

**Letter spacing changes with size** [tracking]: big type 0 to −3%, body 0, small all-caps labels **+5–12%**, never positive tracking on big lowercase. All-caps only for short labels and heads (four words or so) [caps-body].

**Measure** [line-length]: 45–75 characters per line in print and email, **30–45** on a phone-width social slide. Narrower than 25 reads choppy.

**Setting:**
- Left-aligned by default. Center only for 1–3 short lines (a cover line, a CTA). Never justify on screens.
- Break lines by sense, not by width: "Two bedrooms, / one big window", not "Two bedrooms, one / big window". Set display lines by hand.
- No single word alone on a last line [widow]; no heading stranded at the bottom of a column.
- Sentence case for headlines (more readable and more current than Title Case).
- Tabular numbers in tables and price columns so digits line up; real quotes (“ ”), apostrophes (’) and dashes (– for ranges, — for breaks).
- One emphasis method at a time: bold *or* color *or* size, not all three.
- Weights below 400 disappear at small sizes and over photos; keep light weights for big display on calm grounds.

## 5. Visibility and accessibility, by format

| Format | What must hold |
|---|---|
| **Instagram feed** (4:5, 1080×1350) | Readable at phone size (`view: 'phone'`, ~390pt wide): nothing you need below ~28px on the 1080 canvas (lint's floor is 20). The cover must read as a profile-grid tile (`view: 'grid'`, center 3:4 crop): one bold idea, no fine print, nothing important within ~40px of the left and right edges. Slide 1 hooks in half a second; slide 2 earns the swipe. |
| **Stories / Reels / TikTok** (9:16, 1080×1920) | Keep text out of the top 250px, the bottom 380px and the right 140px of the lower half: the platform draws names, captions and buttons there [safe-zone]. Fewer words, bigger: 48px+ for anything to read. |
| **Email** (600 wide) | Body 16px, never below 14 [tiny-text]. Buttons at least 44px tall with real text, not text in a picture. Key facts (price, date, address) as live text, so they survive images-off; alt text on every picture. Check dark mode and phone width with `spread_preview_email`. CTA above the fold. |
| **Print** (Letter/A4) | Body 9.5pt+, captions 7.5pt+, photos 300 dpi at size (150 minimum) [soft-photo], nothing important inside the margins. |
| **Slides** (16:9) | 24pt minimum, one idea per slide, readable from the back of the room. |

Everywhere: contrast targets above, never color alone for meaning, and text as text (searchable, translatable, readable by screen readers) wherever the format allows.

## 6. The review loop

Before anything reaches the user, look the way a designer looks (one `spread_batch` per board):

1. `spread_lint` and fix every error and spacing warning; every other warning needs a reason to stay.
2. `spread_render_slides` (normal): does it deliver its one-sentence idea?
3. `view: 'squint'`: does the lead win, then the next level?
4. `view: 'phone'`: can you read every word you need without straining?
5. `view: 'grayscale'` when color carries contrast; `view: 'grid'` for a carousel cover.
6. Lint's `taste` warnings (or `spread_taste { boardId }`): where the draft sits outside what this user has liked. Close each gap, or say in one line why this piece breaks the pattern on purpose.

Fix what fails with size, value, weight, space or crop. Two rounds, then show it and say in one line what's still weak.

## 7. Getting better with this user

Their reactions are data. When they pick, reject or hand-edit, turn the reason into a rule with numbers and save it with `spread_add_design_notes` (or as a learned brand rule when it's about the brand): "Leads at 2× the support size; the user shrank the 1.5× ones" beats "make headlines bigger". Their notes override this guide from then on.

Spread does the measuring for you: every row they pick, reject or finish is fingerprinted into a taste profile across all their projects, and their one-click reasons are matched to the numbers. `spread_taste { kind }` returns it: the middle half of what they liked (lead size, lead ÷ body, smallest text, words and things per slide, text and photo cover, accents, typefaces, leading, caps, centering, margins) and what each reason measures. Where the profile and this guide disagree, the profile wins for this user, unless it breaks a contrast or size floor (accessibility isn't a taste). With fewer than 3 liked rows of a kind it says so and judges nothing.
