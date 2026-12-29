// The GPU scene seam's cross-compile witness: compositor/gpu_scene.c must build and run with no
// Metal, CoreText, CoreGraphics or host display list in sight, only the interfaces in
// compositor/gpu_device.h and a host that answers them.
//
// The command struct below is the host's own, duck-typed: the lowering reads its named fields
// exactly as macos.m's and linux.c's commands are read, so a platform type slipping back into the
// shared file (a CoreText line, an MTLTexture, a g_root) fails to compile here on every OS.

#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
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
  // The host's own format, as far as the scene reads it here: alpha, blend, the filter count and
  // the backdrop count, so a seam test can carry a real backdrop chain.
  memset(s, 0, sizeof(*s));
  s->alpha = 1;
  if (text == NULL) return;
  const char *q = text;
  char *end;
  s->alpha = strtod(q, &end);
  if (end == q) return;
  q = end;
  s->blend = (int)strtol(q, &end, 10);
  if (end == q) return;
  q = end;
  s->count = (int)strtol(q, &end, 10);
  if (end == q) return;
  q = end;
  for (int i = 0; i < s->count && i < 16; i++) {
    for (int k = 0; k < 6; k++) { (void)strtod(q, &end); if (end == q) return; q = end; }
  }
  int bc = (int)strtol(q, &end, 10);
  if (end == q) return;
  s->bcount = bc < 0 ? -bc : bc;
}

#include "compositor/gpu_atlas.c"
#include "compositor/gpu_scene.c"

typedef struct {
  int ctx_calls;
  int fallback_calls;
} SeamHost;

static SeamHost g_seam_host;
static Cmd g_seam_cmd;
/** How many commands the harness display list holds: 0 makes a truly empty frame. */
static int g_seam_count = 1;

static int seam_walk_count(void *ctx, int list_id) {
  // The walk's callbacks read the host's state through the context the scene passes on: a NULL
  // here means the scene dropped GpuCmdSource.ctx.
  if (ctx != &g_seam_host) return 0;
  g_seam_host.ctx_calls++;
  return list_id < 0 ? g_seam_count : 0;
}

static int seam_walk_view(void *ctx, int list_id, int index, CompCmdView *out) {
  if (ctx != &g_seam_host || list_id >= 0 || index >= (size_t)g_seam_count) return 0;
  memset(out, 0, sizeof(*out));
  out->kind = COMP_CMD_DRAW;
  out->x = 0;
  out->y = 0;
  out->w = 16;
  out->h = 16;
  out->boxed = 1;
  return 1;
}

// A recorded layer the root list may reference: the backdrop scan has to follow the reference to
// find a backdrop the chunk's own raster could never reproduce.
static Cmd g_seam_layer_cmds[8];
static int g_seam_layer_n = 0;
static int g_seam_lists = 0;

static size_t seam_cmd_count_cb(void *ctx, int list_id) {
  if (ctx != &g_seam_host) return 0;
  if (list_id < 0) return (size_t)g_seam_count;
  if (list_id == 0 && g_seam_lists > 0) return (size_t)g_seam_layer_n;
  return 0;
}

static const void *seam_cmd_at(void *ctx, int list_id, size_t index) {
  if (ctx != &g_seam_host) return NULL;
  if (list_id < 0) return index < (size_t)g_seam_count ? &g_seam_cmd : NULL;
  if (list_id == 0 && g_seam_lists > 0 && index < (size_t)g_seam_layer_n) {
    return &g_seam_layer_cmds[index];
  }
  return NULL;
}

static int seam_list_count(void *ctx) {
  (void)ctx;
  return g_seam_lists;
}

static const GpuCmdSource *seam_chunk_source(void *ctx) {
  static GpuCmdSource source = { { seam_walk_count, seam_walk_view }, seam_list_count,
                                 seam_cmd_at, seam_cmd_count_cb, NULL };
  source.ctx = ctx;
  return &source;
}

static int seam_image_texture(void *ctx, int id, int *w, int *h) {
  (void)id;
  if (ctx != &g_seam_host) return -1;
  *w = 8;
  *h = 8;
  return 1;
}

static int seam_canvas_texture(void *ctx, const void *cmd, CompRect *src, int *flags) {
  (void)cmd;
  if (ctx != &g_seam_host) return -1;
  *src = (CompRect){0, 0, 16, 16};
  *flags = 0;
  return 7;
}

static int seam_video_texture(void *ctx, GpuRasterDevice *dev, const void *cmd, int *w, int *h) {
  (void)dev;
  (void)cmd;
  if (ctx != &g_seam_host) return -1;
  *w = 8;
  *h = 8;
  return 1;
}

