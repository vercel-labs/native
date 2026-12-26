// The Linux host's Gaussian blur (host/gauss-blur.h) against the plain three-box blur it
// replaced, byte for byte: shadow-like rects, noise, lone pixels, shapes on the bitmap's edges
// and empty bitmaps, at deviations from a fraction of a pixel to far past the bitmap and the
// cap, with padding in each row that must stay as it was. Built with ASan and UBSan, so a pass that
// reads or writes a byte outside the rows it was given fails the run.

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// The blur's own allocations go through these, so the test can see how much scratch it asks for
// and make it fail.
static size_t largest_alloc = 0;
static int fail_alloc = 0;
static void *test_malloc(size_t n) {
  if (n > largest_alloc) largest_alloc = n;
  return fail_alloc ? NULL : malloc(n);
}
static void *test_calloc(size_t count, size_t size) {
  if (count * size > largest_alloc) largest_alloc = count * size;
  return fail_alloc ? NULL : calloc(count, size);
}
#define malloc test_malloc
#define calloc test_calloc
#include "gauss-blur.h"
#undef malloc
#undef calloc

static int failed = 0;

static void check(const char *name, int ok) {
  if (!ok) failed++;
  printf("%s %s\n", ok ? "ok  " : "FAIL", name);
}

// The reference: the sliding three-box blur as the host wrote it before, every row and column
// visited in full and every mean a division.
static void ref_box(const unsigned char *src, unsigned char *dst, size_t w, size_t h, size_t stride,
                     int radius, int horizontal) {
  const long n = 2 * (long)radius + 1;
  if (horizontal) {
    for (size_t y = 0; y < h; y++) {
      const unsigned char *in = src + y * stride;
      unsigned char *out = dst + y * stride;
      long s0 = 0, s1 = 0, s2 = 0, s3 = 0;
      for (int k = -radius; k <= radius; k++) {
        if (k < 0 || (size_t)k >= w) continue;
        s0 += in[k * 4]; s1 += in[k * 4 + 1]; s2 += in[k * 4 + 2]; s3 += in[k * 4 + 3];
      }
      for (size_t x = 0; x < w; x++) {
        out[x * 4] = (unsigned char)((s0 + n / 2) / n);
        out[x * 4 + 1] = (unsigned char)((s1 + n / 2) / n);
        out[x * 4 + 2] = (unsigned char)((s2 + n / 2) / n);
        out[x * 4 + 3] = (unsigned char)((s3 + n / 2) / n);
        long drop = (long)x - radius, add = (long)x + radius + 1;
        if (drop >= 0 && (size_t)drop < w) {
          s0 -= in[drop * 4]; s1 -= in[drop * 4 + 1]; s2 -= in[drop * 4 + 2]; s3 -= in[drop * 4 + 3];
        }
        if (add >= 0 && (size_t)add < w) {
          s0 += in[add * 4]; s1 += in[add * 4 + 1]; s2 += in[add * 4 + 2]; s3 += in[add * 4 + 3];
        }
      }
    }
    return;
  }
  for (size_t x = 0; x < w; x++) {
    long s0 = 0, s1 = 0, s2 = 0, s3 = 0;
    for (int k = -radius; k <= radius; k++) {
      if (k < 0 || (size_t)k >= h) continue;
      const unsigned char *p = src + (size_t)k * stride + x * 4;
      s0 += p[0]; s1 += p[1]; s2 += p[2]; s3 += p[3];
    }
    for (size_t y = 0; y < h; y++) {
      unsigned char *out = dst + y * stride + x * 4;
      out[0] = (unsigned char)((s0 + n / 2) / n);
      out[1] = (unsigned char)((s1 + n / 2) / n);
      out[2] = (unsigned char)((s2 + n / 2) / n);
      out[3] = (unsigned char)((s3 + n / 2) / n);
      long drop = (long)y - radius, add = (long)y + radius + 1;
      if (drop >= 0 && (size_t)drop < h) {
        const unsigned char *p = src + (size_t)drop * stride + x * 4;
        s0 -= p[0]; s1 -= p[1]; s2 -= p[2]; s3 -= p[3];
      }
      if (add >= 0 && (size_t)add < h) {
        const unsigned char *p = src + (size_t)add * stride + x * 4;
        s0 += p[0]; s1 += p[1]; s2 += p[2]; s3 += p[3];
      }
    }
  }
}

