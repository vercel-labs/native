// The GPU rasterizer's scene builder and the frame entry point macos.m's hooks call.
//
// This file is #included by macos.m after the commands, the display list, the nested walk, the
// chunk rasterer and chunk_key are defined, so it reads the retained list in place. Stage A:
// a chunk whose commands are all solid axis-aligned fills or solid decoration lines under a
// uniform scale/translation, and whose clips are rects, becomes GpuQuad instances; every other
// chunk is rastered with CoreGraphics once per content key and drawn as a cached GpuImage at the
// same place in paint order.

#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "gpu_scene.h"

/** The frame entry points, used by the window/snapshot hooks in macos.m. */
static GpuScene g_gpu_scene;
static GpuMetal *g_gpu_metal = NULL;

int gpu_raster_on(void) {
  static int on = -1;
  if (on < 0) {
    const char *env = getenv("NATIVE_GPU_RASTER");
    on = env != NULL && strcmp(env, "1") == 0;
  }
  return on;
}

int gpu_raster_stats(void) {
  static int on = -1;
  if (on < 0) on = getenv("NATIVE_GPU_RASTER_STATS") != NULL;
  return on;
}

/** How many primitives one scene may hold before the frame falls back. */
#define GPU_SCENE_MAX_QUADS 65536
#define GPU_SCENE_MAX_IMAGES 8192
#define GPU_SCENE_MAX_TRANSFORMS 256
#define GPU_SCENE_MAX_CLIPS 512
#define GPU_SCENE_MAX_DRAWS 65536
#define GPU_SCENE_MAX_FALLBACKS 4096

void gpu_scene_init(GpuScene *s) { memset(s, 0, sizeof(*s)); }

void gpu_scene_reset(GpuScene *s) {
  s->quad_count = 0;
  s->image_count = 0;
  s->transform_count = 0;
  s->clip_count = 0;
  s->draw_count = 0;
  s->fallback_count = 0;
}

void gpu_scene_destroy(GpuScene *s) {
  free(s->quads);
  free(s->images);
  free(s->transforms);
  free(s->clips);
  free(s->draws);
  free(s->fallbacks);
  memset(s, 0, sizeof(*s));
}

/** Grows `*items` to hold one more of `size`; answers NULL when the scene's cap is reached. */
static void *gpu_scene_next(void **items, int *count, int *cap, int max, size_t size) {
  if (*count >= max) return NULL;
  if (*count == *cap) {
    int grown = *cap == 0 ? 1024 : *cap * 2;
    if (grown > max) grown = max;
    void *p = realloc(*items, (size_t)grown * size);
    if (p == NULL) return NULL;
    *items = p;
    *cap = grown;
  }
  return (unsigned char *)*items + (size_t)(*count)++ * size;
}

static int gpu_scene_clip(GpuScene *s, double x0, double y0, double x1, double y1) {
  if (x1 < x0) { double t = x0; x0 = x1; x1 = t; }
  if (y1 < y0) { double t = y0; y0 = y1; y1 = t; }
  for (int i = 0; i < s->clip_count; i++) {
    const GpuClip *c = &s->clips[i];
    if (c->rect[0] == x0 && c->rect[1] == y0 && c->rect[2] == x1 && c->rect[3] == y1) return i;
  }
  GpuClip *c = (GpuClip *)gpu_scene_next((void **)&s->clips, &s->clip_count, &s->clip_cap,
                                         GPU_SCENE_MAX_CLIPS, sizeof(GpuClip));
  if (c == NULL) return -1;
  memset(c, 0, sizeof(*c));
  c->rect[0] = (float)x0;
  c->rect[1] = (float)y0;
  c->rect[2] = (float)x1;
  c->rect[3] = (float)y1;
  return s->clip_count - 1;
}

