#include <stdio.h>
#include "linux_window.h"
static int events, configured;
static void on_event(void *ctx, int32_t ev) { (void)ctx; (void)ev; events++; }
static void on_resize(void *ctx, double w, double h) { (void)ctx; (void)h; if (w > 0) configured = 1; }
int main(void) {
  LinuxWindowHost host = { NULL, on_event, NULL, NULL, NULL, NULL, on_resize };
  LinuxWindow *w = linux_window_open(320, 240, (const uint8_t *)"native x11", 10, &host);
  if (w == NULL) { printf("FAIL open\n"); return 1; }
  printf("open %.0fx%.0f scale %.3f refresh %.3f\n", linux_window_width(w), linux_window_height(w),
         linux_window_backing_scale(w), linux_window_refresh_interval(w));
  if (!configured || linux_window_width(w) <= 0 || linux_window_backing_scale(w) <= 0) { printf("FAIL configure\n"); return 1; }
  for (int i = 0; i < 12; i++) linux_window_poll(w, 10, NULL);
  linux_window_set_title(w, (const uint8_t *)"native x11 2", 12);
  linux_window_set_size(w, 400, 300);
  linux_window_set_resizable(w, 1);
  linux_window_set_size_limits(w, 100, 100, 800, 600);
  linux_window_set_fullscreen(w, 0);
  linux_window_set_hidden(w, 1);
  linux_window_set_hidden(w, 0);
  for (int i = 0; i < 12; i++) linux_window_poll(w, 10, NULL);
  printf("after %.0fx%.0f events %d\n", linux_window_width(w), linux_window_height(w), events);
  linux_window_destroy(w);
  printf("PASS\n");
  return 0;
}