static void ref_gauss(unsigned char *px, size_t w, size_t h, size_t stride, double sigma) {
  if (!(sigma > 0) || w == 0 || h == 0) return;
  double ideal = sqrt((12.0 * sigma * sigma / 3.0) + 1.0);
  int wl = (int)floor(ideal);
  if (wl % 2 == 0) wl--;
  if (wl < 1) wl = 1;
  int wu = wl + 2;
  double mIdeal = (12.0 * sigma * sigma - 3.0 * wl * wl - 12.0 * wl - 9.0) / (-4.0 * wl - 4.0);
  int m = (int)round(mIdeal);
  unsigned char *tmp = (unsigned char *)malloc(h * stride);
  if (!tmp) return;
  for (int i = 0; i < 3; i++) {
    int radius = ((i < m ? wl : wu) - 1) / 2;
    if (radius < 1) continue;
    ref_box(px, tmp, w, h, stride, radius, 1);
    ref_box(tmp, px, w, h, stride, radius, 0);
  }
  free(tmp);
}

static uint64_t rng = 0x9e3779b97f4a7c15ull;
static uint32_t next(void) {
  rng ^= rng << 13;
  rng ^= rng >> 7;
  rng ^= rng << 17;
  return (uint32_t)rng;
}

/** Fills a bitmap with one of the shapes the blur meets; answers which. */
static int fill(unsigned char *px, size_t w, size_t h, size_t stride, int kind) {
  memset(px, 0, h * stride);
  if (kind == 0) {
    for (size_t y = 0; y < h; y++)
      for (size_t x = 0; x < w * 4; x++) px[y * stride + x] = (unsigned char)next();
  } else if (kind == 1) {
    // A shadow's tint, premultiplied, over a rect somewhere inside the bitmap.
    size_t x0 = next() % w, y0 = next() % h;
    size_t x1 = x0 + next() % (w - x0 + 1), y1 = y0 + next() % (h - y0 + 1);
    unsigned a = next() % 256;
    unsigned char c[4] = {(unsigned char)(next() % (a + 1)), (unsigned char)(next() % (a + 1)),
                          (unsigned char)(next() % (a + 1)), (unsigned char)a};
    for (size_t y = y0; y < y1; y++)
      for (size_t x = x0; x < x1; x++) memcpy(px + y * stride + x * 4, c, 4);
  } else if (kind == 2) {
    int n = (int)(next() % 12);
    for (int k = 0; k < n; k++) {
      size_t x = next() % w, y = next() % h;
      for (int j = 0; j < 4; j++) px[y * stride + x * 4 + (size_t)j] = (unsigned char)next();
    }
  } else if (kind == 3) {
    // Opaque pixels down the first and last rows and columns.
    for (size_t x = 0; x < w; x++) px[x * 4 + 3] = px[(h - 1) * stride + x * 4] = 255;
    for (size_t y = 0; y < h; y++) px[y * stride + 1] = px[y * stride + (w - 1) * 4 + 2] = 255;
  }
  // kind 4 stays empty.
  for (size_t y = 0; y < h; y++)
    for (size_t x = w * 4; x < stride; x++) px[y * stride + x] = 0x5a;
  return kind;
}

/** Answers how many cases blurred differently from the reference. */
static int compare(int cases, size_t max_side, double max_sigma) {
  int bad = 0;
  for (int i = 0; i < cases; i++) {
    size_t w = 1 + next() % max_side, h = 1 + next() % max_side;
    size_t stride = (w + next() % 3) * 4;
    unsigned char *a = (unsigned char *)malloc(h * stride);
    unsigned char *b = (unsigned char *)malloc(h * stride);
    int kind = fill(a, w, h, stride, (int)(next() % 5));
    memcpy(b, a, h * stride);
    double sigma = (next() % 10000) / 10000.0 * max_sigma;
    if (!gauss_blur(a, w, h, stride, sigma)) bad++;
    ref_gauss(b, w, h, stride, sigma);
    if (memcmp(a, b, h * stride) != 0) {
      if (bad < 5) printf("  differs: %zux%zu stride %zu, shape %d, sigma %g\n", w, h, stride, kind, sigma);
      bad++;
    }
    free(a);
    free(b);
  }
  return bad;
}

