# tessel

A code editor with an agent's edit streaming into the open file. The removed lines fold away,
the added lines arrive in pieces behind a caret, each piece white at first and settling to its
syntax colour, and placeholder rows stand in for the lines still to come. When the file is done
the agent opens the test file and writes the tests the same way, then runs the suite. The agent
panel follows along: plan steps, a token counter over a scrolling bar chart, the changed files,
and a log of the lines written so far.

React 19 renders the window and Tailwind 4 builds the stylesheet. The file tree, the tabs, the
plan, the edit log, the buttons and the field are `@ui-sdk/react` parts (`Tree`, `Tabs`,
`Timeline`, `ScrollArea`, `Separator`, `Button`, `Input`), styled by their
`data-slot` and state attributes. The editor's lines are built by the app's own tokenizer, and the
stream runs from one `requestAnimationFrame` callback, so a headless run steps through it with
`frame`. The minimap and the token bars are canvases. Press R to start the stream again.

The context bar is a plain `role="progressbar"` element for now: the UI SDK's `Progress` formats its
value with `Intl.NumberFormat`, which the macOS runtime doesn't have yet.

## Build

```console
$ node ../../packages/cli/compiler/cli.ts build . -o build/tessel
$ NATIVE_STEPS='frame 0 | frame 16 | frame 1500 | frame 4500 | frame 4516 | print #place' NATIVE_SNAPSHOT=tessel.png ./build/tessel
```

## Styles

`style.css` is the Tailwind 4 build of `input.css`; regenerate it after editing the styles:

```console
$ npm run css
```

The fonts in `fonts/` are Geist and Geist Mono, under the SIL Open Font License (`fonts/LICENSE.txt`).