static void gpu_scene_quad(GpuScene *s, double devX, double devY, double devW, double devH,
                           int clipId, uint32_t color, double alpha) {
  if (devW <= 0 || devH <= 0 || alpha <= 0) return;
  GpuQuad *q = (GpuQuad *)gpu_scene_next((void **)&s->quads, &s->quad_count, &s->quad_cap,
                                         GPU_SCENE_MAX_QUADS, sizeof(GpuQuad));
  GpuDraw *d = (GpuDraw *)gpu_scene_next((void **)&s->draws, &s->draw_count, &s->draw_cap,
                                         GPU_SCENE_MAX_DRAWS, sizeof(GpuDraw));
  if (q == NULL || d == NULL) return;
  memset(q, 0, sizeof(*q));
  // Slot 0 is the uniform device scale, so a device-space box is stored in that slot's local
  // units and the vertex shader's scale maps it back to exactly these device pixels.
  q->box[0] = (float)(devX / s->scale);
  q->box[1] = (float)(devY / s->scale);
  q->box[2] = (float)(devW / s->scale);
  q->box[3] = (float)(devH / s->scale);
  double a = (double)(color & 255u) / 255.0 * alpha;
  q->fill_color[0] = (float)((double)((color >> 24) & 255u) / 255.0 * a);
  q->fill_color[1] = (float)((double)((color >> 16) & 255u) / 255.0 * a);
  q->fill_color[2] = (float)((double)((color >> 8) & 255u) / 255.0 * a);
  q->fill_color[3] = (float)a;
  q->xform_id = 0;
  q->clip_id = (gpu_u32)(clipId < 0 ? 0 : clipId);
  q->flags = GPU_QUAD_AXIS_FAST;
  d->kind = GPU_BATCH_QUAD;
  d->index = (uint32_t)(s->quad_count - 1);
}

static void gpu_scene_image(GpuScene *s, double devX, double devY, double devW, double devH,
                            int tex, double alpha) {
  if (tex < 0 || devW <= 0 || devH <= 0) return;
  GpuImage *im = (GpuImage *)gpu_scene_next((void **)&s->images, &s->image_count, &s->image_cap,
                                            GPU_SCENE_MAX_IMAGES, sizeof(GpuImage));
  GpuDraw *d = (GpuDraw *)gpu_scene_next((void **)&s->draws, &s->draw_count, &s->draw_cap,
                                         GPU_SCENE_MAX_DRAWS, sizeof(GpuDraw));
  if (im == NULL || d == NULL) return;
  memset(im, 0, sizeof(*im));
  im->dst_box[0] = (float)(devX / s->scale);
  im->dst_box[1] = (float)(devY / s->scale);
  im->dst_box[2] = (float)(devW / s->scale);
  im->dst_box[3] = (float)(devH / s->scale);
  im->src_uv[0] = 0.0f; im->src_uv[1] = 0.0f; im->src_uv[2] = 1.0f; im->src_uv[3] = 1.0f;
  im->uv_clamp[0] = 0.0f; im->uv_clamp[1] = 0.0f; im->uv_clamp[2] = 1.0f; im->uv_clamp[3] = 1.0f;
  im->tint[0] = im->tint[1] = im->tint[2] = im->tint[3] = (float)alpha;
  im->texture_id = (gpu_u32)tex;
  im->xform_id = 0;
  im->clip_id = 0;
  im->flags = 0; // the fallback raster is premultiplied and has real alpha
  d->kind = GPU_BATCH_IMAGE;
  d->index = (uint32_t)(s->image_count - 1);
}

/** One chunk's state: the map from the chunk's coordinates to device pixels, and the rect clip
 *  it sits in (already device-space in c->clips). */
typedef struct {
  double a, b, c, d, tx, ty;
} SceneAffine;

static void scene_point(const SceneAffine *t, double x, double y, double *ox, double *oy) {
  *ox = t->a * x + t->c * y + t->tx;
  *oy = t->b * x + t->d * y + t->ty;
}

