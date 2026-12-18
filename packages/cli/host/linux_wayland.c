// The native Wayland windowing backend. Everything is resolved through dlopen: libwayland-client
// (for the display, registry, surfaces and input) and libxkbcommon (for keymaps and text). The
// protocol glue is generated from the standard XML and checked in under vendor/wayland, so the
// build needs no wayland-scanner and the shipped app links no Wayland library.
//
// This stage owns the window, input, fractional scale, presentation clock, IME and clipboard. It
// hands the host a surface to attach a Vulkan swapchain to; the swapchain and the frame loop over
// it are the next Linux packet (L4.3). A headless run never enters this file.
#include "linux_window.h"
#include "clipboard_transfer.h"

#include "vendor/wayland/wayland-util.h"
#include "vendor/wayland/wayland-client-core.h"
#include "vendor/wayland/wayland-client-protocol.h"
#include "vendor/wayland/wayland-client.h"
#include "vendor/wayland/xdg-shell-client-protocol.h"
#include "vendor/wayland/xdg-decoration-unstable-v1-client-protocol.h"
#include "vendor/wayland/fractional-scale-v1-client-protocol.h"
#include "vendor/wayland/viewporter-client-protocol.h"
#include "vendor/wayland/presentation-time-client-protocol.h"
#include "vendor/wayland/text-input-unstable-v3-client-protocol.h"
#include "vendor/wayland/cursor-shape-v1-client-protocol.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

/** libwayland created this proxy from an event; register its interface for request marshalling. */
void linux_wayland_remember_proxy(void *proxy, const struct wl_interface *interface);
#ifdef NATIVE_WINDOW_TEST
void linux_wayland_test_remember_external(void *proxy, const struct wl_interface *interface);
size_t linux_wayland_test_external_count(void);
#endif

// Linux input-event-codes.h's button numbers, kept local so the build needs no kernel headers.
#define WAYLAND_BTN_LEFT 0x110u
#define WAYLAND_BTN_RIGHT 0x111u
#define WAYLAND_BTN_MIDDLE 0x112u

struct xkb_context;
struct xkb_keymap;
struct xkb_state;

typedef struct {
  void *lib;
  struct xkb_context *(*context_new)(int);
  void (*context_unref)(struct xkb_context *);
  struct xkb_keymap *(*keymap_new_from_string)(struct xkb_context *, const char *, int, int);
  void (*keymap_unref)(struct xkb_keymap *);
  struct xkb_state *(*state_new)(struct xkb_keymap *);
  void (*state_unref)(struct xkb_state *);
  int (*state_update_mask)(struct xkb_state *, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
  uint32_t (*state_key_get_one_sym)(struct xkb_state *, uint32_t);
  int (*state_key_get_utf8)(struct xkb_state *, uint32_t, char *, size_t);
  int (*state_mod_name_is_active)(struct xkb_state *, const char *, int);
} XkbApi;

// xkbcommon's public constants this file uses.
#define XKB_CONTEXT_NO_FLAGS 0
#define XKB_KEYMAP_FORMAT_TEXT_V1 1
#define XKB_KEYMAP_COMPILE_NO_FLAGS 0
#define XKB_STATE_MODS_EFFECTIVE 7
#define XKB_MOD_NAME_SHIFT "Shift"
#define XKB_MOD_NAME_CTRL "Control"
#define XKB_MOD_NAME_ALT "Mod1"
#define XKB_MOD_NAME_LOGO "Mod4"

struct wl_data_offer;
struct wl_data_source;
struct wl_data_device;
struct wl_pointer;
struct wl_keyboard;
struct wl_output;

struct LinuxWindow {
  struct wl_display *display;
  struct wl_registry *registry;
  struct wl_compositor *compositor;
  struct wl_shm *shm;
  struct wl_seat *seat;
  struct wl_output *output;
  struct xdg_wm_base *wm_base;
  struct zxdg_decoration_manager_v1 *decoration_manager;
  struct zxdg_toplevel_decoration_v1 *decoration;
  struct wp_fractional_scale_manager_v1 *fractional_manager;
  struct wp_fractional_scale_v1 *fractional;
  struct wp_viewporter *viewporter;
  struct wp_viewport *viewport;
  struct wp_presentation *presentation;
  struct wp_presentation_feedback *feedback;
  struct zwp_text_input_manager_v3 *text_input_manager;
  struct zwp_text_input_v3 *text_input;
  struct wp_cursor_shape_manager_v1 *cursor_manager;
  struct wp_cursor_shape_device_v1 *cursor_device;
  struct wl_data_device_manager *data_manager;
  struct wl_data_device *data_device;
  struct wl_data_offer *offer;
  struct wl_data_source *source;
  int offer_text;
  // The selection's pipes, driven by the event loop: a paste's read and the writes a copy's
  // recipients are taking (see clipboard_transfer.h). Neither ever blocks this thread.
  ClipRead clip_read;
  ClipSends clip_sends;
  char *clip_ready;      // the delivered text, owned here until take
  size_t clip_ready_len;
  int clip_have;         // a value is ready (which may be empty)
  int clip_failed;       // the read failed; stays until cancel or a new start

  struct wl_surface *surface;
  struct xdg_surface *xdg_surface;
  struct xdg_toplevel *toplevel;
  struct wl_pointer *pointer;
  struct wl_keyboard *keyboard;

  XkbApi xkb;
  struct xkb_context *xkb_context;
  struct xkb_keymap *xkb_keymap;
  struct xkb_state *xkb_state;

  LinuxWindowHost host;
  double width, height;      // logical pixels the compositor configured
  double scale;              // device pixels per logical pixel (120ths exact)
  double refresh_ms;
  double until_refresh_ms;
  double pointer_x, pointer_y, pointer_dx, pointer_dy;
  int clicks, mods, focused, configured, closed, hidden, fullscreen, resizable;
  double min_w, min_h, max_w, max_h;
  uint32_t serial;
  uint64_t last_present_ns;
  char title[256];
};

/** The text a composition's data source offers. The listener's user data is this object, never
 *  the window: wl_proxy_add_listener stores its data pointer as the proxy's user data, so a window
 *  pointer here would make a paste send window memory. */
typedef struct {
  struct LinuxWindow *w;
  char *text;
} ClipboardSource;

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without a display).

int linux_wayland_loaded(void);

int linux_window_wayland_available(void) {
  if (!linux_wayland_loaded()) return 0;
  void *xkb = dlopen("libxkbcommon.so.0", RTLD_NOW | RTLD_LOCAL);
  if (xkb == NULL) return 0;
  dlclose(xkb);
  return 1;
}

// ---------------------------------------------------------------------------
// Small utilities.

static void deliver(LinuxWindow *w, int32_t ev) {
  if (w->host.event != NULL) w->host.event(w->host.ctx, ev);
}

static void deliver_pointer(LinuxWindow *w) {
  if (w->host.pointer != NULL) {
    w->host.pointer(w->host.ctx, w->pointer_x, w->pointer_y, w->pointer_dx, w->pointer_dy,
                    w->clicks, w->mods);
  }
}

static void deliver_resize(LinuxWindow *w) {
  if (w->host.resize != NULL) w->host.resize(w->host.ctx, w->width, w->height);
}

/** Reports a confirmed fullscreen change once: the host's state follows the compositor, so a
 *  configure the compositor sends itself is visible and a request is not reported early. */
