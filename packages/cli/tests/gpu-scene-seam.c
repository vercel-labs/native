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

static int seam_walk_count(void *ctx, int list_id) {
  (void)ctx;
  (void)list_id;
  return 0;
}

static int seam_walk_view(void *ctx, int list_id, int index, CompCmdView *out) {
  (void)ctx;
  (void)list_id;
  (void)index;
  (void)out;
  return 0;
}

static size_t seam_cmd_count(void *ctx, int list_id) {
  (void)ctx;
  (void)list_id;
  return 0;
}

static const void *seam_cmd_at(void *ctx, int list_id, size_t index) {
  (void)ctx;
  (void)list_id;
  (void)index;
  return NULL;
}

static int seam_list_count(void *ctx) {
  (void)ctx;
  return 0;
}

static const GpuCmdSource *seam_chunk_source(void *ctx) {
  (void)ctx;
  static GpuCmdSource source = { { seam_walk_count, seam_walk_view }, seam_list_count,
                                 seam_cmd_at, seam_cmd_count, NULL };
  return &source;
}

// Every hook the scene may call, left null except the display list: an empty frame needs no text,
// no media and no fallback raster.
static const GpuHostHooks kSeamHooks = {
  NULL, NULL, seam_chunk_source, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
};

int main(void) {
  GpuScene scene;
  gpu_scene_init(&scene);
  int built = gpu_scene_build(&scene, NULL, &kSeamHooks, 1.0, 32, 32, 0xffffffffu);
  gpu_scene_destroy(&scene);
  if (!built) {
    fprintf(stderr, "FAIL an empty display list did not build through the seam\n");
    return 1;
  }
  printf("ok   the shared scene builder runs with no platform code\n");
  printf("ok   gpu_device.h and gpu_scene.c cross-compile\n");
  return 0;
}