/** The rect the replay fills or clips: the same snapping snapped_for_ctm applies. */
static void scene_snap_rect(const SceneAffine *t, int transforms, double x, double y, double w,
                            double h, double *ox, double *oy, double *ow, double *oh) {
  if (transforms == 0) {
    double x0 = round(x), y0 = round(y), x1 = round(x + w), y1 = round(y + h);
    x = x0; y = y0; w = x1 - x0; h = y1 - y0;
    double ax[4] = {x, x + w, x + w, x};
    double ay[4] = {y, y, y + h, y + h};
    double minx = 0, miny = 0, maxx = 0, maxy = 0;
    for (int i = 0; i < 4; i++) {
      double px, py;
      scene_point(t, ax[i], ay[i], &px, &py);
      if (i == 0) { minx = maxx = px; miny = maxy = py; }
      else {
        if (px < minx) minx = px; if (px > maxx) maxx = px;
        if (py < miny) miny = py; if (py > maxy) maxy = py;
      }
    }
    *ox = minx; *oy = miny; *ow = maxx - minx; *oh = maxy - miny;
    return;
  }
  double ax[4] = {x, x + w, x + w, x};
  double ay[4] = {y, y, y + h, y + h};
  double minx = 0, miny = 0, maxx = 0, maxy = 0;
  for (int i = 0; i < 4; i++) {
    double px, py;
    scene_point(t, ax[i], ay[i], &px, &py);
    if (i == 0) { minx = maxx = px; miny = maxy = py; }
    else {
      if (px < minx) minx = px; if (px > maxx) maxx = px;
      if (py < miny) miny = py; if (py > maxy) maxy = py;
    }
  }
  double x0 = round(minx), y0 = round(miny), x1 = round(maxx), y1 = round(maxy);
  *ox = x0; *oy = y0; *ow = x1 - x0; *oh = y1 - y0;
}

/** Whether the chunk's map is the uniform device scale plus a translation: the Stage A subset.
 *  Rotated, scaled or skewed chunks take the fallback span. */
static int scene_uniform_scale(const SceneAffine *t, double scale) {
  return fabs(t->b) < 1e-9 && fabs(t->c) < 1e-9 && fabs(t->a - scale) < 1e-6 &&
         fabs(t->d - scale) < 1e-6;
}

/** CoreGraphics rasters the fallback bridge made, counted per frame for the stats line and the
 *  cache test. */
static unsigned long g_gpu_scene_rasters = 0;

/** Whether any recorded effect is a backdrop filter. A backdrop reads the page painted behind the
 *  box, which a chunk's own cached raster cannot hold, so the frame must take the replay until
 *  Stage F renders backdrops against the live scene. */
static int gpu_scene_has_backdrop(void) {
  for (int l = -1; l < g_layer_count; l++) {
    CmdList *list = l < 0 ? &g_root : &g_layers[l].list;
    for (size_t i = 0; i < list->count; i++) {
      const Cmd *cmd = &list->cmds[i];
      if (cmd->kind != CMD_EFFECT_PUSH || cmd->text == NULL) continue;
      EffectSpec spec;
      effect_spec_parse(&spec, cmd->text);
      if (spec.bcount != 0) return 1;
    }
  }
  return 0;
}

/** Builds the quads for a chunk whose commands are all solid axis fills or solid decoration
 *  lines. Answers 1 when every command was expressed (0 = the chunk must fall back). The batch is
 *  transactional: a chunk that turns out to hold an unsupported command rolls back what it added,
 *  so the fallback raster draws every command exactly once. */