static void notify_fullscreen(LinuxWindow *w, int fullscreen) {
  if (w->fullscreen == fullscreen) return;
  w->fullscreen = fullscreen;
  if (w->host.fullscreen != NULL) w->host.fullscreen(w->host.ctx, fullscreen);
  else deliver(w, LINUX_EV_FULLSCREEN);
}

static void update_mods(LinuxWindow *w) {
  if (w->xkb_state == NULL) return;
  int shift = w->xkb.state_mod_name_is_active(w->xkb_state, XKB_MOD_NAME_SHIFT, XKB_STATE_MODS_EFFECTIVE);
  int ctrl = w->xkb.state_mod_name_is_active(w->xkb_state, XKB_MOD_NAME_CTRL, XKB_STATE_MODS_EFFECTIVE);
  int alt = w->xkb.state_mod_name_is_active(w->xkb_state, XKB_MOD_NAME_ALT, XKB_STATE_MODS_EFFECTIVE);
  int logo = w->xkb.state_mod_name_is_active(w->xkb_state, XKB_MOD_NAME_LOGO, XKB_STATE_MODS_EFFECTIVE);
  w->mods = linux_window_mods(shift, ctrl, alt, logo);
}

static int load_xkb(LinuxWindow *w) {
  if (w->xkb.lib != NULL) return 1;
  void *lib = dlopen("libxkbcommon.so.0", RTLD_NOW | RTLD_LOCAL);
  if (lib == NULL) return 0;
  XkbApi x;
  memset(&x, 0, sizeof(x));
  x.lib = lib;
#define X(name) *(void **)(&x.name) = dlsym(lib, "xkb_" #name)
  X(context_new);
  X(context_unref);
  X(keymap_new_from_string);
  X(keymap_unref);
  X(state_new);
  X(state_unref);
  X(state_update_mask);
  X(state_key_get_one_sym);
  X(state_key_get_utf8);
  X(state_mod_name_is_active);
#undef X
  if (x.context_new == NULL || x.keymap_new_from_string == NULL || x.state_new == NULL ||
      x.state_key_get_utf8 == NULL || x.state_mod_name_is_active == NULL) {
    dlclose(lib);
    return 0;
  }
  w->xkb = x;
  w->xkb_context = x.context_new(XKB_CONTEXT_NO_FLAGS);
  return w->xkb_context != NULL;
}

// ---------------------------------------------------------------------------
// Registry.

static void registry_global(void *data, struct wl_registry *registry, uint32_t name,
                            const char *interface, uint32_t version) {
  LinuxWindow *w = (LinuxWindow *)data;
  (void)version;
  if (strcmp(interface, wl_compositor_interface.name) == 0) {
    w->compositor = (struct wl_compositor *)wl_registry_bind(registry, name, &wl_compositor_interface, 4);
  } else if (strcmp(interface, wl_shm_interface.name) == 0) {
    w->shm = (struct wl_shm *)wl_registry_bind(registry, name, &wl_shm_interface, 1);
  } else if (strcmp(interface, wl_seat_interface.name) == 0) {
    w->seat = (struct wl_seat *)wl_registry_bind(registry, name, &wl_seat_interface, 7);
  } else if (strcmp(interface, wl_output_interface.name) == 0 && w->output == NULL) {
    w->output = (struct wl_output *)wl_registry_bind(registry, name, &wl_output_interface, 3);
  } else if (strcmp(interface, xdg_wm_base_interface.name) == 0) {
    w->wm_base = (struct xdg_wm_base *)wl_registry_bind(registry, name, &xdg_wm_base_interface, 2);
  } else if (strcmp(interface, zxdg_decoration_manager_v1_interface.name) == 0) {
    w->decoration_manager = (struct zxdg_decoration_manager_v1 *)wl_registry_bind(
        registry, name, &zxdg_decoration_manager_v1_interface, 1);
  } else if (strcmp(interface, wp_fractional_scale_manager_v1_interface.name) == 0) {
    w->fractional_manager = (struct wp_fractional_scale_manager_v1 *)wl_registry_bind(
        registry, name, &wp_fractional_scale_manager_v1_interface, 1);
  } else if (strcmp(interface, wp_viewporter_interface.name) == 0) {
    w->viewporter = (struct wp_viewporter *)wl_registry_bind(registry, name, &wp_viewporter_interface, 1);
  } else if (strcmp(interface, wp_presentation_interface.name) == 0) {
    w->presentation = (struct wp_presentation *)wl_registry_bind(registry, name, &wp_presentation_interface, 1);
  } else if (strcmp(interface, zwp_text_input_manager_v3_interface.name) == 0) {
    w->text_input_manager = (struct zwp_text_input_manager_v3 *)wl_registry_bind(
        registry, name, &zwp_text_input_manager_v3_interface, 1);
  } else if (strcmp(interface, wp_cursor_shape_manager_v1_interface.name) == 0) {
    w->cursor_manager = (struct wp_cursor_shape_manager_v1 *)wl_registry_bind(
        registry, name, &wp_cursor_shape_manager_v1_interface, 1);
  } else if (strcmp(interface, wl_data_device_manager_interface.name) == 0) {
    w->data_manager = (struct wl_data_device_manager *)wl_registry_bind(
        registry, name, &wl_data_device_manager_interface, 3);
  }
}

static void registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
  (void)data; (void)registry; (void)name;
}

static const struct wl_registry_listener REGISTRY_LISTENER = {
  registry_global, registry_global_remove,
};

// ---------------------------------------------------------------------------
// xdg-shell.

static void wm_base_ping(void *data, struct xdg_wm_base *base, uint32_t serial) {
  (void)data;
  xdg_wm_base_pong(base, serial);
}

static const struct xdg_wm_base_listener WM_BASE_LISTENER = { wm_base_ping };

static void toplevel_configure(void *data, struct xdg_toplevel *toplevel, int32_t width,
                               int32_t height, struct wl_array *states) {
  LinuxWindow *w = (LinuxWindow *)data;
  (void)toplevel;
  int fullscreen = 0;
  uint32_t *state;
  wl_array_for_each(state, states) {
    if (*state == XDG_TOPLEVEL_STATE_FULLSCREEN) fullscreen = 1;
  }
  notify_fullscreen(w, fullscreen);
  if (width > 0) w->width = (double)width;
  if (height > 0) w->height = (double)height;
}

static void toplevel_close(void *data, struct xdg_toplevel *toplevel) {
  (void)toplevel;
  LinuxWindow *w = (LinuxWindow *)data;
  w->closed = 1;
  deliver(w, LINUX_EV_QUIT);
}

static void toplevel_configure_bounds(void *data, struct xdg_toplevel *toplevel, int32_t w,
                                      int32_t h) {
  (void)data; (void)toplevel; (void)w; (void)h;
}

static void toplevel_wm_capabilities(void *data, struct xdg_toplevel *toplevel,
                                     struct wl_array *capabilities) {
  (void)data; (void)toplevel; (void)capabilities;
}

static const struct xdg_toplevel_listener TOPLEVEL_LISTENER = {
  toplevel_configure, toplevel_close, toplevel_configure_bounds, toplevel_wm_capabilities,
};

static const struct wp_presentation_feedback_listener PRESENTATION_FEEDBACK_LISTENER;

