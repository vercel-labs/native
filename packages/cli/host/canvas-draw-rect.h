// The destination rect of a canvas drawImage, on whole pixels.
//
// A canvas 2D draw writes its destination rect at once, so every edge has to be a finite number
// on the bitmap before anything is converted or a pointer is formed. The check here is done on
// the doubles: they hold values no int does, a NaN fails every comparison, and the sum of two
// edges cannot wrap the way a sum of two ints can. Both edges are then rounded, not the origin
// and the width, so the rounded rect stays inside the one that was checked.

#ifndef NATIVE_CANVAS_DRAW_RECT_H
#define NATIVE_CANVAS_DRAW_RECT_H

#include <math.h>

/** Answers 1 and fills the rounded rect when a draw may write it: a finite rect with a positive
 *  size, wholly on the bitmap. Answers 0 for anything else, which the caller draws the slow way
 *  (clipped, by CoreGraphics). */
static inline int canvas_draw_dest_rect(double dx, double dy, double dw, double dh, int cw, int ch,
                                        int *rx, int *ry, int *rw, int *rh) {
  if (cw <= 0 || ch <= 0) return 0;
  if (!(dx >= 0) || !(dy >= 0) || !(dw > 0) || !(dh > 0)) return 0;
  if (!(dx + dw <= (double)cw) || !(dy + dh <= (double)ch)) return 0;
  int x0 = (int)llround(dx), y0 = (int)llround(dy);
  int x1 = (int)llround(dx + dw), y1 = (int)llround(dy + dh);
  if (x1 <= x0 || y1 <= y0) return 0;
  if (x0 < 0 || y0 < 0 || x1 > cw || y1 > ch) return 0;
  *rx = x0;
  *ry = y0;
  *rw = x1 - x0;
  *rh = y1 - y0;
  return 1;
}

#endif
