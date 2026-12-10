// The GPU rasterizer's scene: the primitives a paint lowered to, in paint order, plus the spans
// that could not be lowered and are drawn from CoreGraphics rasters cached as GpuImage quads.
//
// Stage A builds the scene from the compositor's nested walk (comp_walk_nested): a chunk becomes
// GpuQuad instances when every command in it is a solid axis-aligned fill or a solid decoration
// line under a uniform scale/translation and rect clips; every other chunk becomes one fallback
// span. The scene is then encoded in one frame by gpu_metal.m.
//
// Later stages add primitive kinds here; the scene, the frame ring and the fallback bridge do not
// change shape.

#ifndef NATIVE_GPU_SCENE_H
#define NATIVE_GPU_SCENE_H

#include <stdint.h>

#include "backend.h"
#include "chunks.h"
#include "gpu_types.h"

#ifdef __cplusplus
extern "C" {
#endif

#ifdef __OBJC__
@class GpuMetal;
#define GPU_METAL_PTR GpuMetal *
#else
struct GpuMetal;
#define GPU_METAL_PTR struct GpuMetal *
#endif

/** A contiguous command span the GPU cannot lower yet: it is rastered with CoreGraphics, cached
 *  by key, and drawn as a GpuImage at the span's ink box in exact paint order. */
typedef struct {
  int list_id;
  int first;
  int count;
  CompMatrix m;       // page/local -> device
  int clip_count;
  CompWalkClip clips[COMP_WALK_CLIPS];
  float alpha;
  CompRect region;    // the device-space ink box the span was rastered into
  uint64_t key;       // content hash used by the fallback texture cache
} GpuFallbackSpan;

/** One entry in the scene's paint-ordered draw list: a primitive in the arrays below. */
typedef struct {
  uint32_t kind;  // GpuBatchKind
  uint32_t index; // index into quads, shadows, images, glyphs or gradients by kind
} GpuDraw;

typedef struct GpuScene {
  GpuQuad *quads;
  int quad_count;
  int quad_cap;
  GpuShadow *shadows;
  int shadow_count;
  int shadow_cap;
  GpuImage *images;
  int image_count;
  int image_cap;
  GpuPoly *polys;
  int poly_count;
  int poly_cap;
  GpuMask *masks;
  int mask_count;
  int mask_cap;
  GpuEffect *effects;
  int effect_count;
  int effect_cap;
  /** Where this scene's group textures start in the backend's per-frame arrays. */
  int effect_slot;
  /** Where this scene's mask group textures start in the backend's per-frame arrays. */
  int mask_slot;
  GpuGradient *gradients;
  int gradient_count;
  int gradient_cap;
  GpuGradientStop *stops;
  int stop_count;
  int stop_cap;
  /** Per-frame stop-list dedupe: a gradient tiled many times packs its stops once. */
  void *stop_keys;
  int stop_key_count;
  int stop_key_cap;
  GpuGlyph *glyphs;
  int glyph_count;
  int glyph_cap;
  GpuTransform *transforms;
  int transform_count;
  int transform_cap;
  GpuClip *clips;
  int clip_count;
  int clip_cap;
  GpuDraw *draws;
  int draw_count;
  int draw_cap;
  GpuFallbackSpan *fallbacks;
  int fallback_count;
  int fallback_cap;

  /** Mask-group sub-scenes: the mask image and the content, rendered offscreen and composited
   *  back into this scene. */
  struct GpuScene **subs;
  int sub_count;   // sub-scenes this frame
  int sub_alloc;   // sub-scenes ever allocated, kept for reuse
  /** Device-space offset subtracted when drawing a sub-scene into its own texture. */
  double off_x, off_y;
  /** How many group layers deep this scene sits: the root is 0, a group's content 1, and so on.
   *  The encoder keys its scratch textures and the builder its budget by it. */
  int depth;
  /** Opacity groups this scene lowered in place by folding their alpha into their primitives
   *  instead of rendering them offscreen. */
  int passthrough_count;

  /** The frame's clear colour, straight 0xRRGGBBAA. */
  uint32_t background;
  int pw;
  int ph;
  double scale;
} GpuScene;

/** Whether NATIVE_GPU_RASTER=1. Read once. */
int gpu_raster_on(void);
/** Whether NATIVE_GPU_RASTER_STATS is set. Read once. */
int gpu_raster_stats(void);

void gpu_scene_init(GpuScene *scene);
/** Empties the scene for a new frame, keeping its buffers. */
void gpu_scene_reset(GpuScene *scene);
void gpu_scene_destroy(GpuScene *scene);

/**
 * Builds the scene for the display list's current state. `gpu` supplies the fallback texture
 * cache; it may be NULL for a build that can only use GPU primitives (the call then answers 0 on
 * the first fallback span). Answers 1 when the whole frame was expressed, 0 when the frame must
 * take the existing replay (a walk failure, or a fallback span with no cache).
 */
int gpu_scene_build(GpuScene *scene, GPU_METAL_PTR gpu, double scale, int pw, int ph,
                    uint32_t background);

/** Builds and draws one full frame through the GPU rasterizer. `target` is a backend texture id,
 *  or -1 for the window's drawable. Answers 1 when the GPU drew the frame, 0 when the frame must
 *  take the existing replay (a walk failure, a keyless fallback, or no Metal backend). */
int gpu_raster_frame(int target, double scale, int pw, int ph);
/** The same frame, drawn straight into a presenter stage texture (void * to an id<MTLTexture>):
 *  the picture the window shows and a damaged frame patches, with no full-surface copy. */
int gpu_raster_frame_stage(void *texture, double scale, int pw, int ph);
/** Reads the last GPU frame drawn into `target` back as straight RGBA8, rows top down. */
int gpu_raster_readback(int target, unsigned char *out, int stride);
/** Releases the rasterizer's Metal state and scene buffers (window close, process exit). */
void gpu_raster_shutdown(void);

#ifdef __cplusplus
}
#endif

#endif