int main(void) {
  check("small blurs match the reference", compare(3000, 64, 4) == 0);
  check("shadow-sized blurs match the reference", compare(400, 160, 30) == 0);
  check("blurs wider than the bitmap match the reference", compare(200, 60, 400) == 0);

  // The rounded mean: the multiply gives the division's quotient for every sum a window of n
  // bytes reaches, s <= 255n, across every box up to 1023 pixels wide, and at the top of the range
  // and at every quotient's step for widths sampled up to 2^23, past the widest box
  // GAUSS_BLUR_MAX_SIGMA allows.
  int exact = 1;
  for (long n = 3; n < 1024 && exact; n += 2) {
    BoxMean d = box_mean(n);
    for (uint32_t s = 0; s <= 255u * (uint32_t)n; s++)
      if (box_mean_of(s, d) != (s + d.half) / (uint32_t)n) exact = 0;
  }
  for (long n = 1025; n < (1L << 23) && exact; n += 2 + 2 * (long)(next() % 64)) {
    BoxMean d = box_mean(n);
    // The largest sums, and the last sum before each of the top quotients steps up.
    uint32_t top = 255u * (uint32_t)n;
    for (uint32_t s = top - 256; s <= top; s++)
      if (box_mean_of(s, d) != (s + d.half) / (uint32_t)n) exact = 0;
    for (uint32_t q = 1; q < 256; q++) {
      uint32_t s = q * (uint32_t)n - d.half - 1;
      if (box_mean_of(s, d) != q - 1 || box_mean_of(s + 1, d) != q) exact = 0;
    }
  }
  check("the multiply is the division", exact);

  // A blur far wider than the bitmap: the windows reach past both edges of every row and column.
  check("a blur of thousands of pixels matches the reference", compare(20, 24, 6000) == 0);

  // The largest deviation and anything past it, infinity included, blur as the cap does, with
  // scratch that follows the bitmap: no box wider than it is ever laid out in memory.
  int capped = 1;
  double huge[3] = {GAUSS_BLUR_MAX_SIGMA, 1e300, INFINITY};
  for (int i = 0; i < 3; i++) {
    unsigned char a[3 * 2 * 4], b[sizeof a];
    fill(a, 3, 2, 12, 0);
    memcpy(b, a, sizeof a);
    if (!gauss_blur(a, 3, 2, 12, huge[i])) capped = 0;
    ref_gauss(b, 3, 2, 12, GAUSS_BLUR_MAX_SIGMA);
    if (memcmp(a, b, sizeof a) != 0) capped = 0;
  }
  check("a deviation past the cap blurs as the cap does", capped);
  unsigned char one[4] = {10, 20, 30, 255}, nan_px[4] = {10, 20, 30, 255};
  largest_alloc = 0;
  check("a one-pixel layer takes the largest blur with a few bytes of scratch",
        gauss_blur(one, 1, 1, 4, INFINITY) == 1 && largest_alloc <= 16);
  check("a NaN deviation changes nothing",
        gauss_blur(nan_px, 1, 1, 4, NAN) == 1 && nan_px[0] == 10 && nan_px[3] == 255);

  // Without its scratch the blur says so and leaves the pixels as they were, which is how a
  // caller knows not to keep the layer.
  unsigned char lone[8 * 8 * 4] = {0}, lone_before[sizeof lone];
  lone[3 * 32 + 3 * 4 + 3] = 255;
  memcpy(lone_before, lone, sizeof lone);
  fail_alloc = 1;
  int refused = gauss_blur(lone, 8, 8, 32, 2) == 0 && memcmp(lone, lone_before, sizeof lone) == 0;
  fail_alloc = 0;
  check("a blur without scratch memory answers 0 and leaves the pixels", refused);

  // A bitmap with nothing on it, or no blur at all, is left alone.
  unsigned char px[16 * 8 * 4], before[sizeof px];
  fill(px, 16, 8, 64, 4);
  memcpy(before, px, sizeof px);
  check("an empty bitmap stays empty",
        gauss_blur(px, 16, 8, 64, 5) == 1 && memcmp(px, before, sizeof px) == 0);
  fill(px, 16, 8, 64, 0);
  memcpy(before, px, sizeof px);
  check("a zero deviation changes nothing",
        gauss_blur(px, 16, 8, 64, 0) == 1 && memcmp(px, before, sizeof px) == 0);

  return failed == 0 ? 0 : 1;
}
