// Inline SVG filters: the portable pixel engine every host shares. The runtime compiles a
// <filter> subtree into the definition below and calls the host with the bitmap rect the filter
// region covers; the host converts that rect to premultiplied RGBA (alpha last), runs the chain,
// and writes the result back in the bitmap's own format. See runtime/svg-filters.ts for the
// definition grammar and the primitives.
#ifndef NATIVE_SVG_FILTER_H
#define NATIVE_SVG_FILTER_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Runs the filter definition over `rgba`: `w` by `h` premultiplied RGBA8 pixels, alpha last,
 * tightly packed, in sRGB. `linear` is non-zero when the chain interpolates in linear RGB (the
 * SVG default). The pixels are replaced by the filter's output.
 */
void svg_filter_apply(uint8_t *rgba, int w, int h, const char *def, size_t n, int linear);

/**
 * A host's own implementation of one blur (feGaussianBlur, and feDropShadow's shadow): `px` holds
 * `w` by `h` premultiplied RGBA8 pixels in the filter's working space,
 * tightly packed, and is replaced by the blur's result. `sigmaX` and `sigmaY` are in pixels.
 * Answers non-zero when it ran the blur, zero when the portable kernel should run instead.
 */
typedef int (*SvgFilterBlur)(void *ctx, uint8_t *px, int w, int h, double sigmaX, double sigmaY);

/**
 * svg_filter_apply, with every blur primitive offered to `blur` first. A non-zero answer replaces
 * the portable kernel for that primitive; the rest of the chain — the colour space conversion,
 * the other primitives, the subregions — still runs here, so a host only has to move the blur.
 * `blur` may be NULL, which is exactly svg_filter_apply.
 */
void svg_filter_apply_with_blur(uint8_t *rgba, int w, int h, const char *def, size_t n, int linear,
                                SvgFilterBlur blur, void *ctx);

#ifdef __cplusplus
}
#endif

#endif
