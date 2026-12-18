// The app host's own window path, driven directly: host_open() must open the window through the
// window layer's backend dispatcher. Run in an X11-only session it takes the X11 backend (its
// NATIVE_SCALE reaches host_backing_scale); run in a Wayland-only session it takes the Wayland
// backend (host_view_width is the compositor's configure). A host that opens one backend directly,
// or only opens when Wayland is present, fails one of the two.
//
// Built by tests/linux-host-open.ts with the same host sources and libraries an app links, but
// without the app runtime: this is the host's own entry point, not a page.
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void host_open(double width, double height, const uint8_t *title, size_t title_len);
int32_t host_poll(double timeout, void (*tick)(void));
void host_begin(uint32_t background);
void host_present(double width, double height);
void host_fill_rect(double x, double y, double w, double h, double radius, uint32_t color);
void host_damage_begin(uint32_t background, const uint8_t *rects, size_t n);
void host_present_damage(const uint8_t *rects, size_t n, double width, double height);
int32_t host_snapshot_composited(const uint8_t *path, size_t path_len, double width, double height,
                                 double scale);
int32_t host_snapshot(const uint8_t *path, size_t path_len, double width, double height,
                      double scale);
double host_view_width(void);
double host_view_height(void);
double host_backing_scale(void);
void host_window_close(int32_t id);
int32_t host_test_gpu_raster_clip_box(int *ox, int *oy, int *ow, int *oh);
int linux_window_x11_available(void);

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  if (strcmp(mode, "x11") == 0 && !linux_window_x11_available()) {
    printf("SKIP host-open x11 (the X11 libraries are not installed)\n");
    return 0;
  }
  host_open(400, 300, (const uint8_t *)"host open", 9);
  // A few short turns of the host loop: enough for the backend to deliver its configure. The
  // timeout is in seconds, as the runtime's hostPoll takes it.
  for (int i = 0; i < 20; i++) host_poll(0.01, NULL);
  double width = host_view_width(), height = host_view_height();
  double scale = host_backing_scale();
  int ok;
  if (strcmp(mode, "x11") == 0) {
    // The X11 backend's scale comes from NATIVE_SCALE; without a window the host answers 1.
    ok = scale > 2.4 && scale < 2.6;
  } else {
    // The Wayland compositor's configure is the window's size; a dispatcher that did not open
    // the window leaves it at zero.
    ok = width >= 399.0 && height >= 299.0;
  }
  // A frame through the host's own present path: with a GPU device the window presenter takes the
  // picture, and without one this is the picture the host already kept. Either way it must not
  // fail or crash, and the presenter's teardown runs in host_window_close.
  host_begin(0x336699ffu);
  for (int i = 0; i < 3; i++) {
    host_present(width > 0 ? width : 400, height > 0 ? height : 300);
    host_poll(0.01, NULL);
  }

  // A snapshot after a damage-limited frame must keep the content the damage did not touch. With a
  // presenter the retained picture is the window's; a snapshot that read the unused headless
  // picture would show only the damaged rect on the background.
  if (argc > 2) {
    const double W = width > 0 ? width : 400, H = height > 0 ? height : 300;
    host_begin(0x203040ffu);
    host_fill_rect(10, 10, 50, 40, 0, 0xff0000ffu);
    host_present(W, H);
    host_poll(0.01, NULL);
    const uint8_t damage[] = "60,10,50,40";
    host_damage_begin(0x203040ffu, damage, sizeof(damage) - 1);
    host_fill_rect(60, 10, 50, 40, 0, 0x0000ffffu);
    host_present_damage(damage, sizeof(damage) - 1, W, H);
    host_poll(0.01, NULL);
    if (!host_snapshot_composited((const uint8_t *)argv[2], strlen(argv[2]), W, H, 1.0)) {
      printf("FAIL host-open %s snapshot failed\n", mode);
      ok = 0;
    } else {
      FILE *f = fopen(argv[2], "rb");
      int pw = (int)W, ph = (int)H;
      unsigned char *px = (unsigned char *)malloc((size_t)pw * (size_t)ph * 4u);
      size_t got = (f != NULL && px != NULL) ? fread(px, 4, (size_t)pw * (size_t)ph, f) : 0;
      if (f != NULL) fclose(f);
      int first_ok = got == (size_t)pw * (size_t)ph &&
                     px[((size_t)15 * pw + 15) * 4] == 0xff &&
                     px[((size_t)15 * pw + 15) * 4 + 1] == 0x00;
      int second_ok = got == (size_t)pw * (size_t)ph &&
                      px[((size_t)15 * pw + 70) * 4 + 2] == 0xff &&
                      px[((size_t)15 * pw + 70) * 4] == 0x00;
      if (!first_ok || !second_ok) {
        printf("FAIL host-open %s snapshot lost content (%d, %d)\n", mode, first_ok, second_ok);
        ok = 0;
      }
      free(px);
    }
    // The fallback raster's clips intersect: a text run starting at x=4 under clips at x=4 and
    // x=14 may only paint from x=14 on. Only a build with the Vulkan rasterizer has the probe.
    if (getenv("NATIVE_GPU_RASTER") != NULL) {
      int ox = 0, oy = 0, ow = 0, oh = 0;
      int got = host_test_gpu_raster_clip_box(&ox, &oy, &ow, &oh);
      if (!got || ox < 14) {
        printf("FAIL host-open %s fallback clips do not intersect (x=%d w=%d)\n", mode, ox, ow);
        ok = 0;
      }
    }
    // The plain host_snapshot entry has the same duty; a run of the runtime can use either.
    if (argc > 3) {
      if (!host_snapshot((const uint8_t *)argv[3], strlen(argv[3]), W, H, 1.0)) {
        printf("FAIL host-open %s plain snapshot failed\n", mode);
        ok = 0;
      } else {
        FILE *f = fopen(argv[3], "rb");
        int pw = (int)W, ph = (int)H;
        unsigned char *px = (unsigned char *)malloc((size_t)pw * (size_t)ph * 4u);
        size_t got = (f != NULL && px != NULL) ? fread(px, 4, (size_t)pw * (size_t)ph, f) : 0;
        if (f != NULL) fclose(f);
        int first_ok = got == (size_t)pw * (size_t)ph &&
                       px[((size_t)15 * pw + 15) * 4] == 0xff &&
                       px[((size_t)15 * pw + 15) * 4 + 1] == 0x00;
        int second_ok = got == (size_t)pw * (size_t)ph &&
                        px[((size_t)15 * pw + 70) * 4 + 2] == 0xff &&
                        px[((size_t)15 * pw + 70) * 4] == 0x00;
        if (!first_ok || !second_ok) {
          printf("FAIL host-open %s plain snapshot lost content (%d, %d)\n", mode, first_ok,
                 second_ok);
          ok = 0;
        }
        free(px);
      }
    }
  }
  printf("%s host-open %s size=%.0fx%.0f scale=%.3f\n", ok ? "PASS" : "FAIL", mode, width, height,
         scale);
  host_window_close(0);
  return ok ? 0 : 1;
}
