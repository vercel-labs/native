# verso

A collaborative design canvas showing a festival campaign: a poster, a phone screen, a type
specimen, a palette, a wristband, and a "Passes" frame whose three cards are being resized
together.

A scripted pointer drags the selection's bottom-right handle in a loop. The three cards and the
gaps between them scale from the top-left corner, the numerals and discs grow with them, the
price row stays pinned, and the W and H fields and the dimension badge count every frame. Within
six px of the phone frame's right edge and of the bottom edge the specimen and the palette share,
the selection snaps and a guide draws, with equal-gap markers once both have snapped. Two
collaborators' cursors move meanwhile. A real press on the handle takes the resize over
(`setPointerCapture`), with the same snapping.

React 19 renders the canvas and the panels. The segmented control, the layers tree, the align
toggles, the switches, the avatars, the Share button and the floating toolbar come from
`@ui-sdk/react`. `stage.ts` moves the selection, the guides and the
cursors.

## Build

```console
$ node ../../packages/cli/compiler/cli.ts build . -o build/verso
$ NATIVE_STEPS='frame 0 | frame 16 | frame 1716 | print #dim' NATIVE_SNAPSHOT=verso.png ./build/verso
```

## Temporary: plain number fields and slider

The X/Y/W/H fields and the radius slider are a plain `<input>` and a plain `role="slider"`
element with the same styles, not the UI SDK's `NumberInput` and `Slider`: `@ui-sdk/core` formats
their values with `Intl.NumberFormat`, and the macOS runtime ships no `Intl` yet. Switch `Field`
and the radius control in `app.tsx` back once it does.
