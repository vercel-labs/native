// The Vulkan side of the GPU rasterizer: the shared scene builder's GpuRasterDevice over the
// compositor's Vulkan backend (vulkan.c). It encodes the primitives the scene has lowered and owns
// the fallback texture cache; a kind it cannot draw makes draw_scene answer 0, so the host keeps
// its whole-frame replay rather than painting a partial frame.
//
// First pixels (L1.2): solid, axis-aligned quads and image quads. The quad pipeline is the
// compositor's own; a solid goes in as the shader's premultiplied tint, an image as a sampled
// quad. Text stays on the host until the glyph stage: glyphs_available answers 0, which makes the
// scene builder lower every text run as a fallback span instead.

#include "gpu_vulkan.h"
#include "vulkan.h"

#if COMP_VULKAN_BUILD

#include <stdlib.h>
#include <string.h>

#include "backend.h"
#include "gpu_scene.h"

/** The fallback texture cache's byte ceiling, matching the Metal rasterizer's. */
#define GPU_VK_FALLBACK_MAX_BYTES (64u * 1024u * 1024u)
/** An entry the frame did not touch for this many frames is dropped even under the ceiling. */
#define GPU_VK_FALLBACK_IDLE_FRAMES 60u

typedef struct {
  uint64_t key;
  int tex;
  int w, h;     // the span's device size
  int x, y;     // its device position
  size_t bytes;
  unsigned long long stamp; // the frame that last used it
} VkFallbackEntry;

typedef struct {
  CompBackend *backend;
  int own_target; // a target texture this device made, or -1
  int target_w, target_h;
  uint64_t seq;
  int frame_open; // begin_frame ran and draw_scene/end_frame have not closed it
  VkFallbackEntry *entries;
  int entry_count;
  int entry_cap;
  size_t entry_bytes;
  unsigned long long stamp;
  // Instance runs for the polygon and shadow pipelines, reused between frames.
  GpuPoly *polys;
  int poly_cap;
  GpuShadow *shadows;
  int shadow_cap;
  GpuQuad *quads;
  int quad_cap;
  GpuImage *images;
  int image_cap;
} GpuVulkan;

/** Whether the clip the primitive names cuts with a corner arc: the shadow and polygon pipelines
 *  evaluate a rect clip only (rounded clips are their own stage). */
static int clip_is_curved(const GpuScene *scene, uint32_t clip_id) {
  // A primitive naming a clip the scene does not hold would read past the shader's table.
  if (clip_id >= (gpu_u32)scene->clip_count) return 1;
  const GpuClip *c = &scene->clips[clip_id];
  return c->curve0_mode != GPU_CLIP_CURVE_NONE || c->curve1_mode != GPU_CLIP_CURVE_NONE;
}

/** The scene holds only the primitive kinds this device encodes. Checked before any pass starts,
 *  so an unsupported frame leaves the backend untouched and answers 0. */
static int scene_supported(const GpuScene *scene) {
  for (int i = 0; i < scene->draw_count; i++) {
    const GpuDraw *d = &scene->draws[i];
    if (d->kind == GPU_BATCH_QUAD) {
      if (d->index >= (uint32_t)scene->quad_count) return 0;
      const GpuQuad *q = &scene->quads[d->index];
      if (q->xform_id >= (gpu_u32)scene->transform_count) return 0;
      if (clip_is_curved(scene, q->clip_id)) return 0;
      continue;
    }
    if (d->kind == GPU_BATCH_IMAGE) {
      if (d->index >= (uint32_t)scene->image_count) return 0;
      const GpuImage *im = &scene->images[d->index];
      if (im->xform_id >= (gpu_u32)scene->transform_count) return 0;
      if (clip_is_curved(scene, im->clip_id)) return 0;
      continue;
    }
    if (d->kind == GPU_BATCH_POLY) {
      if (d->index >= (uint32_t)scene->poly_count) return 0;
      const GpuPoly *g = &scene->polys[d->index];
      if (g->xform_id >= (gpu_u32)scene->transform_count) return 0;
      if (g->count < 3u || g->count > 8u) return 0;
      if (clip_is_curved(scene, g->clip_id)) return 0;
      continue;
    }
    if (d->kind == GPU_BATCH_SHADOW) {
      if (d->index >= (uint32_t)scene->shadow_count) return 0;
      const GpuShadow *sh = &scene->shadows[d->index];
      if (sh->xform_id >= (gpu_u32)scene->transform_count) return 0;
      if (clip_is_curved(scene, sh->clip_id)) return 0;
      continue;
    }
    return 0;
  }
  return 1;
}

