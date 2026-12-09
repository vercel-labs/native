// The GPU scene's shadow table under ASan/UBSan. Two invariants:
//  1. A chunk that falls back after appending a shadow gives the shadow slot back with its draws;
//     leaking it fills the shadow table while the draw table still has room.
//  2. A shadow allocation that fails publishes no draw: the Metal prepass reads each draw's
//     shadow index, so a draw with no shadow would read uninitialized or out-of-bounds entries.
//
// The host is included, not copied: the scene, its tables and the lowering are the app's.

#include "../host/macos.m"

#include <stdio.h>

static int failed = 0;
static void check(const char *name, int cond, const char *detail) {
  if (!cond) failed++;
  fprintf(stderr, "gpu-scene-shadow-table: %s %s%s\n", cond ? "ok  " : "FAIL", name,
          cond || detail[0] == 0 ? "" : detail);
}

static void shadow_cmd(Cmd *c) {
  memset(c, 0, sizeof(*c));
  c->kind = CMD_SHADOW;
  c->x = 10; c->y = 10; c->w = 40; c->h = 30;
  c->color = 0x80402010u;
}

static void free_scene(GpuScene *s) {
  free(s->quads); free(s->polys); free(s->shadows); free(s->draws);
  free(s->transforms); free(s->clips);
}

int main(void) {
  @autoreleasepool {
    // 1. A shadowed-text chunk: the shadow is appended, then the text command the scene cannot
    //    lower sends the chunk back to CoreGraphics. The shadow table must end where it began.
    {
      GpuScene s;
      memset(&s, 0, sizeof(s));
      s.scale = 2.0;
      static Cmd cmds[2];
      shadow_cmd(&cmds[0]);
      memset(&cmds[1], 0, sizeof(cmds[1]));
      static char text[] = "Hi";
      cmds[1].kind = CMD_TEXT;
      cmds[1].text = text;
      cmds[1].len = 2;
      g_root.cmds = cmds;
      g_root.count = 2;
      CompWalkChunk c;
      memset(&c, 0, sizeof(c));
      c.alpha = 1.0f;
      c.list_id = -1;
      c.first = 0;
      c.count = 2;
      c.bw = 60; c.bh = 50;
      c.m.m[0] = 2; c.m.m[5] = 2;
      int lowered = scene_chunk_gpu(&s, NULL, &c, 400, 300);
      check("a shadowed-text chunk falls back", lowered == 0, "");
      char detail[128];
      snprintf(detail, sizeof(detail), "shadow_count=%d draw_count=%d", s.shadow_count, s.draw_count);
      check("the fallback rewinds its shadow", s.shadow_count == 0, detail);
      check("the fallback leaves no draw behind", s.draw_count == 0, detail);
      g_root.cmds = NULL; g_root.count = 0;
      free_scene(&s);
    }

    // 2. Fill the shadow table, then ask for one more: the refused allocation must not publish a
    //    draw, and every draw in the table must name a shadow that is in it.
    {
      GpuScene s;
      memset(&s, 0, sizeof(s));
      s.scale = 2.0;
      Cmd sc;
      shadow_cmd(&sc);
      SceneAffine t = {1.0, 0.0, 0.0, 1.0, 0.0, 0.0};
      int added = 0;
      while (s.shadow_count < GPU_SCENE_MAX_SHADOWS) {
        if (!gpu_scene_shadow(&s, &sc, &t, 0, 0, 0, 300.0)) break;
        added++;
      }
      char detail[160];
      snprintf(detail, sizeof(detail), "shadows=%d draws=%d added=%d", s.shadow_count,
               s.draw_count, added);
      check("the shadow table fills with shadowed chunks", s.shadow_count > 1000, detail);
      int draws_before = s.draw_count, shadows_before = s.shadow_count;
      int refused = gpu_scene_shadow(&s, &sc, &t, 0, 0, 0, 300.0);
      check("a shadow allocation past the table is refused", refused == 0, detail);
      snprintf(detail, sizeof(detail), "shadows=%d->%d draws=%d->%d", shadows_before,
               s.shadow_count, draws_before, s.draw_count);
      check("a refused shadow publishes no draw", s.draw_count == draws_before, detail);
      check("a refused shadow leaves the table where it was", s.shadow_count == shadows_before,
            detail);
      int bad = 0;
      for (int i = 0; i < s.draw_count; i++) {
        if (s.draws[i].kind == GPU_BATCH_SHADOW &&
            (size_t)s.draws[i].index >= (size_t)s.shadow_count) bad++;
      }
      snprintf(detail, sizeof(detail), "%d draws name a shadow outside the table", bad);
      check("every shadow draw names a shadow in the table", bad == 0, detail);
      free_scene(&s);
    }

    if (failed) {
      fprintf(stderr, "gpu-scene-shadow-table: failed\n");
      return 1;
    }
    return 0;
  }
}
