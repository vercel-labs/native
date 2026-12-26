// The Gaussian blur behind box-shadow, text-shadow, drop-shadow() and the blur() filter on the
// Linux host: three box blurs in each direction over premultiplied 8-bit pixels.
//
// The bytes it writes are the reference the snapshots hold, so every shortcut here is exact:
// only the pixels a blur can reach are visited, the column pass walks memory a row at a time,
// and the rounded mean is a multiply that gives the division's own quotient. The reference it
// must match lives in tests/gauss-blur-test.c. Its scratch memory follows the bitmap's size,
// never the blur's: a huge blur on a small layer costs no more memory than a small one.

#ifndef NATIVE_GAUSS_BLUR_H
#define NATIVE_GAUSS_BLUR_H

#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/**
 * The largest deviation blurred, in device pixels. A larger one (or an infinite one) blurs as
 * this one does: its boxes are already about two million pixels wide, far past any bitmap Cairo
 * can make, and the cap keeps every box width an int and below the multiply's limit.
 */
#define GAUSS_BLUR_MAX_SIGMA 1048576.0

/**
 * The rounded mean a box blur writes, (s + n/2) / n, by a multiply and a shift instead of a
 * division. With m = floor(2^55 / n) + 1 the product is exact for every sum a window of n bytes
 * can reach (s <= 255n) while n < 2^23, which GAUSS_BLUR_MAX_SIGMA keeps every box below.
 */
typedef struct {
  uint64_t mul;
  uint32_t half;
} BoxMean;

static inline BoxMean box_mean(long n) {
  BoxMean d;
  d.half = (uint32_t)(n / 2);
  d.mul = ((uint64_t)1 << 55) / (uint64_t)n + 1;
  return d;
}

static inline unsigned char box_mean_of(uint32_t s, BoxMean d) {
  // s is at most 255 times a bitmap's width and half is under 2^21, so their sum fits 32 bits.
  return (unsigned char)((uint64_t)(s + d.half) * d.mul >> 55);
}

/**
 * Writes the columns [xa, xb) of one row from the running sums, sliding the window as it goes:
 * `drop` and `add` say whether the column leaving it and the one entering it are inside the
 * row's non-transparent columns, which holds for the whole span.
 */
static inline __attribute__((always_inline)) void box_row_span(const unsigned char *in,
                                                               unsigned char *out, long xa,
                                                               long xb, long r, BoxMean d,
                                                               uint32_t *s, int drop, int add) {
  uint32_t s0 = s[0], s1 = s[1], s2 = s[2], s3 = s[3];
  for (long x = xa; x < xb; x++) {
    unsigned char *o = out + x * 4;
    o[0] = box_mean_of(s0, d);
    o[1] = box_mean_of(s1, d);
    o[2] = box_mean_of(s2, d);
    o[3] = box_mean_of(s3, d);
    if (drop) {
      const unsigned char *p = in + (x - r) * 4;
      s0 -= p[0]; s1 -= p[1]; s2 -= p[2]; s3 -= p[3];
    }
    if (add) {
      const unsigned char *p = in + (x + r + 1) * 4;
      s0 += p[0]; s1 += p[1]; s2 += p[2]; s3 += p[3];
    }
  }
  s[0] = s0; s[1] = s1; s[2] = s2; s[3] = s3;
}

/**
 * A box blur of `radius` pixels on each side along each row, over the rows [y0, y1) whose
 * non-transparent pixels lie in the columns [x0, x1). Everything outside those columns is
 * transparent, so a window's sum only ever takes in the columns inside them, and its mean still
 * divides by the whole window; the output is transparent beyond `radius` of them, and only the
 * columns [ox0, ox1) are written.
 */
static void box_blur_rows(const unsigned char *src, unsigned char *dst, size_t stride, long y0,
                          long y1, long x0, long x1, long ox0, long ox1, int radius) {
  const long r = radius;
  const BoxMean d = box_mean(2 * r + 1);
  // The column leaving the window after column x is x - r, inside [x0, x1) for x in
  // [x0 + r, x1 + r); the one entering is x + r + 1, inside for x in [x0 - r - 1, x1 - r - 1).
  // Between these edges both stay one way, so the row is a few spans with no test per pixel.
  long cuts[6] = {ox0, ox1, x0 + r, x1 + r, x0 - r - 1, x1 - r - 1};
  int n = 0;
  long pts[6];
  for (int i = 0; i < 6; i++) {
    long c = cuts[i] < ox0 ? ox0 : cuts[i] > ox1 ? ox1 : cuts[i];
    int j = n;
    while (j > 0 && pts[j - 1] > c) {
      pts[j] = pts[j - 1];
      j--;
    }
    pts[j] = c;
    n++;
  }
  long k0 = ox0 - r < x0 ? x0 : ox0 - r, k1 = ox0 + r + 1 > x1 ? x1 : ox0 + r + 1;
  for (long y = y0; y < y1; y++) {
    const unsigned char *in = src + (size_t)y * stride;
    unsigned char *out = dst + (size_t)y * stride;
    uint32_t s[4] = {0, 0, 0, 0};
    for (long k = k0; k < k1; k++) {
      const unsigned char *p = in + k * 4;
      s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; s[3] += p[3];
    }
    for (int i = 0; i + 1 < n; i++) {
      long a = pts[i], b = pts[i + 1];
      if (a >= b) continue;
      int drop = a >= x0 + r && a < x1 + r, add = a >= x0 - r - 1 && a < x1 - r - 1;
      if (drop && add) box_row_span(in, out, a, b, r, d, s, 1, 1);
      else if (drop) box_row_span(in, out, a, b, r, d, s, 1, 0);
      else if (add) box_row_span(in, out, a, b, r, d, s, 0, 1);
      else box_row_span(in, out, a, b, r, d, s, 0, 0);
    }
  }
}

