// A live Wayland smoke test: opens the window against a running compositor (a headless weston in
// CI or on a developer's machine), checks the first configure, pumps the display, and exercises
// the window controls. It proves the dlopen loader, vendored protocol glue and registry/xdg-shell
// path against a real compositor, not only the pure helpers.
#include <stdio.h>

#include "linux_window.h"

static int events;
static int configured;
static void on_event(void *ctx, int32_t ev) { (void)ctx; (void)ev; events++; }
static void on_resize(void *ctx, double w, double h) {
  (void)ctx; (void)h;
  if (w > 0) configured = 1;
}

int main(void) {
  LinuxWindowHost host = { NULL, on_event, NULL, NULL, NULL, NULL, on_resize };
  LinuxWindow *w = linux_window_wayland_open(320, 240, (const uint8_t *)"native window", 13, &host);
  if (w == NULL) {
    printf("FAIL open\n");
    return 1;
  }
  printf("ok   open %.0fx%.0f scale %.3f refresh %.3f\n", linux_window_wayland_width(w),
         linux_window_wayland_height(w), linux_window_wayland_backing_scale(w), linux_window_wayland_refresh_interval(w));
  if (!configured || linux_window_wayland_width(w) <= 0 || linux_window_wayland_backing_scale(w) <= 0) {
    printf("FAIL configure\n");
    linux_window_wayland_destroy(w);
    return 1;
  }
  for (int i = 0; i < 12; i++) linux_window_wayland_poll(w, 10, NULL);
  linux_window_wayland_set_title(w, (const uint8_t *)"native window 2", 15);
  linux_window_wayland_set_resizable(w, 0);
  linux_window_wayland_set_size_limits(w, 100, 100, 800, 600);
  linux_window_wayland_set_hidden(w, 1);
  linux_window_wayland_set_hidden(w, 0);
  linux_window_wayland_destroy(w);
  printf("ok   controls (events %d)\n", events);
  printf("\nall passed\n");
  return 0;
}
