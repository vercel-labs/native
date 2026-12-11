// The GPU scene seam's cross-compile witness: compositor/gpu_scene.c must build and run with no
// Metal, CoreText, CoreGraphics or host display list in sight, only the interfaces in
// compositor/gpu_device.h and a host that answers them.
//
// The command struct below is the host's own, duck-typed: the lowering reads its named fields
// exactly as macos.m's and linux.c's commands are read, so a platform type slipping back into the
// shared file (a CoreText line, an MTLTexture, a g_root) fails to compile here on every OS.

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum {
  CMD_FILL = 0, CMD_TEXT = 1, CMD_CLIP = 2, CMD_UNCLIP = 3, CMD_RING = 4, CMD_IMAGE = 5,
  CMD_FILL_ROUND = 6, CMD_RING_ROUND = 7, CMD_CLIP_ROUND = 8,
  CMD_GRADIENT_LINEAR = 9, CMD_GRADIENT_RADIAL = 10, CMD_CANVAS = 11,
  CMD_SHADOW = 12, CMD_SHADOW_INSET = 13, CMD_TEXT_SHADOW = 14, CMD_TRANSFORM = 15,
  CMD_GRADIENT_CONIC = 16, CMD_POLY = 17, CMD_CLIP_POLY = 18, CMD_LINE = 19,
  CMD_EFFECT_PUSH = 20, CMD_EFFECT_POP = 21, CMD_CLIP_ELLIPSE = 22, CMD_CLIP_SHAPE = 23,
  CMD_MASK_PUSH = 24, CMD_MASK_SPLIT = 25, CMD_MASK_POP = 26,
  CMD_PERSPECTIVE_PUSH = 27, CMD_PERSPECTIVE_POP = 28,
  CMD_LAYER_REF = 29, CMD_VIDEO = 30,
};
#define CMD_PK_SCROLL 8

/** The host's command, as the scene lowering reads it. */
typedef struct {
  int kind;
  int32_t serial, pkind, layer, handle, image;
  double x, y, w, h, radius, line_width, line_height, size, weight;
  double sx, sy, sw, sh;
  double r[8];
  double p0, p1, p2, p3;
  double dx, dy, blur, letter, word;
  int smooth;
  uint32_t color, shadow_color, emphasis, emphasis_color;
  double q[8];
  int alpha_override, skip_backdrop;
  double alpha;
  char *text;
  size_t len;
} Cmd;

enum { FK_BLUR = 0, FK_OPACITY = 1 };
typedef struct { int kind; double a; } FilterOp;
typedef struct {
  double alpha;
  int count;
  FilterOp ops[16];
  int bcount;
  int blend;
} EffectSpec;
static inline void effect_spec_parse(EffectSpec *s, const char *text) {
  (void)text;
  memset(s, 0, sizeof(*s));
}


#include "compositor/gpu_atlas.c"
#include "compositor/gpu_scene.c"
#include "compositor/gpu_vulkan.h"
#include "compositor/vulkan.h"

// The first-pixels witness: a display list of solid fills lowers to quads the Vulkan device draws,
// a text chunk falls back to a host raster the device keeps in its fallback cache, and a primitive
// the device cannot encode makes it answer "replay" rather than paint a partial frame. Pixels are
// read back from the Vulkan target on lavapipe and compared with the colours the list named.

static int failures;
static void check(const char *name, int ok) {
  if (!ok) failures++;
  printf("%s %s\n", ok ? "ok  " : "FAIL", name);
}

static Cmd g_cmds[8];
static int g_cmd_count;
static int g_walk_boxes;
static uint32_t g_background = 0x203040ffu;

static size_t list_count_cb(void *ctx, int list_id) {
  (void)ctx;
  return list_id < 0 ? (size_t)g_cmd_count : 0;
}

static int walk_count(void *ctx, int list_id) {
  (void)ctx;
  return list_id < 0 ? g_cmd_count : 0;
}

static int walk_view(void *ctx, int list_id, int index, CompCmdView *out) {
  (void)ctx;
  if (list_id >= 0 || index >= g_cmd_count) return 0;
  memset(out, 0, sizeof(*out));
  out->kind = COMP_CMD_DRAW;
  out->x = (int)g_cmds[index].x;
  out->y = (int)g_cmds[index].y;
  out->w = (int)g_cmds[index].w;
  out->h = (int)g_cmds[index].h;
  out->boxed = 1;
  g_walk_boxes++;
  return 1;
}