static int reserve_quads(GpuVulkan *g, int n) {
  if (n <= g->quad_cap) return 1;
  int cap = n < 256 ? 256 : n;
  GpuQuad *next = (GpuQuad *)realloc(g->quads, (size_t)cap * sizeof(GpuQuad));
  if (next == NULL) return 0;
  g->quads = next;
  g->quad_cap = cap;
  return 1;
}

static int reserve_images(GpuVulkan *g, int n) {
  if (n <= g->image_cap) return 1;
  int cap = n < 64 ? 64 : n;
  GpuImage *next = (GpuImage *)realloc(g->images, (size_t)cap * sizeof(GpuImage));
  if (next == NULL) return 0;
  g->images = next;
  g->image_cap = cap;
  return 1;
}

static int reserve_polys(GpuVulkan *g, int n) {
  if (n <= g->poly_cap) return 1;
  int cap = n < 64 ? 64 : n;
  GpuPoly *next = (GpuPoly *)realloc(g->polys, (size_t)cap * sizeof(GpuPoly));
  if (next == NULL) return 0;
  g->polys = next;
  g->poly_cap = cap;
  return 1;
}

static int reserve_shadows(GpuVulkan *g, int n) {
  if (n <= g->shadow_cap) return 1;
  int cap = n < 32 ? 32 : n;
  GpuShadow *next = (GpuShadow *)realloc(g->shadows, (size_t)cap * sizeof(GpuShadow));
  if (next == NULL) return 0;
  g->shadows = next;
  g->shadow_cap = cap;
  return 1;
}

/** Draws one run of consecutive polygons through the shared ui_poly pipeline. */
static int encode_poly_run(GpuVulkan *g, const GpuScene *scene, const GpuDraw *draws, int n) {
  if (!reserve_polys(g, n)) return 0;
  for (int i = 0; i < n; i++) g->polys[i] = scene->polys[draws[i].index];
  return comp_vulkan_ui_draw(g->backend, "ui_poly", 4, g->polys, n, sizeof(GpuPoly),
                             scene->transforms, scene->transform_count, scene->clips,
                             scene->clip_count, NULL, 0, -1, -1);
}

/** Draws one run of consecutive box shadows through the shared ui_shadow pipeline. */
static int encode_shadow_run(GpuVulkan *g, const GpuScene *scene, const GpuDraw *draws, int n) {
  if (!reserve_shadows(g, n)) return 0;
  for (int i = 0; i < n; i++) g->shadows[i] = scene->shadows[draws[i].index];
  return comp_vulkan_ui_draw(g->backend, "ui_shadow", 4, g->shadows, n, sizeof(GpuShadow),
                             scene->transforms, scene->transform_count, scene->clips,
                             scene->clip_count, NULL, 0, -1, -1);
}

/** Draws one run of consecutive quads through the shared ui_quad pipeline: the shader computes
 *  the exact coverage for solid fills, rings (borders) and rounded or turned rectangles. */
