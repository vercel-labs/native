// The D3D12 device and swap chain, tried on the machine instead of on paper: the device is made
// (hardware, or WARP with --warp), an offscreen target is cleared and read back, ten frames run
// through the three frame slots, the lazy ID3D11-on-12 device is made, and a real HWND's flip
// model swap chain is attached, presented, resized and retargeted. With the D3D12 debug layer on
// it fails on a single error the layer recorded.
//
// Built and driven by tests/gpu-d3d12-smoke.ts; on a host that is not Windows it is only
// cross-compiled, which is the PR tier's check.
//   tests/gpu-d3d12-smoke.exe [--warp] [--require-debug]

#include <windows.h>
#include <d3d12.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "compositor/gpu_d3d12.h"

static int g_failures = 0;

static void check(const char *name, int ok, const char *detail = "") {
  std::printf("%s %s%s%s\n", ok ? "ok  " : "FAIL", name, detail[0] == 0 ? "" : " — ", detail);
  if (!ok) g_failures++;
}

static int has_arg(int argc, char **argv, const char *name) {
  for (int i = 1; i < argc; i++) {
    if (std::strcmp(argv[i], name) == 0) return 1;
  }
  return 0;
}

/** One expected straight-alpha pixel and the tolerance the comparison allows. */
typedef struct {
  int r, g, b, a;
  int tolerance;
} Pixel;

/** Reads a target back and compares every pixel with `want`. Answers the count beyond tolerance. */
static int readback_diff(int id, int w, int h, Pixel want, int *max_diff) {
  unsigned char *pixels = (unsigned char *)malloc((size_t)w * (size_t)h * 4u);
  if (pixels == NULL) return -1;
  if (!gpu_d3d12_readback(id, pixels, w * 4)) {
    free(pixels);
    return -1;
  }
  int differing = 0;
  *max_diff = 0;
  const int expected[4] = {want.r, want.g, want.b, want.a};
  for (int y = 0; y < h; y++) {
    const unsigned char *row = pixels + (size_t)y * (size_t)w * 4u;
    for (int x = 0; x < w; x++) {
      for (int c = 0; c < 4; c++) {
        int delta = (int)row[x * 4 + c] - expected[c];
        if (delta < 0) delta = -delta;
        if (delta > *max_diff) *max_diff = delta;
        if (delta > want.tolerance) {
          differing++;
          break;
        }
      }
    }
  }
  free(pixels);
  return differing;
}

/** Clears one offscreen frame and reads it back, answering whether every pixel matches. */
static int offscreen_frame(int id, int w, int h, unsigned int rgba, Pixel want, const char *label) {
  char detail[200];
  if (!gpu_d3d12_begin(id, w, h)) {
    check(label, 0, "the frame did not begin");
    return 0;
  }
  gpu_d3d12_clear(rgba);
  if (!gpu_d3d12_end(0)) {
    check(label, 0, "the frame did not submit");
    return 0;
  }
  int max_diff = 0;
  int differing = readback_diff(id, w, h, want, &max_diff);
  if (differing < 0) {
    std::snprintf(detail, sizeof(detail), "the readback failed");
    check(label, 0, detail);
    return 0;
  }
  std::snprintf(detail, sizeof(detail), "differing=%d max=%d/255", differing, max_diff);
  check(label, differing == 0, detail);
  return differing == 0;
}


/** Reads one straight RGBA8 pixel of an offscreen target back. */
static int read_pixel(int id, int w, int h, int x, int y, unsigned char out[4]) {
  unsigned char *pixels = (unsigned char *)malloc((size_t)w * (size_t)h * 4u);
  if (pixels == NULL) return 0;
  int ok = gpu_d3d12_readback(id, pixels, w * 4);
  if (ok) memcpy(out, pixels + ((size_t)y * (size_t)w + (size_t)x) * 4u, 4);
  free(pixels);
  return ok;
}

