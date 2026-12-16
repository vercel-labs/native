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
} GpuVulkan;

enum { QUAD_UNSUPPORTED = 0, QUAD_PAINT = 1, QUAD_EMPTY = 2 };

/** The device rectangle a solid, axis-aligned quad covers, clipped to its rect clip. Answers
 *  QUAD_UNSUPPORTED for a quad this encoder cannot reproduce exactly (curves, a ring, a rotation
 *  or flip, an edge the scene did not snap), and QUAD_EMPTY when the clip leaves nothing. */
static int quad_rect(const GpuScene *scene, const GpuQuad *q, CompRect *out, CompRect *clip_out,
                     int pw, int ph) {
  if (q->flags != GPU_QUAD_AXIS_FAST) return QUAD_UNSUPPORTED;
  for (int i = 0; i < 4; i++) {
    if (q->radii0[i] != 0.0f || q->radii1[i] != 0.0f) return QUAD_UNSUPPORTED;
  }
  if (q->xform_id >= (gpu_u32)scene->transform_count) return QUAD_UNSUPPORTED;
  const GpuTransform *x = &scene->transforms[q->xform_id];
  if (x->m[1] != 0.0f || x->m[2] != 0.0f || x->m[0] <= 0.0f || x->m[3] <= 0.0f) {
    return QUAD_UNSUPPORTED;
  }
  double ex[4] = {
      (double)x->m[0] * q->box[0] + x->t[0],
      (double)x->m[3] * q->box[1] + x->t[1],
      (double)x->m[0] * (q->box[0] + q->box[2]) + x->t[0],
      (double)x->m[3] * (q->box[1] + q->box[3]) + x->t[1],
  };
  for (int i = 0; i < 4; i++) {
    double r = (double)(int)(ex[i] + (ex[i] < 0 ? -0.5 : 0.5));
    if (ex[i] - r > 0.02 || r - ex[i] > 0.02) return QUAD_UNSUPPORTED;
    ex[i] = r;
  }
  if (ex[0] < 0) ex[0] = 0;
  if (ex[1] < 0) ex[1] = 0;
  if (ex[2] > pw) ex[2] = pw;
  if (ex[3] > ph) ex[3] = ph;
  double cx0 = 0, cy0 = 0, cx1 = pw, cy1 = ph;
  if (q->clip_id < (gpu_u32)scene->clip_count) {
    const GpuClip *c = &scene->clips[q->clip_id];
    // The shader evaluates a curved clip analytically; this encoder only reproduces a rect clip.
    if (c->curve0_mode != GPU_CLIP_CURVE_NONE || c->curve1_mode != GPU_CLIP_CURVE_NONE) {
      return QUAD_UNSUPPORTED;
    }
    cx0 = c->rect[0];
    cy0 = c->rect[1];
    cx1 = c->rect[2];
    cy1 = c->rect[3];
    // This encoder draws into whole pixels; a fractional clip edge truncated to the pixel grid
    // would move the fill and drop its edge coverage, so that frame replays instead.
    double edge[4] = {cx0, cy0, cx1, cy1};
    for (int i = 0; i < 4; i++) {
      // The scene snaps device-space clips to whole pixels, so an integral value passes exactly.
      // Anything else -- even a thousandth of a pixel -- would be truncated, moving the fill, so
      // the frame replays instead.
      double r = (double)(long long)edge[i];
      if (edge[i] != r) return QUAD_UNSUPPORTED;
    }
  }
  double x0 = ex[0] > cx0 ? ex[0] : cx0;
  double y0 = ex[1] > cy0 ? ex[1] : cy0;
  double x1 = ex[2] < cx1 ? ex[2] : cx1;
  double y1 = ex[3] < cy1 ? ex[3] : cy1;
  if (x1 <= x0 || y1 <= y0) return QUAD_EMPTY;
  out->x = (int)x0;
  out->y = (int)y0;
  out->w = (int)(x1 - x0);
  out->h = (int)(y1 - y0);
  clip_out->x = 0;
  clip_out->y = 0;
  clip_out->w = pw;
  clip_out->h = ph;
  return QUAD_PAINT;
}

/** The scene holds only the primitive kinds this device encodes. Checked before any pass starts,
 *  so an unsupported frame leaves the backend untouched and answers 0. */
static int scene_supported(const GpuScene *scene) {
  for (int i = 0; i < scene->draw_count; i++) {
    const GpuDraw *d = &scene->draws[i];
    if (d->kind == GPU_BATCH_QUAD) {
      if (d->index >= (uint32_t)scene->quad_count) return 0;
      CompRect rect, clip;
      if (quad_rect(scene, &scene->quads[d->index], &rect, &clip, scene->pw, scene->ph) ==
          QUAD_UNSUPPORTED) {
        return 0;
      }
      continue;
    }
    if (d->kind == GPU_BATCH_IMAGE) {
      if (d->index >= (uint32_t)scene->image_count) return 0;
      continue;
    }
    return 0;
  }
  return 1;
}