static const void *cmd_at(void *ctx, int list_id, size_t index) {
  (void)ctx;
  if (list_id >= 0 || index >= (size_t)g_cmd_count) return NULL;
  return &g_cmds[index];
}

static int list_count(void *ctx) {
  (void)ctx;
  return 0;
}

static const GpuCmdSource *chunk_source(void *ctx) {
  static GpuCmdSource source = { { walk_count, walk_view }, list_count, cmd_at, list_count_cb,
                                 NULL };
  source.ctx = ctx;
  return &source;
}

static int text_emit_line(void *ctx, GpuTextLine *line, const void *cmd) {
  (void)ctx;
  (void)line;
  (void)cmd;
  return -1; // this device has no glyphs yet, so the line stays on the host's raster
}

/** The test's host raster: a solid block in the span's device region, cached by key. */
static int fallback_raster(void *ctx, GpuScene *scene, GpuRasterDevice *dev,
                           const CompWalkChunk *chunk, int pw, int ph) {
  (void)ctx;
  (void)pw;
  (void)ph;
  if (dev == NULL || chunk == NULL || chunk->count <= 0) return 0;
  const Cmd *c = &g_cmds[chunk->first];
  int x = (int)c->x, y = (int)c->y, w = (int)c->w, h = (int)c->h;
  if (w <= 0 || h <= 0) return 1;
  uint64_t key = 0x9e3779b97f4a7c15ull ^ ((uint64_t)x << 32) ^ ((uint64_t)y << 16) ^
                 ((uint64_t)w << 8) ^ (uint64_t)h;
  int fx = 0, fy = 0, fw = 0, fh = 0;
  int tex = dev->ops->fallback_lookup(dev->impl, key, &fx, &fy, &fw, &fh);
  if (tex < 0) {
    unsigned char *rgba = (unsigned char *)malloc((size_t)w * (size_t)h * 4u);
    if (rgba == NULL) return 0;
    // Premultiplied green at full alpha, in the RGBA order gpu_device.h names.
    for (int i = 0; i < w * h; i++) {
      rgba[i * 4 + 0] = 0;
      rgba[i * 4 + 1] = 200;
      rgba[i * 4 + 2] = 0;
      rgba[i * 4 + 3] = 255;
    }
    tex = dev->ops->fallback_texture(dev->impl, key, rgba, w, h, x, y);
    free(rgba);
    if (tex < 0) return 0;
    fx = x;
    fy = y;
    fw = w;
    fh = h;
  }
  if (!gpu_scene_place_image(scene, fx, fy, fw, fh, tex, chunk->alpha)) return 0;
  gpu_scene_note_fallback_span(scene, chunk, key, (CompRect){fx, fy, fw, fh});
  return 1;
}

static int fallback_flush(void *ctx, GpuScene *scene, GpuRasterDevice *dev) {
  (void)ctx;
  (void)scene;
  (void)dev;
  return 1;
}

static void fallback_cancel(void *ctx, GpuScene *scene) {
  (void)ctx;
  (void)scene;
}

static const GpuHostHooks kHooks = {
  NULL, NULL, chunk_source, text_emit_line, NULL, NULL, NULL, NULL, fallback_raster,
  fallback_flush, fallback_cancel,
};

typedef struct {
  unsigned char r, g, b, a;
} Rgba;

static int read_pixel(GpuRasterDevice *dev, int pw, int ph, int x, int y, Rgba *out) {
  static unsigned char rgba[2048 * 1024 * 4];
  if (pw <= 0 || ph <= 0 || pw > 2048 || ph > 1024) return 0;
  if (!dev->ops->readback(dev->impl, -1, rgba, pw * 4)) return 0;
  if (x < 0 || y < 0 || x >= pw || y >= ph) return 0;
  const unsigned char *p = rgba + ((size_t)y * (size_t)pw + (size_t)x) * 4u;
  out->r = p[0];
  out->g = p[1];
  out->b = p[2];
  out->a = p[3];
  return 1;
}