static int encode_quad_run(GpuVulkan *g, const GpuScene *scene, const GpuDraw *draws, int n) {
  if (!reserve_quads(g, n)) return 0;
  for (int i = 0; i < n; i++) g->quads[i] = scene->quads[draws[i].index];
  return comp_vulkan_ui_draw(g->backend, "ui_quad", 4, g->quads, n, sizeof(GpuQuad),
                             scene->transforms, scene->transform_count, scene->clips,
                             scene->clip_count, NULL, 0, -1, -1);
}

static int encode_image_run(GpuVulkan *g, const GpuScene *scene, const GpuDraw *draws, int n,
                            int tex) {
  if (!reserve_images(g, n)) return 0;
  for (int i = 0; i < n; i++) g->images[i] = scene->images[draws[i].index];
  return comp_vulkan_ui_draw(g->backend, "ui_image", 4, g->images, n, sizeof(GpuImage),
                             scene->transforms, scene->transform_count, scene->clips,
                             scene->clip_count, NULL, 0, tex, -1);
}

static int vk_begin_frame(void *impl) {
  GpuVulkan *g = (GpuVulkan *)impl;
  if (g == NULL || g->backend == NULL) return 0;
  g->stamp++;
  g->seq++;
  g->frame_open = 1;
  return 1;
}

static int vk_draw_scene(void *impl, const GpuScene *scene, int target, int pw, int ph) {
  GpuVulkan *g = (GpuVulkan *)impl;
  if (g == NULL || scene == NULL || !g->frame_open || pw <= 0 || ph <= 0) return 0;
  if (!scene_supported(scene)) return 0;
  int tex = target;
  if (tex < 0) {
    if (g->own_target < 0 || g->target_w != pw || g->target_h != ph) {
      if (g->own_target >= 0) g->backend->vt->tex_destroy(g->backend, g->own_target);
      g->own_target = g->backend->vt->tex_create(g->backend, pw, ph);
      g->target_w = pw;
      g->target_h = ph;
    }
    if (g->own_target < 0) return 0;
    tex = g->own_target;
  }
  g->backend->vt->pass_begin(g->backend, tex, pw, ph, scene->background);
  int drew = 0;
  for (int i = 0; i < scene->draw_count;) {
    const GpuDraw *d = &scene->draws[i];
    if (d->kind == GPU_BATCH_QUAD) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_QUAD) run++;
      if (!encode_quad_run(g, scene, &scene->draws[i], run)) return 0;
      drew += run;
      i += run;
    } else if (d->kind == GPU_BATCH_IMAGE) {
      int run = 0;
      uint32_t tex = scene->images[d->index].texture_id;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_IMAGE &&
             scene->images[scene->draws[i + run].index].texture_id == tex) {
        run++;
      }
      if (!encode_image_run(g, scene, &scene->draws[i], run, (int)tex)) return 0;
      drew += run;
      i += run;
    } else if (d->kind == GPU_BATCH_POLY) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_POLY) run++;
      if (!encode_poly_run(g, scene, &scene->draws[i], run)) return 0;
      drew += run;
      i += run;
    } else if (d->kind == GPU_BATCH_SHADOW) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_SHADOW) run++;
      if (!encode_shadow_run(g, scene, &scene->draws[i], run)) return 0;
      drew += run;
      i += run;
    } else {
      return 0;
    }
  }
  (void)drew;
  return 1;
}

static int vk_end_frame(void *impl) {
  GpuVulkan *g = (GpuVulkan *)impl;
  if (g == NULL || !g->frame_open) return 0;
  g->backend->vt->present(g->backend);
  g->frame_open = 0;
  return 1;
}

static void vk_cancel_frame(void *impl) {
  GpuVulkan *g = (GpuVulkan *)impl;
  if (g == NULL || !g->frame_open) return;
  // The backend's pass has recorded a partial frame; submitting it is harmless (the next pass
  // clears the target) and leaves the backend in its idle state.
  g->backend->vt->present(g->backend);
  g->frame_open = 0;
}

