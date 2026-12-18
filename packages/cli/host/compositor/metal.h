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

/** Whether a pass is open: a frame whose target could not be had drew nothing. */
int mt_pass_open(CompBackend *b);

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
#import <Metal/Metal.h>
@class MTLTexture;

/** The backend's device, queue, a texture by id, and a pipeline by manifest name. The GPU
 *  rasterizer shares them so its targets and the window's drawable belong to one device. */
id<MTLDevice> mt_backend_device(CompBackend *b);
id<MTLCommandQueue> mt_backend_queue(CompBackend *b);
id<MTLTexture> mt_backend_texture(CompBackend *b, int tex);

/**
 * The window's frame target. A frame is drawn straight into the layer's drawable, so the page
 * thread's present is the only pass it pays; no full-screen picture of the frame is kept. While
 * damaged frames keep arriving, mt_layer_set_retained asks for the retained picture instead: a
 * texture the size of the window that the frame is drawn into, that a damaged frame patches in
 * place, and that the present copies to a drawable. The picture is made on the first frame that
 * needs it and let go when damaged frames stop, so a window that never damages keeps none.
 */
void mt_layer_set_retained(CompBackend *b, int on);
/** Whether frames are drawn into the retained picture (also true under NATIVE_PRESENT_STATS, which
 *  reads a presented frame back). */
int mt_layer_retained(CompBackend *b);
/** Whether NATIVE_PRESENT_STATS is set: every frame is drawn into the picture so it can be read. */
int mt_present_stats_on(void);
/** Whether the retained picture holds the last frame presented at this size, so a damaged frame
 *  can be patched over it. */
int mt_layer_picture_ready(CompBackend *b, int w, int h);
/** Marks the picture as no longer holding the frame the window shows, for a renderer that draws a
 *  frame straight into the drawable itself: a damaged frame must not patch what is left behind. */
void mt_layer_picture_invalidate(CompBackend *b);
/** The picture the next whole frame draws into at this size (made on first use), for a renderer
 *  that draws the frame itself; nil when the backend has no layer. */
id<MTLTexture> mt_layer_picture_begin(CompBackend *b, int w, int h);
/** Copies the retained picture into a fresh drawable and presents it. */
int mt_layer_picture_present(CompBackend *b);
/** Opens a pass over the retained picture that keeps its pixels, for a damaged frame's patch: the
 *  backend's draws go into it, and its present copies the picture to a drawable. */
int mt_layer_picture_patch_begin(CompBackend *b, int w, int h);
/** The retained picture's texture with no pass of ours opened, for another renderer (the GPU
 *  scene) to patch: the patch keeps its pixels, and the present that follows copies it to a
 *  drawable. NULL when there is no layer or the picture cannot be made. */
id<MTLTexture> mt_layer_picture_patch_texture(CompBackend *b, int w, int h);
/** Forgets the retained picture; the next frame that needs one makes it again. */
void mt_layer_picture_drop(CompBackend *b);
id<MTLRenderPipelineState> mt_backend_pipeline(CompBackend *b, const char *name);

/**
 * Blurs `src` into `dst` with a separable Gaussian: the horizontal pass writes `tmp`, the vertical
 * one `dst`. `sigma` is in texels, `taps` how far each side of a texel the kernel reaches.
 * Answers 0 when the backend has no blur pipeline or a texture is missing.
 */
int mt_tex_blur(CompBackend *backend, id<MTLTexture> src, id<MTLTexture> tmp, id<MTLTexture> dst,
                double sigma, int taps);

/**
 * Blurs `src` into `dst` on `cb`, the frame's own command buffer, so a group's layer is blurred in
 * the frame that renders it: the horizontal pass writes `tmp`, the vertical one `dst`. `sigma` is
 * in texels, `taps` how far each side of a texel the kernel reaches (at most 128). Samples past
 * the layer are transparent, as the CG filter bitmap's edge is. Only the top-left `w` by `h`
 * texels are written (0 for both means the texture's own size): a pooled scratch texture can be
 * larger than the group using it, and the work must be the group's extent, not the allocation's.
 * Answers 0 when the blur pipeline or a texture is missing, or the reach is past the kernel the
 * shader carries.
 */
int mt_tex_blur_cb(CompBackend *b, id<MTLCommandBuffer> cb, id<MTLTexture> src, id<MTLTexture> tmp,
                   id<MTLTexture> dst, double sigma, int taps, int w, int h);

/**
 * Clears the top-left `w` by `h` texels of `tex` to transparent on `cb`, leaving the rest of the
 * allocation alone: a pooled scratch texture can be larger than the group using it, and only the
 * group's extent needs clearing. Answers 0 when the backend has no blur pipeline or `tex` is
 * missing.
 */
int mt_tex_clear_region_cb(CompBackend *b, id<MTLCommandBuffer> cb, id<MTLTexture> tex, int w,
                           int h);

/**
 * Blurs premultiplied RGBA8 pixels in place for a filter (an SVG filter, or a CSS
 * `filter: blur()`): `w` by `h` at `stride` bytes a row, in the filter's working space (sRGB, or
 * linear when the chain interpolates there). The region is staged into a texture padded by the
 * kernel's reach on every side — the portable kernel counts outside the buffer as transparent —
 * run through the same two separable passes the backdrop filter uses, and read back. A blur
 * wider than the shader's tap limit runs on a resampled copy, made by successive halvings so
 * every source texel contributes. The bytes go into the texture untouched and come back in their
 * own order: the blur weights every channel alike, so the RGBA/BGRA swap cancels out. Answers 0
 * when the backend has no blur pipeline or the blur is outside what it runs, and the caller
 * keeps the portable kernel.
 */
int mt_blur_rgba(CompBackend *backend, uint8_t *pixels, int w, int h, int stride, double sigmaX,
                 double sigmaY);

/** Blurs a region of the pass's target in place and draws it back over the region, with `color`
 *  (the 4x5 CSS filter matrix on straight colour, or NULL) applied, cut by the rounded clips the
 *  chunk sits inside. */
int mt_backdrop_blur(CompBackend *b, CompRect rect, const CompRect *clip,
                     const CompRoundClip *rounds, int nrounds, const double *pre_color,
                     float sigma, int taps, float radius, const double *color);

/** Wraps a CVPixelBuffer's current frame as a BGRA8Unorm texture (zero copy) and answers its
 *  backend texture id, or -1. The texture stays valid until its slot is destroyed. */
int mt_tex_wrap_cv_pixelbuffer(CompBackend *b, void *pixelBuffer, int *w, int *h);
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

/** Draws a batch of canvas shapes into texture `dst`, copying `src` in first unless `clear`. The
 *  batch starts from transparent when there is nothing to copy. Answers 0 when the texture is
 *  gone. A later frame on the backend's queue reads `dst` after this work. */
int mt_canvas_batch(CompBackend *b, int dst, int src, int clear, const MtSdfShape *shapes, int count,
                    int width, int height);

/** Waits for the batch that last wrote `tex`, then copies its pixels into `dst` at `stride`
 *  bytes a row. Answers 0 when the texture is gone. */
int mt_tex_readback(CompBackend *b, int tex, void *dst, size_t stride);

#endif
