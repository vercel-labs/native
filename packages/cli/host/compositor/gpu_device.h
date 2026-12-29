// The seam between the GPU scene builder and the platform that draws it.
//
// gpu_scene.c lowers a frame's display list to GPU primitives (GpuScene) and knows nothing about
// Metal, Vulkan or D3D12: it asks a GpuRasterDevice to begin and finish the frame, draw the scene,
// keep the fallback texture cache and the glyph atlas, and it asks the host for the things only
// the host has (its display list, its shaped text, its canvases and videos, and its CPU raster of
// a chunk the GPU can't lower). Each platform fills in the two interfaces below, so the scene
// builder, gpu_types.h, gpu_shapes.c and the neutral shader manifest are one source for every
// backend.
//
// Both interfaces are plain C with no Metal, CoreText or CoreGraphics in them, so a backend that
// has none of those can still build the scene exactly as the macOS one does.

#ifndef NATIVE_GPU_DEVICE_H
#define NATIVE_GPU_DEVICE_H

#include <stddef.h>
#include <stdint.h>

#include "backend.h"
#include "chunks.h"
#include "gpu_atlas.h"
#include "gpu_types.h"

#ifdef __cplusplus
extern "C" {
#endif

struct GpuScene;

/** One backend's GPU rasterizer: an opaque instance and the operations the scene builder calls.
 *  Paths a backend has no work for (a target with no stage texture) leave many of these NULL. */
typedef struct GpuRasterDevice GpuRasterDevice;

typedef struct {
  /** The frame ring: waits for a slot, resets its bump cursor and makes it current. */
  int (*begin_frame)(void *impl);
  /** Draws a built scene into `target` (a backend texture id, or -1 for the window's drawable). */
  int (*draw_scene)(void *impl, const struct GpuScene *scene, int target, int pw, int ph);
  /** Draw the next scene into this presenter stage texture (a backend-specific opaque handle)
   *  instead of a drawable or a backend texture id: the picture the window presents without a
   *  copy. Optional; a backend with no presenter leaves it NULL. */
  void (*set_stage_texture)(void *impl, void *texture);
  /** Commits the frame; for a drawable target this presents it. */
  int (*end_frame)(void *impl);
  /** Releases the frame's ring slot after a draw that never committed (a failed allocation). */
  void (*cancel_frame)(void *impl);

  /** Reads the last frame drawn into `target` back as straight RGBA8, rows top down. */
  int (*readback)(void *impl, int target, unsigned char *out, int stride);

  /** The frame ring's sequence number, which the glyph atlas fences page reuse on. */
  uint64_t (*frame_seq)(void *impl);

  /** Whether the glyph pipelines built (text can run on the GPU). */
  int (*glyphs_available)(void *impl);

  /** Creates a glyph atlas page's texture on first use, `pageW` by `pageH` (pages of one kind
   *  may differ in size), and copies `rect` from the atlas's page pixels. `color` picks the BGRA
   *  page set; the pixels are the page's own bytes. */
  int (*atlas_upload)(void *impl, int color, int page, int pageW, int pageH, int x, int y,
                      int w, int h, const void *pixels, int stride);
  /** How many glyph atlas pages have been allocated, for the stats line. */
  int (*atlas_pages)(void *impl);

  /** Starts a frame's fallback cache use, for its LRU. */
  void (*fallback_begin_frame)(void *impl);
  /** Looks up the fallback texture for `key`, marking it used by this frame. Answers a backend
   *  texture id, or -1 on a miss; on a hit the span's device rect is written through the pointers. */
  int (*fallback_lookup)(void *impl, uint64_t key, int *x, int *y, int *w, int *h);
  /** Adds the fallback texture for `key`, uploading `rgba` at the span's device rect. Answers a
   *  backend texture id, or -1 when the cache cannot grow. */
  int (*fallback_texture)(void *impl, uint64_t key, const unsigned char *rgba, int w, int h,
                          int x, int y);
  /** Ends the frame's fallback cache use, marking entries the frame did not touch. */
  void (*fallback_end_frame)(void *impl);
  /** Waits until no in-flight frame samples `tex`, so the host can destroy or rewrite it. */
  void (*wait_texture)(void *impl, int tex);
  /** Draws a built scene into the presenter stage texture set with `set_stage_texture`, keeping
   *  the picture there and drawing only inside each device-space rectangle (`x, y, w, h` per
   *  rect): a damaged frame's patch through the scene builder. Optional; NULL falls back. */
  int (*draw_scene_damaged)(void *impl, const struct GpuScene *scene, const int *rects, int count,
                            int pw, int ph);
} GpuRasterDeviceOps;

struct GpuRasterDevice {
  const GpuRasterDeviceOps *ops;
  void *impl;
};

/** A rect the run of commands paints, in the space the run starts in. */
typedef struct {
  double x0, y0, x1, y1;
  int any;  // some box landed
  int full; // the run could not be measured exactly; treat the box as the whole target
} GpuInkBox;

/** How the scene reads the host's display list: the command view the chunk walk consumes, and
 *  the commands themselves for a replay. The host's own command struct is opaque here; the
 *  fields the scene reads are the ones the walk and the lowering name. */
typedef struct {
  /** list -1 is the root; a layer is its id. */
  CompCmdSource walk;
  /** How many layer lists there are beside the root. */
  int (*list_count)(void *ctx);
  /** The command at `index` of `list_id`, or NULL past the end. */
  const void *(*cmd_at)(void *ctx, int list_id, size_t index);
  size_t (*cmd_count)(void *ctx, int list_id);
  void *ctx;
} GpuCmdSource;

/** One shaped line the scene asks the host to emit glyphs for. The scene fills everything but
 *  `glyphs`, `cap`, `count` and `fallback`, which the host answers. Call with `glyphs` NULL to ask
 *  how many glyphs the command needs. */
typedef struct {
  GpuGlyph *glyphs;  // where the host writes; NULL to measure
  int cap;
  int count;
  double scale;      // the uniform device scale the run is rastered at
  double tx, ty;     // the chunk map's device translation, which the glyph positions bake in
  double x_local;    // where the line starts, in the chunk's local CSS px
  double y_local;    // the run's recorded y; the host adds its own baseline
  uint32_t color;    // straight 0xRRGGBBAA
  GpuAtlas *atlas;
} GpuTextLine;

/** What a backdrop filter's chain asks of the GPU pass (see GpuHostHooks.backdrop_spec). */
typedef struct GpuBackdropSpec {
  double sigma;      // the blur's sigma, in the element's CSS units
  int has_color;     // `color` holds a matrix the pass applies after the blur
  double color[20];  // 4 rows of 5: a 4x5 matrix on straight colour
} GpuBackdropSpec;

/** What the scene builder may ask of the host. Every op is optional: a host that cannot answer
 *  makes the affected chunk fall back to the host's own replay. */
typedef struct {
  void *ctx;
  /** The compositor's backend, whose device, queue and texture table the rasterizer shares. */
  CompBackend *backend;

  /** The display list, as the walk and the replay read it. */
  const GpuCmdSource *(*chunk_source)(void *ctx);

  /** Emits one shaped line's glyphs (see GpuTextLine). Answers the glyph count: with `glyphs`
   *  NULL, the number the command needs (0 when it paints nothing); otherwise the number written.
   *  A negative answer means the line must stay on the host's raster. */
  int (*text_emit_line)(void *ctx, GpuTextLine *line, const void *cmd);

  /** The backend texture for a decoded image slot and its pixel size, made lazily; -1 while it
   *  is undecoded or cannot be made. */
  int (*image_texture)(void *ctx, int image_id, int *w, int *h);

  /** The backend texture a canvas command draws from, the source image rect and GPU_IMAGE_*
   *  flags; -1 when the canvas has no texture to sample. */
  int (*canvas_texture)(void *ctx, const void *cmd, CompRect *src, int *flags);

  /** The backend texture for a video's current frame and its pixel size; -1 when there is no
   *  frame yet. The previous frame's texture is destroyed once no in-flight frame samples it,
   *  through `dev`'s wait_texture. */
  int (*video_texture)(void *ctx, GpuRasterDevice *dev, const void *cmd, int *w, int *h);

  /** The ink a run of commands paints, in the space the run starts in (an opacity group's
   *  transparency layer covers this, not its border box). `m` is the run's matrix, row-major
   *  a, b, c, d, tx, ty. Answers 0 when the host cannot measure the run. */
  int (*ink_box)(void *ctx, int list_id, size_t first, size_t last, const double m[6], int depth,
                 GpuInkBox *out);

  /** A chunk the scene could not lower: the host rasters it with its own CPU rasterizer, keeps
   *  the pixels in the fallback cache, and leaves an image quad in paint order. May queue the
   *  raster for fallback_flush. Answers 1 when the chunk was handled (even when it paints
   *  nothing), 0 when the frame must take the host's whole-frame replay. */
  int (*fallback_raster_batch)(void *ctx, struct GpuScene *scene, GpuRasterDevice *dev,
                               const CompWalkChunk *chunk, int pw, int ph);

  /** Runs the queued fallbacks and installs their pixels, then evicts cold cache entries.
   *  Answers 1 when every picture landed, 0 when the frame must take the replay. */
  int (*fallback_flush)(void *ctx, struct GpuScene *scene, GpuRasterDevice *dev);

  /** Drops fallbacks queued by a frame that gave up, so the host's next batch starts empty. */
  void (*fallback_cancel)(void *ctx, struct GpuScene *scene);

  /** The backdrop filter an effect push asks for, in the element's own CSS units: the blur's
   *  sigma, or 0 for a chain with no blur. Answers 0 for a chain the GPU pass cannot run yet (a
   *  colour step, a drop shadow, several blurs are fine), which keeps the frame's replay. A chain
   *  that runs sets `color` when it has a colour step the pass applies after the blur; none is
   *  wired into the encoder yet, so a host answers 0 for those. */
  int (*backdrop_spec)(void *ctx, const void *cmd, struct GpuBackdropSpec *out);

  /** The damaged rectangles of a damage-limited frame, in device pixels: the display list then
   *  holds only those regions, and the scene is built one rectangle at a time so a canvas that
   *  must be rastered doesn't drag the primitives beside it through the fallback. Answers how
   *  many were written; 0 for a whole frame. */
  int (*damage_rects)(void *ctx, CompRect *out, int max);
} GpuHostHooks;

#ifdef __cplusplus
}
#endif

#endif
