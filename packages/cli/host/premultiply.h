// Turning the straight RGBA bytes putImageData carries into the premultiplied pixels a canvas
// bitmap stores, and back again for getImageData.
//
// The arithmetic is Skia's, because Chrome is the reference. A straight channel becomes
// round(c * a / 255): Skia's SkMulDiv255Round rounds the product by adding half before dividing,
// and because c * a is never exactly half a step, the integer form below is the same value for
// every one of the 65,536 (channel, alpha) pairs. An unpremultiplied channel is
// round_earliest(c * 255 / a) as Chrome's float pipeline computes it; the ties-to-even rounding
// matters for the pairs that land exactly on .5 (255 / 6 = 42.5, for one), so the float steps are
// kept in the same order Chrome runs them.
//
// Rows go through four pixels at a time with SSE2 or ARM64 NEON; the scalar loop at the end is
// both the tail and the reference for the vector paths.

#ifndef NATIVE_CANVAS_PREMULTIPLY_H
#define NATIVE_CANVAS_PREMULTIPLY_H

#include <math.h>
#include <stddef.h>
#include <stdint.h>

/** One straight channel as the premultiplied bitmap stores it. */
static inline uint8_t premul_round(uint8_t c, uint8_t a) {
  unsigned p = (unsigned)c * (unsigned)a + 127u;
  return (uint8_t)((p + (p >> 8) + 1u) >> 8);
}

/** One premultiplied channel as the straight channel getImageData hands back. */
static inline uint8_t unpremul_round(uint8_t v, uint8_t a) {
  if (a == 0) return 0;
  // The steps Chrome's raster pipeline takes: bytes to [0, 1], divide by alpha, back to 255, and
  // round to nearest with ties to even.
  float scale = 1.0f / ((float)a * (1.0f / 255.0f));
  float x = ((float)v * (1.0f / 255.0f)) * scale * 255.0f;
  int q = (int)rintf(x);
  return (uint8_t)(q < 0 ? 0 : q > 255 ? 255 : q);
}

/** A row of straight RGBA pixels written premultiplied, in RGBA or BGRA memory order. */
static void premul_row_scalar(uint8_t *dst, const uint8_t *src, int n, int bgra) {
  for (int i = 0; i < n; i++) {
    uint8_t a = src[3];
    uint8_t r = premul_round(src[0], a);
    uint8_t g = premul_round(src[1], a);
    uint8_t b = premul_round(src[2], a);
    if (bgra) {
      dst[0] = b; dst[1] = g; dst[2] = r;
    } else {
      dst[0] = r; dst[1] = g; dst[2] = b;
    }
    dst[3] = a;
    src += 4;
    dst += 4;
  }
}

#if defined(__SSE2__)
#include <emmintrin.h>

/** Four pixels' channels as 16-bit lanes, multiplied by their own alpha and rounded. */
static inline __m128i premul_words(__m128i words) {
  __m128i alpha = _mm_shufflehi_epi16(_mm_shufflelo_epi16(words, 0xFF), 0xFF);
  __m128i p = _mm_mullo_epi16(words, alpha);
  p = _mm_add_epi16(p, _mm_set1_epi16(127));
  p = _mm_add_epi16(p, _mm_srli_epi16(p, 8));
  p = _mm_add_epi16(p, _mm_set1_epi16(1));
  p = _mm_srli_epi16(p, 8);
  // The alpha lane multiplies to a * a / 255 above; the stored alpha is the original.
  __m128i keep = _mm_set1_epi64x((long long)0xFFFF000000000000LL);
  return _mm_or_si128(_mm_andnot_si128(keep, p), _mm_and_si128(keep, words));
}

/** Red and blue swapped in each pixel of four, the other two bytes untouched. */
static inline __m128i swap_rb(__m128i v) {
  __m128i r = _mm_slli_epi32(_mm_and_si128(v, _mm_set1_epi32(0x000000FF)), 16);
  __m128i b = _mm_srli_epi32(_mm_and_si128(v, _mm_set1_epi32(0x00FF0000)), 16);
  __m128i ga = _mm_and_si128(v, _mm_set1_epi32((int)0xFF00FF00u));
  return _mm_or_si128(_mm_or_si128(r, b), ga);
}

