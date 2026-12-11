# Vendored XCB headers

**Version:** libxcb 1.17.0
**Source:** https://xcb.freedesktop.org/ (headers from libxcb 1.17.0, as shipped in
Ubuntu 24.04's libxcb1-dev)
**License:** MIT — see `LICENSE` (the same notice heads every file in `xcb/`).

`xcb/` holds the public headers the X11 window backend compiles against: `xcb.h`,
`xproto.h`, `randr.h`, `render.h`, `shm.h`, `bigreq.h`, `xc_misc.h`, `xcbext.h` and
`xkb.h`. They are checked in so a host binary needs no `libxcb1-dev` (or any X11
development package) at build time; `xcb_dyn.c` is this project's own dlopen shim and
is not upstream code. At run time libxcb.so.1 and libxcb-randr.so.0 are optional:
a headless or Wayland-only machine never loads them.

Refresh by copying the headers from a libxcb release (the `xcb/*.h` files of the
installed package) without editing them.
