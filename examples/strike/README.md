# strike

A dense trading terminal for one pair on one screen: a command line, the last price, a candle chart
with a volume profile and two liquidity walls, a cumulative depth chart, an order book, a trade
tape, and a position, PnL and ticket row. The book and the tape change every 100 ms and the price
every 250 ms; every four seconds a large buy prints, takes a third of the ask wall and steps the
price up, and the wall refills. Three canvases redraw every frame. React 19 renders it, Tailwind 4
styles it, and the timeframe, depth and grouping tabs, the book's depth meters and the
buttons come from `@ui-sdk/react`. The page draws under a hidden title bar, and Geist and Geist Mono are bundled
with `@font-face`; canvas text waits for `document.fonts.load()`.

The feed is a function of the frame clock, so a headless run can land on any frame of it.

## Build

```console
$ node ../../packages/cli/compiler/cli.ts build . -o build/strike
$ NATIVE_STEPS='frame 0 | wait 50 | frame 16 | frame 1300 | frame 1316 | print #last | print #clock' NATIVE_SNAPSHOT=strike.png ./build/strike
```

The fonts in `fonts/` are under the SIL Open Font License; see `fonts/OFL-Geist.txt`.