static int encode_quad(GpuVulkan *g, const GpuScene *scene, const GpuQuad *q) {
  CompRect rect, clip;
  int kind = quad_rect(scene, q, &rect, &clip, scene->pw, scene->ph);
  if (kind == QUAD_UNSUPPORTED) return 0;
  if (kind == QUAD_EMPTY) return 1;
  // The scene's fill colour is premultiplied and the shader's tint multiplies it straight through.
  const float pm[4] = {q->fill_color[0], q->fill_color[1], q->fill_color[2], q->fill_color[3]};
  comp_vulkan_draw_solid(g->backend, rect, &clip, pm);
  return 1;
}

static int encode_image(GpuVulkan *g, const GpuScene *scene, const GpuImage *im) {
  if (im->xform_id >= (gpu_u32)scene->transform_count) return 0;
  const GpuTransform *x = &scene->transforms[im->xform_id];
  if (x->m[1] != 0.0f || x->m[2] != 0.0f || x->m[0] <= 0.0f || x->m[3] <= 0.0f) return 0;
  int tw = 0, th = 0;
  if (!comp_vulkan_texture_size(g->backend, (int)im->texture_id, &tw, &th) || tw <= 0 || th <= 0) {
    return 0;
  }
  double dbox[4] = {
      (double)x->m[0] * im->dst_box[0] + x->t[0],
      (double)x->m[3] * im->dst_box[1] + x->t[1],
      (double)x->m[0] * (im->dst_box[0] + im->dst_box[2]) + x->t[0],
      (double)x->m[3] * (im->dst_box[1] + im->dst_box[3]) + x->t[1],
  };
  for (int i = 0; i < 4; i++) {
    double r = (double)(int)(dbox[i] + (dbox[i] < 0 ? -0.5 : 0.5));
    if (dbox[i] - r > 0.02 || r - dbox[i] > 0.02) return 0;
    dbox[i] = r;
  }
  double dx0 = dbox[0], dy0 = dbox[1], dx1 = dbox[2], dy1 = dbox[3];
  if (dx1 <= dx0 || dy1 <= dy0) return 1; // clipped away entirely
  CompRect src = {(int)(im->src_uv[0] * tw + 0.5f), (int)(im->src_uv[1] * th + 0.5f),
                  (int)((im->src_uv[2] - im->src_uv[0]) * tw + 0.5f),
                  (int)((im->src_uv[3] - im->src_uv[1]) * th + 0.5f)};
  if (src.w <= 0 || src.h <= 0) return 0;
  CompMatrix m = comp_matrix_mul(comp_matrix_translate((float)dx0, (float)dy0),
                                 comp_matrix_scale((float)((dx1 - dx0) / src.w),
                                                   (float)((dy1 - dy0) / src.h)));
  CompRect clip_rect;
  const CompRect *clip = NULL;
  if (im->clip_id < (gpu_u32)scene->clip_count) {
    const GpuClip *c = &scene->clips[im->clip_id];
    if (c->curve0_mode != GPU_CLIP_CURVE_NONE || c->curve1_mode != GPU_CLIP_CURVE_NONE) return 0;
    double edge[4] = {c->rect[0], c->rect[1], c->rect[2], c->rect[3]};
    for (int i = 0; i < 4; i++) {
      if (edge[i] != (double)(long long)edge[i]) return 0;
    }
    clip_rect.x = (int)(c->rect[0] + 0.5);
    clip_rect.y = (int)(c->rect[1] + 0.5);
    clip_rect.w = (int)(c->rect[2] + 0.5) - clip_rect.x;
    clip_rect.h = (int)(c->rect[3] + 0.5) - clip_rect.y;
    if (clip_rect.w <= 0 || clip_rect.h <= 0) return 0;
    clip = &clip_rect;
  }
  float opacity = im->tint[3];
  if (opacity <= 0.0f) return 1;
  if (opacity > 1.0f) opacity = 1.0f;
  g->backend->vt->draw_quad(g->backend, (int)im->texture_id, src, &m, opacity, clip, 0.0f);
  return 1;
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
  for (int i = 0; i < scene->draw_count; i++) {
    const GpuDraw *d = &scene->draws[i];
    if (d->kind == GPU_BATCH_QUAD) {
      if (!encode_quad(g, scene, &scene->quads[d->index])) return 0;
      drew++;
    } else if (d->kind == GPU_BATCH_IMAGE) {
      if (!encode_image(g, scene, &scene->images[d->index])) return 0;
      drew++;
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