static int seam_fallback_raster(void *ctx, GpuScene *scene, GpuRasterDevice *dev,
                                const CompWalkChunk *chunk, int pw, int ph) {
  (void)scene;
  (void)dev;
  (void)pw;
  (void)ph;
  if (ctx != &g_seam_host || chunk == NULL || chunk->count <= 0) return 0;
  g_seam_host.fallback_calls++;
  return 1;
}

static const GpuHostHooks kNoMediaHooks = {
  &g_seam_host, NULL, seam_chunk_source, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
};

static const GpuHostHooks kMediaHooks = {
  &g_seam_host, NULL, seam_chunk_source, NULL, seam_image_texture, seam_canvas_texture,
  seam_video_texture, NULL, NULL, NULL, NULL,
};

static const GpuHostHooks kFallbackHooks = {
  &g_seam_host, NULL, seam_chunk_source, NULL, NULL, NULL, NULL, NULL, seam_fallback_raster, NULL,
  NULL,
};

static int seam_build(const GpuHostHooks *hooks, int *images) {
  GpuScene scene;
  gpu_scene_init(&scene);
  int built = gpu_scene_build(&scene, NULL, hooks, 1.0, 32, 32, 0xffffffffu);
  if (images != NULL) *images = scene.image_count;
  gpu_scene_destroy(&scene);
  return built;
}