static int scene_chunk_quads(GpuScene *s, const CompWalkChunk *c, int pw, int ph) {
  int quads_before = s->quad_count, draws_before = s->draw_count, clips_before = s->clip_count;
#define SCENE_QUADS_DECLINE() do { \
    s->quad_count = quads_before; s->draw_count = draws_before; s->clip_count = clips_before; \
    return 0; } while (0)
  CmdList *list = c->list_id < 0 ? &g_root
                                : (c->list_id < g_layer_count ? &g_layers[c->list_id].list : NULL);
  if (list == NULL || c->count <= 0) SCENE_QUADS_DECLINE();
  // An opacity group's alpha multiplies the whole group, not each draw; fading the individual
  // quads would darken wherever they overlap. Stage A sends such a chunk through the one CG span.
  if (c->alpha < 1.0f) SCENE_QUADS_DECLINE();
  size_t first = (size_t)c->first, end = first + (size_t)c->count;
  if (end > list->count) SCENE_QUADS_DECLINE();
  SceneAffine t = {c->m.m[0], c->m.m[1], c->m.m[4], c->m.m[5], c->m.m[12], c->m.m[13]};
  if (!scene_uniform_scale(&t, s->scale)) SCENE_QUADS_DECLINE();
  double cx0 = 0, cy0 = 0, cx1 = pw, cy1 = ph;
  for (int k = 0; k < c->clip_count; k++) {
    const CompWalkClip *cl = &c->clips[k];
    if (cl->r > 0) SCENE_QUADS_DECLINE();
    double x0 = cl->x > cx0 ? cl->x : cx0;
    double y0 = cl->y > cy0 ? cl->y : cy0;
    double x1 = cl->x + cl->w < cx1 ? cl->x + cl->w : cx1;
    double y1 = cl->y + cl->h < cy1 ? cl->y + cl->h : cy1;
    cx0 = x0; cy0 = y0; cx1 = x1; cy1 = y1;
    if (cx1 <= cx0 || cy1 <= cy0) break;
  }
  if (cx1 <= cx0 || cy1 <= cy0) return 1; // nothing of the chunk is visible
  int clip = gpu_scene_clip(s, cx0, cy0, cx1, cy1);
  if (clip < 0) SCENE_QUADS_DECLINE();
  for (size_t i = first; i < end; i++) {
    const Cmd *cmd = &list->cmds[i];
    double x = 0, y = 0, w = 0, h = 0;
    if (cmd->kind == CMD_FILL && cmd->radius <= 0) {
      x = cmd->x; y = cmd->y; w = cmd->w; h = cmd->h;
    } else if (cmd->kind == CMD_LINE && (int)cmd->radius == 0 && cmd->line_width > 0) {
      x = cmd->x; y = cmd->y; w = cmd->w; h = cmd->line_width;
    } else {
      SCENE_QUADS_DECLINE();
    }
    double dx, dy, dw, dh;
    scene_snap_rect(&t, c->transforms, x, y, w, h, &dx, &dy, &dw, &dh);
    gpu_scene_quad(s, dx, dy, dw, dh, clip, cmd->color, c->alpha);
  }
#undef SCENE_QUADS_DECLINE
  return 1;
}

/** Rasters a chunk with CoreGraphics and adds it as a cached image quad. Answers 1 when the span
 *  was added (or painted nothing), 0 when the frame must use the existing replay. */
static int scene_chunk_fallback(GpuScene *s, GpuMetal *gpu, const CompWalkChunk *c, int pw, int ph) {
  if (gpu == NULL) return 0;
  CompRect region = chunk_region(c, &c->m, pw, ph);
  if (region.w <= 0 || region.h <= 0) return 1;
  uint64_t key = chunk_key(c, 0, &c->m, pw, ph);
  // A chunk whose pixels its commands do not pin down (a canvas, a video) must not be cached;
  // Stage A leaves those frames to the existing replay.
  if (key == 0) return 0;
  int x = 0, y = 0, w = 0, h = 0;
  int tex = gpu_metal_fallback_lookup(gpu, key, &x, &y, &w, &h);
  if (tex < 0) {
    // Only a cache miss pays the CoreGraphics raster; unchanged content draws its kept texture.
    unsigned char *rgba = NULL;
    g_gpu_scene_rasters++;
    if (!raster_chunk_rgba(c, &c->m, 1, region, &rgba, &x, &y, &w, &h)) return 1;
    tex = gpu_metal_fallback_texture(gpu, key, rgba, w, h, x, y);
    free(rgba);
    if (tex < 0) return 0;
  }
  gpu_scene_image(s, x, y, w, h, tex, c->alpha);
  if (s->fallback_count < GPU_SCENE_MAX_FALLBACKS) {
    GpuFallbackSpan *span = &s->fallbacks[s->fallback_count++];
    span->list_id = c->list_id;
    span->first = c->first;
    span->count = c->count;
    span->m = c->m;
    span->clip_count = c->clip_count;
    memcpy(span->clips, c->clips, sizeof(CompWalkClip) * (size_t)c->clip_count);
    span->alpha = c->alpha;
    span->region = (CompRect){x, y, w, h};
    span->key = key;
  }
  return 1;
}

