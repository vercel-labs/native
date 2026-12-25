// The canvas pixel path's C core: premultiplying straight RGBA the way a browser stores a
// canvas pixel, and unpremultiplying it back the way getImageData reports it. The vector rows
// must agree with the scalar reference for every channel/alpha pair and for random rows, and the
// rounding must be Chrome's — Skia's round(c * a / 255), and the float pipeline's
// round-to-nearest-even of c * 255 / a.

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "premultiply.h"

static int fails = 0;

static void check(int ok, const char *what, int a, int b, int got, int want) {
  if (ok) return;
  if (fails < 20) printf("FAIL %s a=%d b=%d got=%d want=%d\n", what, a, b, got, want);
  fails++;
}

int main(void) {
  static uint8_t src[4 * 4096], want[4 * 4096], got[4 * 4096];

  for (int alpha = 0; alpha < 256; alpha++) {
    for (int c = 0; c < 256; c++) {
      src[0] = (uint8_t)c; src[1] = (uint8_t)c; src[2] = (uint8_t)c; src[3] = (uint8_t)alpha;
      premul_row_scalar(want, src, 1, 0);
      premul_row(got, src, 1, 0);
      unsigned p = (unsigned)c * (unsigned)alpha + 128u;
      int skia = (int)((p + (p >> 8)) >> 8);
      check(want[0] == got[0] && want[1] == got[1] && want[2] == got[2] && want[3] == got[3],
            "row vs scalar", c, alpha, got[0], want[0]);
      check(want[0] == skia, "premultiply vs Skia", c, alpha, want[0], skia);
      check(want[3] == alpha, "alpha kept", c, alpha, want[3], alpha);
    }
  }

  // Chrome's getImageData values for premultiplied 1 with alpha 6 and 3 with alpha 10.
  check(unpremul_round(1, 6) == 42, "unpremul 1/6", 1, 6, unpremul_round(1, 6), 42);
  check(unpremul_round(3, 10) == 77, "unpremul 3/10", 3, 10, unpremul_round(3, 10), 77);
  check(unpremul_round(2, 6) == 85, "unpremul 2/6", 2, 6, unpremul_round(2, 6), 85);
  check(unpremul_round(5, 10) == 128, "unpremul 5/10", 5, 10, unpremul_round(5, 10), 128);
  check(unpremul_round(255, 255) == 255, "unpremul opaque", 255, 255, unpremul_round(255, 255), 255);
  check(unpremul_round(0, 0) == 0, "unpremul transparent", 0, 0, unpremul_round(0, 0), 0);

  srand(1);
  for (int t = 0; t < 2000; t++) {
    int n = rand() % 4096;
    for (int i = 0; i < n * 4; i++) src[i] = (uint8_t)rand();
    for (int bgra = 0; bgra < 2; bgra++) {
      premul_row_scalar(want, src, n, bgra);
      premul_row(got, src, n, bgra);
      if (memcmp(want, got, (size_t)n * 4) != 0) {
        printf("FAIL row n=%d bgra=%d\n", n, bgra);
        fails++;
        break;
      }
    }
  }

  printf(fails == 0 ? "all passed\n" : "%d failed\n", fails);
  return fails != 0;
}
