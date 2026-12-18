// The Metal side of the GPU rasterizer: the frame ring, the ui_quad/ui_image pipelines, the
// fallback texture cache, and one frame's encode.
//
// It reuses the compositor's MTLDevice, MTLCommandQueue and texture table through the small
// accessors in metal.h, so the window's CAMetalLayer (and the compositor's offscreen targets) are
// valid render targets. The layer is used directly on the main thread: under NATIVE_GPU_RASTER=1
// there is no retained stage and no presenter copy.

#ifndef NATIVE_GPU_METAL_H
#define NATIVE_GPU_METAL_H

#include <stdint.h>

#include "backend.h"
#include "gpu_scene.h"

#ifdef __cplusplus
extern "C" {
#endif

#ifdef __OBJC__
@class GpuMetal;
#else
typedef struct GpuMetal GpuMetal;
#endif

/** Creates the rasterizer over `backend`'s device, queue and texture table. `layer` is the
 *  window's CAMetalLayer, or NULL for a headless run that renders into a texture. */
GpuMetal *gpu_metal_create(CompBackend *backend, void *layer);
void gpu_metal_destroy(GpuMetal *m);

/** The Metal rasterizer as the backend-neutral device the scene builder draws through
 *  (compositor/gpu_device.h). The device borrows `m`: its lifetime is the caller's. */
GpuRasterDevice *gpu_metal_device(GpuMetal *m);

/** The frame ring: waits for a slot, resets its bump cursor and makes it current. */
int gpu_metal_begin_frame(GpuMetal *m);
/** Draws a built scene into `target` (a backend texture id, or -1 for the layer's drawable). */
int gpu_metal_draw_scene(GpuMetal *m, const GpuScene *scene, int target, int pw, int ph);
/** Draw the next scene into this presenter stage texture (a void * to an id<MTLTexture>) instead
 *  of a drawable or a backend texture id: the picture the window presents without a copy. */
void gpu_metal_set_stage_texture(GpuMetal *m, void *texture);
/** Draws a built scene into the stage texture, keeping its picture and drawing only inside each
 *  device-space rectangle: the patch of a damaged frame, without a CPU raster. */
int gpu_metal_draw_scene_damaged(GpuMetal *m, const GpuScene *scene, const int *rects, int count,
                                 int pw, int ph);
/** Commits the frame; for a drawable target this presents it. */
int gpu_metal_end_frame(GpuMetal *m);
/** Releases the frame's ring slot after a draw that never committed (a failed allocation). */
void gpu_metal_cancel_frame(GpuMetal *m);

/** Reads the last frame drawn into `target` back as straight RGBA8, rows top down. */
int gpu_metal_readback(GpuMetal *m, int target, unsigned char *out, int stride);

/** The frame ring's sequence number, which the glyph atlas fences page reuse on. */
uint64_t gpu_metal_frame_seq(GpuMetal *m);

/** Whether the glyph pipelines built (text can run on the GPU). */
int gpu_metal_glyphs_available(GpuMetal *m);

/** Creates a glyph atlas page's texture on first use, `pageW` by `pageH` (pages of one kind may
 *  differ in size), and copies `rect` from the atlas's page pixels. `color` picks the BGRA page
 *  set; the pixels are the page's own bytes. */
int gpu_metal_atlas_upload(GpuMetal *m, int color, int page, int pageW, int pageH, int x, int y,
                           int w, int h, const void *pixels, int stride);

/** How many glyph atlas pages have been allocated, for the stats line. */
int gpu_metal_atlas_pages(GpuMetal *m);

/** The bytes of group scratch textures the pool holds (its layer and blur textures, one pair per
 *  nesting depth), for the stats line and its tests. */
size_t gpu_metal_group_pool_bytes(GpuMetal *m);

/** Looks up the fallback texture for `key`, marking it used by this frame. Answers a backend
 *  texture id, or -1 on a miss; on a hit the span's device rect is written through the pointers. */
int gpu_metal_fallback_lookup(GpuMetal *m, uint64_t key, int *x, int *y, int *w, int *h);

/** Adds the fallback texture for `key`, uploading `rgba` at the span's device rect. Answers a
 *  backend texture id, or -1 when the cache cannot grow. The cache is capped at 64 MB and evicts the least-recently-used
 *  entries the current frame did not use; entries idle for GPU_FALLBACK_IDLE_FRAMES are dropped
 *  even under the cap. */
#define GPU_FALLBACK_IDLE_FRAMES 60
int gpu_metal_fallback_texture(GpuMetal *m, uint64_t key, const unsigned char *rgba, int w, int h,
                               int x, int y);
/** Waits until no in-flight frame samples `tex`, so the host can destroy or rewrite it. */
void gpu_metal_wait_texture(GpuMetal *m, int tex);
/** How many canvas readers the frame has registered and not yet waited on. A frame that is
 *  cancelled must leave none that its command buffer never committed. (For the reader-table
 *  harness: tests/gpu-raster-reader-cancel.m.) */
int gpu_metal_reader_count(GpuMetal *m);
/** Marks the start/end of a frame's fallback cache use, for the LRU. */
void gpu_metal_fallback_begin_frame(GpuMetal *m);
void gpu_metal_fallback_end_frame(GpuMetal *m);
/** Rolls back the textures a cancelled frame inserted or used, then evicts cold entries. */
void gpu_metal_fallback_cancel_frame(GpuMetal *m);
/** The fallback cache's entry count and byte size, for the stats line and its tests. */
void gpu_metal_fallback_stats(GpuMetal *m, int *entries, size_t *bytes);

#ifdef __cplusplus
}
#endif

#endif