static void premul_row_sse(uint8_t *dst, const uint8_t *src, int n, int bgra) {
  __m128i zero = _mm_setzero_si128();
  int i = 0;
  for (; i + 4 <= n; i += 4) {
    __m128i v = _mm_loadu_si128((const __m128i *)(const void *)src);
    __m128i lo = premul_words(_mm_unpacklo_epi8(v, zero));
    __m128i hi = premul_words(_mm_unpackhi_epi8(v, zero));
    __m128i out = _mm_packus_epi16(lo, hi);
    if (bgra) out = swap_rb(out);
    _mm_storeu_si128((__m128i *)(void *)dst, out);
    src += 16;
    dst += 16;
  }
  premul_row_scalar(dst, src, n - i, bgra);
}
#endif

#if defined(__ARM_NEON) && defined(__aarch64__)
#include <arm_neon.h>

static void premul_row_neon(uint8_t *dst, const uint8_t *src, int n, int bgra) {
  static const uint8_t alpha_index[16] = {
    3, 3, 3, 3, 7, 7, 7, 7, 11, 11, 11, 11, 15, 15, 15, 15,
  };
  static const uint8_t bgra_index[16] = {
    2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15,
  };
  uint8x16_t alpha_lut = vld1q_u8(alpha_index);
  uint8x16_t bgra_lut = vld1q_u8(bgra_index);
  uint16x8_t keep = vdupq_n_u16(0);
  keep = vsetq_lane_u16(0xFFFF, keep, 3);
  keep = vsetq_lane_u16(0xFFFF, keep, 7);
  int i = 0;
  for (; i + 4 <= n; i += 4) {
    uint8x16_t v = vld1q_u8(src);
    uint8x16_t alpha_bytes = vqtbl1q_u8(v, alpha_lut);
    uint16x8_t lo = vmovl_u8(vget_low_u8(v));
    uint16x8_t hi = vmovl_u8(vget_high_u8(v));
    uint16x8_t alo = vmovl_u8(vget_low_u8(alpha_bytes));
    uint16x8_t ahi = vmovl_u8(vget_high_u8(alpha_bytes));
    lo = vmulq_u16(lo, alo);
    lo = vaddq_u16(lo, vdupq_n_u16(127));
    lo = vaddq_u16(lo, vshrq_n_u16(lo, 8));
    lo = vaddq_u16(lo, vdupq_n_u16(1));
    lo = vshrq_n_u16(lo, 8);
    hi = vmulq_u16(hi, ahi);
    hi = vaddq_u16(hi, vdupq_n_u16(127));
    hi = vaddq_u16(hi, vshrq_n_u16(hi, 8));
    hi = vaddq_u16(hi, vdupq_n_u16(1));
    hi = vshrq_n_u16(hi, 8);
    lo = vbslq_u16(keep, vmovl_u8(vget_low_u8(v)), lo);
    hi = vbslq_u16(keep, vmovl_u8(vget_high_u8(v)), hi);
    uint8x16_t out = vcombine_u8(vmovn_u16(lo), vmovn_u16(hi));
    if (bgra) out = vqtbl1q_u8(out, bgra_lut);
    vst1q_u8(dst, out);
    src += 16;
    dst += 16;
  }
  premul_row_scalar(dst, src, n - i, bgra);
}
#endif

/** A row of straight RGBA bytes written premultiplied, `n` pixels, RGBA or BGRA order. */
static void premul_row(uint8_t *dst, const uint8_t *src, int n, int bgra) {
#if defined(__SSE2__)
  premul_row_sse(dst, src, n, bgra);
#elif defined(__ARM_NEON) && defined(__aarch64__)
  premul_row_neon(dst, src, n, bgra);
#else
  premul_row_scalar(dst, src, n, bgra);
#endif
}

#endif