static void xdg_surface_configure(void *data, struct xdg_surface *surface, uint32_t serial) {
  LinuxWindow *w = (LinuxWindow *)data;
  // The configure serial is a valid client serial, so a window that has not received input yet can
  // still own the clipboard selection.
  w->serial = serial;
  xdg_surface_ack_configure(surface, serial);
  w->configured = 1;
  if (w->viewport != NULL) {
    wp_viewport_set_destination(w->viewport, (int32_t)(w->width + 0.5), (int32_t)(w->height + 0.5));
  }
  if (w->decoration != NULL) {
    zxdg_toplevel_decoration_v1_set_mode(w->decoration, ZXDG_TOPLEVEL_DECORATION_V1_MODE_SERVER_SIDE);
  }
  deliver_resize(w);
  if (w->presentation != NULL && w->feedback == NULL) {
    w->feedback = wp_presentation_feedback(w->presentation, w->surface);
    if (w->feedback != NULL) {
      wp_presentation_feedback_add_listener(w->feedback, &PRESENTATION_FEEDBACK_LISTENER, w);
    }
  }
  wl_surface_commit(w->surface);
}

static const struct xdg_surface_listener XDG_SURFACE_LISTENER = { xdg_surface_configure };

// ---------------------------------------------------------------------------
// Fractional scale, viewporter and presentation time.

static void fractional_preferred_scale(void *data, struct wp_fractional_scale_v1 *fractional,
                                       uint32_t scale) {
  (void)fractional;
  LinuxWindow *w = (LinuxWindow *)data;
  double next = linux_window_scale_from_120ths((int32_t)scale);
  if (next != w->scale) {
    w->scale = next;
    deliver(w, LINUX_EV_SETTINGS);
  }
}

static const struct wp_fractional_scale_v1_listener FRACTIONAL_LISTENER = { fractional_preferred_scale };

static void presentation_clock_id(void *data, struct wp_presentation *presentation, uint32_t clock) {
  (void)data; (void)presentation; (void)clock;
}

static void presentation_feedback_sync_output(void *data, struct wp_presentation_feedback *feedback,
                                              struct wl_output *output) {
  (void)data; (void)feedback; (void)output;
}

static void presentation_feedback_presented(void *data, struct wp_presentation_feedback *feedback,
                                            uint32_t tv_sec_hi, uint32_t tv_sec_lo, uint32_t tv_nsec,
                                            uint32_t refresh, uint32_t seq_hi, uint32_t seq_lo,
                                            uint32_t flags) {
  (void)feedback; (void)seq_hi; (void)seq_lo; (void)flags;
  LinuxWindow *w = (LinuxWindow *)data;
  w->refresh_ms = linux_window_refresh_from_ns(refresh);
  uint64_t ns = ((uint64_t)tv_sec_hi << 32 | tv_sec_lo) * 1000000000ull + tv_nsec;
  w->last_present_ns = ns;
  w->until_refresh_ms = w->refresh_ms;
  wp_presentation_feedback_destroy(feedback);
  w->feedback = NULL;
}

static void presentation_feedback_discarded(void *data, struct wp_presentation_feedback *feedback) {
  LinuxWindow *w = (LinuxWindow *)data;
  wp_presentation_feedback_destroy(feedback);
  w->feedback = NULL;
}

static const struct wp_presentation_feedback_listener PRESENTATION_FEEDBACK_LISTENER = {
  presentation_feedback_sync_output, presentation_feedback_presented, presentation_feedback_discarded,
};

static const struct wp_presentation_listener PRESENTATION_LISTENER = { presentation_clock_id };

// ---------------------------------------------------------------------------
// Pointer, keyboard, seat.

static void pointer_enter(void *data, struct wl_pointer *pointer, uint32_t serial,
                          struct wl_surface *surface, wl_fixed_t sx, wl_fixed_t sy) {
  (void)pointer; (void)surface;
  LinuxWindow *w = (LinuxWindow *)data;
  w->pointer_x = wl_fixed_to_double(sx);
  w->pointer_y = wl_fixed_to_double(sy);
  w->pointer_dx = w->pointer_dy = 0;
  w->serial = serial;
  if (w->cursor_device != NULL) {
    wp_cursor_shape_device_v1_set_shape(w->cursor_device, serial,
                                        WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_DEFAULT);
  }
  deliver_pointer(w);
  deliver(w, LINUX_EV_MOVE);
}

static void pointer_leave(void *data, struct wl_pointer *pointer, uint32_t serial,
                          struct wl_surface *surface) {
  (void)pointer; (void)surface;
  LinuxWindow *w = (LinuxWindow *)data;
  w->serial = serial;
  deliver(w, LINUX_EV_LEAVE);
}

static void pointer_motion(void *data, struct wl_pointer *pointer, uint32_t time,
                           wl_fixed_t sx, wl_fixed_t sy) {
  (void)pointer; (void)time;
  LinuxWindow *w = (LinuxWindow *)data;
  double x = wl_fixed_to_double(sx), y = wl_fixed_to_double(sy);
  w->pointer_dx = x - w->pointer_x;
  w->pointer_dy = y - w->pointer_y;
  w->pointer_x = x;
  w->pointer_y = y;
  deliver_pointer(w);
  deliver(w, LINUX_EV_MOVE);
}

static void pointer_button(void *data, struct wl_pointer *pointer, uint32_t serial, uint32_t time,
                           uint32_t button, uint32_t state) {
  (void)pointer; (void)time;
  LinuxWindow *w = (LinuxWindow *)data;
  w->serial = serial;
  int pressed = state == WL_POINTER_BUTTON_STATE_PRESSED;
  w->clicks = pressed ? 1 : 0;
  deliver_pointer(w);
  deliver(w, linux_window_button_event(button, pressed));
}

static void pointer_axis(void *data, struct wl_pointer *pointer, uint32_t time, uint32_t axis,
                         wl_fixed_t value) {
  (void)pointer; (void)time;
  LinuxWindow *w = (LinuxWindow *)data;
  int32_t units = linux_window_axis_120ths(wl_fixed_to_double(value), 0,
                                           axis == WL_POINTER_AXIS_HORIZONTAL_SCROLL);
  if (axis == WL_POINTER_AXIS_HORIZONTAL_SCROLL) w->pointer_dx = units;
  else w->pointer_dy = units;
  deliver_pointer(w);
  deliver(w, LINUX_EV_WHEEL);
}

static void pointer_frame(void *data, struct wl_pointer *pointer) { (void)data; (void)pointer; }
static void pointer_axis_source(void *data, struct wl_pointer *pointer, uint32_t source) {
  (void)data; (void)pointer; (void)source;
}
static void pointer_axis_stop(void *data, struct wl_pointer *pointer, uint32_t time, uint32_t axis) {
  (void)data; (void)pointer; (void)time; (void)axis;
}
static void pointer_axis_discrete(void *data, struct wl_pointer *pointer, uint32_t axis, int32_t discrete) {
  (void)pointer; (void)axis;
  LinuxWindow *w = (LinuxWindow *)data;
  w->pointer_dy = discrete;
}
static void pointer_axis_value120(void *data, struct wl_pointer *pointer, uint32_t axis, int32_t value120) {
  (void)pointer;
  LinuxWindow *w = (LinuxWindow *)data;
  if (axis == WL_POINTER_AXIS_HORIZONTAL_SCROLL) w->pointer_dx = value120;
  else w->pointer_dy = value120;
}
static void pointer_axis_relative_direction(void *data, struct wl_pointer *pointer, uint32_t axis,
                                            uint32_t direction) {
  (void)data; (void)pointer; (void)axis; (void)direction;
}

