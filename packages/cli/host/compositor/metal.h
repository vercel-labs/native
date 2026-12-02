// The Metal backend, for the window host on macOS.

#ifndef NATIVE_COMPOSITOR_METAL_H
#define NATIVE_COMPOSITOR_METAL_H

#include "backend.h"

/**
 * Creates a Metal backend on the system's default device; destroy it through its vtable. Answers
 * NULL when the machine has no Metal device, or a pipeline fails to build.
 */
CompBackend *comp_metal_backend(void);

/** The same, drawing into `layer`'s drawable when a pass names no target. Takes a CAMetalLayer. */
CompBackend *comp_metal_backend_for_layer(void *layer);

/**
 * Whether the backend can composite a mask the walk split (see comp_walk_mask_split): it has the
 * pipeline that draws a content texture through a mask image's alpha.
 */
int mt_mask_composite_available(CompBackend *backend);

/** Starts a pass into surface `target`, cleared to transparent black, that the host draws a
 *  mask's image and content into with mt_surface_draw and commits with mt_surface_end. */
void mt_surface_begin(CompBackend *backend, int target, int w, int h);
/** Draws `tex`'s `src` rectangle into the open surface, as a quad is drawn into a frame. */
void mt_surface_draw(CompBackend *backend, int tex, CompRect src, const CompMatrix *matrix,
                     float opacity, const CompRect *clip);
/** Draws the content through the mask's alpha into the open surface, rounding the product to the
 *  surface's eight bits before the frame blends it. */
int mt_surface_draw_masked(CompBackend *backend, int content, int mask, CompRect src,
                           const CompMatrix *matrix, float opacity);
/** Ends the open surface pass and commits it. */
void mt_surface_end(CompBackend *backend);

/**
 * Draws texture `content`'s `src` rectangle multiplied by texture `mask`'s alpha, the two sampled
 * over the same rectangle, then composited as a plain quad is. Answers 0 when the backend has no
 * mask pipeline or either texture is missing.
 */
int mt_draw_quad_masked(CompBackend *backend, int content, int mask, CompRect src,
                        const CompMatrix *matrix, float opacity, const CompRect *clip);

#ifdef __OBJC__
@class MTLTexture;
#endif

/** One shape of a canvas batch, as sdf_vertex and sdf_fragment read it. Local space is the space
 *  the shape's numbers are in; the matrix takes a local point to device pixels. */
typedef struct {
  float m[4];      // a, b, c, d: x' = a*x + c*y + tx, y' = b*x + d*y + ty
  float origin[4]; // tx, ty, kind (1 rect, 2 oval), unused
  float box[4];    // x, y, w, h in local space
  float radii[4];  // oval: rx, ry; rect: unused
  float color[4];  // premultiplied colour
} MtSdfShape;

/** One step of a canvas batch, in the order the canvas drew it: a run of sdf shapes, or a path the
 *  stencil rasterizer draws from the batch's triangle list. */
typedef struct {
  int kind;         // 0: the shapes [first, first + count); 1: the triangles [first, count)
  int first;
  int count;
  int rule;         // triangles: 0 nonzero, 1 evenodd
  float color[4];   // triangles: premultiplied colour
  float bounds[4];  // triangles: x, y, w, h in canvas texture pixels
  // A linear gradient paint: the two ends in canvas texture pixels, the stops it reads and the
  // global alpha folded in at the end. `hasGrad` picks this over `color`.
  int hasGrad;
  int stopFirst, stopCount;
  float g0[2], g1[2];
  float galpha;
} MtCanvasOp;

/** One stop of a gradient paint: straight colour and where it sits along the gradient. */
typedef struct {
  float color[4];
  float pos;
} MtGradStop;

/** Draws a batch of canvas shapes into texture `dst`, copying `src` in first unless `clear`. The
 *  batch starts from transparent when there is nothing to copy. Answers 0 when the texture is
 *  gone. A later frame on the backend's queue reads `dst` after this work. */
int mt_canvas_batch(CompBackend *b, int dst, int src, int clear, const MtSdfShape *shapes, int count,
                    int width, int height);

/** Draws the batch's steps in the order the canvas drew them. A triangle range goes through a
 *  four-sample stencil, so a path of any shape keeps the coverage its edges cut through the
 *  pixel's samples; `tris` holds `count` pairs of float per step, in canvas texture pixels.
 *  Answers 0 when the texture is gone, or when the backend has no path pipelines and the batch
 *  holds a path. */
int mt_canvas_batch_ops(CompBackend *b, int dst, int src, int clear, const MtSdfShape *shapes,
                        const MtCanvasOp *ops, int nops, const float *tris, int ntris,
                        const MtGradStop *stops, int width, int height);

/** Waits for the batch that last wrote `tex`, then copies its pixels into `dst` at `stride`
 *  bytes a row. Answers 0 when the texture is gone. */
int mt_tex_readback(CompBackend *b, int tex, void *dst, size_t stride);

#endif
