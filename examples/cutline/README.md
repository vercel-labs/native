# cutline

A film editor being scrubbed. The playhead moves along a five-track timeline, and on every frame
the viewer draws the picture under it, the timecode ticks, a ribbon of frames slides through its
centre, the RGB parade is recomputed from the picture's own pixels, and the track meters follow
the sound under the playhead. The scrub passes a cut to another shot and a dissolve between two.
After the opening move the playhead follows a drag anywhere on the timeline.

React 19 renders the window and Tailwind 4 builds the stylesheet. The workspace switch, the
buttons with their tooltips, the avatars and the clip's fields are `@ui-sdk/react` parts
(`SegmentedControl`, `Button`, `Tooltip`, `Avatar`, `Input`). The in and out bar and the track
meters are plain `role="slider"` and `role="meter"` elements for now: the UI SDK's `Slider`, `Meter`
and `NumberInput` format their values with `Intl.NumberFormat`, which the macOS runtime doesn't
have yet. The footage is one photograph per shot in `images/`, decoded
once; a shot's frames are a camera move over its plate, drawn with `drawImage`. The parade reads
a small copy of the viewer with `getImageData` and writes its plot with `putImageData`. Press R to
play the opening move again.

## Build

```console
$ node ../../packages/cli/compiler/cli.ts build . -o build/cutline
$ NATIVE_STEPS='wait 400 | frame 0 | frame 900 | print #digits' NATIVE_SNAPSHOT=cutline.png ./build/cutline
```

## Styles

`style.css` is the Tailwind 4 build of `input.css`; regenerate it after editing the styles:

```console
$ npm run css
```

The fonts in `fonts/` are Geist and Geist Mono, under the SIL Open Font License (`fonts/LICENSE.txt`).