/**
 * The same blur down each column, over the columns [x0, x1) whose non-transparent pixels lie in
 * the rows [y0, y1); the rows [oy0, oy1) are written. It walks the bitmap a row at a time with a
 * running sum per byte, so it reads memory in order. `zero` is a transparent row.
 */
static void box_blur_cols(const unsigned char *src, unsigned char *dst, size_t stride, long x0,
                          long x1, long y0, long y1, long oy0, long oy1, int radius,
                          uint32_t *sums, const unsigned char *zero) {
  const long r = radius;
  const BoxMean d = box_mean(2 * r + 1);
  const size_t off = (size_t)x0 * 4, bytes = (size_t)(x1 - x0) * 4;
  memset(sums, 0, bytes * sizeof(uint32_t));
  long k0 = oy0 - r < y0 ? y0 : oy0 - r, k1 = oy0 + r + 1 > y1 ? y1 : oy0 + r + 1;
  for (long k = k0; k < k1; k++) {
    const unsigned char *in = src + (size_t)k * stride + off;
    for (size_t i = 0; i < bytes; i++) sums[i] += in[i];
  }
  for (long y = oy0; y < oy1; y++) {
    unsigned char *out = dst + (size_t)y * stride + off;
    long dk = y - r, ak = y + r + 1;
    const unsigned char *drop = dk >= y0 && dk < y1 ? src + (size_t)dk * stride + off : zero;
    const unsigned char *add = ak >= y0 && ak < y1 ? src + (size_t)ak * stride + off : zero;
    for (size_t i = 0; i < bytes; i++) {
      uint32_t s = sums[i];
      out[i] = box_mean_of(s, d);
      sums[i] = s + add[i] - drop[i];
    }
  }
}

/** Whether a pixel is fully transparent black, all four bytes zero. */
static inline int pixel_clear(const unsigned char *p) {
  uint32_t v;
  memcpy(&v, p, 4);
  return v == 0;
}

/**
 * A Gaussian blur of standard deviation `sigma`, as three box blurs in each direction: the box
 * widths are chosen so their repeated convolution matches the Gaussian (Kutskir's sizes).
 *
 * Each box treats everything outside the bitmap as transparent, so only the rectangle holding
 * the bitmap's non-transparent pixels, grown by the radii applied so far, can change: a shadow's
 * layer has six deviations of transparent margin on every side and the three boxes reach about
 * three, so the rest is never touched. Inside that rectangle every byte is what blurring the
 * whole bitmap writes.
 *
 * Answers 0 when it could not get its scratch memory and left the pixels unblurred, and 1
 * otherwise, including when there was nothing to blur.
 */
static int gauss_blur(unsigned char *px, size_t w, size_t h, size_t stride, double sigma) {
  if (!(sigma > 0) || w == 0 || h == 0) return 1;
  if (!(sigma <= GAUSS_BLUR_MAX_SIGMA)) sigma = GAUSS_BLUR_MAX_SIGMA;
  double ideal = sqrt((12.0 * sigma * sigma / 3.0) + 1.0);
  int wl = (int)floor(ideal);
  if (wl % 2 == 0) wl--;
  if (wl < 1) wl = 1;
  int wu = wl + 2;
  double mIdeal = (12.0 * sigma * sigma - 3.0 * wl * wl - 12.0 * wl - 9.0) / (-4.0 * wl - 4.0);
  int m = (int)round(mIdeal);
  int sizes[3];
  for (int i = 0; i < 3; i++) sizes[i] = i < m ? wl : wu;
  // The rectangle [x0, x1) x [y0, y1) holding every non-transparent pixel.
  long x0 = (long)w, x1 = 0, y0 = -1, y1 = 0;
  for (size_t y = 0; y < h; y++) {
    const unsigned char *row = px + y * stride;
    size_t a = 0, b = w;
    while (a < w && pixel_clear(row + a * 4)) a++;
    if (a == w) continue;
    while (pixel_clear(row + (b - 1) * 4)) b--;
    if (y0 < 0) y0 = (long)y;
    y1 = (long)y + 1;
    if ((long)a < x0) x0 = (long)a;
    if ((long)b > x1) x1 = (long)b;
  }
  if (y0 < 0) return 1;
  // The column pass reads back only what the row pass just wrote, so `tmp` starts unset.
  unsigned char *tmp = (unsigned char *)malloc(h * stride);
  uint32_t *sums = (uint32_t *)malloc(w * 4 * sizeof(uint32_t));
  unsigned char *zero = (unsigned char *)calloc(w, 4);
  int ok = tmp != NULL && sums != NULL && zero != NULL;
  if (ok) {
    for (int i = 0; i < 3; i++) {
      int radius = (sizes[i] - 1) / 2;
      if (radius < 1) continue;
      // Across the rows: the rows stay, the columns grow by the radius.
      long ox0 = x0 - radius < 0 ? 0 : x0 - radius;
      long ox1 = x1 + radius > (long)w ? (long)w : x1 + radius;
      box_blur_rows(px, tmp, stride, y0, y1, x0, x1, ox0, ox1, radius);
      x0 = ox0;
      x1 = ox1;
      // Down the columns: the rows grow by the radius.
      long oy0 = y0 - radius < 0 ? 0 : y0 - radius;
      long oy1 = y1 + radius > (long)h ? (long)h : y1 + radius;
      box_blur_cols(tmp, px, stride, x0, x1, y0, y1, oy0, oy1, radius, sums, zero);
      y0 = oy0;
      y1 = oy1;
    }
  }
  free(zero);
  free(sums);
  free(tmp);
  return ok;
}

#endif
