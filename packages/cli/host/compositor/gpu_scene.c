// The GPU rasterizer's scene builder: the shared lowering from a display list to GPU primitives.
//
// This file is #included by each host after its command list, its chunk walk and its
// CoreGraphics/CoreText/Direct2D pieces are defined, and reads that list through the host's
// GpuCmdSource (compositor/gpu_device.h), so nothing here names a platform type: the backend's
// drawing, the fallback texture cache, the glyph atlas and the pieces only the host has (shaped
// text, canvases, videos, the CPU raster of a chunk the GPU can't lower) all arrive through the
// GpuRasterDevice and GpuHostHooks interfaces. Stage A: a chunk whose commands are all solid
// axis-aligned fills or solid decoration lines under a uniform scale/translation, and whose clips
// are rects, becomes GpuQuad instances; every other chunk is rastered by the host once per content
// key and drawn as a cached GpuImage at the same place in paint order.

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "gpu_media_flags.h"
#include "gpu_scene.h"
#include "gpu_shadow.h"

/** One packed stop list in the frame's stop buffer, deduplicated by its exact text. */
typedef struct {
  uint64_t hash;
  size_t len;
  char *text;
  gpu_u32 offset, count;
} SceneStopKey;

/** A source rectangle cut from a texture: normalized UVs and the half-texel clamp inside it. */
typedef struct {
  float uv[4];
  float clamp[4];
} SceneSlice;

static uint64_t g_scene_seq;

/** What the current build may ask of the host. Set by gpu_scene_build; a build is one frame on the
 *  thread that owns the display list, so the pointer is only read while it is set. */
static const GpuHostHooks *g_hooks;
/** The backend the current build draws through, or NULL for a build with no device. */
static GpuRasterDevice *g_device;

/** The frame sequence the build last used, for a host that keys its own per-frame rasters. */
uint64_t gpu_scene_seq(void) { return g_scene_seq; }

/** Why the last chunk the lowering declined did so, for the stats line under
 *  NATIVE_GPU_RASTER_STATS. */
static const char *g_scene_decline_reason;
static int g_scene_decline_kind;

static void scene_reset_tables(GpuScene *s);
static int scene_pack_stops(GpuScene *s, const char *text, gpu_u32 *offset, gpu_u32 *count);
static SceneSlice scene_slice(int tex_w, int tex_h, double sx, double sy, double sw, double sh);
int gpu_scene_chunk_media(GpuScene *s, const CompWalkChunk *c, int pw, int ph);

/** One list of the host's display list, as the replay reads it: the source it comes from and its
 *  id (-1 for the root). */
typedef struct {
  const GpuCmdSource *src;
  int id;
  size_t count;
} SceneList;

/** The list `id` as the current host exposes it. A list the host does not have answers count 0. */
static SceneList scene_list(int id) {
  SceneList l;
  l.src = g_hooks != NULL && g_hooks->chunk_source != NULL ? g_hooks->chunk_source(g_hooks->ctx)
                                                           : NULL;
  l.id = id;
  l.count = l.src != NULL ? l.src->cmd_count(l.src->ctx, id) : 0;
  return l;
}

/** The command at `index` of `list`, as the host's own command struct. */
static const Cmd *scene_cmd(const SceneList *list, size_t index) {
  if (list->src == NULL) return NULL;
  return (const Cmd *)list->src->cmd_at(list->src->ctx, list->id, index);
}

// The Stage B lowering (rounded rects, borders, rings, line spans, convex polygons).
#include "gpu_shapes.c"