static int vk_readback(void *impl, int target, unsigned char *out, int stride) {
  GpuVulkan *g = (GpuVulkan *)impl;
  if (g == NULL || out == NULL) return 0;
  int tex = target >= 0 ? target : g->own_target;
  int w = 0, h = 0;
  if (tex < 0 || !comp_vulkan_texture_size(g->backend, tex, &w, &h) || w <= 0 || h <= 0) return 0;
  return g->backend->vt->readback(g->backend, tex, (CompRect){0, 0, w, h}, out, stride);
}

static uint64_t vk_frame_seq(void *impl) {
  GpuVulkan *g = (GpuVulkan *)impl;
  return g != NULL ? g->seq : 0;
}

static int vk_glyphs_available(void *impl) {
  (void)impl;
  return 0; // text falls back to the host until the glyph stage
}

static int vk_atlas_upload(void *impl, int color, int page, int pageW, int pageH, int x, int y,
                           int w, int h, const void *pixels, int stride) {
  (void)impl; (void)color; (void)page; (void)pageW; (void)pageH;
  (void)x; (void)y; (void)w; (void)h; (void)pixels; (void)stride;
  return 0;
}

static int vk_atlas_pages(void *impl) {
  (void)impl;
  return 0;
}

static VkFallbackEntry *fallback_find(GpuVulkan *g, uint64_t key) {
  for (int i = 0; i < g->entry_count; i++) {
    if (g->entries[i].key == key) return &g->entries[i];
  }
  return NULL;
}

static void fallback_remove(GpuVulkan *g, int at) {
  VkFallbackEntry *e = &g->entries[at];
  if (e->tex >= 0) g->backend->vt->tex_destroy(g->backend, e->tex);
  g->entry_bytes -= e->bytes;
  memmove(&g->entries[at], &g->entries[at + 1],
          (size_t)(g->entry_count - at - 1) * sizeof(*g->entries));
  g->entry_count--;
}

/** Drops idle entries, then the least recently used ones until the cache fits its ceiling. */
static void fallback_evict(GpuVulkan *g) {
  for (int i = g->entry_count - 1; i >= 0; i--) {
    if (g->stamp - g->entries[i].stamp > GPU_VK_FALLBACK_IDLE_FRAMES) fallback_remove(g, i);
  }
  while (g->entry_bytes > GPU_VK_FALLBACK_MAX_BYTES) {
    // Never drop a picture the frame that just ended drew from: those stay until a later frame.
    int oldest = -1;
    for (int i = 0; i < g->entry_count; i++) {
      if (g->entries[i].stamp == g->stamp) continue;
      if (oldest < 0 || g->entries[i].stamp < g->entries[oldest].stamp) oldest = i;
    }
    if (oldest < 0) break;
    fallback_remove(g, oldest);
  }
}

static void vk_fallback_begin_frame(void *impl) { (void)impl; }

static int vk_fallback_lookup(void *impl, uint64_t key, int *x, int *y, int *w, int *h) {
  GpuVulkan *g = (GpuVulkan *)impl;
  if (g == NULL) return -1;
  VkFallbackEntry *e = fallback_find(g, key);
  if (e == NULL) return -1;
  e->stamp = g->stamp;
  if (x != NULL) *x = e->x;
  if (y != NULL) *y = e->y;
  if (w != NULL) *w = e->w;
  if (h != NULL) *h = e->h;
  return e->tex;
}

static int fallback_reserve(GpuVulkan *g) {
  if (g->entry_count < g->entry_cap) return 1;
  int cap = g->entry_cap == 0 ? 16 : g->entry_cap * 2;
  VkFallbackEntry *next =
      (VkFallbackEntry *)realloc(g->entries, (size_t)cap * sizeof(*g->entries));
  if (next == NULL) return 0;
  g->entries = next;
  g->entry_cap = cap;
  return 1;
}

