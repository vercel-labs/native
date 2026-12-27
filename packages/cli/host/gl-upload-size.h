// The byte count an uncompressed texture upload reads, checked at the FFI boundary.
//
// The WebGL 2 runtime refuses a view shorter than its region before it calls the host, but the
// host must not trust that: it receives a pointer and a length, and the driver reads
// width*height*depth bytes-per-pixel of it. This header lets each host refuse the upload when the
// length it was handed cannot cover that read, so a short view can never be walked past. It
// assumes the host's own UNPACK_ALIGNMENT of 1 (each host sets it), which is the tight count.

#ifndef NATIVE_GL_UPLOAD_SIZE_H
#define NATIVE_GL_UPLOAD_SIZE_H

#include <math.h>
#include <stddef.h>

/** Bytes per pixel for a format/type pair, or 0 for a pair whose read this check does not know
 *  how to count. A 0 is never an upload to pass on: the caller refuses it, because a driver that
 *  does not reject the pair itself would read a region the check never bounded. */
static size_t gl_pixel_bytes(double format, double type) {
  int components;
  switch ((unsigned)format) {
    case 0x1906: /* ALPHA */ case 0x1909: /* LUMINANCE */ case 0x1903: /* RED */
    case 0x8D94: /* RED_INTEGER */ case 0x1902: /* DEPTH_COMPONENT */ components = 1; break;
    case 0x190A: /* LUMINANCE_ALPHA */ case 0x8227: /* RG */ case 0x8228: /* RG_INTEGER */
      components = 2; break;
    case 0x1907: /* RGB */ case 0x8C40: /* SRGB_EXT */ case 0x8D98: /* RGB_INTEGER */
      components = 3; break;
    case 0x1908: /* RGBA */ case 0x8C42: /* SRGB_ALPHA_EXT */ case 0x8D99: /* RGBA_INTEGER */
      components = 4; break;
    case 0x84F9: /* DEPTH_STENCIL */ components = 0; break;
    default: return 0;
  }
  switch ((unsigned)type) {
    case 0x1401: /* UNSIGNED_BYTE */ case 0x1400: /* BYTE */
      return (size_t)components;
    case 0x1403: /* UNSIGNED_SHORT */ case 0x1402: /* SHORT */ case 0x140B: /* HALF_FLOAT */
      return (size_t)components * 2u;
    case 0x1405: /* UNSIGNED_INT */ case 0x1404: /* INT */ case 0x1406: /* FLOAT */
      return (size_t)components * 4u;
    case 0x8363: /* UNSIGNED_SHORT_5_6_5 */
      return (unsigned)format == 0x1907u ? 2u : 0u;
    case 0x8033: /* UNSIGNED_SHORT_4_4_4_4 */ case 0x8034: /* UNSIGNED_SHORT_5_5_5_1 */
      // Both pack a whole RGBA pixel into one 16-bit value: two bytes, not four.
      return (unsigned)format == 0x1908u ? 2u : 0u;
    case 0x8368: /* UNSIGNED_INT_2_10_10_10_REV */
      return (unsigned)format == 0x1908u || (unsigned)format == 0x8D99u ? 4u : 0u;
    case 0x8C3E: /* UNSIGNED_INT_5_9_9_9_REV */
      return (unsigned)format == 0x1907u ? 4u : 0u;
    case 0x8C3B: /* UNSIGNED_INT_10F_11F_11F_REV */
      return (unsigned)format == 0x1907u ? 4u : 0u;
    case 0x84FA: /* UNSIGNED_INT_24_8 */
      return (unsigned)format == 0x84F9u ? 4u : 0u;
    case 0x8DAD: /* FLOAT_32_UNSIGNED_INT_24_8_REV */
      return (unsigned)format == 0x84F9u ? 8u : 0u;
    default:
      return 0;
  }
}

/** The pixel-unpack state a read walks the view with: the same state the runtime counts, read from
 *  the driver so the two cannot disagree. A zero row length, image height or skip leaves the
 *  region's own size in play, as it does for the driver. */
typedef struct {
  unsigned alignment;
  unsigned row_length;
  unsigned image_height;
  unsigned skip_rows;
  unsigned skip_pixels;
  unsigned skip_images;
} GlUnpack;

/** The tight state: no padding, no skips, rows as wide as the region. */
static GlUnpack gl_unpack_tight(void) {
  GlUnpack u;
  u.alignment = 1u;
  u.row_length = 0u;
  u.image_height = 0u;
  u.skip_rows = 0u;
  u.skip_pixels = 0u;
  u.skip_images = 0u;
  return u;
}

/** Whether an upload of `width` x `height` x `depth` from a view of `n` bytes stays inside it,
 *  read the way `unpack` says the driver will walk it (a NULL `unpack` is the tight state). A
 *  non-positive dimension reads nothing and answers 1, since the driver rejects it before it
 *  reads. Everything else is counted: an unknown format/type pair, a span the arithmetic cannot
 *  hold exactly, a region whose rows start below its source image and a view too short for the
 *  read all answer 0, so a pointer the driver walks is always one this check bounded. */
static int gl_upload_fits(double width, double height, double depth, double format, double type,
                          size_t n, const GlUnpack *unpack) {
  size_t bytes = gl_pixel_bytes(format, type);
  if (bytes == 0u) return 0;
  if (!(width > 0.0) || !(height > 0.0) || !(depth > 0.0)) return 1;
  const GlUnpack tight = gl_unpack_tight();
  const GlUnpack *u = unpack == NULL ? &tight : unpack;
  double alignment = u->alignment == 0u ? 1.0 : (double)u->alignment;
  double bpp = (double)bytes;
  double row_length = u->row_length > 0u ? (double)u->row_length : width;
  double image_height = u->image_height > 0u ? (double)u->image_height : height;
  double skip_rows = (double)u->skip_rows, skip_pixels = (double)u->skip_pixels;
  // UNPACK_SKIP_IMAGES moves a 3D upload's start past whole source images. A 2D upload reads the
  // one image it names, and the driver ignores the skip there, so counting it would refuse a valid
  // 2D upload whose view is only as long as its rows.
  double skip_images = depth > 1.0 ? (double)u->skip_images : 0.0;
  // The rows the region skips inside its source image are counted, not waved through: a desktop
  // driver does not enforce the WebGL rule that a region past its image's bottom is an error
  // before it reads, so a view that cannot cover the rows below the skip must be refused here.
  double row_bytes = row_length * bpp;
  double padded = row_bytes + fmod(alignment - fmod(row_bytes, alignment), alignment);
  // The last row is not padded, and a row length wider than the region gives that row its own
  // width, as the driver reads it.
  double last_row = u->row_length > 0u && row_length != width ? width * bpp : row_bytes;
  double image_stride = padded * image_height;
  double need = skip_images * image_stride + (depth - 1.0) * image_stride +
    (padded * (skip_rows + height - 1.0) + last_row) + skip_pixels * bpp;
  // A span past 2^53 is not a view's length, and the arithmetic that reached it is not exact.
  if (!(need <= 9007199254740992.0)) return 0;
  return !(need > (double)n);
}

#endif
