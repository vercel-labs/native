# tonal

A RAW editor mid-edit. The tone curve's highlight point is dragged, and on every frame the curve
is refitted, a 256-entry table is rebuilt from it and applied to every pixel of the photograph,
and the histogram follows the table. A wipe divides the flat original from the graded picture and
slides to show more of it, the last three looks arrive in the grid, and a probe reads the luma
under it before and after. After the opening the curve point and the wipe both follow a drag.

React 19 renders the window and Tailwind 4 builds the stylesheet. The tool switch, the Share
button, the channel toggles and the sliders' value fields are `@ui-sdk/react` parts
(`SegmentedControl`, `Button`, `ToggleGroup`, `Input`). The eight sliders and the progress bar are
plain `role="slider"` and `role="progressbar"` elements for now: the UI SDK's `Slider`, `NumberInput`
and `Progress` format their values with `Intl.NumberFormat`, which the macOS runtime doesn't have yet. The photograph is `images/coast.jpg`, decoded once and read with `getImageData`; the
regrade writes the picture back with `putImageData`, the looks are the same picture drawn through
a canvas `filter`, the original is the canvas under a CSS `filter`, and the wipe is a `clip-path`.
The curve is inline SVG. Press R to play the opening again.

## Build

```console
$ node ../../packages/cli/compiler/cli.ts build . -o build/tonal
$ NATIVE_STEPS='wait 400 | frame 0 | frame 900 | print #io-out' NATIVE_SNAPSHOT=tonal.png ./build/tonal
```

## Styles

`style.css` is the Tailwind 4 build of `input.css`; regenerate it after editing the styles:

```console
$ npm run css
```

The fonts in `fonts/` are Geist and Geist Mono, under the SIL Open Font License (`fonts/LICENSE.txt`).