int gpu_scene_build(GpuScene *s, GpuMetal *gpu, double scale, int pw, int ph, uint32_t background) {
  gpu_scene_reset(s);
  // A backdrop filter needs the scene behind it; until Stage F, the whole frame replays.
  if (gpu_scene_has_backdrop()) return 0;
  if (s->fallbacks == NULL) {
    s->fallbacks = (GpuFallbackSpan *)calloc(GPU_SCENE_MAX_FALLBACKS, sizeof(GpuFallbackSpan));
    if (s->fallbacks == NULL) return 0;
  }
  s->scale = scale;
  s->pw = pw;
  s->ph = ph;
  s->background = background;

  // Slot 0: the uniform device scale. Device-space boxes are stored as device / scale.
  GpuTransform *x = (GpuTransform *)gpu_scene_next((void **)&s->transforms, &s->transform_count,
                                                   &s->transform_cap, GPU_SCENE_MAX_TRANSFORMS,
                                                   sizeof(GpuTransform));
  if (x == NULL) return 0;
  memset(x, 0, sizeof(*x));
  x->m[0] = (float)scale;
  x->m[3] = (float)scale;
  x->inv[0] = (float)(1.0 / scale);
  x->inv[3] = (float)(1.0 / scale);
  x->scale = (float)scale;
  x->flags = GPU_XFORM_AXIS_ALIGNED;
  // Clip 0 is always the whole target: a fallback span's pixels are already clipped, so its
  // image quad uses this entry.
  if (gpu_scene_clip(s, 0, 0, pw, ph) != 0) return 0;

  // One walk buffer for the process: a frame must not allocate it again.
  static CompWalk walk;
  comp_walk_set_mask_split(0);
  if (!comp_walk_nested(&METAL_CHUNK_SOURCE, NULL, scale, &walk)) return 0;
  for (int i = 0; i < walk.count; i++) {
    const CompWalkChunk *c = &walk.chunks[i];
    if (c->count <= 0) continue;
    if (scene_chunk_quads(s, c, pw, ph)) continue;
    if (!scene_chunk_fallback(s, gpu, c, pw, ph)) return 0;
  }
  return 1;
}

int gpu_raster_frame(int target, double scale, int pw, int ph) {
  if (!gpu_raster_on() || pw <= 0 || ph <= 0) return 0;
  CompBackend *b = window_backend();
  if (b == NULL) return 0;
  if (g_gpu_metal == NULL) {
    g_gpu_metal = gpu_metal_create(b, (__bridge void *)g_metal_layer);
    if (g_gpu_metal != NULL) atexit(gpu_raster_shutdown);
  }
  if (g_gpu_metal == NULL) return 0;
  g_gpu_scene_rasters = 0;
  // Begin the frame first: the scene build touches fallback textures, whose LRU stamps carry the
  // current frame number.
  if (!gpu_metal_begin_frame(g_gpu_metal)) return 0;
  gpu_metal_fallback_begin_frame(g_gpu_metal);
  if (!gpu_scene_build(&g_gpu_scene, g_gpu_metal, scale, pw, ph, g_background)) {
    gpu_metal_cancel_frame(g_gpu_metal);
    return 0;
  }
  if (!gpu_metal_draw_scene(g_gpu_metal, &g_gpu_scene, target, pw, ph)) {
    gpu_metal_cancel_frame(g_gpu_metal);
    return 0;
  }
  gpu_metal_end_frame(g_gpu_metal);
  gpu_metal_fallback_end_frame(g_gpu_metal);
  if (gpu_raster_stats()) {
    fprintf(stderr, "native: gpu_raster_scene: fallbacks=%d rasters=%lu\n",
            g_gpu_scene.fallback_count, g_gpu_scene_rasters);
  }
  return 1;
}

void gpu_raster_shutdown(void) {
  if (g_gpu_metal != NULL) {
    gpu_metal_destroy(g_gpu_metal);
    g_gpu_metal = NULL;
  }
  gpu_scene_destroy(&g_gpu_scene);
}

int gpu_raster_readback(int target, unsigned char *out, int stride) {
  if (g_gpu_metal == NULL) return 0;
  return gpu_metal_readback(g_gpu_metal, target, out, stride);
}
