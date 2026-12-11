# Vendored libxkbcommon headers

**Version:** libxkbcommon 1.13.1
**Source:** https://github.com/xkbcommon/libxkbcommon (headers from the 1.13.1
release, as shipped in Ubuntu 24.04's libxkbcommon-dev)
**License:** MIT — see `LICENSE`; `xkbcommon/xkbcommon-keysyms.h` additionally carries
the Open Group and Silicon Graphics notices reproduced there.

`xkbcommon/` holds the public headers the window backends compile against:
`xkbcommon.h`, `xkbcommon-names.h`, `xkbcommon-keysyms.h`, `xkbcommon-x11.h`,
`xkbcommon-compose.h` and `xkbcommon-compat.h`. They are checked in so a build needs
no `libxkbcommon-dev` package; both libxkbcommon.so.0 and libxkbcommon-x11.so.0 are
loaded with dlopen at run time and are optional (a headless run never loads them).
There is exactly one copy of each header, under `xkbcommon/`, which is the include
path the code uses (`<xkbcommon/...>`).

Refresh by copying the `include/xkbcommon/` directory from a libxkbcommon release
without editing it.
