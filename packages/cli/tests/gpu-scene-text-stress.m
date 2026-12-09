// The scene's text path under ASan: one line with exactly the scene's first array, one just over
// it, and one much longer. scene_text_pass reserves the block a line's glyphs are written into, and
// the run's capacity has to be the same number: reserving one slot while letting the run write the
// scene's whole remaining capacity wrote a long line past the end of the array.
//
// The host is included, not copied: scene_text_pass, the glyph array and the atlas are the ones
// the app uses. Built by tests/gpu-scene-text-stress.ts with address sanitizer.

#include "../host/macos.m"

#include <stdio.h>

/** One line of `n` glyphs through the scene's text pass. Answers 0 when the scene stayed inside
 *  its array and the line was added, non-zero when the invariant broke or the line fell back. */
static int run_case(const char *name, size_t n) {
  GpuScene s;
  memset(&s, 0, sizeof(s));
  s.scale = 2.0;
  // The atlas is initialised the way the frame entry point initialises it.
  if (!g_gpu_atlas_ready) {
    gpu_atlas_init(&g_gpu_atlas);
    g_gpu_text_fonts = gpu_text_fonts_create();
    if (g_gpu_text_fonts != NULL) {
      g_gpu_text_raster = gpu_text_rasterizer(g_gpu_text_fonts);
      g_gpu_atlas_ready = 1;
    }
  }
  if (!g_gpu_atlas_ready) {
    fprintf(stderr, "%s: the atlas did not initialise\n", name);
    return 1;
  }
  char *text = (char *)malloc(n);
  if (text == NULL) return 1;
  memset(text, 'H', n);
  Cmd cmd;
  memset(&cmd, 0, sizeof(cmd));
  cmd.kind = CMD_TEXT;
  cmd.text = text;
  cmd.len = n;
  cmd.size = 12.0;
  cmd.weight = 400.0;
  cmd.color = 0xffffffffu;
  SceneAffine t = {1.0, 0.0, 0.0, 1.0, 0.0, 0.0};
  int added = scene_text_pass(&s, &cmd, &t, 0, 1.0, 20.0, 0xffffffffu);
  fprintf(stderr, "gpu-scene-text-stress: %s glyphs=%zu added=%d count=%zu cap=%d\n",
          name, n, added, s.glyph_count, s.glyph_cap);
  // The scene must never hold more glyphs than its array has room for, and a line that fits the
  // scene's bound has to be added.
  int broke = 0;
  if (s.glyph_count > (size_t)s.glyph_cap) {
    fprintf(stderr, "gpu-scene-text-stress: %s wrote %zu glyphs into %d slots\n", name,
            s.glyph_count, s.glyph_cap);
    broke = 1;
  }
  if (s.glyph_count > (size_t)GPU_SCENE_MAX_GLYPHS) {
    fprintf(stderr, "gpu-scene-text-stress: %s passed the scene's bound\n", name);
    broke = 1;
  }
  if (!broke && added != 1) {
    fprintf(stderr, "gpu-scene-text-stress: %s fell back though it fits the scene\n", name);
    broke = 1;
  }
  free(text);
  free(s.glyphs);
  free(s.draws);
  return broke;
}

int main(void) {
  @autoreleasepool {
    // The first array the scene opens is 4096 slots: a line of exactly that fits, one more must
    // grow it, and a line far past it must grow or fall back, never write past it.
    int failed = 0;
    failed |= run_case("first-array", 4096);
    failed |= run_case("just-over", 4097);
    failed |= run_case("long", 5000);
    if (failed) {
      fprintf(stderr, "gpu-scene-text-stress: failed\n");
      return 1;
    }
    printf("gpu-scene-text-stress: every line stayed inside the scene\n");
  }
  return 0;
}
