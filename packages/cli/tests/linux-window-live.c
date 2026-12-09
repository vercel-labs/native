// A live Wayland smoke test: opens the window against a running compositor (a headless weston in
// CI or on a developer's machine), checks the first configure, pumps the display, and exercises
// the window controls. It proves the dlopen loader, vendored protocol glue and registry/xdg-shell
// path against a real compositor, not only the pure helpers.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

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
  printf("ok   open %.0fx%.0f scale %.3f refresh %.3f\n", linux_window_width(w),
         linux_window_height(w), linux_window_backing_scale(w), linux_window_refresh_interval(w));
  if (!configured || linux_window_width(w) <= 0 || linux_window_backing_scale(w) <= 0) {
    printf("FAIL configure\n");
    linux_window_destroy(w);
    return 1;
  }
  for (int i = 0; i < 12; i++) linux_window_poll(w, 10, NULL);
  // A clipboard flood must not evict the window's proxy metadata: resize after thousands of
  // event-created offers, then keep dispatching (which acks the configure with the real serial).
#ifdef NATIVE_WINDOW_TEST
  linux_window_wayland_test_flood_offers(5000);
  if (linux_window_wayland_test_external_count() != 256) { printf("FAIL offer pool cap\n"); linux_window_destroy(w); return 1; }
#endif
  linux_window_set_size(w, 400, 300);
  for (int i = 0; i < 50; i++) linux_window_poll(w, 10, NULL);
  if (linux_window_width(w) < 399 || linux_window_width(w) > 400) {
    printf("FAIL resize after offer flood width=%.0f\n", linux_window_width(w));
    linux_window_destroy(w);
    return 1;
  }
  linux_window_set_title(w, (const uint8_t *)"native window 2", 15);
  linux_window_set_resizable(w, 0);
  linux_window_set_size_limits(w, 100, 100, 800, 600);

  // Fullscreen state follows the compositor's configure, not the request: the request alone must
  // not report the new state, and a compositor that confirms it must update the window.
  linux_window_set_fullscreen(w, 1);
  if (linux_window_fullscreen(w)) { printf("FAIL fullscreen reported before configure\n"); linux_window_destroy(w); return 1; }
  for (int i = 0; i < 200 && !linux_window_fullscreen(w); i++) linux_window_poll(w, 10, NULL);
  if (!linux_window_fullscreen(w)) { printf("FAIL fullscreen on not confirmed\n"); linux_window_destroy(w); return 1; }
  linux_window_set_fullscreen(w, 0);
  for (int i = 0; i < 100; i++) linux_window_poll(w, 10, NULL);

  // The clipboard data source: its send callback must serve the text (not the window pointer),
  // and a cancel must clear the window's source so a later destroy is not a double free.
#ifdef NATIVE_WINDOW_TEST
  linux_window_clipboard_write(w, "native clipboard");
  // A paste in the same window is served from its own selection, ready at once and without
  // waiting on the protocol.
  size_t self_len = 0;
  char *self_text = NULL;
  if (linux_window_clipboard_read_begin(w) &&
      linux_window_clipboard_read_status(w) == LINUX_CLIPBOARD_READY) {
    self_text = linux_window_clipboard_read_take(w, &self_len);
  }
  if (self_text == NULL || self_len != 16 || strcmp(self_text, "native clipboard") != 0) {
    printf("FAIL self paste got=%s\n", self_text != NULL ? self_text : "(null)");
    free(self_text);
    linux_window_destroy(w);
    return 1;
  }
  free(self_text);
  char sent[64];
  if (!linux_window_wayland_test_clipboard_send(w, sent, sizeof(sent)) || strcmp(sent, "native clipboard") != 0) {
    printf("FAIL clipboard send got=%s\n", sent);
    linux_window_destroy(w);
    return 1;
  }
  // A recipient that never drains its pipe must not hold the event loop: the write waits on the
  // loop, frames keep ticking, and the transfer is dropped at its deadline.
  linux_window_clipboard_write(w, "stalled copy");
  if (!linux_window_wayland_test_clipboard_send_stalled(w)) {
    printf("FAIL a stalled send was not queued\n");
    linux_window_destroy(w);
    return 1;
  }
  struct timespec started, ended;
  clock_gettime(CLOCK_MONOTONIC, &started);
  int ticked = 0;
  size_t pending = linux_window_wayland_test_clipboard_pending(w);
  double worst_ms = 0;
  while (pending > 0 && ticked < 400) {
    struct timespec a, b;
    clock_gettime(CLOCK_MONOTONIC, &a);
    linux_window_poll(w, 5, NULL);
    clock_gettime(CLOCK_MONOTONIC, &b);
    double ms = (double)(b.tv_sec - a.tv_sec) * 1000.0 + (double)(b.tv_nsec - a.tv_nsec) / 1e6;
    if (ms > worst_ms) worst_ms = ms;
    ticked++;
    pending = linux_window_wayland_test_clipboard_pending(w);
  }
  clock_gettime(CLOCK_MONOTONIC, &ended);
  double waited = (double)(ended.tv_sec - started.tv_sec) * 1000.0 +
                  (double)(ended.tv_nsec - started.tv_nsec) / 1e6;
  if (pending != 0 || ticked < 10 || waited < 1000.0 || worst_ms > 100.0) {
    printf("FAIL stalled send pending=%zu ticks=%d waited=%.0fms worst=%.1fms\n", pending, ticked,
           waited, worst_ms);
    linux_window_destroy(w);
    return 1;
  }
  if (!linux_window_wayland_test_clipboard_cancel(w)) {
    printf("FAIL clipboard cancel left the source\n");
    linux_window_destroy(w);
    return 1;
  }
  linux_window_clipboard_write(w, "replacement");
  // Closing with a transfer still in flight: the window cancels it as it goes away, and nothing
  // reaches the freed window afterwards (this harness runs under AddressSanitizer).
  if (!linux_window_wayland_test_clipboard_send_stalled(w) ||
      linux_window_wayland_test_clipboard_pending(w) == 0) {
    printf("FAIL a send pending at close was not queued\n");
    linux_window_destroy(w);
    return 1;
  }
  printf("ok   a transfer was pending at close\n");
#endif
  linux_window_set_hidden(w, 1);
  linux_window_set_hidden(w, 0);
  linux_window_destroy(w);
  printf("ok   controls (events %d)\n", events);
  printf("\nall passed\n");
  return 0;
}
