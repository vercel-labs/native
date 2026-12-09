// The group texture pool is bounded by bytes, not by entry count. A frame full-repaints a scene of
// 64 group layers of 1024x1024 (4 MB each; an opacity layer needs one texture, a blurred one two),
// far past the frame's 64 MB group budget: the frame declines after the first few layers, and each
// later frame must reuse those layers within the same budget instead of handing them back
// uncharged and adding another frame's worth of new textures to the pool. The harness draws the scene for 40 frames and
// asserts the pool's total bytes never pass the cap. Without the byte bound the reuse path is free
// and the pool grows by about 64 MB a frame.
//
// Usage: gpu-raster-group-pool
//   npm test (tests/gpu-raster-group-pool.ts builds and runs it)

#include "../host/macos.m"

#include <stdio.h>

static int failed = 0;
static void pool_check(const char *name, int cond, const char *detail) {
  if (!cond) failed++;
  fprintf(stderr, "gpu-raster-group-pool: %s %s%s\n", cond ? "ok  " : "FAIL", name,
          cond || detail[0] == 0 ? "" : detail);
}

#define LAYERS 64
#define FRAMES 40
#define GROUP_W 1024
#define GROUP_H 1024
#define GROUP_BYTES ((size_t)GROUP_W * (size_t)GROUP_H * 4u)
#define POOL_CAP_BYTES (64u * 1024u * 1024u)

int main(void) {
  @autoreleasepool {
    CompBackend *b = comp_metal_backend();
    if (b == NULL) {
      fprintf(stderr, "gpu-raster-group-pool: no Metal backend on this machine\n");
      return 2;
    }
    GpuMetal *m = gpu_metal_create(b, NULL);
    if (m == NULL) {
      fprintf(stderr, "gpu-raster-group-pool: no GPU rasterizer on this machine\n");
      return 2;
    }
    int target = b->vt->tex_create(b, 64, 64);

    static GpuScene subs[LAYERS];
    static GpuScene *sub_ptrs[LAYERS];
    static GpuTransform xf[LAYERS];
    static GpuClip clip[LAYERS];
    static GpuEffect effects[LAYERS];
    static GpuTransform main_xf;

    for (int i = 0; i < LAYERS; i++) {
      memset(&subs[i], 0, sizeof(subs[i]));
      memset(&xf[i], 0, sizeof(xf[i]));
      xf[i].m[0] = 1.0f; xf[i].m[3] = 1.0f; xf[i].scale = 1.0f;
      xf[i].flags = GPU_XFORM_AXIS_ALIGNED;
      memset(&clip[i], 0, sizeof(clip[i]));
      clip[i].rect[0] = 0.0f; clip[i].rect[1] = 0.0f;
      clip[i].rect[2] = 64.0f; clip[i].rect[3] = 64.0f;
      subs[i].transforms = &xf[i];
      subs[i].transform_count = 1;
      subs[i].clips = &clip[i];
      subs[i].clip_count = 1;
      subs[i].pw = 64;
      subs[i].ph = 64;
      subs[i].scale = 1.0;
      sub_ptrs[i] = &subs[i];
      memset(&effects[i], 0, sizeof(effects[i]));
      effects[i].box[0] = 0.0f; effects[i].box[1] = 0.0f;
      effects[i].box[2] = (float)GROUP_W; effects[i].box[3] = (float)GROUP_H;
      effects[i].sigma = 0.0f;
      effects[i].scene = (gpu_u32)i;
      effects[i].alpha = 1.0f;
    }
    memset(&main_xf, 0, sizeof(main_xf));
    main_xf.m[0] = 1.0f; main_xf.m[3] = 1.0f; main_xf.scale = 1.0f;
    main_xf.flags = GPU_XFORM_AXIS_ALIGNED;
    GpuClip main_clip;
    memset(&main_clip, 0, sizeof(main_clip));
    main_clip.rect[2] = 64.0f; main_clip.rect[3] = 64.0f;

    GpuScene s;
    memset(&s, 0, sizeof(s));
    s.effects = effects;
    s.effect_count = LAYERS;
    s.subs = sub_ptrs;
    s.sub_count = LAYERS;
    s.transforms = &main_xf;
    s.transform_count = 1;
    s.clips = &main_clip;
    s.clip_count = 1;
    s.background = 0xffffffffu;
    s.pw = 64;
    s.ph = 64;
    s.scale = 1.0;

    size_t peak = 0;
    int declined = 0;
    for (int f = 0; f < FRAMES; f++) {
      if (!gpu_metal_begin_frame(m)) break;
      if (gpu_metal_draw_scene(m, &s, target, 64, 64)) {
        gpu_metal_end_frame(m);
      } else {
        declined++;
        gpu_metal_cancel_frame(m);
      }
      size_t pool = gpu_metal_group_pool_bytes(m);
      if (pool > peak) peak = pool;
      char detail[96];
      snprintf(detail, sizeof(detail), "frame=%d pool=%zu KB", f, pool / 1024u);
      pool_check("the group pool stays inside its byte budget", pool <= POOL_CAP_BYTES, detail);
      if (pool > POOL_CAP_BYTES) break;
    }
    char detail[128];
    snprintf(detail, sizeof(detail), "peak=%zu KB cap=%zu KB declined=%d",
             peak / 1024u, POOL_CAP_BYTES / 1024u, declined);
    pool_check("the oversized scene declined the frame", declined > 0, detail);
    pool_check("the pool held group textures to bound", peak > 0, detail);
    fprintf(stderr, "gpu-raster-group-pool: summary peak=%zu KB cap=%zu KB declined=%d\n",
            peak / 1024u, POOL_CAP_BYTES / 1024u, declined);

    b->vt->tex_destroy(b, target);
    gpu_metal_destroy(m);

    if (failed) {
      fprintf(stderr, "gpu-raster-group-pool: failed\n");
      return 1;
    }
    return 0;
  }
}
