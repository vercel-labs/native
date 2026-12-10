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

static LRESULT CALLBACK smoke_window_proc(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam) {
  return DefWindowProcW(hwnd, message, wparam, lparam);
}

int main(int argc, char **argv) {
  // Unbuffered, so a crash still shows the checks that ran before it in a CI log.
  std::setvbuf(stdout, NULL, _IONBF, 0);
  const int warp = has_arg(argc, argv, "--warp");
  const int require_debug = has_arg(argc, argv, "--require-debug");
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
