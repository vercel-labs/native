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
#include "gpu_device.h"
#include "gpu_types.h"

#ifdef __cplusplus
extern "C" {
#endif

/** A contiguous command span the GPU cannot lower yet: it is rastered with CoreGraphics, cached
 *  by key, and drawn as a GpuImage at the span's ink box in exact paint order. */
/** One backdrop filter: the pixels the pass reads (the element's box grown by the blur's reach),
 *  the box the filtered backdrop composites into, and the clip that cuts the box's shape. */
typedef struct {
  float region[4];   // x, y, w, h of the device pixels the pass copies from the target
  float box[4];      // x, y, w, h of the element's box in device pixels
  float sigma;       // the blur's sigma in device pixels
  float alpha;       // the element's opacity, applied to the filtered backdrop
  float color[20];   // a 4x5 matrix on straight colour, when flags has BACKDROP_COLOR
  gpu_u32 flags;
  gpu_u32 clip_id;
} GpuBackdrop;

#define GPU_BACKDROP_COLOR 1u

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

  /** Backdrop filters this scene lowers: the filtered backdrop behind an element's box, drawn
   *  into the parent target before the element's own content. */
  GpuBackdrop *backdrops;
  int backdrop_count;
  int backdrop_cap;
  /** How many backdrop-filter elements' contents this scene is lowering: a backdrop inside one
   *  would sample its ancestor's filtered result, so it keeps the replay instead. */
  int backdrop_active;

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
 * Builds the scene for the display list's current state through `dev`, asking `hooks` for the
 * host's side. `dev` may be NULL for a build that can only use the scene's own arrays (the call
 * then answers 0 on the first fallback span). Answers 1 when the whole frame was expressed, 0 when
 * the frame must take the host's replay (a walk failure, or a fallback span the host declines).
 */
int gpu_scene_build(GpuScene *scene, GpuRasterDevice *dev, const GpuHostHooks *hooks, double scale,
                    int pw, int ph, uint32_t background);

/** The frame sequence the build last used, for a host that keys its own per-frame rasters. */
uint64_t gpu_scene_seq(void);

/** The bytes the last build charged to the frame's group budget, for the stats line. */
size_t gpu_scene_group_bytes(void);

/** The opacity groups the last build lowered in place, for the stats line. */
int gpu_scene_passthrough_count(const GpuScene *scene);

// The host's fallback path, for the hooks->fallback_raster_batch implementation: the scene lowers
// the pieces these helpers name and the host owns the rest.

/** Lowers a chunk that holds nothing but one canvas or video command straight into the scene.
 *  Called from the host's fallback hook, so it uses that build's device and hooks. Answers 1 when
 *  the chunk was handled, 0 when it is something else. */
int gpu_scene_chunk_media(GpuScene *scene, const CompWalkChunk *chunk, int pw, int ph);
/** Reserves the image quad a chunk's host raster will land in, left with no texture yet. Answers
 *  its index in scene->images, or -1 when the scene is full. */
int gpu_scene_defer_image(GpuScene *scene, double alpha);
/** Places a whole texture as an image quad over a device box at this point in paint order. */
int gpu_scene_place_image(GpuScene *scene, double devX, double devY, double devW, double devH,
                          int tex, double alpha);
/** Notes the fallback span a chunk's raster covers, for the stats line and the tests. */
void gpu_scene_note_fallback_span(GpuScene *scene, const CompWalkChunk *chunk, uint64_t key,
                                  CompRect region);

#ifdef __cplusplus
}
#endif

#endif
