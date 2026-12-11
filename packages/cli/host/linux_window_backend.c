// Picks the window backend for a run and forwards the host's calls to it. The choice is the one
// linux_window_kind() makes: Wayland (WAYLAND_DISPLAY) first, then X11 (DISPLAY). A backend whose
// libraries or compositor are missing answers NULL, and the host keeps its headless path. The host
// has one real window at a time, so the wrapper remembers which backend it opened.
#include "linux_window.h"

#include <stdint.h>
#include <stdlib.h>

static LinuxWindow *g_window;
static int g_backend; // LINUX_WINDOW_WAYLAND or LINUX_WINDOW_X11

static int using_wayland(void) { return g_backend == LINUX_WINDOW_WAYLAND; }
static int using_x11(void) { return g_backend == LINUX_WINDOW_X11; }

LinuxWindow *linux_window_open(double width, double height, const uint8_t *title, size_t title_len,
                               const LinuxWindowHost *host) {
  int kind = linux_window_kind(0, getenv("WAYLAND_DISPLAY"), getenv("DISPLAY"));
  if (kind == LINUX_WINDOW_WAYLAND && linux_window_wayland_available()) {
    g_window = linux_window_wayland_open(width, height, title, title_len, host);
    if (g_window != NULL) g_backend = LINUX_WINDOW_WAYLAND;
  }
  if (g_window == NULL && kind != LINUX_WINDOW_NONE && linux_window_x11_available()) {
    g_window = linux_window_x11_open(width, height, title, title_len, host);
    if (g_window != NULL) g_backend = LINUX_WINDOW_X11;
  }
  return g_window;
}

void linux_window_destroy(LinuxWindow *window) {
  if (window == NULL) return;
  if (using_wayland()) linux_window_wayland_destroy(window);
  else if (using_x11()) linux_window_x11_destroy(window);
  if (window == g_window) {
    g_window = NULL;
    g_backend = LINUX_WINDOW_NONE;
  }
}

int linux_window_fd(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_fd(window);
  if (using_x11()) return linux_window_x11_fd(window);
  return -1;
}

int linux_window_poll(LinuxWindow *window, double timeout_ms, void (*tick)(void)) {
  if (using_wayland()) return linux_window_wayland_poll(window, timeout_ms, tick);
  if (using_x11()) return linux_window_x11_poll(window, timeout_ms, tick);
  return 0;
}

double linux_window_backing_scale(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_backing_scale(window);
  if (using_x11()) return linux_window_x11_backing_scale(window);
  return 1.0;
}

double linux_window_refresh_interval(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_refresh_interval(window);
  if (using_x11()) return linux_window_x11_refresh_interval(window);
  return 1000.0 / 60.0;
}

double linux_window_until_refresh(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_until_refresh(window);
  if (using_x11()) return linux_window_x11_until_refresh(window);
  return 0;
}

double linux_window_width(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_width(window);
  if (using_x11()) return linux_window_x11_width(window);
  return 0;
}

double linux_window_height(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_height(window);
  if (using_x11()) return linux_window_x11_height(window);
  return 0;
}

void linux_window_set_title(LinuxWindow *window, const uint8_t *title, size_t title_len) {
  if (using_wayland()) linux_window_wayland_set_title(window, title, title_len);
  else if (using_x11()) linux_window_x11_set_title(window, title, title_len);
}

void linux_window_set_size(LinuxWindow *window, double width, double height) {
  if (using_wayland()) linux_window_wayland_set_size(window, width, height);
  else if (using_x11()) linux_window_x11_set_size(window, width, height);
}

void linux_window_set_resizable(LinuxWindow *window, int resizable) {
  if (using_wayland()) linux_window_wayland_set_resizable(window, resizable);
  else if (using_x11()) linux_window_x11_set_resizable(window, resizable);
}

int linux_window_resizable(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_resizable(window);
  if (using_x11()) return linux_window_x11_resizable(window);
  return 1;
}

void linux_window_set_size_limits(LinuxWindow *window, double min_w, double min_h, double max_w,
                                  double max_h) {
  if (using_wayland()) linux_window_wayland_set_size_limits(window, min_w, min_h, max_w, max_h);
  else if (using_x11()) linux_window_x11_set_size_limits(window, min_w, min_h, max_w, max_h);
}

void linux_window_set_fullscreen(LinuxWindow *window, int fullscreen) {
  if (using_wayland()) linux_window_wayland_set_fullscreen(window, fullscreen);
  else if (using_x11()) linux_window_x11_set_fullscreen(window, fullscreen);
}

int linux_window_fullscreen(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_fullscreen(window);
  if (using_x11()) return linux_window_x11_fullscreen(window);
  return 0;
}

void linux_window_set_hidden(LinuxWindow *window, int hidden) {
  if (using_wayland()) linux_window_wayland_set_hidden(window, hidden);
  else if (using_x11()) linux_window_x11_set_hidden(window, hidden);
}

void linux_window_minimize(LinuxWindow *window) {
  if (using_wayland()) linux_window_wayland_minimize(window);
  else if (using_x11()) linux_window_x11_minimize(window);
}

void linux_window_zoom(LinuxWindow *window) {
  if (using_wayland()) linux_window_wayland_zoom(window);
  else if (using_x11()) linux_window_x11_zoom(window);
}

void linux_window_focus(LinuxWindow *window, int focused) {
  if (using_wayland()) linux_window_wayland_focus(window, focused);
  else if (using_x11()) linux_window_x11_focus(window, focused);
}

void linux_window_start_drag(LinuxWindow *window) {
  if (using_wayland()) linux_window_wayland_start_drag(window);
  else if (using_x11()) linux_window_x11_start_drag(window);
}

int linux_window_clipboard_read_begin(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_clipboard_read_begin(window);
  if (using_x11()) return linux_window_x11_clipboard_read_begin(window);
  return 0;
}

int linux_window_clipboard_read_status(LinuxWindow *window) {
  if (using_wayland()) return linux_window_wayland_clipboard_read_status(window);
  if (using_x11()) return linux_window_x11_clipboard_read_status(window);
  return LINUX_CLIPBOARD_IDLE;
}

char *linux_window_clipboard_read_take(LinuxWindow *window, size_t *len) {
  if (using_wayland()) return linux_window_wayland_clipboard_read_take(window, len);
  if (using_x11()) return linux_window_x11_clipboard_read_take(window, len);
  if (len != NULL) *len = 0;
  return NULL;
}

void linux_window_clipboard_read_cancel(LinuxWindow *window) {
  if (using_wayland()) linux_window_wayland_clipboard_read_cancel(window);
  else if (using_x11()) linux_window_x11_clipboard_read_cancel(window);
}

int linux_window_surface_kind(LinuxWindow *window) {
  if (window == NULL) return LINUX_WINDOW_NONE;
  return g_backend;
}

void *linux_window_surface_display(LinuxWindow *window) {
  if (window == NULL) return NULL;
  if (using_wayland()) return linux_window_wayland_display(window);
  if (using_x11()) return linux_window_x11_connection(window);
  return NULL;
}

void *linux_window_surface_handle(LinuxWindow *window) {
  if (window == NULL) return NULL;
  if (using_wayland()) return linux_window_wayland_surface(window);
  if (using_x11()) {
    uint32_t id = linux_window_x11_window_id(window);
    return (void *)(uintptr_t)id;
  }
  return NULL;
}

void linux_window_clipboard_write(LinuxWindow *window, const char *text) {
  if (using_wayland()) linux_window_wayland_clipboard_write(window, text);
  else if (using_x11()) linux_window_x11_clipboard_write(window, text);
}