static int vk_fallback_texture(void *impl, uint64_t key, const unsigned char *rgba, int w, int h,
                               int x, int y) {
  GpuVulkan *g = (GpuVulkan *)impl;
  if (g == NULL || rgba == NULL || w <= 0 || h <= 0) return -1;
  VkFallbackEntry *e = fallback_find(g, key);
  if (e != NULL && (e->w != w || e->h != h)) {
    // The key names content, not geometry: a new span size needs a new texture.
    int at = (int)(e - g->entries);
    fallback_remove(g, at);
    e = NULL;
  }
  if (e == NULL) {
    if (!fallback_reserve(g)) return -1;
    e = &g->entries[g->entry_count++];
    memset(e, 0, sizeof(*e));
    e->key = key;
    e->tex = -1;
    e->bytes = (size_t)w * (size_t)h * 4u;
    e->w = w;
    e->h = h;
    g->entry_bytes += e->bytes;
  }
  if (e->tex < 0) {
    e->tex = g->backend->vt->tex_create(g->backend, w, h);
    if (e->tex < 0) {
      e->tex = -1;
      return -1;
    }
  }
  e->x = x;
  e->y = y;
  e->stamp = g->stamp;
  g->backend->vt->tex_upload(g->backend, e->tex, (CompRect){0, 0, w, h}, rgba, w * 4);
  return e->tex;
}

static void vk_fallback_end_frame(void *impl) {
  GpuVulkan *g = (GpuVulkan *)impl;
  if (g != NULL) fallback_evict(g);
}

static void vk_wait_texture(void *impl, int tex) {
  // Frames are submitted and waited before the next one begins (the backend's present waits on
  // its fence), so a texture the host writes is never sampled by an in-flight frame.
  (void)impl;
  (void)tex;
}

static const GpuRasterDeviceOps GPU_VK_OPS = {
  vk_begin_frame, vk_draw_scene, NULL /* set_stage_texture */, vk_end_frame, vk_cancel_frame,
  vk_readback, vk_frame_seq, vk_glyphs_available, vk_atlas_upload, vk_atlas_pages,
  vk_fallback_begin_frame, vk_fallback_lookup, vk_fallback_texture, vk_fallback_end_frame,
  vk_wait_texture,
};

GpuRasterDevice *gpu_vulkan_create(CompBackend *backend) {
  if (backend == NULL || backend->vt == NULL) return NULL;
  GpuVulkan *g = (GpuVulkan *)calloc(1, sizeof(GpuVulkan));
  if (g == NULL) return NULL;
  GpuRasterDevice *dev = (GpuRasterDevice *)calloc(1, sizeof(GpuRasterDevice));
  if (dev == NULL) {
    free(g);
    return NULL;
  }
  g->backend = backend;
  g->own_target = -1;
  dev->ops = &GPU_VK_OPS;
  dev->impl = g;
  return dev;
}

void gpu_vulkan_destroy(GpuRasterDevice *dev) {
  if (dev == NULL) return;
  GpuVulkan *g = (GpuVulkan *)dev->impl;
  if (g != NULL) {
    if (g->own_target >= 0) g->backend->vt->tex_destroy(g->backend, g->own_target);
    for (int i = 0; i < g->entry_count; i++) {
      if (g->entries[i].tex >= 0) g->backend->vt->tex_destroy(g->backend, g->entries[i].tex);
    }
    free(g->entries);
    free(g->polys);
    free(g->shadows);
    free(g->quads);
    free(g->images);
    free(g);
  }
  free(dev);
}

void gpu_vulkan_fallback_stats(GpuRasterDevice *dev, int *entries, size_t *bytes) {
  GpuVulkan *g = dev != NULL ? (GpuVulkan *)dev->impl : NULL;
  if (entries != NULL) *entries = g != NULL ? g->entry_count : 0;
  if (bytes != NULL) *bytes = g != NULL ? g->entry_bytes : 0;
}

#endif // COMP_VULKAN_BUILD