/** Clears a target white, draws a scene into it, and reads one pixel back. */
static int render_scene(int id, int w, int h, const GpuD3D12Scene *scene, int x, int y,
                        unsigned char out[4]) {
  if (!gpu_d3d12_begin(id, w, h)) {
    std::printf("     render_scene: begin failed\n");
    return 0;
  }
  gpu_d3d12_clear(0xffffffffu);
  int ok = gpu_d3d12_draw_scene(scene);
  if (!ok) std::printf("     render_scene: draw failed\n");
  int ended = gpu_d3d12_end(0);
  if (!ended) std::printf("     render_scene: end failed\n");
  if (!ok || !ended) return 0;
  int read = read_pixel(id, w, h, x, y, out);
  if (!read) std::printf("     render_scene: readback failed\n");
  return read;
}

static int pixel_near(const unsigned char got[4], int r, int g, int b, int a, int tolerance) {
  const int want[4] = {r, g, b, a};
  for (int i = 0; i < 4; i++) {
    int delta = (int)got[i] - want[i];
    if (delta < 0) delta = -delta;
    if (delta > tolerance) return 0;
  }
  return 1;
}

static void check_pixel(const char *name, const unsigned char got[4], int r, int g, int b, int a,
                        int tolerance) {
  char detail[128];
  std::snprintf(detail, sizeof(detail), "got %u,%u,%u,%u want %d,%d,%d,%d (+-%d)", got[0], got[1],
                got[2], got[3], r, g, b, a, tolerance);
  check(name, pixel_near(got, r, g, b, a, tolerance), detail);
}

static LRESULT CALLBACK smoke_window_proc(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam) {
  return DefWindowProcW(hwnd, message, wparam, lparam);
}