static const struct wl_pointer_listener POINTER_LISTENER = {
  pointer_enter, pointer_leave, pointer_motion, pointer_button, pointer_axis,
  pointer_frame, pointer_axis_source, pointer_axis_stop, pointer_axis_discrete,
  pointer_axis_value120, pointer_axis_relative_direction,
};

static void keyboard_keymap(void *data, struct wl_keyboard *keyboard, uint32_t format, int32_t fd,
                            uint32_t size) {
  (void)keyboard;
  LinuxWindow *w = (LinuxWindow *)data;
  if (format != WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1 || size == 0 || fd < 0) {
    close(fd);
    return;
  }
  if (!load_xkb(w)) { close(fd); return; }
  char *map = (char *)mmap(NULL, size, PROT_READ, MAP_PRIVATE, fd, 0);
  close(fd);
  if (map == MAP_FAILED) return;
  if (w->xkb_state != NULL) w->xkb.state_unref(w->xkb_state);
  if (w->xkb_keymap != NULL) w->xkb.keymap_unref(w->xkb_keymap);
  w->xkb_keymap = w->xkb.keymap_new_from_string(w->xkb_context, map, XKB_KEYMAP_FORMAT_TEXT_V1,
                                                XKB_KEYMAP_COMPILE_NO_FLAGS);
  munmap(map, size);
  w->xkb_state = w->xkb_keymap != NULL ? w->xkb.state_new(w->xkb_keymap) : NULL;
}

static void keyboard_enter(void *data, struct wl_keyboard *keyboard, uint32_t serial,
                           struct wl_surface *surface, struct wl_array *keys) {
  (void)keyboard; (void)surface; (void)keys;
  LinuxWindow *w = (LinuxWindow *)data;
  w->serial = serial;
  w->focused = 1;
  if (w->host.focus != NULL) w->host.focus(w->host.ctx, 1);
  if (w->text_input != NULL) {
    zwp_text_input_v3_enable(w->text_input);
    zwp_text_input_v3_set_content_type(w->text_input, ZWP_TEXT_INPUT_V3_CONTENT_HINT_NONE,
                                       ZWP_TEXT_INPUT_V3_CONTENT_PURPOSE_NORMAL);
    zwp_text_input_v3_commit(w->text_input);
  }
  deliver(w, LINUX_EV_FOCUS);
}

static void keyboard_leave(void *data, struct wl_keyboard *keyboard, uint32_t serial,
                           struct wl_surface *surface) {
  (void)keyboard; (void)surface;
  LinuxWindow *w = (LinuxWindow *)data;
  w->serial = serial;
  w->focused = 0;
  if (w->host.focus != NULL) w->host.focus(w->host.ctx, 0);
  if (w->text_input != NULL) {
    zwp_text_input_v3_disable(w->text_input);
    zwp_text_input_v3_commit(w->text_input);
  }
  deliver(w, LINUX_EV_BLUR);
}

static void keyboard_key(void *data, struct wl_keyboard *keyboard, uint32_t serial, uint32_t time,
                         uint32_t key, uint32_t state) {
  (void)keyboard; (void)time;
  LinuxWindow *w = (LinuxWindow *)data;
  w->serial = serial;
  int pressed = state == WL_KEYBOARD_KEY_STATE_PRESSED;
  // Wayland's key is the evdev code; xkbcommon's keycode is the same code plus 8.
  uint32_t keycode = key + 8;
  char utf8[64] = "";
  uint32_t keysym = 0;
  int is_text = 0;
  if (w->xkb_state != NULL) {
    w->xkb.state_key_get_utf8(w->xkb_state, keycode, utf8, sizeof(utf8));
    if (w->xkb.state_key_get_one_sym != NULL) keysym = w->xkb.state_key_get_one_sym(w->xkb_state, keycode);
  }
  update_mods(w);
  int32_t code = linux_window_key_from_keysym(keysym, &is_text);
  if ((w->mods & (LINUX_MOD_CTRL | LINUX_MOD_META)) != 0 && keysym >= 'a' && keysym <= 'z') {
    switch (keysym) {
      case 'a': code = LINUX_KEY_SELECT_ALL; break;
      case 'c': code = LINUX_KEY_COPY; break;
      case 'x': code = LINUX_KEY_CUT; break;
      case 'v': code = LINUX_KEY_PASTE; break;
      default: break;
    }
  }
  if (w->host.key != NULL) w->host.key(w->host.ctx, code, w->mods, 0, is_text ? utf8 : "");
  deliver(w, pressed ? LINUX_EV_KEY : LINUX_EV_KEYUP);
}

static void keyboard_modifiers(void *data, struct wl_keyboard *keyboard, uint32_t serial,
                               uint32_t depressed, uint32_t latched, uint32_t locked,
                               uint32_t group) {
  (void)keyboard;
  LinuxWindow *w = (LinuxWindow *)data;
  w->serial = serial;
  if (w->xkb_state != NULL) w->xkb.state_update_mask(w->xkb_state, depressed, latched, locked, 0, group, 0);
  update_mods(w);
}

static void keyboard_repeat_info(void *data, struct wl_keyboard *keyboard, int32_t rate, int32_t delay) {
  (void)data; (void)keyboard; (void)rate; (void)delay;
}

static const struct wl_keyboard_listener KEYBOARD_LISTENER = {
  keyboard_keymap, keyboard_enter, keyboard_leave, keyboard_key, keyboard_modifiers,
  keyboard_repeat_info,
};

static void seat_capabilities(void *data, struct wl_seat *seat, uint32_t caps) {
  LinuxWindow *w = (LinuxWindow *)data;
  if ((caps & WL_SEAT_CAPABILITY_POINTER) != 0 && w->pointer == NULL) {
    w->pointer = wl_seat_get_pointer(seat);
    wl_pointer_add_listener(w->pointer, &POINTER_LISTENER, w);
    if (w->cursor_manager != NULL && w->cursor_device == NULL) {
      w->cursor_device = wp_cursor_shape_manager_v1_get_pointer(w->cursor_manager, w->pointer);
    }
  } else if ((caps & WL_SEAT_CAPABILITY_POINTER) == 0 && w->pointer != NULL) {
    if (w->cursor_device != NULL) { wp_cursor_shape_device_v1_destroy(w->cursor_device); w->cursor_device = NULL; }
    wl_pointer_destroy(w->pointer);
    w->pointer = NULL;
  }
  if ((caps & WL_SEAT_CAPABILITY_KEYBOARD) != 0 && w->keyboard == NULL) {
    w->keyboard = wl_seat_get_keyboard(seat);
    wl_keyboard_add_listener(w->keyboard, &KEYBOARD_LISTENER, w);
  } else if ((caps & WL_SEAT_CAPABILITY_KEYBOARD) == 0 && w->keyboard != NULL) {
    wl_keyboard_destroy(w->keyboard);
    w->keyboard = NULL;
  }
  if ((caps & WL_SEAT_CAPABILITY_TOUCH) != 0) {
    // Touch arrives as pointer-like motion in the next packet; the seat's capability is enough
    // for this stage's event contract.
  }
}

static void seat_name(void *data, struct wl_seat *seat, const char *name) {
  (void)data; (void)seat; (void)name;
}

static const struct wl_seat_listener SEAT_LISTENER = { seat_capabilities, seat_name };

// ---------------------------------------------------------------------------
// Text input and clipboard.

/** The clock the clipboard deadlines run on. */
static uint64_t wayland_now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000u + (uint64_t)(ts.tv_nsec / 1000000);
}

