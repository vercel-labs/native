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
  ok(gl_upload_fits(2, 2, 2, 0x1908, 0x1401, 32u, NULL), "an exact 3D view fits");
  ok(!gl_upload_fits(2, 2, 2, 0x1908, 0x1401, 31u, NULL), "one byte short is refused");
  ok(!gl_upload_fits(2, 2, 2, 0x1908, 0x1401, 0u, NULL), "an empty view is refused");

  // RGB8 rows are three bytes; the host sets UNPACK_ALIGNMENT to 1, so the tight count is 6.
  ok(gl_upload_fits(1, 2, 1, 0x1907, 0x1401, 6u, NULL), "a tight RGB8 region fits");
  ok(!gl_upload_fits(1, 2, 1, 0x1907, 0x1401, 5u, NULL), "a short RGB8 view is refused");

  // Packed types carry a whole pixel at once, not components times element size.
  ok(gl_pixel_bytes(0x1907, 0x8363) == 2u, "RGB 5_6_5 is two bytes a pixel");
  ok(gl_pixel_bytes(0x1908, 0x8368) == 4u, "RGBA 2_10_10_10_REV is four bytes a pixel");
  ok(gl_pixel_bytes(0x1908, 0x8363) == 0u, "a packed type with the wrong format is not counted");
  ok(gl_pixel_bytes(0x84F9, 0x8DAD) == 8u, "depth/stencil 32F is eight bytes a pixel");
  ok(gl_pixel_bytes(0x1908, 0x140B) == 8u, "RGBA16F is eight bytes a pixel");
  // The packed RGB9_E5 and RGB10_A2UI pairs are counted too: an unknown pair is now refused, so
  // leaving them out would refuse a valid upload and, worse, leave a short one unbounded.
  ok(gl_pixel_bytes(0x1907, 0x8C3E) == 4u, "RGB 5_9_9_9_REV is four bytes a pixel");
  ok(gl_pixel_bytes(0x8D99, 0x8368) == 4u, "RGBA_INTEGER 2_10_10_10_REV is four bytes a pixel");
  ok(gl_upload_fits(2, 2, 2, 0x1907, 0x8C3E, 32u, NULL), "an exact RGB9_E5 view fits");
  ok(!gl_upload_fits(2, 2, 2, 0x1907, 0x8C3E, 31u, NULL), "a short RGB9_E5 view is refused");

  // A pair no count knows is refused rather than passed on: a driver that does not reject the
  // call itself would read a region this check never bounded.
  ok(!gl_upload_fits(2, 2, 2, 0x9999, 0x1401, 0u, NULL), "an unknown format is refused");
  ok(!gl_upload_fits(2, 2, 2, 0x1908, 0x9999, 0u, NULL), "an unknown type is refused");
  ok(gl_upload_fits(0, 2, 2, 0x1908, 0x1401, 0u, NULL), "a zero dimension is left to the driver");

  // The unpack state the driver walks the view with. A row length wider than the region makes each
  // row read 8*4 bytes and leaves the last row its own width: 4x2 RGBA8 needs 32 + 16.
  GlUnpack wide = gl_unpack_tight();
  wide.row_length = 8u;
  ok(gl_upload_fits(4, 2, 1, 0x1908, 0x1401, 48u, &wide), "a padded row length fits the view it needs");
  ok(!gl_upload_fits(4, 2, 1, 0x1908, 0x1401, 47u, &wide), "a view short of the padded rows is refused");
  ok(!gl_upload_fits(4, 2, 1, 0x1908, 0x1401, 32u, &wide), "the tight count alone does not fit a padded read");

  // Rows skipped inside a taller source image start the region lower: rows 2 and 3 of a 4-row image.
  GlUnpack skipped = gl_unpack_tight();
  skipped.skip_rows = 2u;
  skipped.image_height = 4u;
  ok(gl_upload_fits(4, 2, 1, 0x1908, 0x1401, 64u, &skipped), "skipped rows fit the view they need");
  ok(!gl_upload_fits(4, 2, 1, 0x1908, 0x1401, 63u, &skipped), "a view short of the skipped rows is refused");
  // A region that runs past its source image is counted, not waved through: a desktop driver does
  // not enforce the WebGL rule that raises INVALID_OPERATION before it reads, so the rows below
  // the skip must be covered by the view like any others (3 + 2 rows of 4 RGBA8 pixels).
  skipped.skip_rows = 3u;
  ok(!gl_upload_fits(4, 2, 1, 0x1908, 0x1401, 79u, &skipped), "a region past its source image is refused");
  ok(gl_upload_fits(4, 2, 1, 0x1908, 0x1401, 80u, &skipped), "a region past its source image fits its count");

  const GlUnpack tight_2d = gl_unpack_tight();
  // A skipped image moves the start on by whole source images: two images of 2x2 RGBA8.
  GlUnpack images = gl_unpack_tight();
  images.skip_images = 1u;
  ok(gl_upload_fits(2, 2, 2, 0x1908, 0x1401, 48u, &images), "a skipped image fits the view it needs");
  ok(!gl_upload_fits(2, 2, 2, 0x1908, 0x1401, 47u, &images), "a view short of the skipped image is refused");
  // A 2D upload reads the one image it names and the driver ignores the skip, so a leftover
  // UNPACK_SKIP_IMAGES must not lengthen what its view has to cover: 2x2 RGBA8 is 16 bytes.
  ok(gl_upload_fits(2, 2, 1, 0x1908, 0x1401, 16u, &images), "a 2D upload ignores the skipped image");
  ok(!gl_upload_fits(2, 2, 1, 0x1908, 0x1401, 15u, &images), "a 2D view short of its rows is refused");

  // The packed 16-bit RGBA types carry a whole pixel in one 16-bit value: two bytes, not four.
  ok(gl_upload_fits(2, 2, 1, 0x1908, 0x8033, 8u, &tight_2d), "UNSIGNED_SHORT_4_4_4_4 counts two bytes a pixel");
  ok(gl_upload_fits(2, 2, 1, 0x1908, 0x8034, 8u, &tight_2d), "UNSIGNED_SHORT_5_5_5_1 counts two bytes a pixel");

  // The alignment pads every row but the last: 3 RGB8 pixels a row pad 9 to 12.
  GlUnpack aligned = gl_unpack_tight();
  aligned.alignment = 4u;
  ok(gl_upload_fits(3, 2, 1, 0x1907, 0x1401, 21u, &aligned), "an aligned RGB8 region fits 12 + 9");
  ok(!gl_upload_fits(3, 2, 1, 0x1907, 0x1401, 20u, &aligned), "a view short of the aligned rows is refused");

  // A span past 2^53 is no view's length, and the arithmetic that reached it is not exact.
  ok(!gl_upload_fits(1e9, 1e9, 1, 0x1908, 0x1401, (size_t)-1, NULL), "a span past 2^53 is refused");

  printf(failed == 0 ? "\nall passed\n" : "\n%d failed\n", failed);
  return failed == 0 ? 0 : 1;
}
