// The canvas drawImage destination rect (host/canvas-draw-rect.h): a rect on the bitmap is
// accepted and rounded, everything else is refused, and no accepted rect ever names a pixel off
// the bitmap. Built with ASan and UBSan, so an int sum that wrapped or a conversion of a double
// no int holds fails the run.

#include <math.h>
#include <stdio.h>

#include "canvas-draw-rect.h"

static int failed = 0;

static void check(const char *name, int ok) {
  if (!ok) failed++;
  printf("%s %s\n", ok ? "ok  " : "FAIL", name);
}

static int is_rect(int rx, int ry, int rw, int rh, int cw, int ch) {
  return rx >= 0 && ry >= 0 && rw > 0 && rh > 0 && (long long)rx + rw <= cw && (long long)ry + rh <= ch;
}

int main(void) {
  int rx = -1, ry = -1, rw = -1, rh = -1;
  // A rect on the bitmap is its own whole pixels.
  check("a whole rect on the bitmap is itself",
        canvas_draw_dest_rect(0, 0, 1324, 596, 1324, 596, &rx, &ry, &rw, &rh) && rx == 0 && ry == 0 &&
          rw == 1324 && rh == 596);
  check("a fractional rect rounds outwards no further than the bitmap",
        canvas_draw_dest_rect(0.4, 0.4, 1323.2, 595.2, 1324, 596, &rx, &ry, &rw, &rh) &&
          is_rect(rx, ry, rw, rh, 1324, 596) && rx == 0 && ry == 0 && rw == 1324 && rh == 596);
  check("a rect that rounds to nothing is refused",
        !canvas_draw_dest_rect(0, 0, 0.4, 0.4, 1324, 596, &rx, &ry, &rw, &rh));
  // Every one of these is off the bitmap or not a rect at all.
  check("a negative origin is refused",
        !canvas_draw_dest_rect(-1, 0, 10, 10, 1324, 596, &rx, &ry, &rw, &rh));
  check("a negative size is refused",
        !canvas_draw_dest_rect(0, 0, -10, 10, 1324, 596, &rx, &ry, &rw, &rh));
  check("a zero size is refused",
        !canvas_draw_dest_rect(0, 0, 0, 10, 1324, 596, &rx, &ry, &rw, &rh));
  check("a NaN edge is refused",
        !canvas_draw_dest_rect(NAN, 0, 10, 10, 1324, 596, &rx, &ry, &rw, &rh) &&
          !canvas_draw_dest_rect(0, 0, NAN, 10, 1324, 596, &rx, &ry, &rw, &rh));
  check("an infinite edge is refused",
        !canvas_draw_dest_rect(INFINITY, 0, 10, 10, 1324, 596, &rx, &ry, &rw, &rh) &&
          !canvas_draw_dest_rect(0, 0, 10, INFINITY, 1324, 596, &rx, &ry, &rw, &rh));
  // The finding's shape: an origin and a width whose int sum wraps past INT_MAX.
  check("an origin whose int sum with the width wraps is refused",
        !canvas_draw_dest_rect(2147483000.0, 0, 1000, 1000, 1324, 596, &rx, &ry, &rw, &rh));
  check("a double no int holds is refused",
        !canvas_draw_dest_rect(1e300, 1e300, 1e300, 1e300, 1324, 596, &rx, &ry, &rw, &rh) &&
          !canvas_draw_dest_rect(-9.3e18, 0, 10, 10, 1324, 596, &rx, &ry, &rw, &rh) &&
          !canvas_draw_dest_rect(0, 0, 9.3e18, 9.3e18, 1324, 596, &rx, &ry, &rw, &rh));
  check("a rect just past the right and bottom edges is refused",
        !canvas_draw_dest_rect(1324.5, 0, 10, 10, 1324, 596, &rx, &ry, &rw, &rh) &&
          !canvas_draw_dest_rect(0, 596.5, 10, 10, 1324, 596, &rx, &ry, &rw, &rh));

  // Every accepted rect, over edges that straddle the canvas, int limits and the doubles' range:
  // none may name a pixel the bitmap does not hold.
  const double edges[] = {0.0,    0.25,   0.5,     1.0,      3.5,      1323.5,  1324.0,
                          1324.5, 2147483000.0, 2147483647.0, 2147483648.0, 4294967296.0,
                          1e300,  -1e300, -0.5,    -1.0,     -2147483648.0, NAN,
                          INFINITY, -INFINITY};
  int n = (int)(sizeof(edges) / sizeof(edges[0])), accepted = 0, off = 0;
  for (int a = 0; a < n; a++)
    for (int b = 0; b < n; b++)
      for (int c = 0; c < n; c++)
        for (int d = 0; d < n; d++) {
          int x, y, w, h;
          if (!canvas_draw_dest_rect(edges[a], edges[b], edges[c], edges[d], 1324, 596, &x, &y, &w, &h))
            continue;
          accepted++;
          if (!is_rect(x, y, w, h, 1324, 596)) off++;
        }
  printf("sweep: %d accepted rects, all on the bitmap: %s\n", accepted, off == 0 ? "yes" : "NO");
  check("no accepted rect names a pixel off the bitmap", off == 0 && accepted > 0);

  printf(failed == 0 ? "\nall passed\n" : "\n%d failed\n", failed);
  return failed == 0 ? 0 : 1;
}