int main(void) {
  int failed = 0;
  int images = 0;

  // An empty frame needs no hooks at all.
  g_seam_count = 0;
  g_seam_cmd.kind = CMD_FILL;
  memset(&g_seam_host, 0, sizeof(g_seam_host));
  {
    GpuScene scene;
    gpu_scene_init(&scene);
    int built = gpu_scene_build(&scene, NULL, &kNoMediaHooks, 1.0, 32, 32, 0xffffffffu);
    gpu_scene_destroy(&scene);
    if (!built) { fprintf(stderr, "FAIL an empty display list did not build through the seam\n"); failed++; }
  }
  g_seam_count = 1;

  // A host without image textures must send the image chunk to its raster fallback, not drop it.
  g_seam_cmd.kind = CMD_IMAGE;
  g_seam_cmd.image = 0;
  g_seam_cmd.x = 0; g_seam_cmd.y = 0; g_seam_cmd.w = 16; g_seam_cmd.h = 16;
  memset(&g_seam_host, 0, sizeof(g_seam_host));
  int built = seam_build(&kNoMediaHooks, &images);
  if (built != 0) { fprintf(stderr, "FAIL an image without a texture hook did not decline\n"); failed++; }
  if (g_seam_host.fallback_calls != 0) { fprintf(stderr, "FAIL a declined image made a fallback call without a hook\n"); failed++; }
  if (g_seam_host.ctx_calls == 0) { fprintf(stderr, "FAIL the walk callbacks saw no context\n"); failed++; }
  memset(&g_seam_host, 0, sizeof(g_seam_host));
  built = seam_build(&kFallbackHooks, &images);
  if (built != 1 || g_seam_host.fallback_calls != 1) {
    fprintf(stderr, "FAIL an image without a texture hook did not reach the fallback raster (%d, %d)\n",
            built, g_seam_host.fallback_calls);
    failed++;
  }

  // With the hook, the image lowers to a media draw.
  memset(&g_seam_host, 0, sizeof(g_seam_host));
  built = seam_build(&kMediaHooks, &images);
  if (built != 1 || images != 1) {
    fprintf(stderr, "FAIL an image with a texture hook did not lower (%d, %d images)\n", built, images);
    failed++;
  }

  // The same for a video, on the normal chunk path and through the media-only path.
  g_seam_cmd.kind = CMD_VIDEO;
  memset(&g_seam_host, 0, sizeof(g_seam_host));
  built = seam_build(&kNoMediaHooks, &images);
  if (built != 0) { fprintf(stderr, "FAIL a video without a texture hook did not decline\n"); failed++; }
  memset(&g_seam_host, 0, sizeof(g_seam_host));
  built = seam_build(&kFallbackHooks, &images);
  if (built != 1 || g_seam_host.fallback_calls != 1) {
    fprintf(stderr, "FAIL a video without a texture hook did not reach the fallback raster (%d, %d)\n",
            built, g_seam_host.fallback_calls);
    failed++;
  }
  memset(&g_seam_host, 0, sizeof(g_seam_host));
  built = seam_build(&kMediaHooks, &images);
  if (built != 1 || images != 1) {
    fprintf(stderr, "FAIL a video with a texture hook did not lower (%d, %d images)\n", built, images);
    failed++;
  }

  // The media-only fallback helper answers 0 (decline) for a video when the host has no hook.
  {
    GpuScene scene;
    gpu_scene_init(&scene);
    g_seam_cmd.kind = CMD_VIDEO;
    CompWalkChunk chunk;
    memset(&chunk, 0, sizeof(chunk));
    chunk.list_id = -1;
    chunk.first = 0;
    chunk.count = 1;
    chunk.alpha = 1.0f;
    g_hooks = &kNoMediaHooks;
    g_device = NULL;
    int handled = gpu_scene_chunk_media(&scene, &chunk, 32, 32);
    g_hooks = NULL;
    g_device = NULL;
    gpu_scene_destroy(&scene);
    if (handled != 0) { fprintf(stderr, "FAIL the media helper claimed a video it cannot draw\n"); failed++; }
  }

  // A sliced canvas under a 180-degree turn: the media helper draws the same box mirrored in the
  // shader, so the slice keeps its ordered UVs (a reversed pair reads as an empty slice) and the
  // flags carry both mirrors. The whole box is mirrored inside the source rect, not the texture.
  {
    g_seam_cmd.kind = CMD_CANVAS;
    g_seam_cmd.image = 0;
    g_seam_cmd.x = 4; g_seam_cmd.y = 4; g_seam_cmd.w = 8; g_seam_cmd.h = 8;
    g_seam_cmd.sx = 4; g_seam_cmd.sy = 2; g_seam_cmd.sw = 8; g_seam_cmd.sh = 12;
    CompWalkChunk chunk;
    memset(&chunk, 0, sizeof(chunk));
    chunk.list_id = -1;
    chunk.first = 0;
    chunk.count = 1;
    chunk.alpha = 1.0f;
    // 180 degrees about the box's centre in device pixels: x' = 32 - 2x (the display scale is 2).
    chunk.m.m[0] = -2; chunk.m.m[5] = -2; chunk.m.m[12] = 32; chunk.m.m[13] = 32;
    GpuScene scene;
    gpu_scene_init(&scene);
    scene.scale = 2.0;
    g_hooks = &kMediaHooks;
    g_device = NULL;
    int handled = gpu_scene_chunk_media(&scene, &chunk, 64, 64);
    g_hooks = NULL;
    g_device = NULL;
    if (handled != 1 || scene.image_count != 1) {
      fprintf(stderr, "FAIL a sliced canvas under a 180-degree turn did not lower (%d, %d)\n",
              handled, scene.image_count);
      failed++;
    } else {
      const GpuImage *im = &scene.images[0];
      int flips = (im->flags & GPU_IMAGE_FLIP_X) != 0u && (im->flags & GPU_IMAGE_FLIP_Y) != 0u;
      int ordered = im->src_uv[2] > im->src_uv[0] && im->src_uv[3] > im->src_uv[1];
      int slice = fabs((double)im->src_uv[0] - 0.25) < 1e-5 &&
                  fabs((double)im->src_uv[2] - 0.75) < 1e-5 &&
                  fabs((double)im->src_uv[1] - 0.125) < 1e-5 &&
                  fabs((double)im->src_uv[3] - 0.875) < 1e-5;
      if (!flips) { fprintf(stderr, "FAIL the 180-degree canvas is not flagged as mirrored\n"); failed++; }
      if (!ordered || !slice) {
        fprintf(stderr, "FAIL the 180-degree canvas lost its source slice (uv %.3f %.3f %.3f %.3f)\n",
                (double)im->src_uv[0], (double)im->src_uv[1], (double)im->src_uv[2],
                (double)im->src_uv[3]);
        failed++;
      }
      if (fabs((double)im->dst_box[0] - 4.0) > 1e-4 || fabs((double)im->dst_box[2] - 8.0) > 1e-4) {
        fprintf(stderr, "FAIL the 180-degree canvas draws the wrong box (%.3f %.3f)\n",
                (double)im->dst_box[0], (double)im->dst_box[2]);
        failed++;
      }
    }
    gpu_scene_destroy(&scene);
  }

  // The same chunk without the turn keeps its slice and sets no flip.
  {
    CompWalkChunk chunk;
    memset(&chunk, 0, sizeof(chunk));
    chunk.list_id = -1;
    chunk.first = 0;
    chunk.count = 1;
    chunk.alpha = 1.0f;
    chunk.m.m[0] = 2; chunk.m.m[5] = 2;
    GpuScene scene;
    gpu_scene_init(&scene);
    scene.scale = 2.0;
    g_hooks = &kMediaHooks;
    g_device = NULL;
    int handled = gpu_scene_chunk_media(&scene, &chunk, 64, 64);
    g_hooks = NULL;
    g_device = NULL;
    if (handled != 1 || scene.image_count != 1 ||
        (scene.images[0].flags & (GPU_IMAGE_FLIP_X | GPU_IMAGE_FLIP_Y)) != 0u) {
      fprintf(stderr, "FAIL an upright sliced canvas is flagged as mirrored or did not lower\n");
      failed++;
    }
    gpu_scene_destroy(&scene);
  }

  // A chunk's only backdrop can sit behind a recorded layer: the scan that decides whether a
  // refused chunk must replay the frame has to follow the layer reference, or the chunk's own
  // raster would paint the element over the layer's retained pixels instead of the scene behind it.
  {
    g_seam_cmd.kind = CMD_LAYER_REF;
    g_seam_cmd.layer = 0;
    g_seam_count = 1;
    g_seam_lists = 1;
    memset(g_seam_layer_cmds, 0, sizeof(g_seam_layer_cmds));
    // One backdrop blur, four CSS px: alpha, blend, filter count, backdrop count, then the step.
    static char backdrop_spec[] = "1 0 0 1 0 4 0 0 0 0";
    g_seam_layer_cmds[0].kind = CMD_EFFECT_PUSH;
    g_seam_layer_cmds[0].text = backdrop_spec;
    g_seam_layer_cmds[0].x = 0; g_seam_layer_cmds[0].y = 0;
    g_seam_layer_cmds[0].w = 16; g_seam_layer_cmds[0].h = 16;
    g_seam_layer_cmds[1].kind = CMD_FILL;
    g_seam_layer_cmds[1].x = 0; g_seam_layer_cmds[1].y = 0;
    g_seam_layer_cmds[1].w = 16; g_seam_layer_cmds[1].h = 16;
    g_seam_layer_cmds[2].kind = CMD_EFFECT_POP;
    g_seam_layer_n = 3;
    GpuHostHooks *saved = g_hooks;
    g_hooks = (GpuHostHooks *)&kFallbackHooks;
    CompWalkChunk chunk;
    memset(&chunk, 0, sizeof(chunk));
    chunk.list_id = -1;
    chunk.first = 0;
    chunk.count = g_seam_count;
    int found = scene_chunk_has_backdrop(&chunk);
    if (found != 1) {
      fprintf(stderr, "FAIL a backdrop behind a recorded layer was not found by the scan\n");
      failed++;
    }
    // A layer with no backdrop leaves the chunk its own raster.
    g_seam_layer_cmds[0].kind = CMD_FILL;
    g_seam_layer_n = 1;
    found = scene_chunk_has_backdrop(&chunk);
    if (found != 0) {
      fprintf(stderr, "FAIL a layer without a backdrop was reported as holding one\n");
      failed++;
    }
    // A damaged run cut from the same commands has to follow the reference too: rastered on its
    // own, the run would draw the layer's retained pixels over a backdrop with nothing behind it.
    g_seam_layer_cmds[0].kind = CMD_EFFECT_PUSH;
    g_seam_layer_n = 3;
    if (scene_run_has_backdrop(&chunk, 0, chunk.count) != 1) {
      fprintf(stderr, "FAIL a damaged run's backdrop behind a recorded layer was not found\n");
      failed++;
    }
    g_seam_layer_cmds[0].kind = CMD_FILL;
    g_seam_layer_n = 1;
    if (scene_run_has_backdrop(&chunk, 0, chunk.count) != 0) {
      fprintf(stderr, "FAIL a damaged run without a backdrop was reported as holding one\n");
      failed++;
    }
    // The same scan sees a backdrop the run's own commands open, with no layer in the way.
    g_seam_lists = 0;
    g_seam_cmd.kind = CMD_EFFECT_PUSH;
    g_seam_cmd.text = backdrop_spec;
    if (scene_run_has_backdrop(&chunk, 0, chunk.count) != 1) {
      fprintf(stderr, "FAIL a damaged run's own backdrop was not found\n");
      failed++;
    }
    g_seam_cmd.kind = CMD_LAYER_REF;
    g_seam_cmd.layer = 0;
    g_seam_cmd.text = NULL;
    g_seam_lists = 1;
    if (scene_run_has_backdrop(&chunk, 0, chunk.count) != 0) {
      failed++;
      fprintf(stderr, "FAIL a plain recorded layer was reported as holding a backdrop\n");
    }
    g_hooks = saved;
    g_seam_lists = 0;
    g_seam_layer_n = 0;
  }

  if (failed != 0) return 1;
  printf("ok   the shared scene builder runs with no platform code\n");
  printf("ok   a host without a texture hook declines image and video chunks\n");
  printf("ok   missing-hook media reaches the host's fallback raster\n");
  printf("ok   image and video chunks lower when the host has textures\n");
  printf("ok   the media-only helper declines a video it cannot draw\n");
  printf("ok   every walk callback saw the source context\n");
  printf("ok   a sliced canvas under a 180-degree turn keeps its slice and sets both mirrors\n");
  printf("ok   a damaged run's backdrop is found through a recorded layer\n");
  printf("ok   gpu_device.h and gpu_scene.c cross-compile\n");
  return 0;
}