/** Moves the clipboard's transfers along: reads what the owner sent, writes what a recipient is
 *  taking, and finishes the reads whose deadline passed. Every step is bounded; none blocks, and
 *  a finished read only changes the state the host polls. */
static void clipboard_progress(LinuxWindow *w, uint64_t now_ms) {
  if (w->clip_read.active) {
    ClipStatus st = clip_read_poll(&w->clip_read, now_ms);
    if (st == CLIP_DONE) {
      free(w->clip_ready);
      w->clip_ready = clip_read_take(&w->clip_read, &w->clip_ready_len);
      w->clip_have = 1;
    } else if (st == CLIP_FAILED) {
      w->clip_failed = 1;
    }
  }
  clip_sends_poll(&w->clip_sends, now_ms);
}

/** The soonest clipboard deadline, or 0 when nothing is in flight. */
static uint64_t clipboard_deadline(const LinuxWindow *w) {
  uint64_t earliest = w->clip_read.active ? w->clip_read.deadline_ms : 0;
  uint64_t sends = clip_sends_deadline(&w->clip_sends);
  if (sends != 0 && (earliest == 0 || sends < earliest)) earliest = sends;
  return earliest;
}

static void text_input_enter(void *data, struct zwp_text_input_v3 *text_input,
                             struct wl_surface *surface) {
  (void)surface;
  LinuxWindow *w = (LinuxWindow *)data;
  if (text_input == NULL) return;
  zwp_text_input_v3_enable(text_input);
  zwp_text_input_v3_set_content_type(text_input, ZWP_TEXT_INPUT_V3_CONTENT_HINT_NONE,
                                     ZWP_TEXT_INPUT_V3_CONTENT_PURPOSE_NORMAL);
  zwp_text_input_v3_commit(text_input);
  (void)w;
}

static void text_input_leave(void *data, struct zwp_text_input_v3 *text_input,
                             struct wl_surface *surface) {
  (void)data; (void)surface;
  zwp_text_input_v3_disable(text_input);
  zwp_text_input_v3_commit(text_input);
}

static void text_input_preedit_string(void *data, struct zwp_text_input_v3 *text_input,
                                      const char *text, int32_t cursor_begin, int32_t cursor_end) {
  (void)text_input; (void)cursor_begin; (void)cursor_end;
  LinuxWindow *w = (LinuxWindow *)data;
  if (w->host.composition != NULL && text != NULL && text[0] != '\0') {
    w->host.composition(w->host.ctx, 1, text);
    deliver(w, LINUX_EV_COMPOSE);
  }
}

static void text_input_commit_string(void *data, struct zwp_text_input_v3 *text_input,
                                     const char *text) {
  (void)text_input;
  LinuxWindow *w = (LinuxWindow *)data;
  if (w->host.composition != NULL && text != NULL) {
    w->host.composition(w->host.ctx, 2, text);
    deliver(w, LINUX_EV_COMPOSE);
  }
}

static void text_input_delete_surrounding_text(void *data, struct zwp_text_input_v3 *text_input,
                                               uint32_t before_length, uint32_t after_length) {
  (void)data; (void)text_input; (void)before_length; (void)after_length;
}

static void text_input_done(void *data, struct zwp_text_input_v3 *text_input, uint32_t serial) {
  (void)data; (void)text_input; (void)serial;
}

static const struct zwp_text_input_v3_listener TEXT_INPUT_LISTENER = {
  text_input_enter, text_input_leave, text_input_preedit_string, text_input_commit_string,
  text_input_delete_surrounding_text, text_input_done,
};

static void offer_mime(void *data, struct wl_data_offer *offer, const char *mime) {
  LinuxWindow *w = (LinuxWindow *)data;
  (void)offer;
  if (mime != NULL && (strncmp(mime, "text/plain", 10) == 0 || strcmp(mime, "UTF8_STRING") == 0)) {
    w->offer_text = 1;
  }
}

static const struct wl_data_offer_listener OFFER_LISTENER = { offer_mime, NULL, NULL };

static void device_data_offer(void *data, struct wl_data_device *device, struct wl_data_offer *offer) {
  (void)device;
  LinuxWindow *w = (LinuxWindow *)data;
  // A new offer replaces the selection's previous one; destroy the old proxy so the shim's
  // external-entry count follows the live offers rather than every offer ever seen.
  if (w->offer != NULL && w->offer != offer) wl_data_offer_destroy(w->offer);
  w->offer = offer;
  w->offer_text = 0;
  // The offer is an event-created proxy; its requests (receive/destroy) need its interface when
  // the loaded libwayland has no wl_proxy_get_interface.
  linux_wayland_remember_proxy(offer, &wl_data_offer_interface);
  wl_data_offer_add_listener(offer, &OFFER_LISTENER, w);
}

static void device_enter(void *data, struct wl_data_device *device, uint32_t serial,
                         struct wl_surface *surface, wl_fixed_t x, wl_fixed_t y,
                         struct wl_data_offer *offer) {
  (void)data; (void)device; (void)serial; (void)surface; (void)x; (void)y; (void)offer;
}

static void device_leave(void *data, struct wl_data_device *device) { (void)data; (void)device; }

static void device_motion(void *data, struct wl_data_device *device, uint32_t time, wl_fixed_t x,
                          wl_fixed_t y) {
  (void)data; (void)device; (void)time; (void)x; (void)y;
}

static void device_drop(void *data, struct wl_data_device *device) { (void)data; (void)device; }

static void device_selection(void *data, struct wl_data_device *device, struct wl_data_offer *offer) {
  (void)device;
  LinuxWindow *w = (LinuxWindow *)data;
  if (w->offer != offer) {
    if (w->offer != NULL) wl_data_offer_destroy(w->offer);
    w->offer = offer;
    w->offer_text = 0;
  }
}

static const struct wl_data_device_listener DATA_DEVICE_LISTENER = {
  device_data_offer, device_enter, device_leave, device_motion, device_drop, device_selection,
};

static void source_target(void *data, struct wl_data_source *source, const char *mime) {
  (void)data; (void)source; (void)mime;
}

static void source_send(void *data, struct wl_data_source *source, const char *mime, int32_t fd) {
  ClipboardSource *s = (ClipboardSource *)data;
  (void)source; (void)mime;
  if (s == NULL || s->w == NULL || s->text == NULL || fd < 0) {
    if (fd >= 0) close(fd);
    return;
  }
  // The recipient may be a program that never reads: hand the fd to the event loop, which writes
  // as it becomes writable and drops the transfer at its deadline. A copy is queued per recipient
  // because the selection may be replaced while this transfer is still running.
  clip_send_add(&s->w->clip_sends, fd, s->text, strlen(s->text), wayland_now_ms());
}

/** Releases the source's text and listener data, and clears the window's pointer when it is the
 *  same source. Does not destroy the proxy; the caller decides whether it is still live. */
static void source_data_free(struct wl_data_source *source) {
  if (source == NULL) return;
  ClipboardSource *s = (ClipboardSource *)wl_proxy_get_user_data((struct wl_proxy *)source);
  if (s != NULL) {
    free(s->text);
    free(s);
  }
}

static void source_cancelled(void *data, struct wl_data_source *source) {
  ClipboardSource *s = (ClipboardSource *)data;
  if (s != NULL && s->w->source == source) s->w->source = NULL;
  wl_data_source_destroy(source);
  if (s != NULL) {
    free(s->text);
    free(s);
  }
}

