// The Linux window layer's pure selection and translation helpers: which server a run picks, the
// 120ths fractional scale, the presentation clock, pointer buttons and wheel units, modifier
// bits, and the xkbcommon keysym to KEY_* table. No display and no Wayland library are needed.
#include <stdio.h>
#include <string.h>

#include "linux_window.h"

#ifdef NATIVE_WINDOW_TEST
#include <wayland-client-protocol.h>
void linux_wayland_test_remember(void *proxy, const struct wl_interface *interface);
void linux_wayland_test_forget(void *proxy);
const struct wl_interface *linux_wayland_test_interface(void *proxy);
void linux_wayland_test_remember_external(void *proxy, const struct wl_interface *interface);
size_t linux_wayland_test_external_count(void);
#endif

static int failed;
static void ok(const char *name, int cond) {
  if (!cond) failed++;
  printf("%s %s\n", cond ? "ok  " : "FAIL", name);
}

static int near(double a, double b) {
  double d = a - b;
  return d < 0 ? -d < 1e-9 : d < 1e-9;
}

int main(void) {
  ok("a headless run opens no window", linux_window_kind(1, "wayland-0", ":0") == LINUX_WINDOW_NONE);
  ok("Wayland wins when both displays are set", linux_window_kind(0, "wayland-0", ":0") == LINUX_WINDOW_WAYLAND);
  ok("X11 is the fallback", linux_window_kind(0, NULL, ":0") == LINUX_WINDOW_X11);
  ok("no display is no window", linux_window_kind(0, NULL, NULL) == LINUX_WINDOW_NONE);
  ok("an empty display name is no display", linux_window_kind(0, "", "") == LINUX_WINDOW_NONE);

  ok("scale 120ths is 1.0", near(linux_window_scale_from_120ths(120), 1.0));
  ok("scale 150ths is 1.25", near(linux_window_scale_from_120ths(150), 1.25));
  ok("scale 180ths is 1.5", near(linux_window_scale_from_120ths(180), 1.5));
  ok("scale 240ths is 2.0", near(linux_window_scale_from_120ths(240), 2.0));
  ok("a missing scale is 1.0", near(linux_window_scale_from_120ths(0), 1.0));

  ok("a 60 Hz period is 16.67 ms", near(linux_window_refresh_from_ns(16666666u), 16.666666));
  ok("a missing period is the 60 Hz default", near(linux_window_refresh_from_ns(0), 1000.0 / 60.0));

  ok("left press is a down", linux_window_button_event(0x110u, 1) == LINUX_EV_DOWN);
  ok("left release is an up", linux_window_button_event(0x110u, 0) == LINUX_EV_UP);
  ok("right press is a down", linux_window_button_event(0x111u, 1) == LINUX_EV_DOWN);
  ok("an extra button is other", linux_window_button_event(0x113u, 1) == LINUX_EV_OTHER);

  ok("a wheel notch is 120 units", linux_window_axis_120ths(10.0, 0, 0) == 120);
  ok("a backward notch is negative", linux_window_axis_120ths(-5.0, 0, 0) == -60);
  ok("a discrete axis is already 120ths", linux_window_axis_120ths(10.0, 240, 0) == 240);

  ok("modifier bits match the runtime", linux_window_mods(1, 0, 1, 0) == (LINUX_MOD_SHIFT | LINUX_MOD_ALT));
  ok("all modifiers", linux_window_mods(1, 1, 1, 1) == 15);

  int text = 0;
  ok("BackSpace", linux_window_key_from_keysym(0xff08, &text) == LINUX_KEY_BACKSPACE && !text);
  ok("Return", linux_window_key_from_keysym(0xff0d, &text) == LINUX_KEY_ENTER);
  ok("Left", linux_window_key_from_keysym(0xff51, &text) == LINUX_KEY_LEFT);
  ok("Right", linux_window_key_from_keysym(0xff53, &text) == LINUX_KEY_RIGHT);
  ok("Up", linux_window_key_from_keysym(0xff52, &text) == LINUX_KEY_UP);
  ok("Down", linux_window_key_from_keysym(0xff54, &text) == LINUX_KEY_DOWN);
  ok("Home", linux_window_key_from_keysym(0xff50, &text) == LINUX_KEY_HOME);
  ok("End", linux_window_key_from_keysym(0xff57, &text) == LINUX_KEY_END);
  ok("Escape", linux_window_key_from_keysym(0xff1b, &text) == LINUX_KEY_ESCAPE);
  ok("Tab", linux_window_key_from_keysym(0xff09, &text) == LINUX_KEY_TAB);
  ok("Delete", linux_window_key_from_keysym(0xffff, &text) == LINUX_KEY_DELETE);
  ok("a printable key is text", linux_window_key_from_keysym('a', &text) == LINUX_KEY_TEXT && text);
  ok("an unknown key is other", linux_window_key_from_keysym(0x1008ff13u, &text) == LINUX_KEY_OTHER && !text);

  int32_t wx = 0, wy = 0;
  ok("X11 wheel up", linux_window_x11_wheel_delta(4, &wx, &wy) && wx == 0 && wy == -120);
  ok("X11 wheel down", linux_window_x11_wheel_delta(5, &wx, &wy) && wx == 0 && wy == 120);
  ok("X11 wheel left", linux_window_x11_wheel_delta(6, &wx, &wy) && wx == -120 && wy == 0);
  ok("X11 wheel right", linux_window_x11_wheel_delta(7, &wx, &wy) && wx == 120 && wy == 0);
  ok("a normal button is not a wheel", !linux_window_x11_wheel_delta(1, &wx, &wy));
int32_t requested = 0;
  ok("a fullscreen request is recorded", linux_window_fullscreen_request(&requested, 1) == 1 && requested == 1);
  ok("a repeated fullscreen request is dropped", linux_window_fullscreen_request(&requested, 1) == 0 && requested == 1);
  // Leaving before the enter configure arrives still changes the pending request.
  ok("leaving before confirmation is not dropped", linux_window_fullscreen_request(&requested, 0) == 1 && requested == 0);

  // A dispatch that delivers several input events: each keeps its own payload.
  LinuxHostEventQueue queue;
  memset(&queue, 0, sizeof(queue));
  LinuxHostEvent first;
  memset(&first, 0, sizeof(first));
  first.ev = LINUX_EV_MOVE;
  first.x = 11.5;
  first.y = 22.5;
  first.mods = LINUX_MOD_SHIFT;
  LinuxHostEvent second;
  memset(&second, 0, sizeof(second));
  second.ev = LINUX_EV_KEY;
  second.key = LINUX_KEY_ENTER;
  second.repeat = 1;
  snprintf(second.text, sizeof(second.text), "hello");
  linux_host_event_queue_push(&queue, &first);
  linux_host_event_queue_push(&queue, &second);
  LinuxHostEvent out1, out2, empty;
  ok("the event queue keeps order", linux_host_event_queue_pop(&queue, &out1) == 1 && out1.ev == LINUX_EV_MOVE);
  ok("the first event keeps its pointer payload",
     out1.x == 11.5 && out1.y == 22.5 && out1.mods == LINUX_MOD_SHIFT);
  ok("the second event keeps its key payload",
     linux_host_event_queue_pop(&queue, &out2) == 1 && out2.ev == LINUX_EV_KEY &&
     out2.key == LINUX_KEY_ENTER && out2.repeat == 1 && strcmp(out2.text, "hello") == 0);
  ok("an empty queue answers no event", linux_host_event_queue_pop(&queue, &empty) == 0);

#ifdef NATIVE_WINDOW_TEST
  // The proxy cache is keyed by address plus generation: a reused address must answer the newest
  // interface, and a destroy must clear every generation of it.
  struct wl_proxy *proxy = (struct wl_proxy *)(uintptr_t)0x1234;
  linux_wayland_test_remember(proxy, &wl_data_source_interface);
  ok("a remembered proxy keeps its interface",
     linux_wayland_test_interface(proxy) == &wl_data_source_interface);
  linux_wayland_test_remember(proxy, &wl_data_offer_interface);
  ok("a reused address answers the newest interface",
     linux_wayland_test_interface(proxy) == &wl_data_offer_interface);
  linux_wayland_test_forget(proxy);
  ok("forget clears the entry", linux_wayland_test_interface(proxy) == NULL);
  linux_wayland_test_remember(proxy, &wl_data_source_interface);
  linux_wayland_test_forget(proxy);
  linux_wayland_test_remember(proxy, &wl_data_offer_interface);
  ok("a newer generation after forget wins", linux_wayland_test_interface(proxy) == &wl_data_offer_interface);
  linux_wayland_test_forget(proxy);

  // A flood of event-created offers is capped and never evicts a core proxy.
  struct wl_proxy *window_proxy = (struct wl_proxy *)(uintptr_t)0x2000;
  linux_wayland_test_remember(window_proxy, &wl_surface_interface);
  for (int i = 0; i < 5000; i++) {
    linux_wayland_test_remember_external((void *)(uintptr_t)(0x300000 + i * 32), &wl_data_offer_interface);
  }
  ok("a flood of offers keeps the core entry", linux_wayland_test_interface(window_proxy) == &wl_surface_interface);
  ok("the external pool is capped", linux_wayland_test_external_count() == 256);
  linux_wayland_test_forget(window_proxy);
#endif
  for (int i = 0; i < 200; i++) {
    LinuxHostEvent e;
    memset(&e, 0, sizeof(e));
    e.ev = i;
    e.x = i;
    linux_host_event_queue_push(&queue, &e);
  }
  int count = 0, first_ev = -1, last_ev = -1;
  while (linux_host_event_queue_pop(&queue, &out1)) {
    if (count == 0) first_ev = out1.ev;
    last_ev = out1.ev;
    count++;
  }
  ok("the queue wraps without losing order", count == 63 && first_ev == 0 && last_ev == 62);

  printf(failed == 0 ? "\nall passed\n" : "\n%d failed\n", failed);
  return failed == 0 ? 0 : 1;
}
