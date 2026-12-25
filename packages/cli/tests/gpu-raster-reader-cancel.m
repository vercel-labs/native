// A frame that never commits must not leave a canvas reader behind. The GPU rasterizer registers
// a tracked canvas texture in the reader table when it encodes the canvas, so a later canvas
// write can wait for the frame that samples it. When the frame fails after that draw — this
// harness fails it by appending a draw whose image index is outside the scene — its command
// buffer is never committed, and the reader table must not keep the canvas: a later reuse would
// wait for a frame that will never run. The host is included, not copied, so the draw list and
// the cancel are the app's.
//
// Usage: gpu-raster-reader-cancel <native-metal-shaders dir>
//   npm test (tests/gpu-raster-reader-cancel.ts builds and runs it)

#include "../host/macos.m"

#include <stdio.h>

static int failed = 0;
static void reader_check(const char *name, int cond, const char *detail) {
  if (!cond) failed++;
  fprintf(stderr, "gpu-raster-reader-cancel: %s %s%s\n", cond ? "ok  " : "FAIL", name,
          cond || detail[0] == 0 ? "" : detail);
}

int main(void) {
  @autoreleasepool {
    CompBackend *b = comp_metal_backend();
    if (b == NULL) {
      fprintf(stderr, "gpu-raster-reader-cancel: no Metal backend on this machine\n");
      return 2;
    }
    GpuMetal *m = gpu_metal_create(b, NULL);
    if (m == NULL) {
      fprintf(stderr, "gpu-raster-reader-cancel: no GPU rasterizer on this machine\n");
      return 2;
    }

    // A canvas whose texture the host writes itself: the draw marks it tracked.
    int canvas = b->vt->tex_create(b, 8, 8);
    unsigned char px[8 * 8 * 4];
    memset(px, 0x80, sizeof(px));
    CompRect all = {0, 0, 8, 8};
    b->vt->tex_upload(b, canvas, all, px, 32);
    int target = b->vt->tex_create(b, 64, 64);

    GpuTransform xf;
    memset(&xf, 0, sizeof(xf));
    xf.m[0] = 1.0f; xf.m[1] = 0.0f; xf.m[2] = 0.0f; xf.m[3] = 1.0f;
    xf.scale = 1.0f;
    xf.flags = GPU_XFORM_AXIS_ALIGNED;
    GpuClip clip;
    memset(&clip, 0, sizeof(clip));
    clip.rect[0] = 0.0f; clip.rect[1] = 0.0f; clip.rect[2] = 64.0f; clip.rect[3] = 64.0f;
    GpuImage img;
    memset(&img, 0, sizeof(img));
    img.dst_box[0] = 0.0f; img.dst_box[1] = 0.0f; img.dst_box[2] = 8.0f; img.dst_box[3] = 8.0f;
    img.src_uv[2] = 1.0f; img.src_uv[3] = 1.0f;
    img.uv_clamp[2] = 1.0f; img.uv_clamp[3] = 1.0f;
    img.tint[0] = img.tint[1] = img.tint[2] = img.tint[3] = 1.0f;
    img.texture_id = (gpu_u32)canvas;
    img.flags = GPU_IMAGE_TRACKED;
    // The second draw names an image the scene does not have, so the encode fails after the
    // canvas has been encoded and registered, and the command buffer is never committed.
    GpuDraw draws[2];
    memset(draws, 0, sizeof(draws));
    draws[0].kind = GPU_BATCH_IMAGE;
    draws[0].index = 0;
    draws[1].kind = GPU_BATCH_IMAGE;
    draws[1].index = 999;
    GpuScene s;
    memset(&s, 0, sizeof(s));
    s.images = &img;
    s.image_count = 1;
    s.transforms = &xf;
    s.transform_count = 1;
    s.clips = &clip;
    s.clip_count = 1;
    s.draws = draws;
    s.draw_count = 2;
    s.background = 0xffffffffu;
    s.pw = 64;
    s.ph = 64;
    s.scale = 1.0;

    char detail[64];
    reader_check("the frame opens", gpu_metal_begin_frame(m) == 1, "");
    int drawn = gpu_metal_draw_scene(m, &s, target, 64, 64);
    reader_check("the broken draw list is refused", drawn == 0, "");
    snprintf(detail, sizeof(detail), "readers=%d", gpu_metal_reader_count(m));
    reader_check("the canvas is registered before the frame fails", gpu_metal_reader_count(m) == 1,
                 detail);
    gpu_metal_cancel_frame(m);
    snprintf(detail, sizeof(detail), "readers=%d", gpu_metal_reader_count(m));
    reader_check("a cancelled frame leaves no canvas reader behind",
                 gpu_metal_reader_count(m) == 0, detail);

    b->vt->tex_destroy(b, canvas);
    b->vt->tex_destroy(b, target);
    gpu_metal_destroy(m);

    if (failed) {
      fprintf(stderr, "gpu-raster-reader-cancel: failed\n");
      return 1;
    }
    return 0;
  }
}
