// The Linux window layer's pure selection and translation helpers. They live apart from the
// Wayland objects so a unit test can exercise them with no display and no library.

#include "linux_window.h"

#include <stddef.h>

// Linux input-event-codes.h's button numbers, kept local so the build needs no kernel headers.
#define WAYLAND_BTN_LEFT 0x110u
#define WAYLAND_BTN_RIGHT 0x111u
#define WAYLAND_BTN_MIDDLE 0x112u

int linux_window_kind(int headless, const char *wayland, const char *x11) {
  if (headless) return LINUX_WINDOW_NONE;
  if (wayland != NULL && wayland[0] != '\0') return LINUX_WINDOW_WAYLAND;
  if (x11 != NULL && x11[0] != '\0') return LINUX_WINDOW_X11;
  return LINUX_WINDOW_NONE;
}

double linux_window_scale_from_120ths(int32_t scale) {
  if (scale <= 0) return 1.0;
  return (double)scale / 120.0;
}

double linux_window_refresh_from_ns(uint64_t period_ns) {
  if (period_ns == 0) return 1000.0 / 60.0;
  return (double)period_ns / 1000000.0;
}

int32_t linux_window_button_event(uint32_t button, int pressed) {
  switch (button) {
    case WAYLAND_BTN_LEFT:
    case WAYLAND_BTN_RIGHT:
    case WAYLAND_BTN_MIDDLE:
      return pressed ? LINUX_EV_DOWN : LINUX_EV_UP;
    default:
      return LINUX_EV_OTHER;
  }
}

int32_t linux_window_axis_120ths(double value, int32_t discrete, int horizontal) {
  (void)horizontal;
  if (discrete != 0) return discrete;
  // A smooth wheel notch is ten units in wl_fixed scroll steps; 120 units is one notch.
  double units = value * 12.0;
  return (int32_t)(units >= 0 ? units + 0.5 : units - 0.5);
}

int linux_window_mods(int shift, int ctrl, int alt, int logo) {
  return (shift ? LINUX_MOD_SHIFT : 0) | (ctrl ? LINUX_MOD_CTRL : 0) |
         (alt ? LINUX_MOD_ALT : 0) | (logo ? LINUX_MOD_META : 0);
}

int32_t linux_window_key_from_keysym(uint32_t keysym, int *is_text) {
  if (is_text != NULL) *is_text = 0;
  switch (keysym) {
    case 0xff08: return LINUX_KEY_BACKSPACE;
    case 0xff0d: return LINUX_KEY_ENTER;
    case 0xff51: return LINUX_KEY_LEFT;
    case 0xff53: return LINUX_KEY_RIGHT;
    case 0xff52: return LINUX_KEY_UP;
    case 0xff54: return LINUX_KEY_DOWN;
    case 0xff50: return LINUX_KEY_HOME;
    case 0xff57: return LINUX_KEY_END;
    case 0xff1b: return LINUX_KEY_ESCAPE;
    case 0xff09: return LINUX_KEY_TAB;
    case 0xffff: return LINUX_KEY_DELETE;
    default:
      if (keysym >= 0x20 && keysym <= 0x7e) {
        if (is_text != NULL) *is_text = 1;
        return LINUX_KEY_TEXT;
      }
      if (keysym >= 0xa0 && keysym <= 0xff) {
        if (is_text != NULL) *is_text = 1;
        return LINUX_KEY_TEXT;
      }
      return LINUX_KEY_OTHER;
  }
}


int linux_window_x11_wheel_delta(uint32_t button, int32_t *dx, int32_t *dy) {
  if (dx == NULL || dy == NULL) return 0;
  *dx = 0;
  *dy = 0;
  switch (button) {
    case 4: *dy = -120; return 1;
    case 5: *dy = 120; return 1;
    case 6: *dx = -120; return 1;
    case 7: *dx = 120; return 1;
    default: return 0;
  }
}

void linux_host_event_queue_push(LinuxHostEventQueue *queue, const LinuxHostEvent *event) {
  int next = (queue->tail + 1) % (int)(sizeof(queue->items) / sizeof(queue->items[0]));
  if (next == queue->head) return; // full: the newest event is dropped
  queue->items[queue->tail] = *event;
  queue->tail = next;
}

int linux_host_event_queue_pop(LinuxHostEventQueue *queue, LinuxHostEvent *event) {
  if (queue->head == queue->tail) return 0;
  *event = queue->items[queue->head];
  queue->head = (queue->head + 1) % (int)(sizeof(queue->items) / sizeof(queue->items[0]));
  return 1;
}

int linux_window_fullscreen_request(int32_t *requested, int32_t on) {
  if (requested == NULL) return 0;
  if ((on != 0) == (*requested != 0)) return 0;
  *requested = on != 0;
  return 1;
}