int gpu_raster_on(void) {
  static int on = -1;
  if (on < 0) {
    // On by default on macOS: the GPU rasterizer draws the primitives it lowers exactly as the
    // CoreGraphics raster does, and anything it cannot lower keeps the replay, so the CPU path is
    // the fallback rather than the default. NATIVE_GPU_RASTER=0 asks for the CPU raster alone.
    const char *env = getenv("NATIVE_GPU_RASTER");
    on = env == NULL || strcmp(env, "0") != 0;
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
#define GPU_SCENE_MAX_POLYS 16384
#define GPU_SCENE_MAX_SHADOWS 65536
#define GPU_SCENE_MAX_IMAGES 8192
#define GPU_SCENE_MAX_MASKS 64
#define GPU_SCENE_MAX_GRADIENTS 8192
#define GPU_SCENE_MAX_STOPS 262144
#define GPU_SCENE_MAX_STOP_KEYS 8192
#define GPU_SCENE_MAX_TRANSFORMS 256
#define GPU_SCENE_MAX_CLIPS 512
#define GPU_SCENE_MAX_DRAWS 65536
#define GPU_SCENE_MAX_FALLBACKS 4096
#define GPU_SCENE_MAX_GLYPHS 131072

/** The glyph atlas outlives a frame; the host holds the face table it rasterizes through. */
static GpuAtlas g_gpu_atlas;
static int g_gpu_atlas_ready = 0;
static int g_gpu_text_on = 0;
static uint64_t g_gpu_atlas_seq = 0;

void gpu_scene_init(GpuScene *s) { memset(s, 0, sizeof(*s)); }

void gpu_scene_reset(GpuScene *s) {
  s->quad_count = 0;
  s->poly_count = 0;
  s->shadow_count = 0;
  s->glyph_count = 0;
  s->image_count = 0;
  s->gradient_count = 0;
  s->stop_count = 0;
  s->transform_count = 0;
  s->clip_count = 0;
  s->draw_count = 0;
  s->fallback_count = 0;
  s->mask_count = 0;
  s->effect_count = 0;
  s->sub_count = 0;
  s->off_x = s->off_y = 0;
  s->passthrough_count = 0;
  s->backdrop_count = 0;
  s->backdrop_active = 0;
  scene_reset_tables(s);
}

static void scene_reset_tables(GpuScene *s) {
  SceneStopKey *keys = (SceneStopKey *)s->stop_keys;
  for (int i = 0; i < s->stop_key_count; i++) free(keys[i].text);
  s->stop_key_count = 0;
}

void gpu_scene_destroy(GpuScene *s) {
  free(s->quads);
  free(s->polys);
  free(s->masks);
  free(s->effects);
  free(s->backdrops);
  free(s->shadows);
  free(s->images);
  free(s->gradients);
  free(s->stops);
  {
    SceneStopKey *keys = (SceneStopKey *)s->stop_keys;
    for (int i = 0; i < s->stop_key_count; i++) free(keys[i].text);
    free(keys);
  }
  free(s->glyphs);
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

/** Appends one primitive and the draw that names it together. A draw never exists without the
 *  slot it indexes: when either array is full, both counts stay as they were and the caller must
 *  fall back (the chunk to its CoreGraphics raster, the frame to the replay). Answers 0 then. */
static int gpu_scene_pair(GpuScene *s, void **items, int *count, int *cap, int max, size_t size,
                          void **slot, GpuDraw **draw) {
  if (*count >= max || s->draw_count >= GPU_SCENE_MAX_DRAWS) return 0;
  void *item = gpu_scene_next(items, count, cap, max, size);
  if (item == NULL) return 0;
  GpuDraw *d = (GpuDraw *)gpu_scene_next((void **)&s->draws, &s->draw_count, &s->draw_cap,
                                         GPU_SCENE_MAX_DRAWS, sizeof(GpuDraw));
  if (d == NULL) {
    // The slot is not referenced by any draw, so leaving it out keeps the arrays consistent.
    (*count)--;
    return 0;
  }
  *slot = item;
  *draw = d;
  return 1;
}

/** A rounded clip the GPU evaluates per fragment: its device box and per-corner radii (device
 *  pixels, tl.x,tl.y,tr.x,tr.y,br.x,br.y,bl.x,bl.y). Up to two nested ones fit the clip table,
 *  innermost first; a third keeps the chunk on the replay. */
typedef struct {
  double x, y, w, h;
  float radii[8];
} SceneClipCurve;

typedef struct {
  int n;
  SceneClipCurve c[2];
} SceneClipCurves;

static int gpu_scene_clip(GpuScene *s, double x0, double y0, double x1, double y1);

static int gpu_scene_clip_curves(GpuScene *s, double x0, double y0, double x1, double y1,
                                 const SceneClipCurves *curves);

static int gpu_scene_clip_curves(GpuScene *s, double x0, double y0, double x1, double y1,
                                 const SceneClipCurves *curves) {
  // Disjoint nested clips intersect to an empty rect. Swapping its edges would turn it into a
  // visible box between the clips; a zero-area clip covers nothing, which is what empty means.
  if (x1 < x0 || y1 < y0) {
    x0 = y0 = 0.0;
    x1 = y1 = 0.0;
  }
  GpuClip tc;
  memset(&tc, 0, sizeof(tc));
  tc.rect[0] = (float)x0;
  tc.rect[1] = (float)y0;
  tc.rect[2] = (float)x1;
  tc.rect[3] = (float)y1;
  int n = curves != NULL ? curves->n : 0;
  if (n > 2) return -1;
  for (int i = 0; i < n; i++) {
    const SceneClipCurve *q = &curves->c[i];
    float *box = i == 0 ? tc.curve0_box : tc.curve1_box;
    float *r0 = i == 0 ? tc.curve0_r0 : tc.curve1_r0;
    float *r1 = i == 0 ? tc.curve0_r1 : tc.curve1_r1;
    box[0] = (float)q->x;
    box[1] = (float)q->y;
    box[2] = (float)q->w;
    box[3] = (float)q->h;
    r0[0] = q->radii[0]; r0[1] = q->radii[1]; r0[2] = q->radii[2]; r0[3] = q->radii[3];
    r1[0] = q->radii[4]; r1[1] = q->radii[5]; r1[2] = q->radii[6]; r1[3] = q->radii[7];
    if (i == 0) tc.curve0_mode = GPU_CLIP_CURVE_ROUNDED_RECT;
    else tc.curve1_mode = GPU_CLIP_CURVE_ROUNDED_RECT;
  }
  // Two clips can share a rect and differ in their corners, so the whole slot is compared.
  for (int i = 0; i < s->clip_count; i++) {
    if (memcmp(&s->clips[i], &tc, sizeof(tc)) == 0) return i;
  }
  GpuClip *c = (GpuClip *)gpu_scene_next((void **)&s->clips, &s->clip_count, &s->clip_cap,
                                         GPU_SCENE_MAX_CLIPS, sizeof(GpuClip));
  if (c == NULL) return -1;
  *c = tc;
  return s->clip_count - 1;
}

static int gpu_scene_clip(GpuScene *s, double x0, double y0, double x1, double y1) {
  return gpu_scene_clip_curves(s, x0, y0, x1, y1, NULL);
}

/** Appends one image quad (a decoded image or a cached fallback raster). Answers 0 when the
 *  scene is full, in which case nothing was added. */

static int gpu_scene_image(GpuScene *s, double devX, double devY, double devW, double devH,
                           int tex, double alpha) {
  if (tex < 0 || devW <= 0 || devH <= 0) return 1;
  GpuImage *im;
  GpuDraw *d;
  if (!gpu_scene_pair(s, (void **)&s->images, &s->image_count, &s->image_cap, GPU_SCENE_MAX_IMAGES,
                      sizeof(GpuImage), (void **)&im, &d)) return 0;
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
  return 1;
}

static int gpu_scene_grow_keys(GpuScene *s) {
  if (s->stop_key_count < s->stop_key_cap) return 1;
  int grown = s->stop_key_cap == 0 ? 16 : s->stop_key_cap * 2;
  if (grown > GPU_SCENE_MAX_STOP_KEYS) grown = GPU_SCENE_MAX_STOP_KEYS;
  if (s->stop_key_count >= grown) return 0;
  void *p = realloc(s->stop_keys, (size_t)grown * sizeof(SceneStopKey));
  if (p == NULL) return 0;
  s->stop_keys = p;
  s->stop_key_cap = grown;
  return 1;
}

static uint64_t scene_hash(const char *p, size_t n) {
  uint64_t h = 1469598103934665603ull;
  for (size_t i = 0; i < n; i++) { h ^= (unsigned char)p[i]; h *= 1099511628211ull; }
  return h;
}

/** Packs a gradient's stop list into the frame's stop array, reusing an identical earlier list.
 *  Answers 0 for a list shorter than two stops (today's path draws nothing). */
static int scene_pack_stops(GpuScene *s, const char *text, gpu_u32 *offset, gpu_u32 *count) {
  if (text == NULL) return 0;
  size_t len = strlen(text);
  uint64_t h = scene_hash(text, len);
  SceneStopKey *keys = (SceneStopKey *)s->stop_keys;
  for (int i = 0; i < s->stop_key_count; i++) {
    if (keys[i].hash == h && keys[i].len == len && memcmp(keys[i].text, text, len) == 0) {
      *offset = keys[i].offset;
      *count = keys[i].count;
      return 1;
    }
  }
  int start = s->stop_count;
  const char *p = text;
  int n = 0;
  while (*p && n < 4096) {
    char *end;
    unsigned long long c = strtoull(p, &end, 10);
    if (end == p) break;
    p = end;
    if (*p == ',') p++;
    double loc = strtod(p, &end);
    if (end == p) break;
    p = end;
    GpuGradientStop *st = (GpuGradientStop *)gpu_scene_next((void **)&s->stops, &s->stop_count,
                                                            &s->stop_cap, GPU_SCENE_MAX_STOPS,
                                                            sizeof(GpuGradientStop));
    if (st == NULL) return 0;
    memset(st, 0, sizeof(*st));
    st->color[0] = (float)(((c >> 24) & 255) / 255.0);
    st->color[1] = (float)(((c >> 16) & 255) / 255.0);
    st->color[2] = (float)(((c >> 8) & 255) / 255.0);
    st->color[3] = (float)((c & 255) / 255.0);
    st->pos = (float)loc;
    n++;
    if (*p == ';') p++;
    else break;
  }
  if (n < 2) {
    s->stop_count = start;
    return 0;
  }
  if (!gpu_scene_grow_keys(s)) { s->stop_count = start; return 0; }
  keys = (SceneStopKey *)s->stop_keys;
  SceneStopKey *k = &keys[s->stop_key_count++];
  k->hash = h;
  k->len = len;
  k->text = (char *)malloc(len + 1);
  if (k->text != NULL) { memcpy(k->text, text, len); k->text[len] = 0; }
  k->offset = (gpu_u32)start;
  k->count = (gpu_u32)n;
  *offset = (gpu_u32)start;
  *count = (gpu_u32)n;
  return 1;
}

/** A source rectangle in texture pixels, integralized outward as CGImageCreateWithImageInRect
 *  does, then normalized with a half-texel clamp inside the slice. */
static SceneSlice scene_slice(int tex_w, int tex_h, double sx, double sy, double sw, double sh) {
  SceneSlice r;
  memset(&r, 0, sizeof(r));
  if (tex_w <= 0 || tex_h <= 0) return r;
  double x0 = 0, y0 = 0, x1 = tex_w, y1 = tex_h;
  if (sw > 0 && sh > 0) {
    x0 = floor(sx); y0 = floor(sy);
    x1 = ceil(sx + sw); y1 = ceil(sy + sh);
  }
  if (x0 < 0) x0 = 0;
  if (y0 < 0) y0 = 0;
  if (x1 > tex_w) x1 = tex_w;
  if (y1 > tex_h) y1 = tex_h;
  if (!(x1 > x0) || !(y1 > y0)) {
    // An empty cut paints nothing; a zero-area UV rect makes the shader sample the corner,
    // which the caller skips instead (see scene_media_image).
    memset(&r, 0, sizeof(r));
    return r;
  }
  r.uv[0] = (float)(x0 / tex_w);
  r.uv[1] = (float)(y0 / tex_h);
  r.uv[2] = (float)(x1 / tex_w);
  r.uv[3] = (float)(y1 / tex_h);
  float hx = 0.5f / (float)tex_w, hy = 0.5f / (float)tex_h;
  r.clamp[0] = r.uv[0] + hx;
  r.clamp[1] = r.uv[1] + hy;
  r.clamp[2] = r.uv[2] - hx;
  r.clamp[3] = r.uv[3] - hy;
  if (r.clamp[2] < r.clamp[0]) r.clamp[2] = r.clamp[0] = (r.uv[0] + r.uv[2]) * 0.5f;
  if (r.clamp[3] < r.clamp[1]) r.clamp[3] = r.clamp[1] = (r.uv[1] + r.uv[3]) * 0.5f;
  return r;
}

static int scene_media_image(GpuScene *s, int tex, double devX, double devY, double devW,
                             double devH, const SceneSlice *slice, gpu_u32 flags, double alpha,
                             int clipId) {
  if (tex < 0 || devW <= 0 || devH <= 0 || slice->uv[2] <= slice->uv[0] ||
      slice->uv[3] <= slice->uv[1]) {
    return 1;
  }
  GpuImage *im;
  GpuDraw *d;
  if (!gpu_scene_pair(s, (void **)&s->images, &s->image_count, &s->image_cap, GPU_SCENE_MAX_IMAGES,
                      sizeof(GpuImage), (void **)&im, &d)) return 0;
  memset(im, 0, sizeof(*im));
  im->dst_box[0] = (float)(devX / s->scale);
  im->dst_box[1] = (float)(devY / s->scale);
  im->dst_box[2] = (float)(devW / s->scale);
  im->dst_box[3] = (float)(devH / s->scale);
  memcpy(im->src_uv, slice->uv, sizeof(im->src_uv));
  memcpy(im->uv_clamp, slice->clamp, sizeof(im->uv_clamp));
  im->tint[0] = im->tint[1] = im->tint[2] = im->tint[3] = (float)alpha;
  im->texture_id = (gpu_u32)tex;
  im->xform_id = 0;
  im->clip_id = (gpu_u32)(clipId < 0 ? 0 : clipId);
  im->flags = flags;
  d->kind = GPU_BATCH_IMAGE;
  d->index = (gpu_u32)(s->image_count - 1);
  return 1;
}

/** Adds a fallback image at this point in paint order. Its texture and box are filled when the
 *  frame's raster batch lands, so the chunk's CoreGraphics work runs beside the other chunks'
 *  instead of one after another on the main thread. Answers the image's index, or -1. */
int gpu_scene_defer_image(GpuScene *s, double alpha) {
  int images = s->image_count, draws = s->draw_count;
  GpuImage *im = (GpuImage *)gpu_scene_next((void **)&s->images, &s->image_count, &s->image_cap,
                                            GPU_SCENE_MAX_IMAGES, sizeof(GpuImage));
  GpuDraw *d = (GpuDraw *)gpu_scene_next((void **)&s->draws, &s->draw_count, &s->draw_cap,
                                         GPU_SCENE_MAX_DRAWS, sizeof(GpuDraw));
  if (im == NULL || d == NULL) {
    s->image_count = images;
    s->draw_count = draws;
    return -1;
  }
  memset(im, 0, sizeof(*im));
  im->src_uv[2] = 1.0f;
  im->src_uv[3] = 1.0f;
  im->uv_clamp[2] = 1.0f;
  im->uv_clamp[3] = 1.0f;
  im->tint[0] = im->tint[1] = im->tint[2] = im->tint[3] = (float)alpha;
  d->kind = GPU_BATCH_IMAGE;
  d->index = (gpu_u32)(s->image_count - 1);
  return (int)d->index;
}

/** One chunk's state: the map from the chunk's coordinates to device pixels, and the rect clip
 *  it sits in (already device-space in c->clips). */
typedef struct {
  double a, b, c, d, tx, ty;
} SceneAffine;

/** The scene's glyph array, grown to hold `want` more. Answers the first new slot. */
static GpuGlyph *scene_glyph_block(GpuScene *s, int want) {
  if (want <= 0 || s->glyph_count + want > GPU_SCENE_MAX_GLYPHS) return NULL;
  if (s->glyph_count + want > s->glyph_cap) {
    int cap = s->glyph_cap == 0 ? 4096 : s->glyph_cap;
    while (cap < s->glyph_count + want) cap *= 2;
    if (cap > GPU_SCENE_MAX_GLYPHS) cap = GPU_SCENE_MAX_GLYPHS;
    GpuGlyph *grown = (GpuGlyph *)realloc(s->glyphs, (size_t)cap * sizeof(GpuGlyph));
    if (grown == NULL) return NULL;
    s->glyphs = grown;
    s->glyph_cap = cap;
  }
  return &s->glyphs[s->glyph_count];
}

/** Adds one shaped line's glyphs to the scene. The chunk's map is a uniform scale plus a
 *  translation, so the device pen is scale * x_local + tx and the device baseline is the replay's
 *  device_round of the local baseline plus ty. Answers 0 when the line must stay on the fallback. */
static int scene_text_pass(GpuScene *s, const Cmd *cmd, const SceneAffine *t, int clip,
                           double x_local, double y_local, uint32_t color, int xf, int local_units) {
  if (g_hooks == NULL || g_hooks->text_emit_line == NULL) return 0;
  // The run is rastered at the scale the chunk lays its glyphs out at: the chunk's own uniform
  // scale, or the display scale for a non-uniform axis-aligned chunk, whose layout the delta map
  // then stretches by each axis (see scene_chunk_gpu).
  double scale = local_units ? s->scale : t->a;
  if (!(scale > 0.0)) return 0;
  GpuTextLine line;
  memset(&line, 0, sizeof(line));
  line.scale = scale;
  line.tx = t->tx;
  line.ty = t->ty;
  line.x_local = x_local;
  line.y_local = y_local;
  line.color = color;
  line.atlas = &g_gpu_atlas;
  // The block must cover every glyph the line can add, not just the first: the run writes up to
  // its capacity into it, and the array only grows to what was asked for. The host measures the
  // line first; -1 means it must stay on the host's own raster.
  int want = g_hooks->text_emit_line(g_hooks->ctx, &line, cmd);
  if (want < 0) return 0;
  if (want == 0) return 1;
  GpuGlyph *room = scene_glyph_block(s, want);
  if (room == NULL) return 0;
  line.glyphs = room;
  line.cap = want;
  int added = g_hooks->text_emit_line(g_hooks->ctx, &line, cmd);
  if (added < 0 || added > want) return 0;
  for (int i = 0; i < added; i++) {
    GpuGlyph *g = &room[i];
    g->xform_id = local_units ? (gpu_u32)xf : 0u; // the delta map, for a non-uniform chunk
    g->clip_id = (gpu_u32)clip;
    GpuDraw *d = (GpuDraw *)gpu_scene_next((void **)&s->draws, &s->draw_count, &s->draw_cap,
                                           GPU_SCENE_MAX_DRAWS, sizeof(GpuDraw));
    if (d == NULL) return 0;
    d->kind = (g->flags & GPU_GLYPH_IS_COLOR) ? GPU_BATCH_GLYPH_COLOR : GPU_BATCH_GLYPH_MONO;
    d->index = (uint32_t)(s->glyph_count + i);
  }
  s->glyph_count += added;
  return 1;
}

/** A CMD_TEXT or a hard CMD_TEXT_SHADOW. Emphasis marks, a blurred shadow and (through the
 *  chunk's clip test) a curved clip keep the chunk on the host's raster. */
static int scene_text_cmd(GpuScene *s, const Cmd *cmd, const SceneAffine *t, int clip, int xf,
                          int local_units) {
  if (!g_gpu_text_on || cmd->emphasis != 0) return 0;
  int shadow = cmd->kind == CMD_TEXT_SHADOW;
  if (shadow && cmd->blur > 0) return 0;
  if (shadow) {
    if (!scene_text_pass(s, cmd, t, clip, cmd->x + cmd->dx, cmd->y + cmd->dy, cmd->shadow_color,
                         xf, local_units)) {
      return 0;
    }
  }
  return scene_text_pass(s, cmd, t, clip, cmd->x, cmd->y, cmd->color, xf, local_units);
}

static void scene_point(const SceneAffine *t, double x, double y, double *ox, double *oy) {
  *ox = t->a * x + t->c * y + t->tx;
  *oy = t->b * x + t->d * y + t->ty;
}

/** The rect the replay fills or clips: the same snapping snapped_for_ctm applies. In device
 *  space CoreGraphics rounds in its flipped (y-up) space, where a half-pixel tie goes to the
 *  other side than in the y-down space this build works in, so the y rounding is reflected about
 *  the target's height. */
static void scene_snap_rect(const SceneAffine *t, int transforms, double ph, double x, double y,
                            double w, double h, double *ox, double *oy, double *ow, double *oh) {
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
    // The replay's CTM is the page map flipped about the target height; rounding happens there.
    px = round(px);
    py = ph - round(ph - py);
    if (i == 0) { minx = maxx = px; miny = maxy = py; }
    else {
      if (px < minx) minx = px; if (px > maxx) maxx = px;
      if (py < miny) miny = py; if (py > maxy) maxy = py;
    }
  }
  *ox = minx; *oy = miny; *ow = maxx - minx; *oh = maxy - miny;
}

/** Encodes a gradient over the chunk's transform: the tile box uses the host's snapping and
 *  the geometry is mapped into the uniform-scale slot's local units. Answers 1 when the command
 *  was expressed (or painted nothing), 0 when the scene is full. */
static int scene_chunk_gradient(GpuScene *s, const CompWalkChunk *c, const SceneAffine *t,
                                const Cmd *cmd, int clip, double ph) {
  gpu_u32 off = 0, count = 0;
  if (!scene_pack_stops(s, cmd->text, &off, &count)) return 1;
  // The stops this draw names must be in the table the frame uploads: a cached offset left
  // behind by a rolled-back range would otherwise read past the packed stops.
  if (gpu_raster_stats() && (size_t)off + (size_t)count > (size_t)s->stop_count) {
    fprintf(stderr, "native: gpu_stops_out_of_bounds: off=%u count=%u stop_count=%d\n",
            off, count, s->stop_count);
  }
  double bx, by, bw, bh;
  // The conic path clips to a plain snapped rect in user space even inside a transform.
  scene_snap_rect(t, cmd->kind == CMD_GRADIENT_CONIC ? 0 :
                      c->transforms - c->scroll_transforms, ph,
                  cmd->x, cmd->y, cmd->w, cmd->h, &bx, &by, &bw, &bh);
  GpuGradient *g;
  GpuDraw *d;
  if (!gpu_scene_pair(s, (void **)&s->gradients, &s->gradient_count, &s->gradient_cap,
                      GPU_SCENE_MAX_GRADIENTS, sizeof(GpuGradient), (void **)&g, &d)) return 0;
  memset(g, 0, sizeof(*g));
  g->box[0] = (float)(bx / s->scale);
  g->box[1] = (float)(by / s->scale);
  g->box[2] = (float)(bw / s->scale);
  g->box[3] = (float)(bh / s->scale);
  double x0, y0, x1, y1;
  if (cmd->kind == CMD_GRADIENT_LINEAR) {
    scene_point(t, cmd->p0, cmd->p1, &x0, &y0);
    scene_point(t, cmd->p2, cmd->p3, &x1, &y1);
    g->geom[0] = (float)(x0 / s->scale);
    g->geom[1] = (float)(y0 / s->scale);
    g->geom[2] = (float)(x1 / s->scale);
    g->geom[3] = (float)(y1 / s->scale);
    g->kind = GPU_GRADIENT_LINEAR;
  } else if (cmd->kind == CMD_GRADIENT_RADIAL) {
    scene_point(t, cmd->p0, cmd->p1, &x0, &y0);
    g->geom[0] = (float)(x0 / s->scale);
    g->geom[1] = (float)(y0 / s->scale);
    // A uniform scale leaves the ellipse's radii as they are in the slot's local units.
    g->geom[2] = (float)cmd->p2;
    g->geom[3] = (float)cmd->p3;
    g->kind = GPU_GRADIENT_RADIAL;
  } else {
    scene_point(t, cmd->p0, cmd->p1, &x0, &y0);
    g->geom[0] = (float)(x0 / s->scale);
    g->geom[1] = (float)(y0 / s->scale);
    g->geom[2] = (float)cmd->p2;
    g->geom[3] = 0.0f;
    g->kind = GPU_GRADIENT_CONIC;
  }
  g->stop_offset = off;
  g->stop_count = count;
  g->alpha = (float)cmd->size;
  g->xform_id = 0;
  g->clip_id = (gpu_u32)(clip < 0 ? 0 : clip);
  d->kind = GPU_BATCH_GRADIENT;
  d->index = (gpu_u32)(s->gradient_count - 1);
  return 1;
}

/** Whether the chunk's map is the uniform device scale plus a translation: the Stage A subset.
 *  Rotated, scaled or skewed chunks take the fallback span. */
/** Whether a chunk's commands are exact under any affine: a general matrix maps their boxes,
 *  points and local-space gradients, as opposed to shapes whose distance field needs a uniform
 *  scale. */
static int scene_chunk_affine_exact(SceneList list, size_t first, size_t count) {
  for (size_t i = first; i < first + count; i++) {
    const Cmd *cmd = scene_cmd(&list, i);
    switch (cmd->kind) {
      case CMD_FILL:
        if (cmd->radius > 0) return 0;
        break;
      // Media draws and gradients bake axis-aligned, frame-scale geometry in their lowering, so a
      // transformed one would be wrong: only box and point primitives are exact under any affine.
      case CMD_LINE:
      case CMD_POLY:
        break;
      default:
        return 0;
    }
  }
  return 1;
}

/** Whether the map is an axis-aligned, positive but non-uniform scale: the case a text run can
 *  take when its glyphs are laid out at the display scale and stretched through the chunk's
 *  transform (the layout's font-width emulation runs this way). */
static int scene_axis_nonuniform(const SceneAffine *t, double scale) {
  return fabs(t->b) < 1e-9 && fabs(t->c) < 1e-9 && t->a > 0.0 && t->d > 0.0 &&
         (fabs(t->a - scale) > 1e-6 || fabs(t->d - scale) > 1e-6);
}

/** Whether the chunk's commands are ones the text lowering can express under a non-uniform
 *  axis-aligned map: text runs (stretched through the chunk's delta transform), axis-aligned
 *  linear gradients and the clip state around them. Anything else keeps the uniform-scale
 *  requirement. */
static int scene_chunk_text_exact(SceneList list, size_t first, size_t count) {
  for (size_t i = first; i < first + count; i++) {
    const Cmd *cmd = scene_cmd(&list, i);
    switch (cmd->kind) {
      case CMD_TEXT:
        break;
      case CMD_TEXT_SHADOW:
        if (cmd->blur > 0) return 0;
        break;
      // A linear gradient whose direction is along an axis maps through an axis-aligned scale
      // exactly: the lyric highlight under a stretched run is this shape. A diagonal one does
      // not — the replay paints the chunk's own raster, whose ramp runs at the untransformed
      // rate and is then squeezed, which no pair of endpoints can express — and radial and conic
      // gradients evaluate a shape the scale varies too, so those keep the replay.
      case CMD_GRADIENT_LINEAR:
        if (fabs(cmd->p2 - cmd->p0) > 1e-9 && fabs(cmd->p3 - cmd->p1) > 1e-9) return 0;
        break;
      case CMD_CLIP:
      case CMD_CLIP_ROUND:
      case CMD_UNCLIP:
        break;
      default:
        return 0;
    }
  }
  return 1;
}

static int scene_uniform_scale(const SceneAffine *t, double scale) {
  return fabs(t->b) < 1e-9 && fabs(t->c) < 1e-9 && fabs(t->a - scale) < 1e-6 &&
         fabs(t->d - scale) < 1e-6;
}

/** The GpuTransform entry for a chunk's map, deduplicated against the ones already in the scene. */
static int gpu_scene_transform(GpuScene *s, const SceneAffine *t, int transformed, int skip_zero) {
  // Transform 0 is the display scale, and the glyph shader reads a glyph's id 0 as "no delta":
  // a delta that happens to equal the display transform (a 2x display with a 2x scale) must get
  // an entry of its own rather than alias the slot the shader treats as absent.
  for (int i = skip_zero ? 1 : 0; i < s->transform_count; i++) {
    const GpuTransform *x = &s->transforms[i];
    if (x->m[0] == (float)t->a && x->m[1] == (float)t->b && x->m[2] == (float)t->c &&
        x->m[3] == (float)t->d && x->t[0] == (float)t->tx && x->t[1] == (float)t->ty) {
      return i;
    }
  }
  GpuTransform *x = (GpuTransform *)gpu_scene_next((void **)&s->transforms, &s->transform_count,
                                                   &s->transform_cap, GPU_SCENE_MAX_TRANSFORMS,
                                                   sizeof(GpuTransform));
  if (x == NULL) return -1;
  memset(x, 0, sizeof(*x));
  double det = t->a * t->d - t->b * t->c;
  if (fabs(det) < 1e-12) return -1;
  x->m[0] = (float)t->a; x->m[1] = (float)t->b; x->m[2] = (float)t->c; x->m[3] = (float)t->d;
  x->t[0] = (float)t->tx; x->t[1] = (float)t->ty;
  x->inv[0] = (float)(t->d / det); x->inv[1] = (float)(-t->b / det);
  x->inv[2] = (float)(-t->c / det); x->inv[3] = (float)(t->a / det);
  x->inv_t[0] = (float)-(x->inv[0] * t->tx + x->inv[2] * t->ty);
  x->inv_t[1] = (float)-(x->inv[1] * t->tx + x->inv[3] * t->ty);
  x->scale = (float)sqrt(fabs(det));
  x->flags = fabs(t->b) < 1e-9 && fabs(t->c) < 1e-9 ? GPU_XFORM_AXIS_ALIGNED : 0u;
  if (transformed) x->flags |= GPU_XFORM_HAS_NON_SCROLL_TRANSFORM;
  return s->transform_count - 1;
}

static int gpu_scene_add_quad(GpuScene *s, const GpuQuad *q) {
  GpuQuad *dst = (GpuQuad *)gpu_scene_next((void **)&s->quads, &s->quad_count, &s->quad_cap,
                                           GPU_SCENE_MAX_QUADS, sizeof(GpuQuad));
  GpuDraw *d = (GpuDraw *)gpu_scene_next((void **)&s->draws, &s->draw_count, &s->draw_cap,
                                         GPU_SCENE_MAX_DRAWS, sizeof(GpuDraw));
  if (dst == NULL || d == NULL) return 0;
  *dst = *q;
  d->kind = GPU_BATCH_QUAD;
  d->index = (uint32_t)(s->quad_count - 1);
  return 1;
}

static int gpu_scene_add_poly(GpuScene *s, const GpuPoly *p) {
  GpuPoly *dst = (GpuPoly *)gpu_scene_next((void **)&s->polys, &s->poly_count, &s->poly_cap,
                                           GPU_SCENE_MAX_POLYS, sizeof(GpuPoly));
  GpuDraw *d = (GpuDraw *)gpu_scene_next((void **)&s->draws, &s->draw_count, &s->draw_cap,
                                         GPU_SCENE_MAX_DRAWS, sizeof(GpuDraw));
  if (dst == NULL || d == NULL) return 0;
  *dst = *p;
  d->kind = GPU_BATCH_POLY;
  d->index = (uint32_t)(s->poly_count - 1);
  return 1;
}

static int gpu_scene_shadow(GpuScene *s, const Cmd *cmd, const SceneAffine *t, int transformed,
                            int clipId, uint32_t xformId, double ph) {
  // The shadow is allocated first: a draw never exists without the shadow it indexes. A full
  // shadow table makes the whole chunk fall back; it must not publish a draw with no shadow.
  GpuShadow *sh = (GpuShadow *)gpu_scene_next((void **)&s->shadows, &s->shadow_count,
                                              &s->shadow_cap, GPU_SCENE_MAX_SHADOWS,
                                              sizeof(GpuShadow));
  if (sh == NULL) return 0;
  GpuDraw *d = (GpuDraw *)gpu_scene_next((void **)&s->draws, &s->draw_count, &s->draw_cap,
                                         GPU_SCENE_MAX_DRAWS, sizeof(GpuDraw));
  if (d == NULL) {
    s->shadow_count--; // the shadow is not referenced by any draw
    return 0;
  }
  double m[4] = {t->a, t->b, t->c, t->d};
  double tt[2] = {t->tx, t->ty};
  gpu_shadow_encode(sh, cmd->kind == CMD_SHADOW_INSET, cmd->x, cmd->y, cmd->w, cmd->h, cmd->r,
                    cmd->dx, cmd->dy, cmd->blur, cmd->line_width, cmd->color, m, tt, transformed,
                    ph, xformId, (uint32_t)(clipId < 0 ? 0 : clipId));
  d->kind = GPU_BATCH_SHADOW;
  d->index = (uint32_t)(s->shadow_count - 1);
  return 1;
}

/** Scratch for one command's lowering: a decoration line may expand to hundreds of spans. */
#define GPU_SHAPE_QUAD_SCRATCH 512
#define GPU_SHAPE_POLY_SCRATCH 16

/** Lowers a chunk's commands to Stage B primitives. Answers 1 when every command was expressed
 *  (0 = the chunk must fall back to CoreGraphics). */
static int scene_chunk_gpu(GpuScene *s, const CompWalkChunk *c, int pw, int ph);

/** The next mask sub-scene of this frame, reused from the last frame when it fits. */
static GpuScene *scene_sub_scene(GpuScene *s) {
  if (s->sub_count < s->sub_alloc) {
    GpuScene *sub = s->subs[s->sub_count];
    if (sub == NULL) return NULL;
    gpu_scene_reset(sub);
    s->sub_count++;
    return sub;
  }
  return NULL;
}

/** Readies a sub-scene to render a group into a texture of w by h device pixels whose top-left is
 *  the group's box corner: its root transform is the device scale and its clip the whole texture. */
static int scene_sub_init(GpuScene *sub, double scale, int w, int h) {
  if (sub == NULL) return 0;
  sub->scale = scale;
  sub->pw = w;
  sub->ph = h;
  sub->background = 0;
  GpuTransform *x = (GpuTransform *)gpu_scene_next((void **)&sub->transforms,
                                                   &sub->transform_count, &sub->transform_cap,
                                                   GPU_SCENE_MAX_TRANSFORMS, sizeof(GpuTransform));
  if (x == NULL) return 0;
  memset(x, 0, sizeof(*x));
  x->m[0] = (float)scale;
  x->m[3] = (float)scale;
  x->inv[0] = (float)(1.0 / scale);
  x->inv[3] = (float)(1.0 / scale);
  x->scale = (float)scale;
  x->flags = GPU_XFORM_AXIS_ALIGNED;
  if (gpu_scene_clip(sub, 0, 0, w, h) != 0) return 0;
  return 1;
}

/** Grows the scene's sub-scene slots to `want`, keeping the ones already handed out. */
static int scene_subs_reserve(GpuScene *s, int want) {
  if (want <= s->sub_alloc) return 1;
  int cap = s->sub_alloc == 0 ? 4 : s->sub_alloc;
  while (cap < want) cap *= 2;
  GpuScene **p = (GpuScene **)realloc(s->subs, (size_t)cap * sizeof(GpuScene *));
  if (p == NULL) return 0;
  memset(p + s->sub_alloc, 0, (size_t)(cap - s->sub_alloc) * sizeof(GpuScene *));
  s->subs = p;
  for (int i = s->sub_alloc; i < cap; i++) {
    p[i] = (GpuScene *)calloc(1, sizeof(GpuScene));
    if (p[i] == NULL) {
      s->sub_alloc = i;
      return 0;
    }
    gpu_scene_init(p[i]);
  }
  s->sub_alloc = cap;
  return 1;
}

/** One sub-range's state while the mask replay walks it: the map to device pixels and the clip
 *  stack's current entry, exactly as the display list built them. */
typedef struct {
  SceneAffine t;
  int clip_count;
  int transforms;
  CompWalkClip clips[COMP_WALK_CLIPS];
} MaskState;


/** Lowers the primitives in [first, last) under `st` by handing them to the flat chunk lowering as
 *  one synthetic chunk. */
static int scene_mask_flush(GpuScene *s, SceneList list, int list_id, size_t first,
                            size_t last, const MaskState *st, int pw, int ph) {
  if (last <= first) return 1;
  CompWalkChunk sub;
  memset(&sub, 0, sizeof(sub));
  sub.list_id = list_id;
  sub.first = (int)first;
  sub.count = (int)(last - first);
  sub.alpha = 1.0f;
  sub.clip_count = st->clip_count;
  memcpy(sub.clips, st->clips, sizeof(CompWalkClip) * (size_t)st->clip_count);
  sub.m.m[0] = st->t.a;
  sub.m.m[1] = st->t.b;
  sub.m.m[4] = st->t.c;
  sub.m.m[5] = st->t.d;
  sub.m.m[12] = st->t.tx;
  sub.m.m[13] = st->t.ty;
  if (!scene_chunk_gpu(s, &sub, pw, ph)) return 0;
  return 1;
}

static int scene_mask_range(GpuScene *s, SceneList list, int list_id, size_t first,
                            size_t last, MaskState st, int pw, int ph, int depth);
static int scene_effect_group(GpuScene *s, SceneList list, int list_id, size_t at,
                              size_t end, int transforms, const MaskState *st, size_t *after);
static int scene_mask_group(GpuScene *s, SceneList list, size_t at, size_t end,
                            const CompWalkChunk *c, size_t *after);

/** The ink of a command range in device pixels: every box through `t`, padded for shadows,
 *  outlines and emphasis, with layer references followed into their own lists. Answers 0 when the
 *  range cannot be bounded exactly (a nested transform, a cycle, an unknown layer). */
static int scene_ink_range(SceneList list, size_t first, size_t last, const SceneAffine *t,
                           double *minx, double *miny, double *maxx, double *maxy, int depth,
                           double extra) {
  if (depth > 6) return 0;
  // A descendant filter reaches past the box it filters: a blurred child inside an opacity group
  // paints its blur tail outside its own border box, so the group's layer must hold it. The stack
  // tracks the reaches of the effect groups open at each point, in the commands' page units (the
  // padding below is applied before `t`).
  double stack[32];
  int opens = 0;
  double reach = extra;
  for (size_t q = first; q < last; q++) {
    const Cmd *cmd = scene_cmd(&list, q);
    if (cmd->kind == CMD_TRANSFORM) return 0;
    if (cmd->kind == CMD_LAYER_REF) {
      int layer = cmd->layer;
      SceneList inner = scene_list(layer);
      if (layer < 0 || inner.src == NULL) return 0;
      if (!scene_ink_range(inner, 0, inner.count, t, minx, miny, maxx, maxy, depth + 1, reach)) {
        return 0;
      }
      continue;
    }
    if (cmd->kind == CMD_CLIP || cmd->kind == CMD_UNCLIP || cmd->kind == CMD_CLIP_ROUND) continue;
    if (cmd->kind == CMD_MASK_PUSH || cmd->kind == CMD_MASK_POP) continue;
    if (cmd->kind == CMD_EFFECT_PUSH) {
      double grow = 0.0;
      if (cmd->text != NULL) {
        EffectSpec spec;
        effect_spec_parse(&spec, cmd->text);
        double sigma = 0.0;
        for (int k = 0; k < spec.count; k++) {
          if (spec.ops[k].kind != FK_BLUR) continue;
          double b = spec.ops[k].a > 0.0 ? spec.ops[k].a : 0.0;
          sigma = sqrt(sigma * sigma + b * b);
        }
        grow = ceil(3.0 * sigma);
      }
      if (opens < 32) stack[opens++] = reach;
      reach += grow;
      continue;
    }
    if (cmd->kind == CMD_EFFECT_POP) {
      if (opens > 0) reach = stack[--opens];
      continue;
    }
    // A text run's width is known only after shaping, and the command carries no box for it: the
    // range cannot be bounded from the commands alone.
    if ((cmd->kind == CMD_TEXT || cmd->kind == CMD_TEXT_SHADOW) && (cmd->w <= 0.0 || cmd->h <= 0.0)) {
      return 0;
    }
    double pad = 0.0;
    if (cmd->kind == CMD_LINE) pad += cmd->line_width * 0.5;
    if (cmd->kind == CMD_SHADOW || cmd->kind == CMD_SHADOW_INSET || cmd->kind == CMD_TEXT_SHADOW) {
      pad += fabs(cmd->dx) + fabs(cmd->dy) + 2 * fabs(cmd->blur) + fabs(cmd->line_width);
    }
    if (cmd->emphasis != 0) pad += 12;
    pad += reach;
    double x0 = cmd->x - pad, y0 = cmd->y - pad;
    double x1 = cmd->x + cmd->w + pad, y1 = cmd->y + cmd->h + pad;
    double xs[4] = {x0, x1, x1, x0}, ys[4] = {y0, y0, y1, y1};
    for (int k = 0; k < 4; k++) {
      double px, py;
      scene_point(t, xs[k], ys[k], &px, &py);
      if (px < *minx) *minx = px; if (px > *maxx) *maxx = px;
      if (py < *miny) *miny = py; if (py > *maxy) *maxy = py;
    }
  }
  return 1;
}

/** Replays a mask group's commands with the display list's clip/transform stack: every state push
 *  flushes the primitives before it, so each run is lowered under the state it was painted in. A
 *  rounded clip or a nested mask inside the range keeps the group on the replay rather than
 *  approximating it. */
static int scene_mask_range(GpuScene *s, SceneList list, int list_id, size_t first,
                            size_t last, MaskState st, int pw, int ph, int depth) {
  MaskState stack[32];
  int depth_used = 0;
  size_t run = first;
  for (size_t i = first; i < last; i++) {
    int kind = scene_cmd(&list, i)->kind;
    if (kind == CMD_CLIP || kind == CMD_TRANSFORM) {
      if (!scene_mask_flush(s, list, list_id, run, i, &st, pw, ph)) return 0;
      if (depth_used >= 32) return 0;
      stack[depth_used++] = st;
      if (kind == CMD_CLIP) {
        // A rectangular clip under a rotation is not a device rectangle; keep it on the replay.
        if (fabs(st.t.b) > 1e-9 || fabs(st.t.c) > 1e-9) return 0;
        const Cmd *cmd = scene_cmd(&list, i);
        double xs[2] = {cmd->x, cmd->x + cmd->w}, ys[2] = {cmd->y, cmd->y + cmd->h};
        double x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        for (int k = 0; k < 4; k++) {
          double px, py;
          scene_point(&st.t, xs[k & 1], ys[k >> 1], &px, &py);
          if (k == 0) { x0 = x1 = px; y0 = y1 = py; }
          else {
            if (px < x0) x0 = px; if (px > x1) x1 = px;
            if (py < y0) y0 = py; if (py > y1) y1 = py;
          }
        }
        if (st.clip_count >= COMP_WALK_CLIPS) return 0;
        CompWalkClip *cl = &st.clips[st.clip_count++];
        memset(cl, 0, sizeof(*cl));
        cl->x = x0; cl->y = y0; cl->w = x1 - x0; cl->h = y1 - y0;
      } else {
        // The transform command's matrix concatenates in front of the current one, as the replay
        // does with CGAffineTransformConcat(command, current).
        const Cmd *cmd = scene_cmd(&list, i);
        double a = cmd->p0, b = cmd->p1, c = cmd->p2, d = cmd->p3;
        double tx = cmd->r[0], ty = cmd->r[1];
        SceneAffine cur = st.t;
        // The display list's transform applies first, then the state around it: the new map is
        // the current one composed with the command's, not the other way round.
        st.t.a = cur.a * a + cur.c * b;
        st.t.b = cur.b * a + cur.d * b;
        st.t.c = cur.a * c + cur.c * d;
        st.t.d = cur.b * c + cur.d * d;
        st.t.tx = cur.a * tx + cur.c * ty + cur.tx;
        st.t.ty = cur.b * tx + cur.d * ty + cur.ty;
        // A mirror moves clip arcs and media to the other side; the mask group keeps the replay
        // rather than lowering a mirrored descendant.
        if (st.t.a < 0 || st.t.d < 0) return 0;
      }
      run = i + 1;
    } else if (kind == CMD_UNCLIP) {
      if (!scene_mask_flush(s, list, list_id, run, i, &st, pw, ph)) return 0;
      if (depth_used <= 0) return 0;
      st = stack[--depth_used];
      run = i + 1;
    } else if (kind == CMD_CLIP_ROUND) {
      if (!scene_mask_flush(s, list, list_id, run, i, &st, pw, ph)) return 0;
      if (depth_used >= 32 || st.clip_count >= COMP_WALK_CLIPS) return 0;
      const Cmd *cmd = scene_cmd(&list, i);
      // The shader cuts rounded clips in device space; a rotated map would need the corner arcs
      // rotated with it, so that case keeps the group on the replay rather than approximating.
      if (fabs(st.t.b) > 1e-9 || fabs(st.t.c) > 1e-9) return 0;
      stack[depth_used++] = st;
      double dx0, dy0, dx1, dy1;
      scene_point(&st.t, cmd->x, cmd->y, &dx0, &dy0);
      scene_point(&st.t, cmd->x + cmd->w, cmd->y + cmd->h, &dx1, &dy1);
      double x0 = dx0 < dx1 ? dx0 : dx1, y0 = dy0 < dy1 ? dy0 : dy1;
      double x1 = dx0 < dx1 ? dx1 : dx0, y1 = dy0 < dy1 ? dy1 : dy0;
      CompWalkClip *cl = &st.clips[st.clip_count++];
      memset(cl, 0, sizeof(*cl));
      cl->x = x0; cl->y = y0; cl->w = x1 - x0; cl->h = y1 - y0;
      cl->r = 1.0; // rounded: the flush's clip lowering reads the per-corner radii
      double sx = fabs(st.t.a), sy = fabs(st.t.d);
      for (int k = 0; k < 8; k++) cl->radii[k] = cmd->r[k] > 0 ? (float)(cmd->r[k] * (k & 1 ? sy : sx)) : 0.0f;
      // A mirrored map would move the corner arcs to the other side; that needs the mirrored
      // radii proven per corner, so it keeps the group on the replay rather than guessing.
      if (st.t.a < 0 || st.t.d < 0) return 0;
      run = i + 1;
    } else if (kind == CMD_LAYER_REF) {
      if (!scene_mask_flush(s, list, list_id, run, i, &st, pw, ph)) return 0;
      int layer = scene_cmd(&list, i)->layer;
      SceneList inner = scene_list(layer);
      if (layer < 0 || inner.src == NULL || depth >= 6) return 0;
      if (!scene_mask_range(s, inner, layer, 0, inner.count, st, pw, ph, depth + 1)) return 0;
      run = i + 1;
    } else if (kind == CMD_EFFECT_PUSH) {
      if (!scene_mask_flush(s, list, list_id, run, i, &st, pw, ph)) return 0;
      size_t after = i;
      if (!scene_effect_group(s, list, list_id, i, last, st.transforms, &st, &after)) return 0;
      i = after;
      run = i + 1;
    } else if (kind == CMD_MASK_PUSH) {
      // A mask inside a group's content is a group of its own: its mask image and content render
      // offscreen under the state this range is in, exactly as one outside the group does.
      if (!scene_mask_flush(s, list, list_id, run, i, &st, pw, ph)) return 0;
      if (depth >= 6) return 0;
      CompWalkChunk chunk;
      memset(&chunk, 0, sizeof(chunk));
      chunk.list_id = list_id;
      chunk.first = (int)i;
      chunk.count = 1;
      chunk.alpha = 1.0f;
      chunk.transforms = st.transforms;
      chunk.scroll_transforms = st.transforms;
      chunk.clip_count = st.clip_count;
      memcpy(chunk.clips, st.clips, sizeof(CompWalkClip) * (size_t)st.clip_count);
      chunk.m.m[0] = st.t.a; chunk.m.m[1] = st.t.b;
      chunk.m.m[4] = st.t.c; chunk.m.m[5] = st.t.d;
      chunk.m.m[12] = st.t.tx; chunk.m.m[13] = st.t.ty;
      size_t after = i;
      if (!scene_mask_group(s, list, i, last, &chunk, &after)) return 0;
      i = after;
      run = i + 1;
    } else if (kind == CMD_CLIP_POLY || kind == CMD_CLIP_ELLIPSE ||
               kind == CMD_CLIP_SHAPE || kind == CMD_MASK_SPLIT ||
               kind == CMD_MASK_POP || kind == CMD_EFFECT_POP) {
      // Never approximate: a rounded clip or a nested group inside the range keeps it on the CG
      // replay until that state is lowered too.
      return 0;
    }
  }
  return scene_mask_flush(s, list, list_id, run, last, &st, pw, ph);
}

/** The bytes of offscreen group textures one frame may hold. A page of many overlapping blur or
 *  mask groups would otherwise pin a texture per group, which untrusted styled markup can grow
 *  without bound; a group that does not fit keeps the replay, which paints the same picture
 *  through the CoreGraphics raster.
 *
 *  Groups at one nesting depth share one scratch texture: the encoder renders a group, composites
 *  it at once, and the next group at that depth reuses the same texture. So a frame's live group
 *  memory is the largest group at each depth, not the sum of every group, and that is what the
 *  budget charges. */
#define GPU_GROUP_BUDGET_BYTES (64u * 1024u * 1024u)
/** The budget a frame uses: GPU_GROUP_BUDGET_BYTES, or NATIVE_GPU_GROUP_BUDGET_KB when a test
 *  asks for a smaller one. */
static size_t g_group_budget_bytes = GPU_GROUP_BUDGET_BYTES;
/** How many nesting depths a frame's groups may occupy (the encoder's scratch array is this
 *  size; deeper nesting keeps the replay). */
#define GPU_GROUP_MAX_DEPTH 24
static size_t g_group_depth_bytes[GPU_GROUP_MAX_DEPTH];
static size_t g_group_bytes;
/** Set when a frame holds a backdrop filter the pass cannot lower: the frame keeps the replay. */
static int g_backdrop_declined;

/** Charges a group's textures to the frame's budget at its nesting depth: what the depth already
 *  holds is paid for, so siblings reuse their layer instead of adding a texture. Answers 0 when
 *  the frame cannot hold it. */
static int scene_group_charge(int depth, size_t bytes) {
  if (bytes > g_group_budget_bytes || depth < 0 || depth >= GPU_GROUP_MAX_DEPTH) return 0;
  size_t held = g_group_depth_bytes[depth];
  size_t grow = bytes > held ? bytes - held : 0;
  if (g_group_bytes > g_group_budget_bytes - grow) return 0;
  if (grow > 0) g_group_depth_bytes[depth] = bytes;
  g_group_bytes += grow;
  return 1;
}

/** Charges a group texture that is not pooled: a mask group makes its own pair every frame, so
 *  every allocation counts against the budget rather than sharing its depth's charge. Answers 0
 *  when the frame cannot hold it. */
static int scene_group_charge_alloc(size_t bytes) {
  if (bytes > g_group_budget_bytes) return 0;
  if (g_group_bytes > g_group_budget_bytes - bytes) return 0;
  g_group_bytes += bytes;
  return 1;
}

/** The bytes the last build charged to the frame's group budget, for the stats line. */
size_t gpu_scene_group_bytes(void) { return g_group_bytes; }

/** The opacity groups the last build lowered in place, for the stats line. */
int gpu_scene_passthrough_count(const GpuScene *scene) { return scene->passthrough_count; }

/** Whether a device box's edges are finite and fit an int. A page can place a box far outside
 *  any display (or at a non-finite coordinate); casting such an edge is undefined, so a group
 *  whose box is not measurable keeps the replay. */
static int scene_box_measurable(double minx, double miny, double maxx, double maxy) {
  const double lim = 16777216.0;
  return isfinite(minx) && isfinite(miny) && isfinite(maxx) && isfinite(maxy) &&
         minx > -lim && miny > -lim && maxx < lim && maxy < lim;
}

/** The most draws one in-place opacity group may hold. A group is a handful of elements in
 *  practice; a longer range keeps the offscreen layer rather than paying a quadratic overlap
 *  test. */
#define GPU_PASSTHROUGH_MAX 64

/** The device-space ink box of one command, as the group's alpha pass-through needs it: the
 *  command's own box through `t`, padded for the paint it spreads around it (a shadow's offset
 *  and blur, a line's half width). Answers 0 for anything the pass-through cannot express (state
 *  commands, canvases and videos whose texture is not known here, emphasis marks, blurred text
 *  shadows) or a text run whose shaped box is unknown. */
static int scene_cmd_device_box(const Cmd *cmd, const SceneAffine *t, double *ox0, double *oy0,
                                double *ox1, double *oy1) {
  switch (cmd->kind) {
    case CMD_FILL:
    case CMD_FILL_ROUND:
    case CMD_RING:
    case CMD_RING_ROUND:
    case CMD_LINE:
    // CMD_POLY carries its points in `text`, not a rectangle: its command box is empty, so the
    // overlap test cannot see it. A group holding one keeps its layer.
    case CMD_IMAGE:
    case CMD_SHADOW:
    case CMD_SHADOW_INSET:
    case CMD_TEXT:
    case CMD_TEXT_SHADOW:
    case CMD_GRADIENT_LINEAR:
    case CMD_GRADIENT_RADIAL:
    case CMD_GRADIENT_CONIC:
      break;
    default:
      return 0; // a state push, a mask, a layer ref, a canvas or a video: keep the layer
  }
  if ((cmd->kind == CMD_TEXT || cmd->kind == CMD_TEXT_SHADOW) && (cmd->w <= 0.0 || cmd->h <= 0.0)) {
    return 0;
  }
  if (cmd->kind == CMD_TEXT && cmd->emphasis != 0) return 0;
  if (cmd->kind == CMD_TEXT_SHADOW && cmd->blur > 0) return 0;
  double pad = 0.0;
  if (cmd->kind == CMD_LINE) pad += fabs(cmd->line_width) * 0.5;
  if (cmd->kind == CMD_SHADOW || cmd->kind == CMD_SHADOW_INSET || cmd->kind == CMD_TEXT_SHADOW) {
    pad += fabs(cmd->dx) + fabs(cmd->dy) + 2 * fabs(cmd->blur) + fabs(cmd->line_width);
  }
  double x0 = cmd->x - pad, y0 = cmd->y - pad;
  double x1 = cmd->x + cmd->w + pad, y1 = cmd->y + cmd->h + pad;
  double xs[4] = {x0, x1, x1, x0}, ys[4] = {y0, y0, y1, y1};
  double minx = 0, miny = 0, maxx = 0, maxy = 0;
  for (int k = 0; k < 4; k++) {
    double px, py;
    scene_point(t, xs[k], ys[k], &px, &py);
    if (k == 0) { minx = maxx = px; miny = maxy = py; }
    else {
      if (px < minx) minx = px; if (px > maxx) maxx = px;
      if (py < miny) miny = py; if (py > maxy) maxy = py;
    }
  }
  *ox0 = minx; *oy0 = miny; *ox1 = maxx; *oy1 = maxy;
  return 1;
}

/** Whether an opacity group's range is a set of draws the pass-through reproduces exactly: every
 *  command paints on its own (no state of its own, no nested group) and no two commands' device
 *  boxes intersect. Folding the group's alpha into each premultiplied colour is then the same
 *  arithmetic as compositing the group's layer at that alpha. Answers 0 otherwise, which keeps
 *  the offscreen layer. */
static int scene_range_passthrough(SceneList list, size_t first, size_t last,
                                   const SceneAffine *t) {
  double box[GPU_PASSTHROUGH_MAX][4];
  int n = 0;
  for (size_t i = first; i < last; i++) {
    double x0, y0, x1, y1;
    if (!scene_cmd_device_box(scene_cmd(&list, i), t, &x0, &y0, &x1, &y1)) return 0;
    if (!(x1 > x0 && y1 > y0)) continue; // paints nothing
    if (n >= GPU_PASSTHROUGH_MAX) return 0;
    box[n][0] = x0; box[n][1] = y0; box[n][2] = x1; box[n][3] = y1;
    n++;
  }
  for (int i = 0; i < n; i++) {
    for (int j = i + 1; j < n; j++) {
      if (box[i][0] < box[j][2] && box[j][0] < box[i][2] &&
          box[i][1] < box[j][3] && box[j][1] < box[i][3]) {
        return 0;
      }
    }
  }
  return 1;
}

/** Multiplies a draw's premultiplied colours by `a`, the in-place opacity pass-through. */
static void scene_scale_draw_alpha(GpuScene *s, const GpuDraw *d, float a) {
  switch (d->kind) {
    case GPU_BATCH_QUAD: {
      GpuQuad *q = &s->quads[d->index];
      for (int k = 0; k < 4; k++) {
        q->fill_color[k] *= a;
        q->border_color[k] *= a;
      }
      return;
    }
    case GPU_BATCH_SHADOW: {
      GpuShadow *sh = &s->shadows[d->index];
      for (int k = 0; k < 4; k++) sh->color[k] *= a;
      return;
    }
    case GPU_BATCH_GRADIENT: {
      s->gradients[d->index].alpha *= a;
      return;
    }
    case GPU_BATCH_GLYPH_MONO:
    case GPU_BATCH_GLYPH_COLOR: {
      GpuGlyph *g = &s->glyphs[d->index];
      gpu_u32 c = g->color_rgba8;
      gpu_u32 ch[4] = {(c >> 24) & 255u, (c >> 16) & 255u, (c >> 8) & 255u, c & 255u};
      for (int k = 0; k < 4; k++) {
        ch[k] = (gpu_u32)((double)ch[k] * a + 0.5);
        if (ch[k] > 255u) ch[k] = 255u;
      }
      g->color_rgba8 = (ch[0] << 24) | (ch[1] << 16) | (ch[2] << 8) | ch[3];
      return;
    }
    case GPU_BATCH_IMAGE: {
      GpuImage *im = &s->images[d->index];
      for (int k = 0; k < 4; k++) im->tint[k] *= a;
      return;
    }
    case GPU_BATCH_POLY: {
      GpuPoly *p = &s->polys[d->index];
      for (int k = 0; k < 4; k++) p->color[k] *= a;
      return;
    }
    default:
      return;
  }
}

static int scene_alpha_passthrough(GpuScene *s, SceneList list, int list_id, size_t first,
                                   size_t last, MaskState st, double alpha, int pw, int ph,
                                   int depth);

/** Lowers a group whose push carries a backdrop filter: the scene behind the element's box is
 *  copied into a pooled scratch texture, blurred there, and composited back where the element
 *  starts, so the element's own content (lowered by the caller right after this) paints over the
 *  filtered backdrop. Answers 1 when the backdrop draw was added, 0 when the chain or the state
 *  cannot be drawn exactly, which keeps the frame's replay. */
/** The element's own rounded shape inside its effect: the rounded fill, ring or clip whose box is
 *  the element's. The replay reads the same command to cut a filtered backdrop to the border
 *  shape. Answers NULL when the element paints no rounded shape of its own. */
static const Cmd *scene_own_round(const SceneList *list, size_t first, size_t last,
                                  const Cmd *eff, int layers) {
  if (layers > 6) return NULL;
  int depth = 0;
  for (size_t k = first; k < last && k < list->count; k++) {
    const Cmd *q = scene_cmd(list, k);
    if (q == NULL) continue;
    if (q->kind == CMD_EFFECT_PUSH || q->kind == CMD_MASK_PUSH) { depth++; continue; }
    if (q->kind == CMD_EFFECT_POP || q->kind == CMD_MASK_POP) { if (depth > 0) depth--; continue; }
    if (q->kind == CMD_LAYER_REF) {
      if (depth != 0 || q->layer < 0) continue;
      SceneList inner = scene_list(q->layer);
      const Cmd *hit = scene_own_round(&inner, 0, inner.count, eff, layers + 1);
      if (hit != NULL) return hit;
      continue;
    }
    if (depth != 0) continue;
    if (q->kind != CMD_CLIP_ROUND && q->kind != CMD_FILL_ROUND && q->kind != CMD_RING_ROUND) continue;
    if (q->x < eff->x - 8 || q->y < eff->y - 8) continue;
    if (q->x + q->w > eff->x + eff->w + 8 || q->y + q->h > eff->y + eff->h + 8) continue;
    if (q->x > eff->x + 0.01 || q->y > eff->y + 0.01) continue;
    if (q->x + q->w < eff->x + eff->w - 0.01 || q->y + q->h < eff->y + eff->h - 0.01) continue;
    for (int i = 0; i < 8; i++) if (q->r[i] > 0) return q;
  }
  return NULL;
}

static int scene_backdrop_group_inner(GpuScene *s, SceneList list, size_t at, size_t last,
                                      const MaskState *st, double alpha) {
  if (g_hooks == NULL || g_hooks->backdrop_spec == NULL) return 0;
  // The pass reads the scene behind the element from the pass's own target. Only the root scene's
  // target is that scene: inside an effect, mask or opacity group the target is the group's layer,
  // whose CSS backdrop (what is painted behind the group) the pass cannot see, and a backdrop
  // inside another backdrop's content would read the ancestor's filtered result. Those groups
  // keep the replay.
  if (s->depth != 0 || s->backdrop_active > 0) {
    if (gpu_raster_stats()) {
      fprintf(stderr, "native: gpu_backdrop: replay depth=%d active=%d\n", s->depth,
              s->backdrop_active);
    }
    return 0;
  }
  const Cmd *push = scene_cmd(&list, at);
  // The pass filters a rectangle and cuts its shape with the rounded clips, so a rotated or
  // skewed element (whose shape is a parallelogram) keeps the replay. A 180-degree turn maps the
  // box onto itself and is exact.
  if (fabs(st->t.b) > 1e-9 || fabs(st->t.c) > 1e-9) return 0;
  GpuBackdropSpec bs;
  memset(&bs, 0, sizeof(bs));
  if (!g_hooks->backdrop_spec(g_hooks->ctx, push, &bs)) return 0;
  // The chain's sigma is in the element's CSS units; the transform's uniform scale takes it to
  // device pixels, as a filter group's blur does.
  double mscale = sqrt(fabs(st->t.a * st->t.d));
  if (!(mscale > 0.0)) mscale = 1.0;
  double sigma = bs.sigma * mscale;
  if (!isfinite(sigma) || sigma < 0.0) return 0;
  // The element's box in device pixels.
  double minx = 1e18, miny = 1e18, maxx = -1e18, maxy = -1e18;
  double xs[2] = {push->x, push->x + push->w}, ys[2] = {push->y, push->y + push->h};
  for (int k = 0; k < 4; k++) {
    double px, py;
    scene_point(&st->t, xs[k & 1], ys[k >> 1], &px, &py);
    if (px < minx) minx = px; if (px > maxx) maxx = px;
    if (py < miny) miny = py; if (py > maxy) maxy = py;
  }
  if (!scene_box_measurable(minx, miny, maxx, maxy)) return 0;
  int bx = (int)floor(minx), by = (int)floor(miny);
  int bw = (int)ceil(maxx) - bx, bh = (int)ceil(maxy) - by;
  if (bw <= 0 || bh <= 0) return 1; // paints nothing
  if (bw > 8192 || bh > 8192) return 0;
  // The pass reads the element's box alone, clipped to the frame, exactly as the replay's
  // backdrop pass does: CSS clips the backdrop image at the border box and the blur's edge pixels
  // extend from there, so sampling past the box would pull in what the element does not cover.
  int rx = bx < 0 ? 0 : bx, ry = by < 0 ? 0 : by;
  int rw = (bx + bw > s->pw ? s->pw : bx + bw) - rx;
  int rh = (by + bh > s->ph ? s->ph : by + bh) - ry;
  if (rw <= 0 || rh <= 0) return 1;
  // The pass's copy and blur textures are made for this backdrop alone (they share the depth's
  // third scratch slot only while one composite runs), so the pair is charged whole.
  if (!scene_group_charge_alloc((size_t)4u * (size_t)rw * (size_t)rh * 2u)) return 0;
  // The clip the box paints under: the surrounding clips, rounded corners included, as a blurred
  // group's composite takes them.
  double cx0 = 0.0, cy0 = 0.0, cx1 = (double)s->pw, cy1 = (double)s->ph;
  for (int k = 0; k < st->clip_count; k++) {
    const CompWalkClip *cl = &st->clips[k];
    if (cl->x > cx0) cx0 = cl->x;
    if (cl->y > cy0) cy0 = cl->y;
    if (cl->x + cl->w < cx1) cx1 = cl->x + cl->w;
    if (cl->y + cl->h < cy1) cy1 = cl->y + cl->h;
  }
  SceneClipCurves rounds;
  memset(&rounds, 0, sizeof(rounds));
  for (int k = st->clip_count - 1; k >= 0; k--) {
    const CompWalkClip *cl = &st->clips[k];
    if (cl->r <= 0) continue;
    if (rounds.n >= 2) return 0;
    SceneClipCurve *q = &rounds.c[rounds.n++];
    memset(q, 0, sizeof(*q));
    q->x = cl->x; q->y = cl->y; q->w = cl->w; q->h = cl->h;
    for (int i = 0; i < 8; i++) q->radii[i] = cl->radii[i];
  }
  // The element's own border shape cuts the filtered backdrop too: the replay takes the radius
  // from the box's own rounded command and cuts the result with it, so a rounded panel does not
  // show a square patch of blurred page in its corners.
  const Cmd *own = scene_own_round(&list, at + 1, last, push, 0);
  if (own != NULL) {
    // The shader carries two rounded curves beside the clip rect; an element whose shape would
    // need a third keeps the frame's replay rather than painting square corners.
    if (rounds.n >= 2) return 0;
    double ox0 = 0, oy0 = 0, ox1 = 0, oy1 = 0;
    scene_point(&st->t, own->x, own->y, &ox0, &oy0);
    scene_point(&st->t, own->x + own->w, own->y + own->h, &ox1, &oy1);
    double sx = fabs(st->t.a), sy = fabs(st->t.d);
    SceneClipCurve *q = &rounds.c[rounds.n++];
    memset(q, 0, sizeof(*q));
    q->x = ox0; q->y = oy0; q->w = ox1 - ox0; q->h = oy1 - oy0;
    for (int i = 0; i < 8; i++) {
      q->radii[i] = own->r[i] > 0 ? (float)(own->r[i] * (i & 1 ? sy : sx)) : 0.0f;
    }
  }
  int clip = gpu_scene_clip_curves(s, cx0, cy0, cx1, cy1, &rounds);
  if (clip < 0) return 0;
  GpuBackdrop *bd;
  GpuDraw *d;
  if (!gpu_scene_pair(s, (void **)&s->backdrops, &s->backdrop_count, &s->backdrop_cap, 256,
                      sizeof(GpuBackdrop), (void **)&bd, &d)) return 0;
  memset(bd, 0, sizeof(*bd));
  bd->region[0] = (float)rx; bd->region[1] = (float)ry;
  bd->region[2] = (float)rw; bd->region[3] = (float)rh;
  bd->box[0] = (float)bx; bd->box[1] = (float)by;
  bd->box[2] = (float)bw; bd->box[3] = (float)bh;
  bd->sigma = (float)sigma;
  bd->alpha = (float)alpha;
  if (bs.has_color) {
    bd->flags |= GPU_BACKDROP_COLOR;
    for (int i = 0; i < 20; i++) bd->color[i] = (float)bs.color[i];
  }
  bd->clip_id = (gpu_u32)clip;
  d->kind = GPU_BATCH_BACKDROP_BLUR;
  d->index = (gpu_u32)(s->backdrop_count - 1);
  return 1;
}

/** Lowers a backdrop group, or marks the frame: a backdrop the pass cannot draw has no per-chunk
 *  replacement, because a chunk's own raster cannot see the scene behind it. Such a frame keeps
 *  the whole replay, as it did before the pass lowered backdrops. */
static int scene_backdrop_group(GpuScene *s, SceneList list, size_t at, size_t last,
                                const MaskState *st, double alpha) {
  if (scene_backdrop_group_inner(s, list, at, last, st, alpha)) return 1;
  g_backdrop_declined = 1;
  return 0;
}

/** Lowers an opacity or blur-filter group pushed at `at` into an offscreen layer: the content's
 *  commands render into a texture of the group's box, the way the CG path composites the group's
 *  bitmap, a blur filter runs over that texture as a separable Gaussian, and the result
 *  composites back at the group's alpha. Answers 1 and sets `after` to the pop, or 0 to keep it
 *  on the replay. */
static int scene_effect_group(GpuScene *s, SceneList list, int list_id, size_t at,
                              size_t end, int transforms, const MaskState *st, size_t *after) {
  const Cmd *push = scene_cmd(&list, at);
  if (push->text == NULL) return 0;
  EffectSpec spec;
  effect_spec_parse(&spec, push->text);
  double alpha = spec.alpha;
  if (push->alpha_override) alpha = push->alpha;
  if (spec.blend != 0) return 0;
  // A filter chain lowers when it is blur and opacity steps; any other filter (colour, drop
  // shadow, backdrop) keeps the group on the replay until it has its own lowering.
  int opacity_only = spec.count == 0;
  double sigma_css = 0.0;
  int saw_blur = 0;
  for (int i = 0; i < spec.count; i++) {
    const FilterOp *op = &spec.ops[i];
    if (op->kind == FK_BLUR) {
      double b = op->a > 0.0 ? op->a : 0.0;
      // Two blurs in one chain are one Gaussian of their variances.
      sigma_css = sqrt(sigma_css * sigma_css + b * b);
      saw_blur = 1;
    } else if (op->kind == FK_OPACITY) {
      alpha *= op->a;
    } else {
      return 0;
    }
  }
  if (!saw_blur && !opacity_only) return 0;
  // An opaque group with no filter isolates nothing source-over does not: the caller's replay
  // draws it in place, and a group that cannot paint is skipped. A backdrop filter is not such a
  // group: even with no own filters its push carries work to do.
  if (opacity_only && spec.bcount == 0 && (!(alpha >= 0.0) || alpha >= 1.0)) return 0;
  size_t pop = 0;
  int inner = 0;
  for (size_t j = at + 1; j < end; j++) {
    int kind = scene_cmd(&list, j)->kind;
    if (kind == CMD_EFFECT_PUSH) inner++;
    else if (kind == CMD_EFFECT_POP) {
      if (inner == 0) { pop = j; break; }
      inner--;
    }
  }
  if (pop == 0) return 0;
  if (!(alpha > 0.0)) { *after = pop; return 1; } // fully transparent: nothing to paint
  // A backdrop filter draws the filtered scene behind the element first; the element's own
  // content then lowers in place, over it (the CG path's order). Only a plain, fully opaque
  // element takes this: an own filter chain or an opacity needs a group of its own, which the
  // replay draws with the backdrop filtered the same way.
  if (spec.bcount != 0) {
    if (spec.count != 0 || alpha != 1.0) {
      g_backdrop_declined = 1;
      if (gpu_raster_stats()) {
        fprintf(stderr, "native: gpu_backdrop: replay depth=%d filters=%d alpha=%.3f\n", s->depth,
                spec.count, alpha);
      }
      return 0;
    }
    if (!scene_backdrop_group(s, list, at, pop, st, alpha)) return 0;
    s->backdrop_active++;
    int ok = scene_mask_range(s, list, list_id, at + 1, pop, *st, s->pw, s->ph, 0);
    s->backdrop_active--;
    if (!ok) return 0;
    *after = pop;
    return 1;
  }
  // An opacity group whose draws do not overlap needs no layer at all: folding its alpha into
  // each primitive paints the same pixels, and no group texture is made.
  if (!saw_blur && scene_alpha_passthrough(s, list, list_id, at + 1, pop, *st, alpha, s->pw,
                                           s->ph, 0)) {
    *after = pop;
    return 1;
  }
  // The filter's sigma is in the element's CSS units; a CSS scale on the group changes the device
  // scale the blur runs at, so use the transform's uniform scale, not the display's. A 90-degree
  // rotation has a == 0 and a 180-degree one a negative a, so take the linear part's magnitude
  // (a non-uniform scale uses its geometric mean).
  double sigma = 0.0;
  int reach = 0;
  if (saw_blur) {
    double mscale = sqrt(fabs(st->t.a * st->t.d - st->t.b * st->t.c));
    if (!(mscale > 0.0)) mscale = 1.0;
    sigma = sigma_css * mscale;
    if (!isfinite(sigma) || sigma < 0.0) return 0;
    reach = (int)ceil(3.0 * sigma);
    // A wide Gaussian renders at a smaller scale (the encoder halves it until its taps fit), so
    // only a padding too large to hold at all sends the group back to the replay.
    if (reach > 8192) return 0;
  }
  // The layer is clipped to the surrounding state's clip: where the clip cuts, the box stops, so
  // the texture is no larger than what can paint.
  double cx0 = 0.0, cy0 = 0.0, cx1 = (double)s->pw, cy1 = (double)s->ph;
  for (int k = 0; k < st->clip_count; k++) {
    const CompWalkClip *cl = &st->clips[k];
    if (cl->x > cx0) cx0 = cl->x;
    if (cl->y > cy0) cy0 = cl->y;
    if (cl->x + cl->w < cx1) cx1 = cl->x + cl->w;
    if (cl->y + cl->h < cy1) cy1 = cl->y + cl->h;
  }
  if (cx1 <= cx0 || cy1 <= cy0) { *after = pop; return 1; }
  // The layer must hold the group's ink, not just its border box: an overflowing child, an
  // outline, a shadow or a retained layer child would otherwise be cut at the box. A range the
  // commands cannot bound (a shaped text run) uses the clip, which is exact and never crops.
  double minx = 1e18, miny = 1e18, maxx = -1e18, maxy = -1e18;
  if (saw_blur) {
    // A filter's input is the CG filter bitmap's region: the border box grown 10% on every side,
    // so content that reaches past the box still feeds the blur. The layer is cropped to what can
    // change a visible pixel: the content's ink and the surrounding clip, each grown by the
    // kernel's reach. A sparse blur group (a small picture in a large box) then owns a small
    // texture instead of the whole region, as the CPU filter's ink-cropped bitmap does.
    double ex = push->w * 0.1, ey = push->h * 0.1;
    double xs[4] = {push->x - ex, push->x + push->w + ex, push->x + push->w + ex, push->x - ex};
    double ys[4] = {push->y - ey, push->y - ey, push->y + push->h + ey, push->y + push->h + ey};
    for (int k = 0; k < 4; k++) {
      double px, py;
      scene_point(&st->t, xs[k], ys[k], &px, &py);
      if (px < minx) minx = px; if (px > maxx) maxx = px;
      if (py < miny) miny = py; if (py > maxy) maxy = py;
    }
    // The filter region also holds where the kernel still fades, as the replay's does: the border
    // box grown 10% plus the blur's reach. A region cut at 10% alone leaves a hard edge where a
    // blur wider than the margin is still fading, and the two paths then disagree at the box edge
    // (#1008 grew the replay's region this way).
    minx -= reach; miny -= reach; maxx += reach; maxy += reach;
    double ix0 = 1e18, iy0 = 1e18, ix1 = -1e18, iy1 = -1e18;
    if (scene_ink_range(list, at + 1, pop, &st->t, &ix0, &iy0, &ix1, &iy1, 0, 0.0) &&
        scene_box_measurable(ix0, iy0, ix1, iy1)) {
      if (ix0 - reach > minx) minx = ix0 - reach;
      if (iy0 - reach > miny) miny = iy0 - reach;
      if (ix1 + reach < maxx) maxx = ix1 + reach;
      if (iy1 + reach < maxy) maxy = iy1 + reach;
    }
    if (cx0 - reach > minx) minx = cx0 - reach;
    if (cy0 - reach > miny) miny = cy0 - reach;
    if (cx1 + reach < maxx) maxx = cx1 + reach;
    if (cy1 + reach < maxy) maxy = cy1 + reach;
    if (!(maxx > minx && maxy > miny)) { *after = pop; return 1; }
  } else if (!scene_ink_range(list, at + 1, pop, &st->t, &minx, &miny, &maxx, &maxy, 0, 0.0)) {
    minx = cx0; miny = cy0; maxx = cx1; maxy = cy1;
  }
  if (!(maxx > minx && maxy > miny)) {
    double xs[2] = {push->x, push->x + push->w}, ys[2] = {push->y, push->y + push->h};
    minx = miny = 1e18; maxx = maxy = -1e18;
    for (int k = 0; k < 4; k++) {
      double px, py;
      scene_point(&st->t, xs[k & 1], ys[k >> 1], &px, &py);
      if (px < minx) minx = px; if (px > maxx) maxx = px;
      if (py < miny) miny = py; if (py > maxy) maxy = py;
    }
  }
  if (!saw_blur) {
    // An opacity group's layer stops where its surrounding clip does. A blurred group's bitmap
    // does not: the filter reads the box grown above, and only the composite is clipped.
    if (minx < cx0) minx = cx0;
    if (miny < cy0) miny = cy0;
    if (maxx > cx1) maxx = cx1;
    if (maxy > cy1) maxy = cy1;
  }
  if (cx1 <= cx0 || cy1 <= cy0) { *after = pop; return 1; }
  if (!scene_box_measurable(minx, miny, maxx, maxy)) return 0;
  int bx = (int)floor(minx), by = (int)floor(miny);
  int bw = (int)ceil(maxx) - bx, bh = (int)ceil(maxy) - by;
  if (bw <= 0 || bh <= 0) { *after = pop; return 1; }
  if (bw > 8192 || bh > 8192 || (double)bw * bh > 16.0 * 1024.0 * 1024.0) return 0;
  int clip = 0;
  if (saw_blur) {
    // The composite is cut by the surrounding clip, corner arcs included: the blur samples the
    // whole region, but only the clipped part of it shows. A rotated or mirrored map would turn
    // the arcs with it, so that keeps the group on the replay.
    SceneClipCurves rounds;
    memset(&rounds, 0, sizeof(rounds));
    for (int k = st->clip_count - 1; k >= 0; k--) {
      const CompWalkClip *cl = &st->clips[k];
      if (cl->r <= 0) continue;
    // The same rounded clip can arrive twice (an ancestor clip and the command that opened it):
    // cutting it twice is idempotent, so it must not take a second curve slot.
    int dup = 0;
    for (int q = 0; q < rounds.n && !dup; q++) {
      const SceneClipCurve *e = &rounds.c[q];
      if (e->x == cl->x && e->y == cl->y && e->w == cl->w && e->h == cl->h &&
          memcmp(e->radii, cl->radii, sizeof(cl->radii)) == 0) {
        dup = 1;
      }
    }
    if (dup) continue;
      if (rounds.n >= 2) return 0;
      if (fabs(st->t.b) > 1e-9 || fabs(st->t.c) > 1e-9 || st->t.a < 0 || st->t.d < 0) return 0;
      SceneClipCurve *q = &rounds.c[rounds.n++];
      memset(q, 0, sizeof(*q));
      q->x = cl->x; q->y = cl->y; q->w = cl->w; q->h = cl->h;
      for (int i = 0; i < 8; i++) q->radii[i] = cl->radii[i];
    }
    clip = gpu_scene_clip_curves(s, cx0, cy0, cx1, cy1, &rounds);
    if (clip < 0) return 0;
  }
  if (!scene_subs_reserve(s, s->sub_count + 1)) return 0;
  int scene_index = s->sub_count;
  GpuScene *es = scene_sub_scene(s);
  // A blurred layer is padded by the kernel's reach on every side, so its taps past the edge
  // read transparent texels instead of repeating the edge; the content is offset by the same
  // reach and cut at the layer box, as the CG filter bitmap is.
  int pw2 = bw + 2 * reach, ph2 = bh + 2 * reach;
  // The padding is a texture too: a layer near the box limit would otherwise allocate well past
  // the group budget.
  if (pw2 > 16384 || ph2 > 16384) return 0;
  // A Gaussian wider than the encoder's blur kernel carries (128 taps) renders its whole layer
  // at 1/k: the group's content is laid out at a scaled-down device scale, so the blur runs at
  // sigma/k and the composite samples the smaller picture back up. The encoder derives the same
  // k from the same sigma.
  int k = 1;
  while ((int)ceil(3.0 * sigma / (double)k) > 128) k++;
  int lw = (pw2 + k - 1) / k, lh = (ph2 + k - 1) / k;
  if (lw > 8192 || lh > 8192) return 0;
  size_t tex_bytes = (size_t)4u * (size_t)lw * (size_t)lh;
  if (!scene_group_charge(s->depth + 1, tex_bytes * (reach > 0 ? 2u : 1u))) return 0;
  if (es == NULL || !scene_sub_init(es, s->scale / (double)k, lw, lh)) return 0;
  es->depth = s->depth + 1;
  es->backdrop_active = s->backdrop_active;
  MaskState sub = *st;
  // The layer's space is the group's device space divided by k.
  sub.t.a /= (double)k;
  sub.t.b /= (double)k;
  sub.t.c /= (double)k;
  sub.t.d /= (double)k;
  sub.t.tx = (sub.t.tx + reach - bx) / (double)k;
  sub.t.ty = (sub.t.ty + reach - by) / (double)k;
  // The descendant's own clip travels into the layer's space, with its per-corner radii. A
  // blurred group takes none of it: its content is the filter input, which the replay gives the
  // layer box, and the surrounding clip applies at the composite.
  sub.clip_count = 0;
  if (saw_blur) {
    CompWalkClip *rcl = &sub.clips[sub.clip_count++];
    memset(rcl, 0, sizeof(*rcl));
    rcl->x = reach / (double)k; rcl->y = reach / (double)k;
    rcl->w = bw / (double)k; rcl->h = bh / (double)k;
    rcl->transforms = transforms;
  } else {
    double rx0 = cx0 - bx, ry0 = cy0 - by;
    double rx1 = cx1 - bx, ry1 = cy1 - by;
    if (rx0 < 0) rx0 = 0;
    if (ry0 < 0) ry0 = 0;
    if (rx1 > bw) rx1 = bw;
    if (ry1 > bh) ry1 = bh;
    if (rx1 <= rx0 || ry1 <= ry0) { *after = pop; return 1; }
    CompWalkClip *rcl = &sub.clips[sub.clip_count++];
    memset(rcl, 0, sizeof(*rcl));
    rcl->x = rx0; rcl->y = ry0; rcl->w = rx1 - rx0; rcl->h = ry1 - ry0;
    rcl->transforms = transforms;
    for (int k = st->clip_count - 1; k >= 0 && sub.clip_count < COMP_WALK_CLIPS; k--) {
      const CompWalkClip *cl = &st->clips[k];
      if (cl->r <= 0) continue;
      CompWalkClip *cc = &sub.clips[sub.clip_count++];
      *cc = *cl;
      cc->x -= bx;
      cc->y -= by;
      cc->transforms = transforms;
    }
  }
  if (!scene_mask_range(es, list, list_id, at + 1, pop, sub, lw, lh, 0)) return 0;
  GpuEffect *e;
  GpuDraw *d;
  if (!gpu_scene_pair(s, (void **)&s->effects, &s->effect_count, &s->effect_cap, 256,
                      sizeof(GpuEffect), (void **)&e, &d)) return 0;
  memset(e, 0, sizeof(*e));
  e->box[0] = (float)bx; e->box[1] = (float)by;
  e->box[2] = (float)bw; e->box[3] = (float)bh;
  e->sigma = (float)sigma;
  e->scene = (gpu_u32)scene_index;
  e->alpha = (float)alpha;
  e->clip_id = (gpu_u32)clip;
  d->kind = GPU_BATCH_EFFECT_BLUR;
  d->index = (gpu_u32)(s->effect_count - 1);
  *after = pop;
  return 1;
}

/** Lowers a chunk whose recorded alpha is below one into an offscreen layer composited at that
 *  alpha. A layer's opacity group arrives as a chunk alpha (not an effect push), and fading each
 *  draw would darken wherever they overlap; the layer is sized to the chunk's ink the same way an
 *  opacity effect group is. Answers 1 when the chunk was lowered, 0 when it must fall back. */
static int scene_chunk_alpha_group(GpuScene *s, const CompWalkChunk *c, int pw,
                                   int ph) {
  SceneList list = scene_list(c->list_id);
  if (list.src == NULL || c->count <= 0) return 0;
  double alpha = (double)c->alpha;
  if (!(alpha > 0.0)) return 1; // fully transparent: nothing to paint
  size_t first = (size_t)c->first, end = first + (size_t)c->count;
  if (end > list.count) return 0;
  MaskState st;
  memset(&st, 0, sizeof(st));
  st.t.a = c->m.m[0]; st.t.b = c->m.m[1];
  st.t.c = c->m.m[4]; st.t.d = c->m.m[5];
  st.t.tx = c->m.m[12]; st.t.ty = c->m.m[13];
  st.transforms = c->transforms;
  st.clip_count = c->clip_count;
  memcpy(st.clips, c->clips, sizeof(CompWalkClip) * (size_t)c->clip_count);
  // An opacity group over a set of non-overlapping draws needs no layer at all: its alpha folds
  // into each primitive exactly. Only the groups that overlap take an offscreen texture.
  if (scene_alpha_passthrough(s, list, c->list_id, first, end, st, alpha, pw, ph, 0)) {
    return 1;
  }
  // The layer stops where the surrounding clip does, as the CG transparency layer does.
  double cx0 = 0.0, cy0 = 0.0, cx1 = (double)pw, cy1 = (double)ph;
  for (int k = 0; k < st.clip_count; k++) {
    const CompWalkClip *cl = &st.clips[k];
    if (cl->x > cx0) cx0 = cl->x;
    if (cl->y > cy0) cy0 = cl->y;
    if (cl->x + cl->w < cx1) cx1 = cl->x + cl->w;
    if (cl->y + cl->h < cy1) cy1 = cl->y + cl->h;
  }
  if (cx1 <= cx0 || cy1 <= cy0) return 1;
  // The layer must hold the chunk's ink: an overflowing child would otherwise be cut at its box.
  double minx = 1e18, miny = 1e18, maxx = -1e18, maxy = -1e18;
  if (!scene_ink_range(list, first, end, &st.t, &minx, &miny, &maxx, &maxy, 0, 0.0)) {
    minx = cx0; miny = cy0; maxx = cx1; maxy = cy1;
  }
  if (minx < cx0) minx = cx0;
  if (miny < cy0) miny = cy0;
  if (maxx > cx1) maxx = cx1;
  if (maxy > cy1) maxy = cy1;
  if (!scene_box_measurable(minx, miny, maxx, maxy)) return 0;
  int bx = (int)floor(minx), by = (int)floor(miny);
  int bw = (int)ceil(maxx) - bx, bh = (int)ceil(maxy) - by;
  if (bw <= 0 || bh <= 0) return 1;
  if (bw > 8192 || bh > 8192 || (double)bw * bh > 16.0 * 1024.0 * 1024.0) return 0;
  if (!scene_group_charge(s->depth + 1, (size_t)4u * (size_t)bw * (size_t)bh)) return 0;
  if (!scene_subs_reserve(s, s->sub_count + 1)) return 0;
  int scene_index = s->sub_count;
  GpuScene *es = scene_sub_scene(s);
  if (es == NULL || !scene_sub_init(es, s->scale, bw, bh)) return 0;
  es->depth = s->depth + 1;
  es->backdrop_active = s->backdrop_active;
  MaskState sub = st;
  sub.t.tx -= bx;
  sub.t.ty -= by;
  sub.clip_count = 0;
  double rx0 = cx0 - bx, ry0 = cy0 - by;
  double rx1 = cx1 - bx, ry1 = cy1 - by;
  if (rx0 < 0) rx0 = 0;
  if (ry0 < 0) ry0 = 0;
  if (rx1 > bw) rx1 = bw;
  if (ry1 > bh) ry1 = bh;
  if (rx1 <= rx0 || ry1 <= ry0) return 1;
  CompWalkClip *rcl = &sub.clips[sub.clip_count++];
  memset(rcl, 0, sizeof(*rcl));
  rcl->x = rx0; rcl->y = ry0; rcl->w = rx1 - rx0; rcl->h = ry1 - ry0;
  rcl->transforms = st.transforms;
  for (int k = st.clip_count - 1; k >= 0 && sub.clip_count < COMP_WALK_CLIPS; k--) {
    const CompWalkClip *cl = &st.clips[k];
    if (cl->r <= 0) continue;
    CompWalkClip *cc = &sub.clips[sub.clip_count++];
    *cc = *cl;
    cc->x -= bx;
    cc->y -= by;
    cc->transforms = st.transforms;
  }
  if (!scene_mask_range(es, list, c->list_id, first, end, sub, bw, bh, 0)) return 0;
  GpuEffect *e;
  GpuDraw *d;
  if (!gpu_scene_pair(s, (void **)&s->effects, &s->effect_count, &s->effect_cap, 256,
                      sizeof(GpuEffect), (void **)&e, &d)) return 0;
  memset(e, 0, sizeof(*e));
  e->box[0] = (float)bx; e->box[1] = (float)by;
  e->box[2] = (float)bw; e->box[3] = (float)bh;
  e->sigma = 0.0f;
  e->scene = (gpu_u32)scene_index;
  e->alpha = (float)alpha;
  e->clip_id = 0;
  d->kind = GPU_BATCH_EFFECT_BLUR;
  d->index = (gpu_u32)(s->effect_count - 1);
  return 1;
}

/** Lowers a mask group pushed at `at` in `list` into a GpuMask: the mask image commands render
 *  into one sub-scene texture and the content commands into another. Answers 1 when the group was
 *  lowered and `after` is its pop. */
static int scene_mask_group(GpuScene *s, SceneList list, size_t at, size_t end,
                            const CompWalkChunk *c, size_t *after) {
  static int depth = 0;
  if (depth >= 8) return 0;
  const Cmd *push = scene_cmd(&list, at);
  size_t split = 0, pop = 0;
  int inner = 0;
  for (size_t j = at + 1; j < end; j++) {
    int kind = scene_cmd(&list, j)->kind;
    if (kind == CMD_MASK_PUSH) inner++;
    else if (kind == CMD_MASK_POP) {
      if (inner == 0) { pop = j; break; }
      inner--;
    } else if (kind == CMD_MASK_SPLIT && inner == 0 && split == 0) {
      split = j;
    }
  }
  if (pop == 0 || split == 0 || split + 1 > pop) return 0;
  double xs[2] = {push->x, push->x + push->w}, ys[2] = {push->y, push->y + push->h};
  double minx = 0, miny = 0, maxx = 0, maxy = 0;
  for (int k = 0; k < 4; k++) {
    double px, py;
    scene_point(&(SceneAffine){c->m.m[0], c->m.m[1], c->m.m[4], c->m.m[5], c->m.m[12], c->m.m[13]},
                xs[k & 1], ys[k >> 1], &px, &py);
    if (k == 0) { minx = maxx = px; miny = maxy = py; }
    else {
      if (px < minx) minx = px; if (px > maxx) maxx = px;
      if (py < miny) miny = py; if (py > maxy) maxy = py;
    }
  }
  int bx = (int)floor(minx), by = (int)floor(miny);
  int bw = (int)ceil(maxx) - bx, bh = (int)ceil(maxy) - by;
  if (bw <= 0 || bh <= 0) { *after = pop; return 1; }
  if (bw > 8192 || bh > 8192 || (double)bw * bh > 16.0 * 1024.0 * 1024.0) return 0;
  // A mask's two textures are made for it alone, so the pair is charged whole: depth accounting
  // would let a page of sibling masks share one charge while each keeps its own textures.
  if (!scene_group_charge_alloc((size_t)8u * (size_t)bw * (size_t)bh)) return 0;
  if (!scene_subs_reserve(s, s->sub_count + 2)) return 0;
  int mask_scene = s->sub_count;
  GpuScene *ms = scene_sub_scene(s);
  int content_scene = s->sub_count;
  GpuScene *cs = scene_sub_scene(s);
  if (ms == NULL || cs == NULL) return 0;
  if (!scene_sub_init(ms, s->scale, bw, bh)) return 0;
  if (!scene_sub_init(cs, s->scale, bw, bh)) return 0;
  ms->depth = cs->depth = s->depth + 1;
  ms->backdrop_active = cs->backdrop_active = s->backdrop_active;
  MaskState mst;
  memset(&mst, 0, sizeof(mst));
  mst.t.a = c->m.m[0]; mst.t.b = c->m.m[1];
  mst.t.c = c->m.m[4]; mst.t.d = c->m.m[5];
  mst.t.tx = c->m.m[12] - bx; mst.t.ty = c->m.m[13] - by;
  mst.clip_count = 1;
  mst.transforms = c->transforms;
  mst.clips[0] = (CompWalkClip){0, 0, bw, bh, 0, {0}, c->transforms};
  depth++;
  int ok = scene_mask_range(ms, list, c->list_id, at + 1, split, mst, bw, bh, depth);
  if (ok) {
    ok = scene_mask_range(cs, list, c->list_id, split + 1, pop, mst, bw, bh, depth);
  }
  depth--;
  if (!ok) return 0;
  GpuMask *m;
  GpuDraw *d;
  if (!gpu_scene_pair(s, (void **)&s->masks, &s->mask_count, &s->mask_cap, GPU_SCENE_MAX_MASKS,
                      sizeof(GpuMask), (void **)&m, &d)) return 0;
  memset(m, 0, sizeof(*m));
  m->box[0] = (float)bx; m->box[1] = (float)by;
  m->box[2] = (float)bw; m->box[3] = (float)bh;
  m->alpha = 1.0f;
  m->mask_scene = (gpu_u32)mask_scene;
  m->content_scene = (gpu_u32)content_scene;
  // The group composites inside the clip it sits in, so content cannot escape an ancestor's
  // overflow or rounded clip.
  double cx0 = 0, cy0 = 0, cx1 = (double)s->pw, cy1 = (double)s->ph;
  SceneClipCurves around;
  memset(&around, 0, sizeof(around));
  for (int k = 0; k < c->clip_count; k++) {
    const CompWalkClip *cl = &c->clips[k];
    double x0 = cl->x > cx0 ? cl->x : cx0;
    double y0 = cl->y > cy0 ? cl->y : cy0;
    double x1 = cl->x + cl->w < cx1 ? cl->x + cl->w : cx1;
    double y1 = cl->y + cl->h < cy1 ? cl->y + cl->h : cy1;
    cx0 = x0; cy0 = y0; cx1 = x1; cy1 = y1;
    if (cx1 <= cx0 || cy1 <= cy0) break;
  }
  for (int k = c->clip_count - 1; k >= 0; k--) {
    const CompWalkClip *cl = &c->clips[k];
    if (cl->r <= 0) continue;
    // The same rounded clip can arrive twice (an ancestor clip and the command that opened it):
    // cutting it twice is idempotent, so it must not take a second curve slot.
    int dup = 0;
    for (int q = 0; q < around.n && !dup; q++) {
      const SceneClipCurve *e = &around.c[q];
      if (e->x == cl->x && e->y == cl->y && e->w == cl->w && e->h == cl->h &&
          memcmp(e->radii, cl->radii, sizeof(cl->radii)) == 0) {
        dup = 1;
      }
    }
    if (dup) continue;
    if (around.n >= 2) return 0;
    SceneClipCurve *q = &around.c[around.n++];
    memset(q, 0, sizeof(*q));
    q->x = cl->x; q->y = cl->y; q->w = cl->w; q->h = cl->h;
    for (int i = 0; i < 8; i++) q->radii[i] = cl->radii[i];
  }
  int around_clip = gpu_scene_clip_curves(s, cx0, cy0, cx1, cy1, &around);
  if (around_clip < 0) return 0;
  m->clip_id = (gpu_u32)around_clip;
  d->kind = GPU_BATCH_MASK;
  d->index = (gpu_u32)(s->mask_count - 1);
  *after = pop;
  return 1;
}

/** The scene's append-only counts. A range that lowers some of a chunk's groups and then meets
 *  an unsupported one is rolled back to these, so the chunk's single CoreGraphics raster is the
 *  only paint: without that, a group lowered before the failure would be drawn and then covered
 *  by the raster, compositing a translucent prefix twice. */
typedef struct {
  int quads, polys, draws, shadows, images, glyphs, gradients, stops, transforms, clips;
  int effects, masks, subs;
  int backdrops;
  int stop_keys;
} SceneMarks;

static SceneMarks scene_marks(const GpuScene *s) {
  SceneMarks m;
  m.quads = s->quad_count;
  m.polys = s->poly_count;
  m.draws = s->draw_count;
  m.shadows = s->shadow_count;
  m.images = s->image_count;
  m.glyphs = s->glyph_count;
  m.gradients = s->gradient_count;
  m.stops = s->stop_count;
  m.transforms = s->transform_count;
  m.clips = s->clip_count;
  m.effects = s->effect_count;
  m.masks = s->mask_count;
  m.subs = s->sub_count;
  m.backdrops = s->backdrop_count;
  m.stop_keys = s->stop_key_count;
  return m;
}

static void scene_rollback(GpuScene *s, const SceneMarks *m) {
  // The gradient stop cache is keyed into the stop array: drop the entries this range added,
  // because their offsets name stop entries the restore is about to discard. Left behind, a
  // later identical gradient would reuse the offset without the stops being packed again, and
  // the frame would read whatever the discarded range left in the buffer.
  if (s->stop_key_count > m->stop_keys) {
    SceneStopKey *keys = (SceneStopKey *)s->stop_keys;
    for (int i = m->stop_keys; i < s->stop_key_count; i++) free(keys[i].text);
    s->stop_key_count = m->stop_keys;
  }
  s->quad_count = m->quads;
  s->poly_count = m->polys;
  s->draw_count = m->draws;
  s->shadow_count = m->shadows;
  s->image_count = m->images;
  s->glyph_count = m->glyphs;
  s->gradient_count = m->gradients;
  s->stop_count = m->stops;
  s->transform_count = m->transforms;
  s->clip_count = m->clips;
  s->effect_count = m->effects;
  s->mask_count = m->masks;
  s->sub_count = m->subs;
  s->backdrop_count = m->backdrops;
}

/** Lowers an opacity group's range in place when it is a set of non-overlapping draws, folding
 *  `alpha` into every primitive. Answers 1 when the whole range was lowered and the caller should
 *  skip the offscreen layer, 0 to take the layer. */
static int scene_alpha_passthrough(GpuScene *s, SceneList list, int list_id, size_t first,
                                   size_t last, MaskState st, double alpha, int pw, int ph,
                                   int depth) {
  if (!(alpha >= 0.0) || alpha >= 1.0) return 0;
  if (!scene_range_passthrough(list, first, last, &st.t)) return 0;
  SceneMarks marks = scene_marks(s);
  if (!scene_mask_range(s, list, list_id, first, last, st, pw, ph, depth)) {
    scene_rollback(s, &marks);
    return 0;
  }
  for (int i = marks.draws; i < s->draw_count; i++) {
    scene_scale_draw_alpha(s, &s->draws[i], (float)alpha);
  }
  s->passthrough_count++;
  return 1;
}

/** Whether a command range holds a backdrop filter, following the recorded layers it draws: a
 *  backdrop inside a layer is just as impossible for a chunk's own raster to reproduce, since the
 *  span would draw the layer's retained pixels, not the scene behind the element. */
static int scene_range_has_backdrop(SceneList list, size_t first, size_t last, int depth) {
  if (list.src == NULL || depth > 6) return 0;
  if (last > list.count) last = list.count;
  for (size_t i = first; i < last; i++) {
    const Cmd *cmd = scene_cmd(&list, i);
    if (cmd == NULL) continue;
    if (cmd->kind == CMD_LAYER_REF) {
      if (cmd->layer < 0) continue;
      SceneList inner = scene_list(cmd->layer);
      if (scene_range_has_backdrop(inner, 0, inner.count, depth + 1)) return 1;
      continue;
    }
    if (cmd->kind != CMD_EFFECT_PUSH || cmd->text == NULL) continue;
    EffectSpec spec;
    effect_spec_parse(&spec, cmd->text);
    if (spec.bcount != 0) return 1;
  }
  return 0;
}

/** Whether a chunk's range carries a backdrop filter. A chunk the lowering refuses for any reason
 *  cannot become a CPU span when it does: the span's own raster cannot see the scene behind the
 *  element, so the frame keeps the replay instead. */
static int scene_chunk_has_backdrop(const CompWalkChunk *c) {
  SceneList list = scene_list(c->list_id);
  if (list.src == NULL || c->count <= 0) return 0;
  return scene_range_has_backdrop(list, (size_t)c->first,
                                  (size_t)c->first + (size_t)c->count, 0);
}

static int scene_chunk_gpu(GpuScene *s, const CompWalkChunk *c, int pw, int ph) {
  g_scene_decline_reason = NULL;
  g_scene_decline_kind = 0;
  SceneList list = scene_list(c->list_id);
  if (list.src == NULL || c->count <= 0) return 0;
  if ((size_t)c->count > list.count) return 0;
  // Everything this chunk appends (and every cache entry keyed into it) is a transaction: a
  // failure anywhere below restores the scene to this mark before the chunk falls back.
  SceneMarks marks = scene_marks(s);
  // An opacity group's alpha multiplies the whole group, not each draw: such a chunk renders
  // into its own layer at that alpha.
  if (c->alpha < 1.0f) {
    if (!scene_chunk_alpha_group(s, c, pw, ph)) {
      scene_rollback(s, &marks);
      return 0;
    }
    return 1;
  }
  size_t first = (size_t)c->first, end = first + (size_t)c->count;
  if (end > list.count) return 0;
  SceneAffine t = {c->m.m[0], c->m.m[1], c->m.m[4], c->m.m[5], c->m.m[12], c->m.m[13]};
  // A rotated or sheared map is exact only for the box and point primitives (fills, lines,
  // polys, gradients); media draws snap to an axis-aligned box and SDF shapes, text and shadows
  // need a uniform scale. Text may take an axis-aligned non-uniform scale through the delta map,
  // and anything else keeps the uniform-scale requirement.
  int axis_nonuniform = scene_axis_nonuniform(&t, s->scale);
  if (!scene_uniform_scale(&t, s->scale) &&
      !(axis_nonuniform && scene_chunk_text_exact(list, first, end - first)) &&
      !scene_chunk_affine_exact(list, first, end - first)) {
    return 0;
  }
  if (!(t.a * t.d - t.b * t.c > 1e-12) && !(t.a * t.d - t.b * t.c < -1e-12)) {
    return 0;
  }
  double cx0 = 0, cy0 = 0, cx1 = pw, cy1 = ph;
  SceneClipCurves rounds;
  memset(&rounds, 0, sizeof(rounds));
  for (int k = 0; k < c->clip_count; k++) {
    const CompWalkClip *cl = &c->clips[k];
    double x0 = cl->x > cx0 ? cl->x : cx0;
    double y0 = cl->y > cy0 ? cl->y : cy0;
    double x1 = cl->x + cl->w < cx1 ? cl->x + cl->w : cx1;
    double y1 = cl->y + cl->h < cy1 ? cl->y + cl->h : cy1;
    cx0 = x0; cy0 = y0; cx1 = x1; cy1 = y1;
    if (cx1 <= cx0 || cy1 <= cy0) break;
  }
  if (cx1 <= cx0 || cy1 <= cy0) return 1; // nothing of the chunk is visible
  // The rounded clips around the chunk, innermost first, are cut per fragment by the shader; a
  // third one keeps the chunk on the replay.
  for (int k = c->clip_count - 1; k >= 0; k--) {
    const CompWalkClip *cl = &c->clips[k];
    if (cl->r <= 0) continue;
    // The same rounded clip can arrive twice (an ancestor clip and the command that opened it):
    // cutting it twice is idempotent, so it must not take a second curve slot.
    int dup = 0;
    for (int q = 0; q < rounds.n && !dup; q++) {
      const SceneClipCurve *e = &rounds.c[q];
      if (e->x == cl->x && e->y == cl->y && e->w == cl->w && e->h == cl->h &&
          memcmp(e->radii, cl->radii, sizeof(cl->radii)) == 0) {
        dup = 1;
      }
    }
    if (dup) continue;
    if (rounds.n >= 2) return 0;
    // A rotated map turns the corner arcs with it, and a mirror moves them to the other corners;
    // both keep the chunk on the replay rather than guessing which corner rounds.
    if (fabs(t.b) > 1e-9 || fabs(t.c) > 1e-9 || t.a < 0 || t.d < 0) return 0;
    SceneClipCurve *q = &rounds.c[rounds.n++];
    memset(q, 0, sizeof(*q));
    q->x = cl->x; q->y = cl->y; q->w = cl->w; q->h = cl->h;
    // Per corner as the walk resolved them: a zero is a square corner, not the uniform radius.
    for (int i = 0; i < 8; i++) q->radii[i] = cl->radii[i];
  }
  int clip = gpu_scene_clip_curves(s, cx0, cy0, cx1, cy1, &rounds);
  if (clip < 0) return 0;
  int transformed = c->transforms > c->scroll_transforms;
  int xf = gpu_scene_transform(s, &t, transformed, 0);
  if (xf < 0) return 0;
  // The lowering reads the shared GpuTransform layout, not this file's double-precision affine.
  const GpuTransform *gxf = &s->transforms[xf];
  // A non-uniform axis-aligned chunk lays its glyphs out at the display scale and stretches that
  // layout by the chunk's scale ratio: the delta map from the laid-out device pixels to the
  // chunk's own device pixels. Transform 0 is the display transform and the glyph shader reads a
  // glyph's id 0 as "no delta", so the delta never aliases that slot.
  int text_delta = -1;
  if (axis_nonuniform) {
    double sx = t.a / s->scale, sy = t.d / s->scale;
    SceneAffine delta = {sx, 0.0, 0.0, sy, t.tx * (1.0 - sx), t.ty * (1.0 - sy)};
    text_delta = gpu_scene_transform(s, &delta, 0, 1);
    if (text_delta <= 0) return 0;
  }

  // A chunk that holds an effect group (a CSS blur filter or an opacity group) is replayed by
  // the group-aware range walker: it lowers the group into an offscreen layer and flushes the
  // primitives around it under the same state this loop would use. That walker lowers a mask
  // inside the group too, so a chunk that holds both still takes this path.
  for (size_t i = first; i < end; i++) {
    int k = scene_cmd(&list, i)->kind;
    // A chunk with a group, or one carrying its own clip commands, goes through the state-aware
    // range walker: the flat loop only draws primitives under the chunk's own state.
    if (k != CMD_EFFECT_PUSH && k != CMD_CLIP && k != CMD_UNCLIP && k != CMD_CLIP_ROUND &&
        k != CMD_MASK_PUSH) {
      continue;
    }
    MaskState st;
    memset(&st, 0, sizeof(st));
    st.t = t;
    st.transforms = c->transforms;
    st.clip_count = c->clip_count;
    memcpy(st.clips, c->clips, sizeof(CompWalkClip) * (size_t)c->clip_count);
    if (!scene_mask_range(s, list, c->list_id, first, end, st, pw, ph, 0)) {
      scene_rollback(s, &marks);
      return 0;
    }
    return 1;
  }

  static GpuQuad scratch_quads[GPU_SHAPE_QUAD_SCRATCH];
  static GpuPoly scratch_polys[GPU_SHAPE_POLY_SCRATCH];
  for (size_t i = first; i < end; i++) {
    const Cmd *cmd = scene_cmd(&list, i);
    int n = 0, nq = 0, np = 0;
    switch (cmd->kind) {
      case CMD_FILL:
        n = gpu_quads_for_fill(cmd->x, cmd->y, cmd->w, cmd->h, cmd->radius, cmd->color, gxf,
                               transformed, (uint32_t)xf, (uint32_t)clip, scratch_quads,
                               GPU_SHAPE_QUAD_SCRATCH);
        nq = n;
        break;
      case CMD_FILL_ROUND:
        n = gpu_quads_for_fill_round(cmd->x, cmd->y, cmd->w, cmd->h, cmd->r, cmd->color, gxf,
                                     (uint32_t)xf, (uint32_t)clip, scratch_quads,
                                     GPU_SHAPE_QUAD_SCRATCH);
        nq = n;
        break;
      case CMD_RING:
        n = gpu_quads_for_ring(cmd->x, cmd->y, cmd->w, cmd->h, cmd->radius, cmd->line_width,
                               cmd->color, gxf, (uint32_t)xf, (uint32_t)clip, scratch_quads,
                               GPU_SHAPE_QUAD_SCRATCH);
        nq = n;
        break;
      case CMD_RING_ROUND:
        n = gpu_quads_for_ring_round(cmd->x, cmd->y, cmd->w, cmd->h, cmd->r, cmd->line_width,
                                     cmd->color, gxf, (uint32_t)xf, (uint32_t)clip, scratch_quads,
                                     GPU_SHAPE_QUAD_SCRATCH);
        nq = n;
        break;
      case CMD_LINE:
        n = gpu_quads_for_line(cmd->x, cmd->x + cmd->w, cmd->y, cmd->line_width, cmd->color,
                               (int)cmd->radius, gxf, transformed, (uint32_t)xf, (uint32_t)clip,
                               scratch_quads, GPU_SHAPE_QUAD_SCRATCH);
        nq = n;
        break;
      case CMD_POLY: {
        int quad_count = 0;
        n = gpu_primitives_for_poly((const uint8_t *)cmd->text, cmd->len, cmd->color, gxf,
                                    transformed, (uint32_t)xf, (uint32_t)clip, scratch_quads,
                                    GPU_SHAPE_QUAD_SCRATCH, scratch_polys, GPU_SHAPE_POLY_SCRATCH,
                                    &quad_count);
        if (n >= 0) {
          nq = quad_count;
          np = n - quad_count;
        }
        break;
      }
      case CMD_SHADOW:
      case CMD_SHADOW_INSET:
        if (!gpu_scene_shadow(s, cmd, &t, transformed, clip, (uint32_t)xf, ph)) goto fail;
        break;
      case CMD_IMAGE: {
        // A host that does not provide images has to paint this chunk itself: the image exists,
        // so unlike an undecoded one it must not be skipped.
        if (g_hooks == NULL || g_hooks->image_texture == NULL) goto fail;
        int tw = 0, th = 0;
        int tex = g_hooks->image_texture(g_hooks->ctx, cmd->image, &tw, &th);
        if (tex < 0) continue; // not decoded yet, as the CG path paints nothing
        SceneSlice slice = scene_slice(tw, th, cmd->sx, cmd->sy, cmd->sw, cmd->sh);
        if (!(slice.uv[2] > slice.uv[0]) || !(slice.uv[3] > slice.uv[1])) continue;
        double dx, dy, dw, dh;
        scene_snap_rect(&t, c->transforms - c->scroll_transforms, ph, cmd->x, cmd->y, cmd->w,
                        cmd->h, &dx, &dy, &dw, &dh);
        gpu_u32 flags = cmd->smooth ? GPU_IMAGE_LINEAR : GPU_IMAGE_NEAREST;
        if (!scene_media_image(s, tex, dx, dy, dw, dh, &slice, flags, cmd->size, clip)) goto fail;
        break;
      }
      case CMD_CANVAS: {
        CompRect src;
        int flags = 0;
        int tex = g_hooks != NULL && g_hooks->canvas_texture != NULL
                  ? g_hooks->canvas_texture(g_hooks->ctx, cmd, &src, &flags)
                  : -1;
        if (tex < 0) {
          // No texture to sample (a WebGL canvas without IOSurfaces, NATIVE_GL_SURFACE=0, or a
          // canvas whose texture could not be made): the canvas is not empty, it is only not
          // drawable here. Decline the chunk so its CoreGraphics raster draws the canvas bitmap,
          // as the compositor's own external chunk path does; skipping it would lose the canvas.
          goto fail;
        }
        // A canvas is drawn at its unsnapped box, as the external chunk path does.
        double dx0 = 0, dy0 = 0, dx1 = 0, dy1 = 0;
        double xs[2] = {cmd->x, cmd->x + cmd->w}, ys[2] = {cmd->y, cmd->y + cmd->h};
        for (int k = 0; k < 4; k++) {
          double px, py;
          scene_point(&t, xs[k & 1], ys[k >> 1], &px, &py);
          if (k == 0) { dx0 = dx1 = px; dy0 = dy1 = py; }
          else {
            if (px < dx0) dx0 = px; if (px > dx1) dx1 = px;
            if (py < dy0) dy0 = py; if (py > dy1) dy1 = py;
          }
        }
        SceneSlice slice = scene_slice(src.w, src.h, cmd->sx, cmd->sy, cmd->sw, cmd->sh);
        if (!(slice.uv[2] > slice.uv[0]) || !(slice.uv[3] > slice.uv[1])) continue;
        gpu_u32 gflags = (gpu_u32)(flags & (GPU_IMAGE_PREMULTIPLY | GPU_IMAGE_OPAQUE |
                                            GPU_IMAGE_LINEAR));
        if (cmd->smooth) gflags |= GPU_IMAGE_LINEAR;
        // The canvas writes this texture again on its next present, so the frame that samples it
        // is recorded: before the host overwrites the buffer, gpu_raster_wait_texture waits for it.
        gflags |= GPU_IMAGE_TRACKED;
        if (!scene_media_image(s, tex, dx0, dy0, dx1 - dx0, dy1 - dy0, &slice, gflags, cmd->size,
                               clip)) goto fail;
        break;
      }
      case CMD_VIDEO: {
        // A host with no video textures paints the video in its own raster; only a host that has
        // them and reports no frame yet may skip it, because then the replay paints nothing.
        if (g_hooks == NULL || g_hooks->video_texture == NULL) goto fail;
        int tw = 0, th = 0;
        int tex = g_hooks->video_texture(g_hooks->ctx, g_device, cmd, &tw, &th);
        if (tex < 0) continue; // no frame yet, as the CG path paints nothing
        SceneSlice slice = scene_slice(tw, th, 0, 0, 0, 0);
        double dx, dy, dw, dh;
        scene_snap_rect(&t, c->transforms - c->scroll_transforms, ph, cmd->x, cmd->y, cmd->w,
                        cmd->h, &dx, &dy, &dw, &dh);
        gpu_u32 gflags = GPU_IMAGE_PREMULTIPLY | GPU_IMAGE_LINEAR | GPU_IMAGE_TRACKED;
        if (!scene_media_image(s, tex, dx, dy, dw, dh, &slice, gflags, cmd->size, clip)) goto fail;
        break;
      }
      case CMD_GRADIENT_LINEAR:
      case CMD_GRADIENT_RADIAL:
      case CMD_GRADIENT_CONIC:
        if (!scene_chunk_gradient(s, c, &t, cmd, clip, ph)) goto fail;
        break;
      case CMD_TEXT:
      case CMD_TEXT_SHADOW: {
        int before_glyphs = s->glyph_count, before_draws = s->draw_count;
        if (!scene_text_cmd(s, cmd, &t, clip, text_delta, text_delta >= 0)) {
          s->glyph_count = before_glyphs;
          s->draw_count = before_draws;
          goto fail;
        }
        break;
      }
      case CMD_MASK_PUSH: {
        size_t after = i;
        if (!scene_mask_group(s, list, i, end, c, &after)) goto fail;
        i = after;
        continue;
      }
      default:
        goto fail;
    }
    if (n < 0) {
      // One command the lowering cannot express sends the whole chunk to the fallback span, so
      // everything it appended (and its cache entries) is rolled back and paint order stays exact.
      scene_rollback(s, &marks);
      return 0;
    }
    for (int k = 0; k < nq; k++) {
      if (!gpu_scene_add_quad(s, &scratch_quads[k])) goto fail;
    }
    for (int k = 0; k < np; k++) {
      if (!gpu_scene_add_poly(s, &scratch_polys[k])) goto fail;
    }
  }
  // A test seam for the transaction: the first chunk that packed gradient stops is failed after
  // lowering, so the rollback runs over real draws and cache entries. (The test then draws the
  // same gradient again and checks the stop table.) `each` fails every such run instead, so a
  // test can hold one strip of a frame on the fallback while the rest of it lowers.
  static int stop_fail_fired = 0;
  const char *fail_range = getenv("NATIVE_GPU_RASTER_FAIL_RANGE");
  int fail_each = fail_range != NULL &&
                  (strcmp(fail_range, "each") == 0 || strcmp(fail_range, "all") == 0);
  if (fail_range != NULL && (fail_each || !stop_fail_fired)) {
    int has_gradient = 0;
    for (size_t q = first; q < end && !has_gradient; q++) {
      int k = scene_cmd(&list, q)->kind;
      has_gradient = k == CMD_GRADIENT_LINEAR || k == CMD_GRADIENT_RADIAL ||
                     k == CMD_GRADIENT_CONIC;
    }
    if (has_gradient) {
      if (!fail_each) stop_fail_fired = 1;
      goto fail;
    }
  }
  return 1;
fail:
  scene_rollback(s, &marks);
  return 0;
}


/** A chunk that holds nothing but one canvas or video command: its pixels aren't pinned down by
 *  the commands, but the host draws both from a texture, so the chunk can join the scene directly
 *  under the state around it (an opacity group, a scroll transform) instead of sending the whole
 *  frame back to the replay. Answers 1 when the chunk was handled (even when the texture is not
 *  ready and it paints nothing), 0 when the chunk is something else or its state has a rotation
 *  or a non-uniform scale the media quad can't express. */
int gpu_scene_chunk_media(GpuScene *s, const CompWalkChunk *c, int pw, int ph) {
  if (c->count != 1) return 0;
  SceneList list = scene_list(c->list_id);
  if (list.src == NULL || (size_t)c->first >= list.count) return 0;
  const Cmd *cmd = scene_cmd(&list, c->first);
  if (cmd->kind != CMD_CANVAS && cmd->kind != CMD_VIDEO) return 0;
  SceneAffine t = {c->m.m[0], c->m.m[1], c->m.m[4], c->m.m[5], c->m.m[12], c->m.m[13]};
  // A 180-degree turn maps an axis-aligned box onto itself: the media quad draws the same box
  // with both source axes reversed, which is exact. Any other scale, rotation or shear keeps the
  // chunk on its own raster.
  int flip180 = 0;
  if (!scene_uniform_scale(&t, s->scale)) {
    if (!(fabs(t.b) < 1e-9 && fabs(t.c) < 1e-9 && fabs(t.a + s->scale) < 1e-6 &&
          fabs(t.d + s->scale) < 1e-6)) {
      return 0;
    }
    flip180 = 1;
  }
  double cx0 = 0, cy0 = 0, cx1 = pw, cy1 = ph;
  SceneClipCurves rounds;
  memset(&rounds, 0, sizeof(rounds));
  for (int k = 0; k < c->clip_count; k++) {
    const CompWalkClip *cl = &c->clips[k];
    double x0 = cl->x > cx0 ? cl->x : cx0;
    double y0 = cl->y > cy0 ? cl->y : cy0;
    double x1 = cl->x + cl->w < cx1 ? cl->x + cl->w : cx1;
    double y1 = cl->y + cl->h < cy1 ? cl->y + cl->h : cy1;
    cx0 = x0; cy0 = y0; cx1 = x1; cy1 = y1;
    if (cx1 <= cx0 || cy1 <= cy0) break;
  }
  if (cx1 <= cx0 || cy1 <= cy0) return 1; // nothing of the chunk is visible
  for (int k = c->clip_count - 1; k >= 0; k--) {
    const CompWalkClip *cl = &c->clips[k];
    if (cl->r <= 0) continue;
    // The same rounded clip can arrive twice (an ancestor clip and the command that opened it):
    // cutting it twice is idempotent, so it must not take a second curve slot.
    int dup = 0;
    for (int q = 0; q < rounds.n && !dup; q++) {
      const SceneClipCurve *e = &rounds.c[q];
      if (e->x == cl->x && e->y == cl->y && e->w == cl->w && e->h == cl->h &&
          memcmp(e->radii, cl->radii, sizeof(cl->radii)) == 0) {
        dup = 1;
      }
    }
    if (dup) continue;
    if (rounds.n >= 2) return 0;
    SceneClipCurve *q = &rounds.c[rounds.n++];
    memset(q, 0, sizeof(*q));
    q->x = cl->x; q->y = cl->y; q->w = cl->w; q->h = cl->h;
    for (int i = 0; i < 8; i++) q->radii[i] = cl->radii[i] > 0.0f ? cl->radii[i] : 0.0f;
  }
  int clip = gpu_scene_clip_curves(s, cx0, cy0, cx1, cy1, &rounds);
  if (clip < 0) return 0;
  // The chunk's group alpha multiplies the command's own, as one draw makes it exact.
  double alpha = c->alpha * cmd->size;
  if (cmd->kind == CMD_CANVAS) {
    CompRect src;
    int flags = 0;
    int tex = g_hooks != NULL && g_hooks->canvas_texture != NULL
                  ? g_hooks->canvas_texture(g_hooks->ctx, cmd, &src, &flags)
                  : -1;
    // A canvas without a texture is not empty: it is only not drawable here (a WebGL canvas
    // without IOSurfaces, say), so the chunk declines and its CoreGraphics raster draws it.
    if (tex < 0) return 0;
    double dx0 = 0, dy0 = 0, dx1 = 0, dy1 = 0;
    double xs[2] = {cmd->x, cmd->x + cmd->w}, ys[2] = {cmd->y, cmd->y + cmd->h};
    for (int k = 0; k < 4; k++) {
      double px, py;
      scene_point(&t, xs[k & 1], ys[k >> 1], &px, &py);
      if (k == 0) { dx0 = dx1 = px; dy0 = dy1 = py; }
      else {
        if (px < dx0) dx0 = px;
        if (px > dx1) dx1 = px;
        if (py < dy0) dy0 = py;
        if (py > dy1) dy1 = py;
      }
    }
    SceneSlice slice = scene_slice(src.w, src.h, cmd->sx, cmd->sy, cmd->sw, cmd->sh);
    if (!(slice.uv[2] > slice.uv[0]) || !(slice.uv[3] > slice.uv[1])) return 1;
    gpu_u32 gflags = (gpu_u32)(flags & (GPU_IMAGE_PREMULTIPLY | GPU_IMAGE_OPAQUE |
                                        GPU_IMAGE_LINEAR));
    // A 180-degree turn draws the same box with both source axes reversed. The slice keeps its
    // ordered UVs (scene_media_image rejects an empty one) and the shader mirrors them.
    if (flip180) gflags |= GPU_IMAGE_FLIP_X | GPU_IMAGE_FLIP_Y;
    if (cmd->smooth) gflags |= GPU_IMAGE_LINEAR;
    // The canvas writes this texture again on its next present, so the frame that samples it is
    // recorded and waits before the host overwrites the buffer, as the chunk path does.
    gflags |= GPU_IMAGE_TRACKED;
    scene_media_image(s, tex, dx0, dy0, dx1 - dx0, dy1 - dy0, &slice, gflags, alpha, clip);
    return 1;
  }
  // A host with no video textures cannot lower a video chunk: decline it so its own raster
  // draws the current frame instead of this path answering "handled" with nothing painted.
  if (g_hooks == NULL || g_hooks->video_texture == NULL) return 0;
  int tw = 0, th = 0;
  int tex = g_hooks->video_texture(g_hooks->ctx, g_device, cmd, &tw, &th);
  if (tex < 0) return 1;
  SceneSlice slice = scene_slice(tw, th, 0, 0, 0, 0);
  gpu_u32 flip = flip180 ? (GPU_IMAGE_FLIP_X | GPU_IMAGE_FLIP_Y) : 0u;
  double dx, dy, dw, dh;
  scene_snap_rect(&t, c->transforms - c->scroll_transforms, ph, cmd->x, cmd->y, cmd->w,
                  cmd->h, &dx, &dy, &dw, &dh);
  gpu_u32 gflags = GPU_IMAGE_PREMULTIPLY | GPU_IMAGE_LINEAR | GPU_IMAGE_TRACKED | flip;
  scene_media_image(s, tex, dx, dy, dw, dh, &slice, gflags, alpha, clip);
  return 1;
}

/** Notes the fallback span a span names, for the stats line and the tests. */
void gpu_scene_note_fallback_span(GpuScene *s, const CompWalkChunk *c, uint64_t key,
                                  CompRect region) {
  if (s->fallback_count >= GPU_SCENE_MAX_FALLBACKS) return;
  GpuFallbackSpan *span = &s->fallbacks[s->fallback_count++];
  span->list_id = c->list_id;
  span->first = c->first;
  span->count = c->count;
  span->m = c->m;
  span->clip_count = c->clip_count;
  memcpy(span->clips, c->clips, sizeof(CompWalkClip) * (size_t)c->clip_count);
  span->alpha = c->alpha;
  span->region = region;
  span->key = key;
}

/** Places a whole texture as an image quad over a device box at this point in paint order. */
int gpu_scene_place_image(GpuScene *s, double devX, double devY, double devW, double devH,
                          int tex, double alpha) {
  return gpu_scene_image(s, devX, devY, devW, devH, tex, alpha);
}

/** Whether a command's own box meets a device-space rectangle, grown by `slack` device pixels (a
 *  shadow, outline or antialiased edge can paint past the box the command reports). A command
 *  with no box of its own stays with every rectangle, so nothing is lost to the split. */
static int scene_cmd_meets(const CompCmdView *v, const CompMatrix *m, const CompRect *r,
                           double slack) {
  if (!v->boxed || v->w <= 0 || v->h <= 0) return 1;
  const double px[4] = {v->x, v->x + v->w, v->x + v->w, v->x};
  const double py[4] = {v->y, v->y, v->y + v->h, v->y + v->h};
  double minx = 0, miny = 0, maxx = 0, maxy = 0;
  for (int i = 0; i < 4; i++) {
    double x = m->m[0] * px[i] + m->m[4] * py[i] + m->m[12];
    double y = m->m[1] * px[i] + m->m[5] * py[i] + m->m[13];
    if (i == 0) {
      minx = maxx = x;
      miny = maxy = y;
    } else {
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
      if (y < miny) miny = y;
      if (y > maxy) maxy = y;
    }
  }
  return maxx >= (double)r->x - slack && minx <= (double)(r->x + r->w) + slack &&
         maxy >= (double)r->y - slack && miny <= (double)(r->y + r->h) + slack;
}

/** The state a chunk's own commands open: the map a draw sits behind, and how deep it is. The
 *  walk boxes a chunk through the same pushes (box_range), so culling a damaged run and boxing a
 *  run must place a draw where it lands after them, not where its untransformed box sits. */
typedef struct {
  CompMatrix stack[COMP_WALK_STATES];
  int depth;
  CompMatrix rel;
} ScenePushState;

static void scene_pushes_begin(ScenePushState *st) {
  st->depth = 0;
  st->rel = comp_matrix_identity();
}

/** Steps over one command: a transform multiplies what comes after it, and every other push and
 *  its pop leave the map as they found it. Answers whether the command opens or closes state. */
static void scene_pushes_step(ScenePushState *st, const CompCmdView *v) {
  switch (v->kind) {
    case COMP_CMD_TRANSFORM:
      if (st->depth < COMP_WALK_STATES) st->stack[st->depth++] = st->rel;
      st->rel = comp_matrix_mul(st->rel, v->matrix);
      break;
    case COMP_CMD_CLIP:
    case COMP_CMD_CLIP_ROUND:
    case COMP_CMD_CLIP_SHAPED:
    case COMP_CMD_EFFECT:
      if (st->depth < COMP_WALK_STATES) st->stack[st->depth++] = st->rel;
      break;
    case COMP_CMD_MASK:
    case COMP_CMD_PERSPECTIVE:
      if (v->op == 0) {
        if (st->depth < COMP_WALK_STATES) st->stack[st->depth++] = st->rel;
      } else if (v->op == 2 && st->depth > 0) {
        st->rel = st->stack[--st->depth];
      }
      break;
    case COMP_CMD_POP:
      if (st->depth > 0) st->rel = st->stack[--st->depth];
      break;
    default:
      break;
  }
}

/** Grows a box in the chunk's space by a command's own box, which sits behind `m`. */
static void scene_box_through(double *bx, double *by, double *ex, double *ey, int *have,
                              const CompCmdView *v, const CompMatrix *m) {
  const double px[4] = {v->x, v->x + v->w, v->x + v->w, v->x};
  const double py[4] = {v->y, v->y, v->y + v->h, v->y + v->h};
  double x0 = 0, y0 = 0, x1 = 0, y1 = 0;
  for (int i = 0; i < 4; i++) {
    double x = m->m[0] * px[i] + m->m[4] * py[i] + m->m[12];
    double y = m->m[1] * px[i] + m->m[5] * py[i] + m->m[13];
    if (i == 0) {
      x0 = x1 = x;
      y0 = y1 = y;
    } else {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (!*have) {
    *bx = x0;
    *by = y0;
    *ex = x1;
    *ey = y1;
    *have = 1;
  } else {
    if (x0 < *bx) *bx = x0;
    if (y0 < *by) *by = y0;
    if (x1 > *ex) *ex = x1;
    if (y1 > *ey) *ey = y1;
  }
}

/** The sub-chunk a damaged chunk's command run [start, end) is built as: the run's own box in
 *  the chunk's page space, and the damage rectangle appended to its clips. Answers 0 when the
 *  chunk has no clip slot left for the rectangle (the caller builds the chunk whole). */
static int scene_run_make(CompWalkChunk *sub, const GpuCmdSource *src, const CompWalkChunk *c,
                          int start, int end, const CompRect *r) {
  if (c->clip_count >= COMP_WALK_CLIPS) return 0;
  *sub = *c;
  sub->first = c->first + start;
  sub->count = end - start;
  int have = 0;
  double bx = 0, by = 0, ex = 0, ey = 0;
  ScenePushState st;
  scene_pushes_begin(&st);
  for (int j = start; j < end; j++) {
    CompCmdView cv;
    memset(&cv, 0, sizeof(cv));
    if (src->walk.view(src->ctx, c->list_id, c->first + j, &cv) == 0) return -1;
    if (cv.boxed && cv.w > 0 && cv.h > 0) {
      scene_box_through(&bx, &by, &ex, &ey, &have, &cv, &st.rel);
    } else if (cv.kind == COMP_CMD_DRAW) {
      have = 0;
      break;
    }
    scene_pushes_step(&st, &cv);
  }
  if (have) {
    sub->bx = bx;
    sub->by = by;
    sub->bw = ex - bx;
    sub->bh = ey - by;
    sub->full = 0;
  }
  CompWalkClip *cl = &sub->clips[sub->clip_count++];
  memset(cl, 0, sizeof(*cl));
  cl->x = r->x;
  cl->y = r->y;
  cl->w = r->w;
  cl->h = r->h;
  cl->transforms = c->transforms;
  return 1;
}

/** Whether a run's commands hold a backdrop filter, following the recorded layers it draws: a
 *  backdrop inside a layer is just as impossible for an isolated raster to reproduce, since the run
 *  would draw the layer's retained pixels rather than the scene behind the element. Such a group's
 *  pixels are the frame behind it, which a run rastered on its own does not have, so the frame
 *  keeps its replay instead. */
static int scene_run_has_backdrop(const CompWalkChunk *c, int start, int end) {
  if (start < 0 || end <= start) return 0;
  SceneList list = scene_list(c->list_id);
  if (list.src == NULL) return 1;
  return scene_range_has_backdrop(list, (size_t)c->first + (size_t)start,
                                  (size_t)c->first + (size_t)end, 0);
}

/** Rasters a damaged chunk's run for the host (one job per run of declined commands), clipped to
 *  the rectangle it was cut for. Answers 1 built, 0 the frame must fall back whole. */
static int scene_run_fallback(GpuScene *s, GpuRasterDevice *dev, const GpuHostHooks *hooks,
                              const GpuCmdSource *src, const CompWalkChunk *c, int start, int end,
                              const CompRect *r, int pw, int ph) {
  if (start < 0 || end <= start) return 1;
  // A run holding a backdrop filter cannot be rastered apart from the frame behind it.
  if (scene_run_has_backdrop(c, start, end)) return 0;
  CompWalkChunk sub;
  int made = scene_run_make(&sub, src, c, start, end, r);
  if (made == 0) return 0;
  if (made < 0) return 0;
  if (hooks == NULL || hooks->fallback_raster_batch == NULL) return 0;
  return hooks->fallback_raster_batch(hooks->ctx, s, dev, &sub, pw, ph) ? 1 : 0;
}

/** Builds one chunk of a damage-limited frame, one damaged rectangle at a time: the chunk's
 *  commands are cut into runs whose own boxes meet a rectangle, each run lowered on its own (with
 *  the rectangle added to its clips), and the runs that can't be lowered are merged into one
 *  host raster per contiguous stretch — a canvas forces the fallback inside its own rectangle,
 *  the primitives beside it still reach the GPU, and a frame doesn't pay a job per run. Answers
 *  1 built, 0 the frame must fall back whole, 2 this chunk can't be split (the caller builds it
 *  whole). */
#define SCENE_DAMAGE_SLACK 256.0
static int scene_chunk_damaged(GpuScene *s, GpuRasterDevice *dev, const GpuHostHooks *hooks,
                               const GpuCmdSource *src, const CompWalkChunk *c, const CompRect *dmg,
                               int dmg_n, int pw, int ph) {
  for (int d = 0; d < dmg_n; d++) {
    int run_start = -1;
    int pending_lo = -1, pending_hi = -1;
    ScenePushState st;
    scene_pushes_begin(&st);
    for (int k = 0; k <= c->count; k++) {
      int meets = 0;
      CompCmdView v;
      memset(&v, 0, sizeof(v));
      if (k < c->count) {
        if (src->walk.view(src->ctx, c->list_id, c->first + k, &v) == 0) return 0;
        // A run never starts or ends inside state its own commands opened: a fallback replays the
        // run alone, so a transform, clip or group must sit whole in one run. A draw is culled
        // where it lands, through the pushes open around it (as the walk boxes a chunk).
        CompMatrix at = comp_matrix_mul(c->m, st.rel);
        meets = st.depth > 0 || scene_cmd_meets(&v, &at, &dmg[d], SCENE_DAMAGE_SLACK);
      }
      if (meets && run_start < 0) run_start = k;
      if ((meets && k != c->count) || run_start < 0) {
        if (k < c->count) scene_pushes_step(&st, &v);
        continue;
      }
      // A run [run_start, k) meets this rectangle: lower it, or hold it for one merged raster.
      CompWalkChunk sub;
      int made = scene_run_make(&sub, src, c, run_start, k, &dmg[d]);
      if (made < 0) return 0;
      if (made == 0) {
        if (!scene_run_fallback(s, dev, hooks, src, c, pending_lo, pending_hi, &dmg[d], pw, ph)) {
          return 0;
        }
        return 2;
      }
      // Paint order: what couldn't be lowered before this run is rastered first, so it stays
      // under the run's draws instead of being appended after them.
      if (!scene_run_fallback(s, dev, hooks, src, c, pending_lo, pending_hi, &dmg[d], pw, ph)) {
        return 0;
      }
      pending_lo = pending_hi = -1;
      if (!scene_chunk_gpu(s, &sub, pw, ph)) {
        pending_lo = run_start;
        pending_hi = k;
      }
      if (k < c->count) scene_pushes_step(&st, &v);
      run_start = -1;
    }
    if (!scene_run_fallback(s, dev, hooks, src, c, pending_lo, pending_hi, &dmg[d], pw, ph)) {
      return 0;
    }
    if (pending_lo >= 0 && c->clip_count >= COMP_WALK_CLIPS) return 2;
  }
  return 1;
}


int gpu_scene_build(GpuScene *s, GpuRasterDevice *dev, const GpuHostHooks *hooks, double scale,
                    int pw, int ph, uint32_t background) {
  g_hooks = hooks;
  g_device = dev;
  g_group_bytes = 0;
  g_backdrop_declined = 0;
  memset(g_group_depth_bytes, 0, sizeof(g_group_depth_bytes));
  const char *budget_kb = getenv("NATIVE_GPU_GROUP_BUDGET_KB");
  if (budget_kb != NULL) {
    long kb = strtol(budget_kb, NULL, 10);
    if (kb > 0) g_group_budget_bytes = (size_t)kb * 1024u;
  }
  g_scene_seq++;
  gpu_scene_reset(s);
  s->depth = 0;
  if (s->fallbacks == NULL) {
    s->fallbacks = (GpuFallbackSpan *)calloc(GPU_SCENE_MAX_FALLBACKS, sizeof(GpuFallbackSpan));
    if (s->fallbacks == NULL) return 0;
  }
  s->scale = scale;
  s->pw = pw;
  s->ph = ph;
  s->background = background;

  if (!g_gpu_atlas_ready) {
    gpu_atlas_init(&g_gpu_atlas);
    g_gpu_atlas_ready = 1;
  }
  // The triple buffer guarantees the GPU has finished the frames at or below N - 3, so a page
  // that frame last used can be reset.
  uint64_t seq = dev != NULL ? dev->ops->frame_seq(dev->impl) : ++g_gpu_atlas_seq;
  gpu_atlas_begin_frame(&g_gpu_atlas, seq);
  gpu_atlas_completed(&g_gpu_atlas, seq > GPU_RING_SLOTS ? seq - GPU_RING_SLOTS : 0);
  g_gpu_text_on = g_gpu_atlas_ready && (dev == NULL || dev->ops->glyphs_available(dev->impl));

  // Slot 0: the uniform device scale. A fallback image stores its device-space box in this slot's
  // local units, so the same scale maps it back to exactly those device pixels.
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
  // A page the nested walk can't split (an opacity group over several chunks, a filter group)
  // still gives a paint-ordered chunk list from the grouped walk; chunks holding state replay
  // through the fallback bridge, and the rest can use GPU primitives.
  const GpuCmdSource *src = hooks != NULL && hooks->chunk_source != NULL
                                ? hooks->chunk_source(hooks->ctx)
                                : NULL;
  if (src == NULL) return 0;
  // The source's context belongs to its walk callbacks as well as to its command callbacks: a
  // host that reads its display list through it gets NULL here if it is not passed on.
  int dmg_profile = getenv("NATIVE_DAMAGE_PROFILE") != NULL;
  double t_walk = 0, t_scene = 0, t_fb = 0, t_flush = 0;
  double t0 = dmg_profile ? (double)clock() / (double)CLOCKS_PER_SEC * 1000.0 : 0;
  int nested_walk = comp_walk_nested(&src->walk, src->ctx, scale, &walk);
  if (!nested_walk && gpu_raster_stats()) {
    fprintf(stderr, "native: gpu_raster_decline: walk=grouped\n");
  }
  if (!nested_walk && !(compositor_grouped_fallback() &&
                        comp_walk_grouped(&src->walk, src->ctx, scale, &walk))) return 0;
  if (dmg_profile) t_walk = (double)clock() / (double)CLOCKS_PER_SEC * 1000.0 - t0;
  // A damage-limited frame builds its chunks one damaged rectangle at a time: a canvas that must
  // be rastered then stays inside its own rectangle instead of dragging the primitives beside it
  // through the fallback with it.
  CompRect dmg[16];
  int dmg_n = hooks != NULL && hooks->damage_rects != NULL
                  ? hooks->damage_rects(hooks->ctx, dmg, 16)
                  : 0;
  int ok = 1;
  for (int i = 0; i < walk.count; i++) {
    const CompWalkChunk *c = &walk.chunks[i];
    if (c->count <= 0) continue;
    double tc = dmg_profile ? (double)clock() / (double)CLOCKS_PER_SEC * 1000.0 : 0;
    if (dmg_n > 0) {
      int built = scene_chunk_damaged(s, dev, hooks, src, c, dmg, dmg_n, pw, ph);
      if (dmg_profile) t_scene += (double)clock() / (double)CLOCKS_PER_SEC * 1000.0 - tc;
      if (built == 0) {
        ok = 0;
        break;
      }
      if (built == 1) continue;
      // 2: this chunk can't carry the split (no clip slot); build it whole, as below.
    }
    if (scene_chunk_gpu(s, c, pw, ph)) {
      if (dmg_profile) t_scene += (double)clock() / (double)CLOCKS_PER_SEC * 1000.0 - tc;
      continue;
    }
    if (dmg_profile) {
      t_scene += (double)clock() / (double)CLOCKS_PER_SEC * 1000.0 - tc;
      tc = (double)clock() / (double)CLOCKS_PER_SEC * 1000.0;
    }
    if (gpu_raster_stats()) {
      fprintf(stderr, "native: gpu_raster_decline: list=%d first=%d reason=%s kind=%d\n",
              c->list_id, c->first, g_scene_decline_reason != NULL ? g_scene_decline_reason : "replay",
              g_scene_decline_kind);
    }
    // A backdrop the pass refused, or one in a chunk it refused before reaching the backdrop
    // (for the chunk's transform, a mask split or a full table), is not something a chunk's own
    // raster can replace: the span would paint the element over nothing. The frame keeps its
    // replay instead.
    if (!g_backdrop_declined && scene_chunk_has_backdrop(c)) g_backdrop_declined = 1;
    int fb_ok = !g_backdrop_declined && hooks != NULL && hooks->fallback_raster_batch != NULL &&
                hooks->fallback_raster_batch(hooks->ctx, s, dev, c, pw, ph);
    if (dmg_profile) t_fb += (double)clock() / (double)CLOCKS_PER_SEC * 1000.0 - tc;
    if (!fb_ok) {
      ok = 0;
      break;
    }
  }
  if (!ok) {
    if (hooks != NULL && hooks->fallback_cancel != NULL) hooks->fallback_cancel(hooks->ctx, s);
    g_hooks = NULL;
    g_device = NULL;
    return 0;
  }
  double tf = dmg_profile ? (double)clock() / (double)CLOCKS_PER_SEC * 1000.0 : 0;
  int flushed = hooks == NULL || hooks->fallback_flush == NULL ||
                hooks->fallback_flush(hooks->ctx, s, dev);
  if (dmg_profile) t_flush = (double)clock() / (double)CLOCKS_PER_SEC * 1000.0 - tf;
  if (dmg_profile) {
    fprintf(stderr, "native: sceneprof chunks=%d walk=%.3f scene=%.3f fallback=%.3f flush=%.3f\n",
            walk.count, t_walk, t_scene, t_fb, t_flush);
  }
  g_hooks = NULL;
  g_device = NULL;
  if (!flushed) return 0;
  // A test hook for the cancellation paths: a frame that fails after its fallback rasters landed
  // (an atlas upload or the draw can do that). The textures are cached before the cancel, which
  // must give them back.
  if (dev != NULL && getenv("NATIVE_GPU_RASTER_FAIL_AFTER_INSTALL") != NULL) return 0;
  if (dev != NULL) {
    for (int kind = 0; kind < 2; kind++) {
      int px = gpu_atlas_pixel_size(kind);
      for (int page = 0; page < 8; page++) {
        GpuAtlasRect rect;
        const uint8_t *pixels = NULL;
        size_t stride = 0;
        if (!gpu_atlas_take_upload(&g_gpu_atlas, kind, page, &rect, &pixels, &stride)) continue;
        int pw = 0, ph = 0;
        gpu_atlas_page_dims(&g_gpu_atlas, kind, page, &pw, &ph);
        const uint8_t *src_px = pixels + (size_t)rect.y * stride + (size_t)rect.x * (size_t)px;
        if (!dev->ops->atlas_upload(dev->impl, kind, page, pw, ph, rect.x, rect.y, rect.w, rect.h,
                                    src_px, (int)stride)) {
          return 0;
        }
      }
    }
  }
  return 1;
}
