// Stage B lowering: the display list's shape commands to GpuQuad / GpuPoly instances.
// Pure C: no CoreGraphics, no Metal. Callers pass the command's values, the current GpuTransform
// and the primitive buffer to fill.
#ifndef NATIVE_GPU_SHAPES_H
#define NATIVE_GPU_SHAPES_H

#include "gpu_types.h"

#ifdef __cplusplus
extern "C" {
#endif

/** A command this stage cannot draw on the GPU should go to the CoreGraphics fallback span. */
#define GPU_SHAPES_FALLBACK (-1)

/** Packs a display-list colour (0xRRGGBBAA) as premultiplied floats. */
void gpu_color_unpack(uint32_t rgba, float out[4]);

/** Quads for CMD_FILL (radius 0 or a uniform radius), snapped like macos.m's replay. Answers the
 *  number written, 0 for an empty shape, or GPU_SHAPES_FALLBACK. */
int gpu_quads_for_fill(double x, double y, double w, double h, double radius, uint32_t color,
                       const GpuTransform *xf, int transformed, uint32_t xform_id, uint32_t clip_id,
                       GpuQuad *out, int max);

/** Quads for CMD_FILL_ROUND with the eight per-corner radii, unsnapped. */
int gpu_quads_for_fill_round(double x, double y, double w, double h, const double r[8],
                             uint32_t color, const GpuTransform *xf, uint32_t xform_id,
                             uint32_t clip_id, GpuQuad *out, int max);

/** Quads for CMD_RING (uniform radius, uniform width), unsnapped. */
int gpu_quads_for_ring(double x, double y, double w, double h, double radius, double line_width,
                       uint32_t color, const GpuTransform *xf, uint32_t xform_id, uint32_t clip_id,
                       GpuQuad *out, int max);

/** Quads for CMD_RING_ROUND (eight radii, uniform width), unsnapped. */
int gpu_quads_for_ring_round(double x, double y, double w, double h, const double r[8],
                             double line_width, uint32_t color, const GpuTransform *xf,
                             uint32_t xform_id, uint32_t clip_id, GpuQuad *out, int max);

/** Quads for CMD_LINE's solid, double, dotted and dashed styles (0..3). Wavy (4) falls back. */
int gpu_quads_for_line(double x0, double x1, double y, double thickness, uint32_t color, int style,
                       const GpuTransform *xf, int transformed, uint32_t xform_id, uint32_t clip_id,
                       GpuQuad *out, int max);

/** Lowers CMD_POLY: an axis-aligned rectangular frame becomes one ring quad; convex subpaths of up
 *  to 8 vertices become GpuPoly instances. Anything else answers GPU_SHAPES_FALLBACK.
 *  Answers the number of primitives written (0 for an empty path); *quad_count says how many of
 *  them are in `quads` (a rectangular frame), the rest are in `polys`. */
int gpu_primitives_for_poly(const uint8_t *points, size_t len, uint32_t color,
                            const GpuTransform *xf, int transformed, uint32_t xform_id,
                            uint32_t clip_id, GpuQuad *quads, int max_quads, GpuPoly *polys,
                            int max_polys, int *quad_count);

#ifdef __cplusplus
}
#endif

#endif
