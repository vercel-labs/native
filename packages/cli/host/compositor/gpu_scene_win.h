// The Windows host's display-list command, shared by windows.cpp (which records and replays it)
// and by gpu_scene_win.c (which includes the shared scene builder, gpu_scene.c, and reads the
// list through it). One definition for both keeps the command layout they both depend on, the
// way macos.m's Cmd is the one gpu_scene.c is compiled against there.
//
// The scene builder only reads fields that exist here; `layer` is macOS's layer-reference slot
// and stays zero on Windows, which records a single flat list.

#ifndef NATIVE_GPU_SCENE_WIN_H
#define NATIVE_GPU_SCENE_WIN_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
  CMD_FILL = 0, CMD_TEXT, CMD_CLIP, CMD_UNCLIP, CMD_RING, CMD_IMAGE,
  CMD_FILL_ROUND, CMD_RING_ROUND, CMD_CLIP_ROUND,
  CMD_GRADIENT_LINEAR, CMD_GRADIENT_RADIAL, CMD_CANVAS,
  CMD_SHADOW, CMD_SHADOW_INSET, CMD_TEXT_SHADOW, CMD_TRANSFORM,
  CMD_GRADIENT_CONIC, CMD_POLY, CMD_CLIP_POLY, CMD_LINE,
  CMD_EFFECT_PUSH, CMD_EFFECT_POP, CMD_CLIP_ELLIPSE, CMD_CLIP_SHAPE,
  CMD_MASK_PUSH, CMD_MASK_SPLIT, CMD_MASK_POP,
  CMD_PERSPECTIVE_PUSH, CMD_PERSPECTIVE_POP,
  CMD_VIDEO,
  // macOS's layer reference. Windows records one flat list, so no command has this kind; the
  // scene builder still compiles against the name.
  CMD_LAYER_REF = 31,
};

typedef struct {
  int kind;
  int32_t image;
  double x, y, w, h, radius, line_width, line_height, size, weight;
  double sx, sy, sw, sh;
  double r[8];
  double q[8];
  double p0, p1, p2, p3;
  double dx, dy, blur, letter, word;
  int smooth;
  uint32_t color, shadow_color, emphasis, emphasis_color;
  char *text;
  size_t len;
  /** The handle an update by index answers to: this command's place in the list, plus one. */
  int32_t handle;
  /** A new opacity for an effect group, set after it was recorded: 0 keeps the spec's own. */
  int alpha_override;
  double alpha;
  /** macOS's layer a CMD_LAYER_REF draws; always zero here. */
  int layer;
} Cmd;

enum {
  FK_BLUR = 0, FK_BRIGHTNESS = 1, FK_CONTRAST = 2, FK_DROP_SHADOW = 3, FK_GRAYSCALE = 4,
  FK_HUE_ROTATE = 5, FK_INVERT = 6, FK_OPACITY = 7, FK_SATURATE = 8, FK_SEPIA = 9,
};

typedef struct {
  int kind;
  double a, dx, dy, blur;
  uint32_t color;
} FilterOp;

typedef struct {
  double alpha;
  int blend;
  int count;
  FilterOp ops[64];
  int bcount;
  FilterOp bops[64];
} EffectSpec;

/** Parses a filter chain's text, shared by windows.cpp and the scene builder. */
void scene_effect_parse(EffectSpec *spec, const char *text);

#ifdef __cplusplus
}
#endif

#endif
