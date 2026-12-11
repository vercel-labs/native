// The window presenter harness: opens a real window through the host's window layer, presents
// pictures through the Vulkan presenter on Mesa lavapipe, and checks that the frames reach the
// window, that a resize follows, that the main thread never waits on the compositor, and that the
// teardown is clean (the wrapper runs it with the validation layer and requires zero messages).
//
// It runs twice: once under Xvfb with only DISPLAY set, once under a headless weston with only
// WAYLAND_DISPLAY set. Under X11 the harness also reads the window back with XGetImage and checks
// the quadrant colours it presented; Wayland has no equivalent read from outside the compositor,
// so there it checks the frame counts and the clean exit.
// Built and run by vk-present-live.ts.

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <xcb/xcb.h>

#include "linux_window.h"
#include "compositor/vulkan.h"

static int failures;
static void check(const char *name, int ok, const char *detail) {
  if (!ok) failures++;
  if (ok || detail == NULL) printf("%s %s\n", ok ? "ok  " : "FAIL", name);
  else printf("%s %s (%s)\n", ok ? "ok  " : "FAIL", name, detail);
}

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static void sleep_ms(double ms) {
  struct timespec ts;
  ts.tv_sec = (time_t)(ms / 1000);
  ts.tv_nsec = (long)((ms - (double)ts.tv_sec * 1000.0) * 1e6);
  nanosleep(&ts, NULL);
}

/** Fills `px` with four opaque quadrants, BGRA premultiplied. */
static void fill_quadrants(unsigned char *px, int w, int h, uint32_t tl, uint32_t tr, uint32_t bl,
                           uint32_t br) {
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      uint32_t c = y < h / 2 ? (x < w / 2 ? tl : tr) : (x < w / 2 ? bl : br);
      unsigned char *p = px + ((size_t)y * (size_t)w + (size_t)x) * 4u;
      p[0] = (unsigned char)(c & 0xff);
      p[1] = (unsigned char)((c >> 8) & 0xff);
      p[2] = (unsigned char)((c >> 16) & 0xff);
      p[3] = 255;
    }
  }
}

static void fill_solid(unsigned char *px, int w, int h, uint32_t c) {
  fill_quadrants(px, w, h, c, c, c, c);
}

/** Polls the window for `ms`, which lets the backend flush its own input. */
static void pump(LinuxWindow *w, double ms) {
  double end = now_ms() + ms;
  while (now_ms() < end) {
    if (linux_window_poll(w, 5, NULL) < 0) return;
  }
}

/** Presents `frames` copies of `px`, one per poll, and waits for the presenter to show at least
 *  one of them. Answers the presented count the presenter reported. */
static unsigned long long present_and_wait(CompBackend *backend, LinuxWindow *w,
                                           const unsigned char *px, int pw, int ph,
                                           double deadline_ms) {
  unsigned long long before = 0, shown = 0, dropped = 0;
  comp_vulkan_present_stats(backend, &before, NULL);
  double end = now_ms() + deadline_ms;
  while (now_ms() < end) {
    comp_vulkan_present(backend, px, pw, ph, pw * 4);
    pump(w, 8);
    comp_vulkan_present_stats(backend, &shown, &dropped);
    if (shown > before) return shown;
  }
  return shown;
}

/** Reads pixel (x, y) of the X11 window through the harness's own connection. Answers 0 when the
 *  server gave no image, else the pixel as 0x00RRGGBB in *out. */
static int read_pixel(xcb_connection_t *conn, xcb_window_t win, int x, int y, uint32_t *out) {
  xcb_get_image_reply_t *reply = xcb_get_image_reply(
      conn, xcb_get_image(conn, XCB_IMAGE_FORMAT_Z_PIXMAP, win, (int16_t)x, (int16_t)y, 1, 1, ~0u),
      NULL);
  if (reply == NULL) return 0;
  // The pixel data follows the reply struct; the vendored header's accessor is not exported.
  const unsigned char *data = (const unsigned char *)reply + sizeof(xcb_get_image_reply_t);
  *out = reply->depth >= 24 ? ((uint32_t)data[2] << 16) | ((uint32_t)data[1] << 8) | data[0]
                            : 0;
  free(reply);
  return 1;
}

