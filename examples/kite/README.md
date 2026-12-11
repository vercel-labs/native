# kite

A keyboard-first mail client on one screen, sorting its inbox by intent: each row is selected,
lifts out of the list as a card and flies along a curve into one of four bundle stacks, which takes
it as its top sheet while the list closes the gap, the count rolls down and the progress bar
advances. React 19 renders it, Tailwind 4 styles it, and the avatars, buttons, search field,
progress bar and separators come from `@ui-sdk/react`. The page draws under a hidden title bar,
and Geist and Geist Mono are bundled with `@font-face`.

The sequence is a function of the frame clock, so it loops, and a headless run can land on any
frame of it.

## Build

```console
$ node ../../packages/cli/compiler/cli.ts build . -o build/kite
$ NATIVE_STEPS='frame 0 | frame 16 | print #sorted | frame 1200 | frame 1900 | frame 1920 | print #sorted' NATIVE_SNAPSHOT=kite.png ./build/kite
```

The fonts in `fonts/` are under the SIL Open Font License; see `fonts/OFL-Geist.txt`.
