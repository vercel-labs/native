// The Linux window layer's pure selection and translation helpers: which server a run picks, the
// 120ths fractional scale, the presentation clock, pointer buttons and wheel units, modifier
// bits, and the xkbcommon keysym to KEY_* table. No display and no Wayland library are needed.
#include <stdio.h>
#include <string.h>

#include "linux_window.h"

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

  printf(failed == 0 ? "\nall passed\n" : "\n%d failed\n", failed);
  return failed == 0 ? 0 : 1;
}