static void source_drop_performed(void *data, struct wl_data_source *source) { (void)data; (void)source; }
static void source_finished(void *data, struct wl_data_source *source) {
  ClipboardSource *s = (ClipboardSource *)data;
  if (s != NULL && s->w->source == source) s->w->source = NULL;
  wl_data_source_destroy(source);
  if (s != NULL) {
    free(s->text);
    free(s);
  }
}
static void source_action(void *data, struct wl_data_source *source, uint32_t action) {
  (void)data; (void)source; (void)action;
}

static const struct wl_data_source_listener SOURCE_LISTENER = {
  source_target, source_send, source_cancelled, source_drop_performed, source_finished,
  source_action,
};

// ---------------------------------------------------------------------------
// Window lifecycle.

LinuxWindow *linux_window_wayland_open(double width, double height, const uint8_t *title,
                                       size_t title_len, const LinuxWindowHost *host) {
  if (!linux_wayland_loaded()) return NULL;
  LinuxWindow *w = (LinuxWindow *)calloc(1, sizeof(LinuxWindow));
  if (w == NULL) return NULL;
  w->scale = 1.0;
  w->refresh_ms = 1000.0 / 60.0;
  clip_read_init(&w->clip_read);
  clip_sends_init(&w->clip_sends);
  w->until_refresh_ms = 0;
  w->width = width > 0 ? width : 800;
  w->height = height > 0 ? height : 600;
  w->resizable = 1;
  if (host != NULL) w->host = *host;
  size_t n = title_len < sizeof(w->title) - 1 ? title_len : sizeof(w->title) - 1;
  if (title != NULL && n > 0) memcpy(w->title, title, n);
  w->title[n] = '\0';

  w->display = wl_display_connect(NULL);
  if (w->display == NULL) { free(w); return NULL; }
  w->registry = wl_display_get_registry(w->display);
  wl_registry_add_listener(w->registry, &REGISTRY_LISTENER, w);
  // The first roundtrip collects the globals. Install the seat and wm-base listeners before the
  // second: that roundtrip delivers the seat's initial capabilities and any wm-base ping, and a
  // capability that arrives before the listener is installed leaves the window without input.
  if (wl_display_roundtrip(w->display) < 0) {
    linux_window_wayland_destroy(w);
    return NULL;
  }
  if (w->compositor == NULL || w->wm_base == NULL) {
    linux_window_wayland_destroy(w);
    return NULL;
  }
  xdg_wm_base_add_listener(w->wm_base, &WM_BASE_LISTENER, w);
  // Headless compositors may expose no seat; the window still opens and draws without input.
  if (w->seat != NULL) wl_seat_add_listener(w->seat, &SEAT_LISTENER, w);
  if (wl_display_roundtrip(w->display) < 0) {
    linux_window_wayland_destroy(w);
    return NULL;
  }

  w->surface = wl_compositor_create_surface(w->compositor);
  if (w->surface == NULL) { linux_window_wayland_destroy(w); return NULL; }
  if (w->fractional_manager != NULL) {
    w->fractional = wp_fractional_scale_manager_v1_get_fractional_scale(w->fractional_manager, w->surface);
    wp_fractional_scale_v1_add_listener(w->fractional, &FRACTIONAL_LISTENER, w);
  }
  if (w->viewporter != NULL) w->viewport = wp_viewporter_get_viewport(w->viewporter, w->surface);
  if (w->presentation != NULL) wp_presentation_add_listener(w->presentation, &PRESENTATION_LISTENER, w);
  w->xdg_surface = xdg_wm_base_get_xdg_surface(w->wm_base, w->surface);
  xdg_surface_add_listener(w->xdg_surface, &XDG_SURFACE_LISTENER, w);
  w->toplevel = xdg_surface_get_toplevel(w->xdg_surface);
  xdg_toplevel_add_listener(w->toplevel, &TOPLEVEL_LISTENER, w);
  xdg_toplevel_set_title(w->toplevel, w->title);
  xdg_toplevel_set_app_id(w->toplevel, "native");
  if (w->decoration_manager != NULL) {
    w->decoration = zxdg_decoration_manager_v1_get_toplevel_decoration(w->decoration_manager, w->toplevel);
  }
  if (w->text_input_manager != NULL && w->seat != NULL) {
    w->text_input = zwp_text_input_manager_v3_get_text_input(w->text_input_manager, w->seat);
    zwp_text_input_v3_add_listener(w->text_input, &TEXT_INPUT_LISTENER, w);
  }
  if (w->data_manager != NULL && w->seat != NULL) {
    w->data_device = wl_data_device_manager_get_data_device(w->data_manager, w->seat);
    wl_data_device_add_listener(w->data_device, &DATA_DEVICE_LISTENER, w);
  }
  wl_surface_commit(w->surface);
  // Wait for the first configure so the host knows the compositor's size and scale before it
  // attaches anything.
  for (int i = 0; i < 4 && !w->configured; i++) {
    if (wl_display_roundtrip(w->display) < 0) break;
  }
  return w;
}

static void source_release(LinuxWindow *w);

void linux_window_wayland_destroy(LinuxWindow *w) {
  if (w == NULL) return;
  // A paste read or a copy write still in flight has its pipe closed here; the window is going
  // away, so a pending paste is abandoned rather than delivered into a torn-down host.
  linux_window_wayland_clipboard_read_cancel(w);
  clip_sends_drop(&w->clip_sends);
  source_release(w);
  if (w->offer != NULL) wl_data_offer_destroy(w->offer);
  if (w->data_device != NULL) wl_data_device_destroy(w->data_device);
  if (w->text_input != NULL) zwp_text_input_v3_destroy(w->text_input);
  if (w->cursor_device != NULL) wp_cursor_shape_device_v1_destroy(w->cursor_device);
  if (w->pointer != NULL) wl_pointer_destroy(w->pointer);
  if (w->keyboard != NULL) wl_keyboard_destroy(w->keyboard);
  if (w->feedback != NULL) wp_presentation_feedback_destroy(w->feedback);
  if (w->decoration != NULL) zxdg_toplevel_decoration_v1_destroy(w->decoration);
  if (w->toplevel != NULL) xdg_toplevel_destroy(w->toplevel);
  if (w->xdg_surface != NULL) xdg_surface_destroy(w->xdg_surface);
  if (w->viewport != NULL) wp_viewport_destroy(w->viewport);
  if (w->fractional != NULL) wp_fractional_scale_v1_destroy(w->fractional);
  if (w->surface != NULL) wl_surface_destroy(w->surface);
  if (w->xkb_state != NULL && w->xkb.state_unref != NULL) w->xkb.state_unref(w->xkb_state);
  if (w->xkb_keymap != NULL && w->xkb.keymap_unref != NULL) w->xkb.keymap_unref(w->xkb_keymap);
  if (w->xkb_context != NULL && w->xkb.context_unref != NULL) w->xkb.context_unref(w->xkb_context);
  if (w->xkb.lib != NULL) dlclose(w->xkb.lib);
  if (w->registry != NULL) wl_registry_destroy(w->registry);
  if (w->display != NULL) wl_display_disconnect(w->display);
  free(w);
}

int linux_window_wayland_fd(LinuxWindow *w) { return w != NULL && w->display != NULL ? wl_display_get_fd(w->display) : -1; }

