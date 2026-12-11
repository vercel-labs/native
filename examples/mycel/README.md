# mycel

A notes app whose home is a graph around the focused note. One inline `<svg>` holds a radial tree:
five clusters, twenty-five topics and seventy-seven notes on three rings, laid out by arithmetic
rather than a simulation, so every frame is the same on every run. Branches are cubic curves,
links across the graph are quadratic curves drawn with `stroke-dasharray` up to a length measured
with `getTotalLength()`, with a dot at `getPointAtLength()`, and the outer ring's labels are
`<text>` turned along their radius.

The page is React 19 and Tailwind 4 with UI SDK controls: a segmented control for the view, a
slider for the depth, a progress bar on the link that is still forming, separators and buttons.

The app plays one pass on a loop: a query types itself into the search field, the notes it finds
brighten as each word is completed, one note is picked, three links draw from it and land in the
link log, three more start and stop partway, and six new notes arrive on the outer ring. The
column beside the graph follows: the note being linked, its suggested links and the counters.

## Build

```console
$ pnpm css
$ node ../../packages/cli/compiler/cli.ts build . -o build/mycel
$ NATIVE_STEPS='frame 0 | frame 16 | frame 2600 | print #query | print #links | print #added' NATIVE_SNAPSHOT=mycel.png ./build/mycel
how do forests remember
1,206
+6 links
```

The pass is counted from the first frame's timestamp, so a headless run draws the same picture for
the same `frame` time.

## Notes

The search field is drawn by the page: `Command` from `@ui-sdk/react` does not compile yet (see
the known compiler limitations).

The fonts are Geist and Geist Mono (SIL Open Font License, `fonts/LICENSE.txt`), and `icon.png` is
rendered from `icon.svg`.
