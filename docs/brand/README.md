# Spread brand

The mark is **Slip**: one disc, cut along a vertical seam and slid, so the left half sits high and the right half sits low. It comes from what Spread does. A picture runs across the seam between two slides, and each slide holds its own piece of it. The two halves also happen to read as an S.

It is one flat shape in one colour. There is no second colour, no gradient and no outline, so it sits quietly in the top bar and still holds its shape at 16 px.

## Files

| File | Use |
|---|---|
| `spread-mark.svg` | The symbol on its 64-unit grid. Use it anywhere the mark appears on its own. It is ink on light and paper on dark, and follows the system theme when used as a favicon. |
| `spread-wordmark.svg` | The mark with "Spread" set in Inter SemiBold. The text is outlined, so the file needs no font. Mark and text are `#1d1d1f`. On dark backgrounds change the group's fill to `#e8e8ea`. |
| `../../assets/icon/icon.svg` | The macOS app icon source (1024 px canvas, 824 px rounded square, drop shadow in the margin). |
| `../../assets/icon/icon-square.svg` | Full-bleed rounded tile for Windows `.ico`, Linux and the Claude extension icon. |
| `../../src/ui/BrandMark.tsx` | The in-app 16 px mark. It takes `currentColor`; the top bar sets that to the `--text` token. |

To regenerate `assets/icon/icon.png`, `icon.icns`, `icon.ico`, `connector/icon.png` and the `build/` copies after editing an icon SVG, run `npm run icon`. This needs macOS and `rsvg-convert` (`brew install librsvg`).

## Colour

| Token | Hex | Role |
|---|---|---|
| Ink | `#1d1d1f` | Mark and wordmark on light backgrounds (the app's light `--text`) |
| Paper | `#e8e8ea` | Mark and wordmark on dark backgrounds (the app's dark `--text`) |
| White | `#ffffff` | The mark on the app icon |
| Icon body | `#2b2b30` to `#131315` | Vertical gradient behind the mark in the app icon |

The mark is always a single colour, and it takes the colour of the text around it. Spread Blue (`#0d99ff`, the app's `--accent`) stays an interface colour: it marks selection and primary actions, not the logo.

## Geometry

The mark is built on a 64-unit grid:

- It starts as a disc of radius 21.
- The seam is 4 units wide, from x 30 to x 34. At 16 px it is exactly 1 px wide, with its edges on half pixels, so it stays crisp on Retina screens.
- The left half has its centre at (30, 25) and the right half at (34, 39). The slide is 14 units, two thirds of the radius.
- The whole mark spans x 9 to 55 and y 4 to 60. It looks the same turned half a turn around the centre of the grid (32, 32), so centring the grid centres the mark.

## Clear space and minimum size

- **Clear space:** leave at least a quarter of the mark's height (14 grid units) empty on every side. In the wordmark, the gap between the mark and the "S" is 0.42 × the cap height. Keep that gap when you rebuild the lockup.
- **Minimum size:** 16 px for the mark, which is the size in the app's top bar. Set the wordmark no smaller than a 10 px cap height. Below that, use the mark on its own.
- In the wordmark the mark is 1.3 × the cap height and is centred on the cap height, not on the x-height.
- On the app icon the mark's grid is 512 px on the 824 px body (640 px on the full-bleed tile), so the mark is a little over half the tile's height.

## Don'ts

- Don't close the seam or slide the halves back into a whole disc. The cut and the slip are the idea.
- Don't flip it. The left half is the high one; mirrored, it stops reading as an S.
- Don't give the two halves different colours, and don't add gradients, outlines or shadows to the mark. The app icon's shadow belongs to the icon, not to the mark.
- Don't put the mark in a circle. The icon shape is the macOS rounded square, and the Windows and extension tile is a plain rounded square.