static int near_colour(uint32_t got, uint32_t want) {
  int dr = (int)((got >> 16) & 0xff) - (int)((want >> 16) & 0xff);
  int dg = (int)((got >> 8) & 0xff) - (int)((want >> 8) & 0xff);
  int db = (int)(got & 0xff) - (int)(want & 0xff);
  if (dr < 0) dr = -dr;
  if (dg < 0) dg = -dg;
  if (db < 0) db = -db;
  return dr <= 12 && dg <= 12 && db <= 12;
}

static void no_event(void *ctx, int32_t ev) { (void)ctx; (void)ev; }
static void no_pointer(void *ctx, double x, double y, double dx, double dy, int clicks, int mods) {
  (void)ctx; (void)x; (void)y; (void)dx; (void)dy; (void)clicks; (void)mods;
}
static void no_key(void *ctx, int32_t key, int mods, int repeat, const char *text) {
  (void)ctx; (void)key; (void)mods; (void)repeat; (void)text;
}
static void no_composition(void *ctx, int phase, const char *text) { (void)ctx; (void)phase; (void)text; }
static void no_focus(void *ctx, int focused) { (void)ctx; (void)focused; }
static void no_resize(void *ctx, double width, double height) { (void)ctx; (void)width; (void)height; }
static void no_fullscreen(void *ctx, int fullscreen) { (void)ctx; (void)fullscreen; }