static int draw(GpuRasterDevice *dev, GpuScene *scene, int pw, int ph) {
  if (!dev->ops->begin_frame(dev->impl)) return 0;
  dev->ops->fallback_begin_frame(dev->impl);
  if (!gpu_scene_build(scene, dev, &kHooks, 1.0, pw, ph, g_background)) {
    dev->ops->cancel_frame(dev->impl);
    if (kHooks.fallback_cancel != NULL) kHooks.fallback_cancel(NULL, scene);
    return 0;
  }
  if (!dev->ops->draw_scene(dev->impl, scene, -1, pw, ph)) {
    dev->ops->cancel_frame(dev->impl);
    if (kHooks.fallback_cancel != NULL) kHooks.fallback_cancel(NULL, scene);
    return 0;
  }
  dev->ops->end_frame(dev->impl);
  dev->ops->fallback_end_frame(dev->impl);
  return 1;
}

int main(void) {
  CompBackend *backend = comp_vulkan_backend(32, 24, NULL, 0);
  if (backend == NULL) {
    printf("skip: no usable Vulkan device (set NATIVE_GPU_RASTER=1 with lavapipe)\n");
    return 0;
  }
  GpuRasterDevice *dev = gpu_vulkan_create(backend);
  check("the Vulkan raster device is created", dev != NULL);
  if (dev == NULL) {
    backend->vt->destroy(backend);
    return 1;
  }
  GpuScene scene;
  gpu_scene_init(&scene);

  // Three solid fills, in paint order, over the frame's background.
  g_cmd_count = 3;
  memset(g_cmds, 0, sizeof(g_cmds));
  g_cmds[0].kind = CMD_FILL; g_cmds[0].x = 2; g_cmds[0].y = 2; g_cmds[0].w = 12; g_cmds[0].h = 10;
  g_cmds[0].color = 0xff0000ffu; // red
  g_cmds[1].kind = CMD_FILL; g_cmds[1].x = 6; g_cmds[1].y = 6; g_cmds[1].w = 12; g_cmds[1].h = 10;
  g_cmds[1].color = 0x00ff00ffu; // green
  g_cmds[2].kind = CMD_FILL; g_cmds[2].x = 18; g_cmds[2].y = 4; g_cmds[2].w = 8; g_cmds[2].h = 6;
  g_cmds[2].color = 0x0000ffffu; // blue
  g_walk_boxes = 0;
  int drew = draw(dev, &scene, 32, 24);
  check("a frame of solid fills is encoded and drawn", drew);
  check("the walk lowered every fill without a fallback",
        drew && scene.fallback_count == 0 && g_walk_boxes > 0);
  Rgba px = {0, 0, 0, 0};
  int ok = read_pixel(dev, 32, 24, 4, 4, &px);
  check("the first fill's pixel is red", ok && px.r == 255 && px.g == 0 && px.b == 0 && px.a == 255);
  ok = read_pixel(dev, 32, 24, 12, 12, &px);
  check("the later fill paints over the first", ok && px.g == 255 && px.r == 0);
  ok = read_pixel(dev, 32, 24, 20, 6, &px);
  check("a fill beside them keeps its own colour", ok && px.b == 255 && px.r == 0);
  ok = read_pixel(dev, 32, 24, 30, 22, &px);
  check("untouched pixels keep the frame background", ok && px.r == 0x20 && px.g == 0x30 && px.b == 0x40);

  // A text chunk: no glyphs on this device, so the host rasters it and the device draws that
  // picture from its fallback cache.
  g_cmd_count = 1;
  memset(g_cmds, 0, sizeof(g_cmds));
  g_cmds[0].kind = CMD_TEXT;
  g_cmds[0].x = 4; g_cmds[0].y = 4; g_cmds[0].w = 16; g_cmds[0].h = 8;
  g_cmds[0].size = 12; g_cmds[0].weight = 400;
  g_cmds[0].text = (char *)"hi"; g_cmds[0].len = 2;
  g_cmds[0].color = 0xffffffffu;
  drew = draw(dev, &scene, 32, 24);
  check("a text chunk falls back and still draws", drew && scene.fallback_count == 1);
  ok = read_pixel(dev, 32, 24, 8, 6, &px);
  check("the fallback picture reaches the target", ok && px.r == 0 && px.g == 200 && px.b == 0);
  int entries = 0;
  size_t bytes = 0;
  gpu_vulkan_fallback_stats(dev, &entries, &bytes);
  check("the fallback cache holds the picture", entries == 1 && bytes > 0);

  // The same chunk again draws the kept texture, not a new one.
  drew = draw(dev, &scene, 32, 24);
  gpu_vulkan_fallback_stats(dev, &entries, &bytes);
  check("an unchanged fallback is reused from the cache", drew && entries == 1);
  ok = read_pixel(dev, 32, 24, 8, 6, &px);
  check("the reused picture still paints", ok && px.g == 200 && px.r == 0);

  // A box shadow is a primitive this encoder does not draw yet: the frame must replay rather than
  // paint a partial picture.
  g_cmd_count = 1;
  memset(g_cmds, 0, sizeof(g_cmds));
  g_cmds[0].kind = CMD_SHADOW;
  g_cmds[0].x = 4; g_cmds[0].y = 4; g_cmds[0].w = 16; g_cmds[0].h = 16;
  g_cmds[0].blur = 4;
  g_cmds[0].color = 0xff00ffffu;
  int began = dev->ops->begin_frame(dev->impl);
  int built = gpu_scene_build(&scene, dev, &kHooks, 1.0, 32, 24, g_background);
  int encoded = built ? dev->ops->draw_scene(dev->impl, &scene, -1, 32, 24) : -1;
  if (began && encoded == 0) dev->ops->cancel_frame(dev->impl);
  if (getenv("NATIVE_VK_DEBUG") != NULL) fprintf(stderr, "shadow: began=%d built=%d encoded=%d quads=%d draws=%d fallbacks=%d\n", began, built, encoded, scene.quad_count, scene.draw_count, scene.fallback_count);
  check("a box shadow declines instead of painting partly", began && encoded == 0);

  // A frame the device declines after the host rastered a fallback: the cache must still age the
  // textures out, or a run of declined frames would hold every picture it ever made.
  {
    int peak = 0;
    for (int i = 0; i < 80; i++) {
      char text[16];
      snprintf(text, sizeof(text), "fallback-%d", i);
      g_cmd_count = 1;
      memset(g_cmds, 0, sizeof(g_cmds));
      g_cmds[0].kind = CMD_TEXT;
      g_cmds[0].x = 4; g_cmds[0].y = 4; g_cmds[0].w = 16; g_cmds[0].h = 8;
      g_cmds[0].size = 12; g_cmds[0].weight = 400;
      g_cmds[0].text = text;
      g_cmds[0].len = strlen(text);
      g_cmds[0].color = 0xffffffffu;
      if (!dev->ops->begin_frame(dev->impl)) { peak = -1; break; }
      dev->ops->fallback_begin_frame(dev->impl);
      if (!gpu_scene_build(&scene, dev, &kHooks, 1.0, 32, 24, g_background)) {
        dev->ops->cancel_frame(dev->impl);
        dev->ops->fallback_end_frame(dev->impl);
        peak = -1;
        break;
      }
      if (scene.draw_count > 0) scene.draws[0].kind = GPU_BATCH_GRADIENT; // declined
      int encoded = dev->ops->draw_scene(dev->impl, &scene, -1, 32, 24);
      if (encoded == 1) dev->ops->end_frame(dev->impl);
      else dev->ops->cancel_frame(dev->impl);
      dev->ops->fallback_end_frame(dev->impl);
      gpu_vulkan_fallback_stats(dev, &entries, NULL);
      if (entries > peak) peak = entries;
    }
    check("declined frames age their fallback textures out", peak > 0 && peak <= 66);
  }

  // A solid quad under a fractional device clip: the encoder draws whole pixels, so truncating
  // the clip would move the fill and drop its edge coverage. The frame must replay instead.
  {
    static GpuTransform fx;
    memset(&fx, 0, sizeof(fx));
    fx.m[0] = 1.0f; fx.m[3] = 1.0f; fx.inv[0] = 1.0f; fx.inv[3] = 1.0f;
    fx.scale = 1.0f; fx.flags = GPU_XFORM_AXIS_ALIGNED;
    static GpuClip fc;
    memset(&fc, 0, sizeof(fc));
    fc.rect[0] = 4.0f; fc.rect[1] = 0.0f; fc.rect[2] = 10.5f; fc.rect[3] = 24.0f;
    static GpuQuad fq;
    memset(&fq, 0, sizeof(fq));
    fq.box[0] = 2.0f; fq.box[1] = 2.0f; fq.box[2] = 12.0f; fq.box[3] = 12.0f;
    fq.fill_color[0] = 1.0f; fq.fill_color[3] = 1.0f;
    fq.flags = GPU_QUAD_AXIS_FAST;
    static GpuDraw fd;
    fd.kind = GPU_BATCH_QUAD;
    fd.index = 0;
    GpuScene fs;
    gpu_scene_init(&fs);
    fs.transforms = &fx; fs.transform_count = 1;
    fs.clips = &fc; fs.clip_count = 1;
    fs.quads = &fq; fs.quad_count = 1;
    fs.draws = &fd; fs.draw_count = 1;
    fs.pw = 32; fs.ph = 24; fs.background = 0x203040ffu;
    int began = dev->ops->begin_frame(dev->impl);
    int encoded = dev->ops->draw_scene(dev->impl, &fs, -1, 32, 24);
    if (began && encoded == 0) dev->ops->cancel_frame(dev->impl);
    fs.transforms = NULL; fs.transform_count = 0;
    fs.clips = NULL; fs.clip_count = 0;
    fs.quads = NULL; fs.quad_count = 0;
    fs.draws = NULL; fs.draw_count = 0;
    check("a fractional clip declines instead of truncating the fill", began && encoded == 0);
  }

  // A clip edge a thousandth of a pixel off the grid: truncating it would still shift the fill,
  // so the frame must replay even though it is within a rounding tolerance.
  {
    static GpuTransform fx;
    memset(&fx, 0, sizeof(fx));
    fx.m[0] = 1.0f; fx.m[3] = 1.0f; fx.inv[0] = 1.0f; fx.inv[3] = 1.0f;
    fx.scale = 1.0f; fx.flags = GPU_XFORM_AXIS_ALIGNED;
    static GpuClip fc;
    memset(&fc, 0, sizeof(fc));
    fc.rect[0] = 4.0f; fc.rect[1] = 0.0f; fc.rect[2] = 10.019f; fc.rect[3] = 24.0f;
    static GpuQuad fq;
    memset(&fq, 0, sizeof(fq));
    fq.box[0] = 2.0f; fq.box[1] = 2.0f; fq.box[2] = 12.0f; fq.box[3] = 12.0f;
    fq.fill_color[0] = 1.0f; fq.fill_color[3] = 1.0f;
    fq.flags = GPU_QUAD_AXIS_FAST;
    static GpuDraw fd;
    fd.kind = GPU_BATCH_QUAD;
    fd.index = 0;
    GpuScene fs;
    gpu_scene_init(&fs);
    fs.transforms = &fx; fs.transform_count = 1;
    fs.clips = &fc; fs.clip_count = 1;
    fs.quads = &fq; fs.quad_count = 1;
    fs.draws = &fd; fs.draw_count = 1;
    fs.pw = 32; fs.ph = 24; fs.background = 0x203040ffu;
    int began = dev->ops->begin_frame(dev->impl);
    int encoded = began ? dev->ops->draw_scene(dev->impl, &fs, -1, 32, 24) : 0;
    if (encoded == 1) dev->ops->end_frame(dev->impl);
    else if (began) dev->ops->cancel_frame(dev->impl);
    fs.transforms = NULL; fs.transform_count = 0;
    fs.clips = NULL; fs.clip_count = 0;
    fs.quads = NULL; fs.quad_count = 0;
    fs.draws = NULL; fs.draw_count = 0;
    check("a clip a thousandth of a pixel off the grid declines", encoded == 0);
  }

  // A texture is defined even where nothing was uploaded: destroy one that held red, make a new
  // one of the same size (the slab hands the same memory back) and upload only a corner. The rest
  // must read as transparent black, never the previous texture's pixels, and an upload whose
  // source rect falls outside the caller's buffer must be ignored.
  {
    int a = backend->vt->tex_create(backend, 8, 8);
    check("a texture for the stale-memory check is created", a >= 0);
    if (a >= 0) {
      unsigned char red[8 * 8 * 4];
      for (int i = 0; i < 8 * 8; i++) {
        red[i * 4 + 0] = 255; red[i * 4 + 1] = 0; red[i * 4 + 2] = 0; red[i * 4 + 3] = 255;
      }
      backend->vt->tex_upload(backend, a, (CompRect){0, 0, 8, 8}, red, 8 * 4);
      backend->vt->tex_destroy(backend, a);
      int b2 = backend->vt->tex_create(backend, 8, 8);
      check("a reused texture slot is bounded to the new size", b2 >= 0);
      if (b2 >= 0) {
        unsigned char green[2 * 2 * 4];
        for (int i = 0; i < 4; i++) {
          green[i * 4 + 0] = 0; green[i * 4 + 1] = 255; green[i * 4 + 2] = 0; green[i * 4 + 3] = 255;
        }
        backend->vt->tex_upload(backend, b2, (CompRect){0, 0, 2, 2}, green, 2 * 4);
        unsigned char out[8 * 8 * 4];
        int got = backend->vt->readback(backend, b2, (CompRect){0, 0, 8, 8}, out, 8 * 4);
        const unsigned char *corner = out + ((size_t)0 * 8 + 0) * 4u;
        const unsigned char *rest = out + ((size_t)4 * 8 + 4) * 4u;
        check("an uploaded corner holds its pixels", got && corner[1] == 255 && corner[0] == 0);
        check("a texture never shows the previous contents where nothing was uploaded",
              got && rest[0] == 0 && rest[1] == 0 && rest[2] == 0 && rest[3] == 0);
        unsigned char thing[4 * 4 * 4];
        memset(thing, 0xab, sizeof(thing));
        backend->vt->tex_upload(backend, b2, (CompRect){-1048576, 0, 4, 4}, thing, 4 * 4);
        got = backend->vt->readback(backend, b2, (CompRect){0, 0, 8, 8}, out, 8 * 4);
        check("an upload far outside the buffer leaves the texture alone",
              got && corner[1] == 255 && rest[0] == 0 && rest[1] == 0);
        backend->vt->tex_destroy(backend, b2);
      }
    }
  }

  // An upload bigger than the staging ring still lands: shrink the ring for a second backend
  // (NATIVE_VK_TEST_UPLOAD_BYTES) and push a 64x64 picture through it.
  {
    setenv("NATIVE_VK_TEST_UPLOAD_BYTES", "4096", 1);
    CompBackend *small = comp_vulkan_backend(64, 64, NULL, 0);
    unsetenv("NATIVE_VK_TEST_UPLOAD_BYTES");
    check("a backend with a tiny staging ring is created", small != NULL);
    if (small != NULL) {
      int tex = small->vt->tex_create(small, 64, 64);
      check("a texture for the oversize upload is created", tex >= 0);
      if (tex >= 0) {
        unsigned char *pic = (unsigned char *)malloc(64 * 64 * 4u);
        if (pic != NULL) {
          for (int i = 0; i < 64 * 64; i++) {
            pic[i * 4 + 0] = 0; pic[i * 4 + 1] = 220; pic[i * 4 + 2] = 40; pic[i * 4 + 3] = 255;
          }
        }
        if (pic != NULL) small->vt->tex_upload(small, tex, (CompRect){0, 0, 64, 64}, pic, 64 * 4);
        unsigned char out[64 * 64 * 4];
        int got = pic != NULL &&
                  small->vt->readback(small, tex, (CompRect){0, 0, 64, 64}, out, 64 * 4);
        const unsigned char *centre = out + ((size_t)32 * 64 + 32) * 4u;
        check("an upload larger than the staging ring still lands",
              got && centre[0] == 0 && centre[1] == 220 && centre[2] == 40 && centre[3] == 255);
        free(pic);
      }
      small->vt->destroy(small);
    }
  }

  gpu_scene_destroy(&scene);
  gpu_vulkan_destroy(dev);
  backend->vt->destroy(backend);
  printf(failures == 0 ? "all passed\n" : "%d failed\n", failures);
  return failures == 0 ? 0 : 1;
}