int main(int argc, char **argv) {
  // Unbuffered, so a crash still shows the checks that ran before it in a CI log.
  std::setvbuf(stdout, NULL, _IONBF, 0);
  const int warp = has_arg(argc, argv, "--warp");
  const int require_debug = has_arg(argc, argv, "--require-debug");
  const char *cache_expect = NULL;
  for (int i = 1; i < argc; i++) {
    if (std::strncmp(argv[i], "--pso-cache=", 12) == 0) cache_expect = argv[i] + 12;
  }
  if (warp) _putenv_s("NATIVE_GPU_WARP", "1");
  if (getenv("NATIVE_D3D12_DEBUG") == NULL) _putenv_s("NATIVE_D3D12_DEBUG", "1");
  // The gate counts the layer's stored errors; a break would stop the process before it can.
  if (getenv("NATIVE_D3D12_BREAK") == NULL) _putenv_s("NATIVE_D3D12_BREAK", "0");

  check("the D3D12 device initialises", gpu_d3d12_init());
  if (!gpu_d3d12_ready()) {
    std::printf("FAIL no device: %d failures\n", g_failures);
    return 1;
  }
  std::printf("info driver=%s adapter=%s\n", gpu_d3d12_is_hardware() ? "hardware" : "warp",
              gpu_d3d12_adapter_name());

  if (warp) {
    check("NATIVE_GPU_WARP=1 selects Microsoft WARP", !gpu_d3d12_is_hardware());
  }
  int debug_layer = gpu_d3d12_debug_layer();
  if (debug_layer < 0) {
    if (require_debug) {
      check("the D3D12 debug layer is available", 0,
            "NATIVE_D3D12_DEBUG=1 but D3D12GetDebugInterface failed (install Windows' Graphics Tools)");
    } else {
      std::printf("skip the D3D12 debug layer is not installed (set NATIVE_D3D12_REQUIRE_DEBUG=1 to require it)\n");
    }
  } else if (debug_layer == 1) {
    check("the D3D12 debug layer is on", 1);
  } else {
    std::printf("skip the D3D12 debug layer is off (set NATIVE_D3D12_REQUIRE_DEBUG=1 for the hardware gate)\n");
  }

  D3D12_ROOT_SIGNATURE_DESC signature;
  std::memset(&signature, 0, sizeof(signature));
  signature.Flags = D3D12_ROOT_SIGNATURE_FLAG_ALLOW_INPUT_ASSEMBLER_INPUT_LAYOUT;
  void *blob = NULL;
  void *errors = NULL;
  int serialized = gpu_d3d12_serialize_root_signature(&signature, D3D_ROOT_SIGNATURE_VERSION_1,
                                                      &blob, &errors);
  check("D3D12SerializeRootSignature is loaded from d3d12.dll", serialized);
  if (blob != NULL) ((ID3DBlob *)blob)->Release();
  if (errors != NULL) ((ID3DBlob *)errors)->Release();

  const int kWidth = 64, kHeight = 48;
  int target = gpu_d3d12_offscreen_create(kWidth, kHeight);
  check("an offscreen target is made", target >= 0);

  // Opaque clears must come back byte for byte on both the hardware GPU and WARP.
  Pixel orange = {0x10, 0x20, 0x30, 0xff, 0};
  offscreen_frame(target, kWidth, kHeight, 0x102030ff, orange, "an opaque offscreen clear reads back exactly");

  // A translucent clear stores premultiplied alpha and the readback unpremultiplies it, as the
  // D3D11 path does; the half step can round one unit either way.
  Pixel translucent = {0x40, 0x80, 0xbf, 0x80, 1};
  offscreen_frame(target, kWidth, kHeight, 0x4080c080, translucent,
                  "a translucent offscreen clear unpremultiplies");

  // Ten frames cycle the three slots faster than the GPU can finish them, then the last clear is
  // the one the readback must see: each slot was reset only after its fence completed.
  for (int i = 0; i < 10; i++) {
    if (!gpu_d3d12_begin(target, kWidth, kHeight)) {
      check("ten frames run through the three frame slots", 0, "a frame did not begin");
      break;
    }
    gpu_d3d12_clear(i % 2 == 0 ? 0xff0000ffu : 0x00ff00ffu);
    if (!gpu_d3d12_end(0)) {
      check("ten frames run through the three frame slots", 0, "a frame did not submit");
      break;
    }
  }
  Pixel green = {0x00, 0xff, 0x00, 0xff, 0};
  offscreen_frame(target, kWidth, kHeight, 0x00ff00ff, green,
                  "the last of ten in-flight frames reads back");

  check("the lazy D3D11-on-12 device is made", gpu_d3d12_fallback_device());
  check("the D3D11-on-12 device is reused", gpu_d3d12_fallback_device());

  // The shared ui_quad/ui_image pipelines against the merged DXIL: a solid rect, a rounded rect
  // and a 2x2 texture, each read back at pixels whose analytic coverage is unambiguous.
  int lazy_created = 0, lazy_loaded = 0;
  gpu_d3d12_pso_counters(&lazy_created, &lazy_loaded);
  char lazy_detail[64];
  std::snprintf(lazy_detail, sizeof(lazy_detail), "created=%d cached=%d", lazy_created,
                lazy_loaded);
  check("pipeline objects are made lazily", lazy_created == 0 && lazy_loaded == 0, lazy_detail);

  GpuTransform xform;
  std::memset(&xform, 0, sizeof(xform));
  xform.m[0] = xform.m[3] = 1.0f;
  xform.inv[0] = xform.inv[3] = 1.0f;
  xform.scale = 1.0f;
  xform.flags = GPU_XFORM_AXIS_ALIGNED;
  GpuClip clip;
  std::memset(&clip, 0, sizeof(clip));
  clip.rect[2] = (float)kWidth;
  clip.rect[3] = (float)kHeight;
  clip.curve0_mode = GPU_CLIP_CURVE_NONE;
  clip.curve1_mode = GPU_CLIP_CURVE_NONE;
  GpuQuad quad;
  std::memset(&quad, 0, sizeof(quad));
  quad.box[0] = 8.0f;
  quad.box[1] = 8.0f;
  quad.box[2] = 16.0f;
  quad.box[3] = 16.0f;
  quad.fill_color[0] = 1.0f;
  quad.fill_color[3] = 1.0f;
  quad.flags = GPU_QUAD_AXIS_FAST;
  GpuD3D12Draw draw;
  draw.kind = GPU_BATCH_QUAD;
  draw.index = 0;
  GpuD3D12Scene scene;
  std::memset(&scene, 0, sizeof(scene));
  scene.quads = &quad;
  scene.quad_count = 1;
  scene.xforms = &xform;
  scene.xform_count = 1;
  scene.clips = &clip;
  scene.clip_count = 1;
  scene.draws = &draw;
  scene.draw_count = 1;

  unsigned char pixel[4];
  check("the ui_quad scene draws", render_scene(target, kWidth, kHeight, &scene, 16, 16, pixel));
  check_pixel("a solid quad fills its interior", pixel, 255, 0, 0, 255, 0);
  render_scene(target, kWidth, kHeight, &scene, 4, 4, pixel);
  check_pixel("a solid quad leaves the background", pixel, 255, 255, 255, 255, 0);
  render_scene(target, kWidth, kHeight, &scene, 30, 30, pixel);
  check_pixel("a solid quad stops at its edge", pixel, 255, 255, 255, 255, 0);

  // The rounded path: radius 8 on a 32x24 box, so the corner at (16,16) is empty while the centre
  // is filled.
  quad.box[2] = 32.0f;
  quad.box[3] = 24.0f;
  quad.radii0[0] = quad.radii0[1] = quad.radii0[2] = quad.radii0[3] = 8.0f;
  quad.radii1[0] = quad.radii1[1] = quad.radii1[2] = quad.radii1[3] = 8.0f;
  quad.flags = 0;
  render_scene(target, kWidth, kHeight, &scene, 24, 20, pixel);
  check_pixel("a rounded quad fills its centre", pixel, 255, 0, 0, 255, 0);
  render_scene(target, kWidth, kHeight, &scene, 9, 9, pixel);
  check_pixel("a rounded quad cuts its corner", pixel, 255, 255, 255, 255, 0);

  // The image pipeline: a 2x2 opaque texture scaled to 16x16, sampled nearest, so each quadrant
  // is one texel.
  unsigned char texels[16] = {255, 0,   0,   255, 0,   255, 0,   255,
                              0,   0,   255, 255, 255, 255, 255, 255};
  int texture = gpu_d3d12_texture_create(2, 2, texels, 8);
  check("a sampled texture is created", texture >= 0);
  GpuImage image;
  std::memset(&image, 0, sizeof(image));
  image.dst_box[0] = 40.0f;
  image.dst_box[1] = 8.0f;
  image.dst_box[2] = 16.0f;
  image.dst_box[3] = 16.0f;
  image.src_uv[2] = image.src_uv[3] = 1.0f;
  image.uv_clamp[2] = image.uv_clamp[3] = 1.0f;
  image.tint[0] = image.tint[1] = image.tint[2] = image.tint[3] = 1.0f;
  image.texture_id = (uint32_t)texture;
  image.flags = GPU_IMAGE_OPAQUE | GPU_IMAGE_NEAREST;
  draw.kind = GPU_BATCH_IMAGE;
  scene.quads = NULL;
  scene.quad_count = 0;
  scene.images = &image;
  scene.image_count = 1;
  int drawn = render_scene(target, kWidth, kHeight, &scene, 44, 12, pixel);
  check("the ui_image scene draws", drawn);
  check_pixel("an image's top-left texel lands top-left", pixel, 255, 0, 0, 255, 0);
  render_scene(target, kWidth, kHeight, &scene, 52, 12, pixel);
  check_pixel("an image's top-right texel lands top-right", pixel, 0, 255, 0, 255, 0);
  render_scene(target, kWidth, kHeight, &scene, 44, 20, pixel);
  check_pixel("an image's bottom-left texel lands bottom-left", pixel, 0, 0, 255, 255, 0);
  render_scene(target, kWidth, kHeight, &scene, 52, 20, pixel);
  check_pixel("an image's bottom-right texel lands bottom-right", pixel, 255, 255, 255, 255, 0);

  int created = 0, loaded = 0;
  gpu_d3d12_pso_counters(&created, &loaded);
  std::printf("info pso created=%d cached=%d\n", created, loaded);
  if (cache_expect != NULL) {
    char detail[128];
    std::snprintf(detail, sizeof(detail), "created=%d cached=%d", created, loaded);
    if (std::strcmp(cache_expect, "create") == 0) {
      check("the first run creates both pipelines with no cached blob", created == 2 && loaded == 0,
            detail);
    } else if (std::strcmp(cache_expect, "load") == 0) {
      check("the warm run creates both pipelines from their cached blobs", created == 2 && loaded == 2,
            detail);
    }
  }
  gpu_d3d12_texture_destroy(texture);

  // 260 create/destroy rounds outlast the 255 texture descriptors a full heap holds; a destroyed
  // texture must give its descriptor back, or uploads start failing before device teardown.
  int churn_ok = 1;
  for (int i = 0; i < 260; i++) {
    int churn = gpu_d3d12_texture_create(1, 1, texels, 8);
    if (churn < 0) {
      churn_ok = 0;
      break;
    }
    gpu_d3d12_texture_destroy(churn);
  }
  check("texture descriptors are reused after destroy", churn_ok, churn_ok ? "" : "creation failed");

  // Fill the texture table: 256 textures plus the white pair must fit the 257-pair heap, the
  // next texture is refused, and a destroyed slot is reused. gpu_d3d12.cpp's GPU_D3D12_TEXTURES.
  const int kTextureSlots = 256;
  int ids[256];
  int made = 0;
  for (int i = 0; i < kTextureSlots; i++) {
    ids[i] = gpu_d3d12_texture_create(1, 1, texels, 8);
    if (ids[i] < 0) break;
    made++;
  }
  char fill_detail[64];
  std::snprintf(fill_detail, sizeof(fill_detail), "made=%d/%d", made, kTextureSlots);
  check("the texture table fills every slot", made == kTextureSlots, fill_detail);
  check("a texture beyond the table is refused", gpu_d3d12_texture_create(1, 1, texels, 8) < 0);
  int reused_slot = -1;
  if (made > 0) {
    gpu_d3d12_texture_destroy(ids[0]);
    reused_slot = gpu_d3d12_texture_create(1, 1, texels, 8);
  }
  check("a freed texture slot is reused", reused_slot >= 0);
  if (reused_slot >= 0) gpu_d3d12_texture_destroy(reused_slot);
  for (int i = 1; i < made; i++) gpu_d3d12_texture_destroy(ids[i]);

  // The fallback span cache: two spans that cannot share the budget, and the first one is in use
  // by this frame. It must not be evicted to make room for the second: the frame would sample a
  // texture that now holds another span's picture, so the second upload is refused instead.
  _putenv_s("NATIVE_GPU_FALLBACK_BUDGET", "200000");
  {
    GpuRasterDevice *dev = gpu_d3d12_raster_device();
    check("the D3D12 raster device exists", dev != NULL && dev->ops != NULL);
    if (dev != NULL && dev->ops != NULL) {
      unsigned char *span = (unsigned char *)std::malloc(200 * 200 * 4);
      if (span != NULL) std::memset(span, 255, 200 * 200 * 4);
      int began = span != NULL ? dev->ops->begin_frame(dev->impl) : 0;
      int first = -1, second = -1, kept = -1;
      if (began) {
        first = dev->ops->fallback_texture(dev->impl, 0x1111u, span, 200, 200, 0, 0);
        second = dev->ops->fallback_texture(dev->impl, 0x2222u, span, 200, 200, 0, 0);
        int x = 0, y = 0, w = 0, h = 0;
        kept = dev->ops->fallback_lookup(dev->impl, 0x1111u, &x, &y, &w, &h);
        dev->ops->fallback_end_frame(dev->impl);
        dev->ops->cancel_frame(dev->impl);
      }
      check("a span this frame uses survives a later span that does not fit",
            began && first >= 0 && second < 0 && kept == first);
      std::free(span);
    }
  }
  // Spans that change every frame: each change is another key, so a page of text redrawn per frame
  // keeps uploading spans that take no room in bytes. The cache has to keep the device's texture
  // slots turning over instead: 600 spans for a 256-slot table. Before it retired a span for a
  // slot, the 257th upload was refused, which replays the frame and leaves the window on the
  // host's raster for good. 2x2 spans: the budget the block above leaves in place is 200000 bytes,
  // so nothing here is evicted for bytes and only the table's slots are under pressure.
  {
    GpuRasterDevice *dev = gpu_d3d12_raster_device();
    const int kSpanW = 2, kSpanH = 2;
    const int kPerFrame = 5, kFrames = 120;
    unsigned char *span = (unsigned char *)std::malloc(kSpanW * kSpanH * 4);
    if (span != NULL) std::memset(span, 128, kSpanW * kSpanH * 4);
    int refused_frame = -1;
    int lost_frame = -1;
    if (dev != NULL && dev->ops != NULL && span != NULL) {
      for (int f = 0; f < kFrames; f++) {
        if (!dev->ops->begin_frame(dev->impl)) { refused_frame = f; break; }
        dev->ops->fallback_begin_frame(dev->impl);
        for (int k = 0; k < kPerFrame; k++) {
          uint64_t key = 0x90000ull + (uint64_t)f * kPerFrame + (uint64_t)k;
          if (dev->ops->fallback_texture(dev->impl, key, span, kSpanW, kSpanH, 0, 0) < 0) {
            if (refused_frame < 0) refused_frame = f;
          }
        }
        // The frame's own spans are still there to be drawn, whatever was retired for them.
        for (int k = 0; k < kPerFrame; k++) {
          uint64_t key = 0x90000ull + (uint64_t)f * kPerFrame + (uint64_t)k;
          int x = 0, y = 0, w = 0, h = 0;
          if (dev->ops->fallback_lookup(dev->impl, key, &x, &y, &w, &h) < 0 && lost_frame < 0) {
            lost_frame = f;
          }
        }
        dev->ops->fallback_end_frame(dev->impl);
      }
    }
    std::free(span);
    char detail[128];
    std::snprintf(detail, sizeof(detail), "refused on frame %d, a span lost on frame %d of %d",
                  refused_frame, lost_frame, kFrames);
    check("spans that change every frame keep uploading", refused_frame < 0,
          refused_frame < 0 ? "" : detail);
    check("a frame's own spans survive the spans that take the table's slots", lost_frame < 0,
          lost_frame < 0 ? "" : detail);
  }

  // A decoded image takes its texture from the same 256-slot table the fallback spans hold. With
  // every slot a span this frame does not name, the image's upload has to retire one: a refused
  // image texture sets the host's texture-failed flag, which replays the frame and leaves the
  // window on the host's raster for good, though the span was there to give up.
  {
    GpuRasterDevice *dev = gpu_d3d12_raster_device();
    const int kSpanW = 2, kSpanH = 2;
    unsigned char *span = (unsigned char *)std::malloc(kSpanW * kSpanH * 4);
    if (span != NULL) std::memset(span, 64, kSpanW * kSpanH * 4);
    int filled = 0, ours = -1, image = -1, kept = -1;
    if (dev != NULL && dev->ops != NULL && span != NULL) {
      // A frame that fills the table with spans of its own, so none of them is evictable yet.
      if (dev->ops->begin_frame(dev->impl)) {
        dev->ops->fallback_begin_frame(dev->impl);
        for (; filled < 1000; filled++) {
          uint64_t key = 0x710000ull + (uint64_t)filled;
          if (dev->ops->fallback_texture(dev->impl, key, span, kSpanW, kSpanH, 0, 0) < 0) break;
        }
        dev->ops->fallback_end_frame(dev->impl);
      }
      // The next frame owns one span, and asks for an image's texture beside it.
      if (dev->ops->begin_frame(dev->impl)) {
        dev->ops->fallback_begin_frame(dev->impl);
        ours = dev->ops->fallback_texture(dev->impl, 0x720000ull, span, kSpanW, kSpanH, 0, 0);
        image = gpu_d3d12_texture_create_pbgra(kSpanW, kSpanH, span, kSpanW * 4);
        int x = 0, y = 0, w = 0, h = 0;
        kept = dev->ops->fallback_lookup(dev->impl, 0x720000ull, &x, &y, &w, &h);
        dev->ops->fallback_end_frame(dev->impl);
        dev->ops->cancel_frame(dev->impl);
        if (image >= 0) gpu_d3d12_texture_destroy(image);
      }
    }
    std::free(span);
    char detail[160];
    std::snprintf(detail, sizeof(detail), "filled=%d ours=%d image=%d kept=%d", filled, ours, image,
                  kept);
    check("an image texture retires a span for a slot when the table is full", image >= 0, detail);
    check("the span the frame uploaded keeps its slot for the image's texture",
          ours >= 0 && kept == ours, detail);
  }

  _putenv_s("NATIVE_GPU_FALLBACK_BUDGET", "");

  // A real HWND's flip-model chain: attach, clear three frames, present, resize, retarget.
  WNDCLASSEXW window_class;
  std::memset(&window_class, 0, sizeof(window_class));
  window_class.cbSize = sizeof(window_class);
  window_class.lpfnWndProc = smoke_window_proc;
  window_class.hInstance = GetModuleHandleW(NULL);
  window_class.lpszClassName = L"native-d3d12-smoke";
  RegisterClassExW(&window_class);
  HWND hwnd = CreateWindowExW(0, L"native-d3d12-smoke", L"Native D3D12 smoke", WS_OVERLAPPEDWINDOW,
                              CW_USEDEFAULT, CW_USEDEFAULT, 320, 240, NULL, NULL,
                              window_class.hInstance, NULL);
  check("a window is created", hwnd != NULL);
  if (hwnd != NULL) {
    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    RECT client;
    GetClientRect(hwnd, &client);
    int width = client.right - client.left;
    int height = client.bottom - client.top;
    check("the swap chain attaches to an HWND", gpu_d3d12_attach_hwnd(hwnd, width, height));
    int presented = 1;
    for (int i = 0; i < 3; i++) {
      if (!gpu_d3d12_begin(-1, width, height)) {
        presented = 0;
        break;
      }
      const unsigned int clear = i == 0 ? 0xff0000ffu : i == 1 ? 0x00ff00ffu : 0x0000ffffu;
      gpu_d3d12_clear(clear);
      if (!gpu_d3d12_end(1)) {
        presented = 0;
        break;
      }
    }
    check("the window presents three frames", presented);
    check("the window's device is still usable", !gpu_d3d12_device_lost());

    SetWindowPos(hwnd, NULL, 0, 0, 420, 340, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
    GetClientRect(hwnd, &client);
    width = client.right - client.left;
    height = client.bottom - client.top;
    check("the swap chain resizes", gpu_d3d12_resize(width, height));
    int drawn = gpu_d3d12_begin(-1, width, height);
    if (drawn) {
      gpu_d3d12_clear(0xff8000ffu);
      drawn = gpu_d3d12_end(1);
    }
    check("a resized window frame draws and presents", drawn);
    check("retargeting on one display is a no-op", gpu_d3d12_retarget());
    check("the window's device is still usable after resize", !gpu_d3d12_device_lost());
  }

  if (gpu_d3d12_debug_layer() == 1) {
    int layer_errors = gpu_d3d12_debug_error_count();
    char detail[160];
    std::snprintf(detail, sizeof(detail), "the debug layer stored %d error%s", layer_errors,
                  layer_errors == 1 ? "" : "s");
    check("the D3D12 debug layer recorded no errors", layer_errors == 0, detail);
    if (layer_errors != 0) gpu_d3d12_debug_print_messages();
  }

  gpu_d3d12_offscreen_destroy(target);

  // Shut down immediately after a submitted frame. The offscreen destroy above waited the ring,
  // so this frame is still in flight when shutdown begins: the device must wait for it rather
  // than release the swap chain's buffers or a frame slot's allocator the GPU is still reading.
  if (hwnd != NULL) {
    RECT client;
    GetClientRect(hwnd, &client);
    const int w = client.right - client.left;
    const int h = client.bottom - client.top;
    int submitted = 0;
    if (gpu_d3d12_begin(-1, w, h)) {
      gpu_d3d12_clear(0x336699ffu);
      submitted = gpu_d3d12_end(1);
    }
    check("a frame is submitted immediately before shutdown", submitted);
  }
  gpu_d3d12_shutdown();
  check("shutdown releases the device", !gpu_d3d12_ready());
  if (hwnd != NULL) DestroyWindow(hwnd);

  if (g_failures == 0) std::printf("\nall passed\n");
  else std::printf("\n%d failed\n", g_failures);
  return g_failures == 0 ? 0 : 1;
}