int main(void) {
  static const double START_W = 320, START_H = 240;
  LinuxWindowHost host = {NULL, no_event, no_pointer, no_key, no_composition, no_focus,
                          no_resize, no_fullscreen};
  const uint8_t title[] = "native vk present";
  LinuxWindow *w = linux_window_open(START_W, START_H, title, sizeof(title) - 1, &host);
  if (w == NULL) {
    printf("skip: no window server\n");
    return 0;
  }
  double scale = linux_window_backing_scale(w);
  if (scale <= 0) scale = 1;
  int kind = linux_window_surface_kind(w);
  int is_x11 = kind == LINUX_WINDOW_X11;

  // Let the compositor's first configure land.
  pump(w, 200);
  int win_w = (int)linux_window_width(w) > 0 ? (int)linux_window_width(w) : (int)START_W;
  int win_h = (int)linux_window_height(w) > 0 ? (int)linux_window_height(w) : (int)START_H;
  int pw = (int)(win_w * scale > 0 ? win_w * scale : START_W);
  int ph = (int)(win_h * scale > 0 ? win_h * scale : START_H);

  CompVkWindowSurface surface = {kind, linux_window_surface_display(w),
                                 linux_window_surface_handle(w)};
  char why[256] = {0};
  CompBackend *backend = comp_vulkan_presenter_backend(pw, ph, &surface, why, sizeof(why));
  check("the window presenter is created", backend != NULL, why);
  if (backend == NULL) {
    linux_window_destroy(w);
    return 1;
  }

  unsigned char *px = (unsigned char *)malloc((size_t)pw * (size_t)ph * 4u);
  check("the picture buffer is allocated", px != NULL, NULL);
  if (px == NULL) {
    backend->vt->destroy(backend);
    linux_window_destroy(w);
    return 1;
  }
  const uint32_t RED = 0xff0000, GREEN = 0x00ff00, BLUE = 0x0000ff, WHITE = 0xffffff;
  fill_quadrants(px, pw, ph, RED, GREEN, BLUE, WHITE);

  // The presenter shows the picture; the main thread hands over frames without ever acquiring a
  // swapchain image, so a burst of handoffs must return long before a 60 Hz compositor could have
  // shown them. Some of them are dropped because every stage is busy, which is the design.
  unsigned long long shown0 = 0, dropped0 = 0, shown1 = 0, dropped1 = 0;
  comp_vulkan_present_stats(backend, &shown0, &dropped0);
  double t0 = now_ms();
  for (int i = 0; i < 200; i++) comp_vulkan_present(backend, px, pw, ph, pw * 4);
  double burst = now_ms() - t0;
  comp_vulkan_present_stats(backend, &shown1, &dropped1);
  char detail[128];
  snprintf(detail, sizeof(detail), "200 handoffs took %.1f ms", burst);
  check("the main thread never waits on the compositor", burst < 1500.0, detail);
  snprintf(detail, sizeof(detail), "%llu dropped", dropped1 - dropped0);
  check("a full stage ring drops frames instead of blocking", dropped1 > dropped0, detail);

  unsigned long long shown = present_and_wait(backend, w, px, pw, ph, 5000);
  snprintf(detail, sizeof(detail), "presented %llu", shown);
  check("the presenter shows a frame", shown > shown0, detail);

  if (is_x11) {
    // Read the window back from the X server: something must have arrived, and it must be the
    // colours the picture carried.
    xcb_connection_t *conn = xcb_connect(NULL, NULL);
    check("the harness opens its own X connection", conn != NULL && !xcb_connection_has_error(conn),
          "xcb_connect failed");
    if (conn != NULL && !xcb_connection_has_error(conn)) {
      xcb_window_t win = (xcb_window_t)linux_window_x11_test_window(w);
      int got = 0;
      uint32_t tl = 0, tr = 0, bl = 0, br = 0;
      for (int attempt = 0; attempt < 40 && !got; attempt++) {
        sleep_ms(50);
        uint32_t a = 0, b = 0, c = 0, d = 0;
        if (read_pixel(conn, win, pw / 4, ph / 4, &a) && read_pixel(conn, win, pw * 3 / 4, ph / 4, &b) &&
            read_pixel(conn, win, pw / 4, ph * 3 / 4, &c) && read_pixel(conn, win, pw * 3 / 4, ph * 3 / 4, &d)) {
          tl = a; tr = b; bl = c; br = d;
          got = 1;
        }
      }
      snprintf(detail, sizeof(detail), "%06x %06x %06x %06x", tl, tr, bl, br);
      check("the window shows the presented quadrants",
            got && near_colour(tl, RED) && near_colour(tr, GREEN) && near_colour(bl, BLUE) &&
                near_colour(br, WHITE),
            detail);

      // Resize: the compositor's new size reaches the presenter's swapchain, and the next picture
      // shows at the new size.
      uint32_t values[2] = {(uint32_t)(400 * scale + 0.5), (uint32_t)(300 * scale + 0.5)};
      xcb_configure_window(conn, win, XCB_CONFIG_WINDOW_WIDTH | XCB_CONFIG_WINDOW_HEIGHT, values);
      xcb_flush(conn);
      int resized = 0;
      for (int attempt = 0; attempt < 100 && !resized; attempt++) {
        pump(w, 20);
        resized = (int)linux_window_width(w) != win_w || (int)linux_window_height(w) != win_h;
      }
      check("the window resize reaches the host", resized, "no configure");
      if (resized) {
        int nw = (int)(linux_window_width(w) * scale), nh = (int)(linux_window_height(w) * scale);
        if (nw <= 0) nw = pw;
        if (nh <= 0) nh = ph;
        comp_vulkan_present_resize(backend, nw, nh);
        unsigned char *next = (unsigned char *)malloc((size_t)nw * (size_t)nh * 4u);
        if (next != NULL) {
          const uint32_t MAGENTA = 0xff00ff;
          fill_solid(next, nw, nh, MAGENTA);
          unsigned long long before = 0;
          comp_vulkan_present_stats(backend, &before, NULL);
          unsigned long long after = present_and_wait(backend, w, next, nw, nh, 5000);
          check("the presenter shows a frame after a resize", after > before, "no frame");
          sleep_ms(200);
          uint32_t centre = 0;
          int okpx = read_pixel(conn, win, nw / 2, nh / 2, &centre);
          snprintf(detail, sizeof(detail), "%06x", okpx ? centre : 0u);
          check("the resized window shows the new picture", okpx && near_colour(centre, MAGENTA),
                detail);
          free(next);
        }
        // Churn: every configure forces the swapchain out of date, so the presenter's recreate
        // and drop paths run under load. A frame slot left with an unsignalled fence, or a stage
        // whose ready semaphore was never consumed, stalls the presenter here and the waits below
        // time out.
        unsigned long long before_churn = 0;
        comp_vulkan_present_stats(backend, &before_churn, NULL);
        int churn_ok = 1;
        for (int round = 0; round < 12 && churn_ok; round++) {
          uint32_t size[2] = {(uint32_t)((round & 1 ? 320 : 400) * scale + 0.5),
                              (uint32_t)((round & 1 ? 240 : 300) * scale + 0.5)};
          xcb_configure_window(conn, win, XCB_CONFIG_WINDOW_WIDTH | XCB_CONFIG_WINDOW_HEIGHT, size);
          xcb_flush(conn);
          for (int attempt = 0; attempt < 50; attempt++) {
            pump(w, 10);
            if ((int)linux_window_width(w) == (int)(size[0] / scale)) break;
          }
          comp_vulkan_present_resize(backend, (int)size[0], (int)size[1]);
          unsigned char *pic = (unsigned char *)malloc((size_t)size[0] * (size_t)size[1] * 4u);
          if (pic == NULL) { churn_ok = 0; break; }
          fill_solid(pic, (int)size[0], (int)size[1], 0x00ff80u);
          unsigned long long before = 0, after = 0;
          comp_vulkan_present_stats(backend, &before, NULL);
          after = present_and_wait(backend, w, pic, (int)size[0], (int)size[1], 5000);
          free(pic);
          if (after <= before) churn_ok = 0;
        }
        check("the presenter survives repeated resizes", churn_ok, "no frame after a resize");

        // A swapchain recreation that fails must not strand the stage's ready semaphore: the next
        // frame has to keep presenting, and teardown must still finish.
        setenv("NATIVE_VK_RECREATE_FAIL", "1", 1);
        uint32_t churn_size[2] = {(uint32_t)(360 * scale + 0.5), (uint32_t)(280 * scale + 0.5)};
        xcb_configure_window(conn, win, XCB_CONFIG_WINDOW_WIDTH | XCB_CONFIG_WINDOW_HEIGHT,
                             churn_size);
        xcb_flush(conn);
        for (int attempt = 0; attempt < 50; attempt++) {
          pump(w, 10);
          if ((int)linux_window_width(w) == (int)(churn_size[0] / scale)) break;
        }
        comp_vulkan_present_resize(backend, (int)churn_size[0], (int)churn_size[1]);
        unsigned char *after_fail = (unsigned char *)malloc((size_t)churn_size[0] *
                                                            (size_t)churn_size[1] * 4u);
        int survives = 0;
        if (after_fail != NULL) {
          fill_solid(after_fail, (int)churn_size[0], (int)churn_size[1], 0x80ff00u);
          unsigned long long before = 0, after = 0;
          comp_vulkan_present_stats(backend, &before, NULL);
          // Two frames: the first hits the forced recreate failure, the next must present again.
          comp_vulkan_present(backend, after_fail, (int)churn_size[0], (int)churn_size[1],
                              (int)churn_size[0] * 4);
          pump(w, 30);
          after = present_and_wait(backend, w, after_fail, (int)churn_size[0],
                                   (int)churn_size[1], 5000);
          survives = after > before;
          free(after_fail);
        }
        check("a failed swapchain recreation does not strand the presenter", survives,
              "no frame after the forced failure");
      }
      xcb_disconnect(conn);
    }
  }

  // Destroying the presenter joins its thread and releases the surface before the window goes;
  // the process exits cleanly (and under AddressSanitizer, leak- and use-after-free-clean).
  backend->vt->destroy(backend);
  free(px);
  linux_window_destroy(w);
  printf(failures == 0 ? "all passed\n" : "%d failed\n", failures);
  return failures == 0 ? 0 : 1;
}
