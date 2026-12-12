// The FFI-boundary check on an uncompressed texture upload: the region's byte count must fit the
// view the host was handed. Built with the address and undefined-behaviour sanitizers by
// tests/webgl-upload-bounds.ts, so the count itself cannot read outside anything it measures.

#include <stdio.h>

#include "gl-upload-size.h"

static int failed;

static void ok(int cond, const char *what) {
  if (!cond) failed++;
  printf("%s %s\n", cond ? "ok  " : "FAIL", what);
}

int main(void) {
  // RGBA8 is four bytes a pixel; a 2x2x2 region is 32 bytes.
  ok(gl_pixel_bytes(0x1908, 0x1401) == 4u, "RGBA8 is four bytes a pixel");
  ok(gl_upload_fits(2, 2, 2, 0x1908, 0x1401, 32u), "an exact 3D view fits");
  ok(!gl_upload_fits(2, 2, 2, 0x1908, 0x1401, 31u), "one byte short is refused");
  ok(!gl_upload_fits(2, 2, 2, 0x1908, 0x1401, 0u), "an empty view is refused");

  // RGB8 rows are three bytes; the host sets UNPACK_ALIGNMENT to 1, so the tight count is 6.
  ok(gl_upload_fits(1, 2, 1, 0x1907, 0x1401, 6u), "a tight RGB8 region fits");
  ok(!gl_upload_fits(1, 2, 1, 0x1907, 0x1401, 5u), "a short RGB8 view is refused");

  // Packed types carry a whole pixel at once, not components times element size.
  ok(gl_pixel_bytes(0x1907, 0x8363) == 2u, "RGB 5_6_5 is two bytes a pixel");
  ok(gl_pixel_bytes(0x1908, 0x8368) == 4u, "RGBA 2_10_10_10_REV is four bytes a pixel");
  ok(gl_pixel_bytes(0x1908, 0x8363) == 0u, "a packed type with the wrong format is not counted");
  ok(gl_pixel_bytes(0x84F9, 0x8DAD) == 8u, "depth/stencil 32F is eight bytes a pixel");
  ok(gl_pixel_bytes(0x1908, 0x140B) == 8u, "RGBA16F is eight bytes a pixel");

  // A pair the check does not know, or a dimension the driver rejects, is the driver's error to
  // raise: the host passes it through rather than guessing at a byte count.
  ok(gl_upload_fits(2, 2, 2, 0x9999, 0x1401, 0u), "an unknown format is left to the driver");
  ok(gl_upload_fits(2, 2, 2, 0x1908, 0x9999, 0u), "an unknown type is left to the driver");
  ok(gl_upload_fits(0, 2, 2, 0x1908, 0x1401, 0u), "a zero dimension is left to the driver");

  printf(failed == 0 ? "\nall passed\n" : "\n%d failed\n", failed);
  return failed == 0 ? 0 : 1;
}