void *linux_window_wayland_display(LinuxWindow *w) { return w != NULL ? (void *)w->display : NULL; }
void *linux_window_wayland_surface(LinuxWindow *w) { return w != NULL ? (void *)w->surface : NULL; }

int linux_window_wayland_poll(LinuxWindow *w, double timeout_ms, void (*tick)(void)) {
  if (w == NULL || w->display == NULL) return 0;
  uint64_t now = wayland_now_ms();
  clipboard_progress(w, now);
  // The display and the clipboard's pipes wait together: a peer that never answers costs one
  // wakeup at its deadline, never a blocked render thread.
  struct pollfd pfds[2 + CLIP_MAX_SENDS];
  int n = 0;
  int display_at = -1;
  int prepared = wl_display_prepare_read(w->display) == 0;
  if (prepared) {
    pfds[n].fd = wl_display_get_fd(w->display);
    pfds[n].events = POLLIN;
    pfds[n].revents = 0;
    display_at = n++;
  }
  if (w->clip_read.active) {
    pfds[n].fd = w->clip_read.fd;
    pfds[n].events = POLLIN;
    pfds[n].revents = 0;
    n++;
  }
  for (int i = 0; i < w->clip_sends.count; i++) {
    pfds[n].fd = w->clip_sends.jobs[i].fd;
    pfds[n].events = POLLOUT;
    pfds[n].revents = 0;
    n++;
  }
  int timeout = timeout_ms > 0 ? (int)timeout_ms : 0;
  uint64_t deadline = clipboard_deadline(w);
  if (timeout > 0 && deadline != 0) {
    uint64_t left = deadline > now ? deadline - now : 0;
    if (left < (uint64_t)timeout) timeout = (int)left;
  }
  int ready = n > 0 ? poll(pfds, (nfds_t)n, timeout) : 0;
  if (prepared) {
    if (ready > 0 && display_at >= 0 &&
        (pfds[display_at].revents & (POLLIN | POLLERR | POLLHUP)) != 0) {
      if (wl_display_read_events(w->display) < 0) return -1;
    } else {
      wl_display_cancel_read(w->display);
    }
  }
  if (wl_display_dispatch_pending(w->display) < 0) return -1;
  // What the display just delivered may have queued a send, and the pipes may have moved while
  // the display's events were dispatched.
  clipboard_progress(w, wayland_now_ms());
  if (wl_display_flush(w->display) < 0) return -1;
  if (tick != NULL) tick();
  return 0;
}

double linux_window_wayland_backing_scale(LinuxWindow *w) { return w != NULL && w->scale > 0 ? w->scale : 1.0; }
double linux_window_wayland_refresh_interval(LinuxWindow *w) { return w != NULL ? w->refresh_ms : 1000.0 / 60.0; }
double linux_window_wayland_until_refresh(LinuxWindow *w) { return w != NULL ? w->until_refresh_ms : 0; }
double linux_window_wayland_width(LinuxWindow *w) { return w != NULL ? w->width : 0; }
double linux_window_wayland_height(LinuxWindow *w) { return w != NULL ? w->height : 0; }

void linux_window_wayland_set_title(LinuxWindow *w, const uint8_t *title, size_t title_len) {
  if (w == NULL || w->toplevel == NULL) return;
  size_t n = title_len < sizeof(w->title) - 1 ? title_len : sizeof(w->title) - 1;
  if (title != NULL && n > 0) memcpy(w->title, title, n);
  w->title[n] = '\0';
  xdg_toplevel_set_title(w->toplevel, w->title);
}

void linux_window_wayland_set_size(LinuxWindow *w, double width, double height) {
  if (w == NULL) return;
  w->width = width;
  w->height = height;
  if (w->viewport != NULL) {
    wp_viewport_set_destination(w->viewport, (int32_t)(width + 0.5), (int32_t)(height + 0.5));
  }
  deliver_resize(w);
}

void linux_window_wayland_set_resizable(LinuxWindow *w, int resizable) {
  if (w == NULL) return;
  w->resizable = resizable != 0;
  if (w->toplevel == NULL) return;
  if (w->resizable) {
    xdg_toplevel_set_min_size(w->toplevel, (int32_t)w->min_w, (int32_t)w->min_h);
    xdg_toplevel_set_max_size(w->toplevel, (int32_t)w->max_w, (int32_t)w->max_h);
  } else {
    xdg_toplevel_set_min_size(w->toplevel, (int32_t)w->width, (int32_t)w->height);
    xdg_toplevel_set_max_size(w->toplevel, (int32_t)w->width, (int32_t)w->height);
  }
}

int linux_window_wayland_resizable(LinuxWindow *w) { return w != NULL && w->resizable; }

void linux_window_wayland_set_size_limits(LinuxWindow *w, double min_w, double min_h, double max_w, double max_h) {
  if (w == NULL) return;
  w->min_w = min_w; w->min_h = min_h; w->max_w = max_w; w->max_h = max_h;
  if (w->toplevel == NULL) return;
  xdg_toplevel_set_min_size(w->toplevel, (int32_t)min_w, (int32_t)min_h);
  xdg_toplevel_set_max_size(w->toplevel, (int32_t)max_w, (int32_t)max_h);
}

void linux_window_wayland_set_fullscreen(LinuxWindow *w, int fullscreen) {
  if (w == NULL || w->toplevel == NULL) return;
  if (fullscreen) xdg_toplevel_set_fullscreen(w->toplevel, NULL);
  else xdg_toplevel_unset_fullscreen(w->toplevel);
  // The configure event is what records the state; a request the compositor ignores must not
  // look like a change.
}

int linux_window_wayland_fullscreen(LinuxWindow *w) { return w != NULL && w->fullscreen; }

void linux_window_wayland_set_hidden(LinuxWindow *w, int hidden) {
  if (w == NULL || w->surface == NULL) return;
  w->hidden = hidden != 0;
  if (hidden) wl_surface_attach(w->surface, NULL, 0, 0);
  deliver(w, LINUX_EV_VISIBILITY);
}

void linux_window_wayland_minimize(LinuxWindow *w) {
  if (w != NULL && w->toplevel != NULL) xdg_toplevel_set_minimized(w->toplevel);
}

void linux_window_wayland_zoom(LinuxWindow *w) {
  if (w == NULL || w->toplevel == NULL) return;
  if (w->fullscreen) xdg_toplevel_unset_fullscreen(w->toplevel);
  else xdg_toplevel_set_maximized(w->toplevel);
}

void linux_window_wayland_focus(LinuxWindow *w, int focused) {
  if (w == NULL) return;
  w->focused = focused != 0;
  deliver(w, focused ? LINUX_EV_FOCUS : LINUX_EV_BLUR);
}

void linux_window_wayland_start_drag(LinuxWindow *w) {
  if (w == NULL || w->toplevel == NULL) return;
  xdg_toplevel_move(w->toplevel, w->seat, w->serial);
}

int linux_window_wayland_clipboard_read_begin(LinuxWindow *w) {
  if (w == NULL) return 0;
  // A second paste supersedes the first; its state is abandoned, not delivered.
  linux_window_wayland_clipboard_read_cancel(w);
  // A paste inside the window that copied is served from its own selection, not from the pipe:
  // waiting on the compositor for our own source would stall this client's event loop.
  if (w->source != NULL) {
    ClipboardSource *s = (ClipboardSource *)wl_proxy_get_user_data((struct wl_proxy *)w->source);
    if (s != NULL && s->text != NULL) {
      w->clip_ready = strdup(s->text);
      if (w->clip_ready == NULL) return 0;
      w->clip_ready_len = strlen(w->clip_ready);
      w->clip_have = 1;
      return 1;
    }
  }
  if (w->display == NULL || w->offer == NULL || !w->offer_text) return 0;
  int fds[2];
  if (pipe(fds) != 0) return 0;
  // Neither end may leak into a program the host starts (a decoder, a helper): the read end is
  // about to be handed to the event loop, and the write end goes to the compositor alone.
  fcntl(fds[0], F_SETFD, FD_CLOEXEC);
  fcntl(fds[1], F_SETFD, FD_CLOEXEC);
  wl_data_offer_receive(w->offer, "text/plain;charset=utf-8", fds[1]);
  close(fds[1]);
  wl_display_flush(w->display);
  if (!clip_read_begin(&w->clip_read, fds[0], wayland_now_ms())) {
    close(fds[0]);
    return 0;
  }
  return 1;
}

int linux_window_wayland_clipboard_read_status(LinuxWindow *w) {
  if (w == NULL) return LINUX_CLIPBOARD_IDLE;
  if (w->clip_failed) return LINUX_CLIPBOARD_FAILED;
  if (w->clip_have) return LINUX_CLIPBOARD_READY;
  if (w->clip_read.active) return LINUX_CLIPBOARD_PENDING;
  return LINUX_CLIPBOARD_IDLE;
}

char *linux_window_wayland_clipboard_read_take(LinuxWindow *w, size_t *len) {
  if (len != NULL) *len = 0;
  if (w == NULL || !w->clip_have) return NULL;
  char *out = w->clip_ready;
  size_t used = w->clip_ready_len;
  w->clip_ready = NULL;
  w->clip_ready_len = 0;
  w->clip_have = 0;
  w->clip_failed = 0;
  if (out == NULL) return NULL;
  if (used == 0) {
    free(out);
    return NULL;
  }
  if (len != NULL) *len = used;
  return out;
}

void linux_window_wayland_clipboard_read_cancel(LinuxWindow *w) {
  if (w == NULL) return;
  clip_read_drop(&w->clip_read);
  free(w->clip_ready);
  w->clip_ready = NULL;
  w->clip_ready_len = 0;
  w->clip_have = 0;
  w->clip_failed = 0;
}

/** Destroys the window's current data source and releases its text. */
static void source_release(LinuxWindow *w) {
  if (w == NULL || w->source == NULL) return;
  struct wl_data_source *source = w->source;
  w->source = NULL;
  // Release the listener data before the proxy is freed: asking a destroyed proxy for its user
  // data is a use-after-free.
  source_data_free(source);
  wl_data_source_destroy(source);
}

#ifdef NATIVE_WINDOW_TEST
/** Test hook: fills the external pool as a clipboard flood would, without a compositor. */
void linux_window_wayland_test_flood_offers(int count) {
  for (int i = 0; i < count; i++) {
    void *fake = (void *)(uintptr_t)(0x10000000u + (unsigned)i * 32u);
    linux_wayland_test_remember_external(fake, &wl_data_offer_interface);
  }
}

/** Test hook: the number of registered external (offer) entries. */
size_t linux_window_wayland_test_external_count(void) { return linux_wayland_test_external_count(); }

/** Test hook: runs the data source's send callback for `text/plain` into a pipe and returns the
 *  bytes, so a test exercises the listener's real user data without a focused compositor. */
int linux_window_wayland_test_clipboard_send(LinuxWindow *w, char *out, size_t cap) {
  if (w == NULL || w->source == NULL || out == NULL || cap == 0) return 0;
  int fds[2];
  if (pipe(fds) != 0) return 0;
  ClipboardSource *s = (ClipboardSource *)wl_proxy_get_user_data((struct wl_proxy *)w->source);
  source_send(s, w->source, "text/plain;charset=utf-8", fds[1]);
  // The send callback only queues the transfer now; the event loop writes it. Run the write step
  // here so the test sees the bytes without a compositor.
  clip_sends_poll(&w->clip_sends, wayland_now_ms());
  size_t used = 0;
  while (used + 1 < cap) {
    ssize_t n = read(fds[0], out + used, cap - used - 1);
    if (n > 0) { used += (size_t)n; continue; }
    if (n < 0 && errno == EINTR) continue;
    break;
  }
  close(fds[0]);
  out[used] = '\0';
  return used > 0;
}

/** The reader a stalled send test keeps open: the recipient that never drains. */
static int g_test_stalled_reader = -1;

/** Test hook: serves the source to a pipe whose reader never drains, so the transfer has to wait
 *  on the event loop (or its deadline) instead of blocking the caller. */
int linux_window_wayland_test_clipboard_send_stalled(LinuxWindow *w) {
  if (w == NULL || w->source == NULL) return 0;
  int fds[2];
  if (pipe(fds) != 0) return 0;
  int flags = fcntl(fds[1], F_GETFL, 0);
  fcntl(fds[1], F_SETFL, flags | O_NONBLOCK);
  static char chunk[4096];
  memset(chunk, '-', sizeof(chunk));
  // Fill the pipe: the reader stays open and never reads, so the next write must wait.
  while (write(fds[1], chunk, sizeof(chunk)) > 0) {}
  int wfd = dup(fds[1]);
  close(fds[1]);
  if (wfd < 0) { close(fds[0]); return 0; }
  if (g_test_stalled_reader >= 0) close(g_test_stalled_reader);
  g_test_stalled_reader = fds[0];
  ClipboardSource *s = (ClipboardSource *)wl_proxy_get_user_data((struct wl_proxy *)w->source);
  source_send(s, w->source, "text/plain;charset=utf-8", wfd);
  return 1;
}

size_t linux_window_wayland_test_clipboard_pending(LinuxWindow *w) {
  if (w == NULL) return 0;
  if (w->clip_sends.count == 0 && g_test_stalled_reader >= 0) {
    close(g_test_stalled_reader);
    g_test_stalled_reader = -1;
  }
  return (size_t)w->clip_sends.count;
}

/** Test hook: delivers source_cancelled, then answers whether the window forgot the source. */
int linux_window_wayland_test_clipboard_cancel(LinuxWindow *w) {
  if (w == NULL) return 1;
  if (w->source == NULL) return 1;
  struct wl_data_source *source = w->source;
  ClipboardSource *s = (ClipboardSource *)wl_proxy_get_user_data((struct wl_proxy *)source);
  source_cancelled(s, source);
  return w->source == NULL;
}
#endif

void linux_window_wayland_clipboard_write(LinuxWindow *w, const char *text) {
  if (w == NULL || w->data_device == NULL) return;
  source_release(w);
  if (text == NULL || text[0] == '\0') {
    wl_data_device_set_selection(w->data_device, NULL, w->serial);
    return;
  }
  ClipboardSource *s = (ClipboardSource *)calloc(1, sizeof(*s));
  if (s == NULL) return;
  s->w = w;
  s->text = strdup(text);
  if (s->text == NULL) { free(s); return; }
  w->source = wl_data_device_manager_create_data_source(w->data_manager);
  if (w->source == NULL) { free(s->text); free(s); return; }
  wl_data_source_add_listener(w->source, &SOURCE_LISTENER, s);
  wl_data_source_offer(w->source, "text/plain;charset=utf-8");
  wl_data_source_offer(w->source, "text/plain");
  wl_data_device_set_selection(w->data_device, w->source, w->serial);
  wl_display_flush(w->display);
}
