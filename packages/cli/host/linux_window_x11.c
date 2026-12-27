// The X11/XCB windowing fallback. Everything is resolved at run time: libxcb, libxcb-randr and
// libxkbcommon-x11 are opened with dlopen, and the vendored XCB/XKB headers are checked in so the
// build needs no X11 development packages. A headless or Wayland-only machine never loads these.
//
// The window is a plain xcb_create_window toplevel driven through EWMH/ICCCM atoms: WM_DELETE,
// _NET_WM_NAME, _NET_WM_STATE (fullscreen, maximized), WM_CHANGE_STATE (minimize), _NET_WM_MOVERESIZE,
// WM_NORMAL_HINTS (size limits), and Xft.dpi from the root RESOURCE_MANAGER. Keyboard, pointer,
// configure, focus and close events cross into the same LinuxWindowHost callbacks as Wayland.
// Clipboard and IME are not wired to the X selection in this packet; the host's file clipboard is
// still the fallback, as it is on a headless run.
#include "linux_window.h"

#include <xcb/xcb.h>
#include <xcb/xproto.h>
#include <xcb/randr.h>
#include <xcb/xkb.h>
#include <xkbcommon/xkbcommon.h>
#include <xkbcommon/xkbcommon-x11.h>

#include "vendor/xcb/xcb_dyn.h"

#include <dlfcn.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

// The xkbcommon entry points, loaded once per process.
typedef struct {
  void *xkb;
  void *x11;
  struct xkb_context *(*context_new)(int);
  void (*context_unref)(struct xkb_context *);
  struct xkb_keymap *(*keymap_unref_helper)(struct xkb_keymap *); // unused placeholder
  void (*keymap_unref)(struct xkb_keymap *);
  struct xkb_state *(*state_new)(struct xkb_keymap *);
  void (*state_unref)(struct xkb_state *);
  int (*state_update_mask)(struct xkb_state *, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
  int (*state_update_key)(struct xkb_state *, uint32_t, int);
  uint32_t (*state_key_get_one_sym)(struct xkb_state *, uint32_t);
  int (*state_key_get_utf8)(struct xkb_state *, uint32_t, char *, size_t);
  int (*state_mod_name_is_active)(struct xkb_state *, const char *, int);
  int (*x11_setup)(xcb_connection_t *, uint16_t, uint16_t, uint8_t, uint16_t *, uint16_t *,
                   uint8_t *, uint8_t *);
  int32_t (*x11_device)(xcb_connection_t *);
  struct xkb_keymap *(*x11_keymap)(struct xkb_context *, xcb_connection_t *, int32_t, int);
  struct xkb_state *(*x11_state)(struct xkb_keymap *, xcb_connection_t *, int32_t);
} X11Xkb;

#define XKB_CONTEXT_NO_FLAGS 0
#define XKB_KEYMAP_COMPILE_NO_FLAGS 0
#define XKB_STATE_MODS_EFFECTIVE 7
#define XKB_MOD_NAME_SHIFT "Shift"
#define XKB_MOD_NAME_CTRL "Control"
#define XKB_MOD_NAME_ALT "Mod1"
#define XKB_MOD_NAME_LOGO "Mod4"

struct LinuxWindow {
  xcb_connection_t *conn;
  xcb_screen_t *screen;
  xcb_window_t win;
  LinuxWindowHost host;
  X11Xkb xkb;
  struct xkb_context *xkb_context;
  struct xkb_keymap *xkb_keymap;
  struct xkb_state *xkb_state;
  int xkb_device;
  uint8_t xkb_event_base;
  int xkb_state_notifies;

  double width, height;   // logical pixels
  double scale;           // device pixels per logical pixel
  double refresh_ms;
  double until_refresh_ms;
  double pointer_x, pointer_y, pointer_dx, pointer_dy;
  int clicks, mods, focused, configured, closed, hidden, fullscreen, resizable;
  double min_w, min_h, max_w, max_h;
  uint32_t last_time;
  char title[256];

  xcb_atom_t wm_protocols, wm_delete, wm_name, net_wm_name, utf8_string, net_wm_state,
      net_wm_state_fullscreen, net_wm_state_max_vert, net_wm_state_max_horz, wm_change_state,
      net_wm_moveresize, wm_normal_hints, wm_size_hints, resource_manager, string;
};

static int g_xkb_state = 0;
static X11Xkb g_xkb;

static int load_xkb(void) {
  if (g_xkb_state != 0) return g_xkb_state > 0;
  g_xkb_state = -1;
  g_xkb.xkb = dlopen("libxkbcommon.so.0", RTLD_NOW | RTLD_LOCAL);
  g_xkb.x11 = dlopen("libxkbcommon-x11.so.0", RTLD_NOW | RTLD_LOCAL);
  if (g_xkb.xkb == NULL || g_xkb.x11 == NULL) return 0;
#define L(lib, name) *(void **)(&g_xkb.name) = dlsym(lib, "xkb_" #name)
  L(g_xkb.xkb, context_new);
  L(g_xkb.xkb, context_unref);
  L(g_xkb.xkb, keymap_unref);
  L(g_xkb.xkb, state_new);
  L(g_xkb.xkb, state_unref);
  L(g_xkb.xkb, state_update_mask);
  L(g_xkb.xkb, state_update_key);
  L(g_xkb.xkb, state_key_get_one_sym);
  L(g_xkb.xkb, state_key_get_utf8);
  L(g_xkb.xkb, state_mod_name_is_active);
#undef L
#define LX(name, symbol) *(void **)(&g_xkb.name) = dlsym(g_xkb.x11, symbol)
  LX(x11_setup, "xkb_x11_setup_xkb_extension");
  LX(x11_device, "xkb_x11_get_core_keyboard_device_id");
  LX(x11_keymap, "xkb_x11_keymap_new_from_device");
  LX(x11_state, "xkb_x11_state_new_from_device");
#undef LX
  if (g_xkb.context_new == NULL || g_xkb.state_new == NULL || g_xkb.state_key_get_utf8 == NULL ||
      g_xkb.x11_setup == NULL || g_xkb.x11_keymap == NULL) {
    dlclose(g_xkb.xkb);
    dlclose(g_xkb.x11);
    g_xkb.xkb = g_xkb.x11 = NULL;
    return 0;
  }
  g_xkb_state = 1;
  return 1;
}

static void update_mods(LinuxWindow *w);

/** Applies an authoritative XKB modifier/layout state (from a state query or notify). */
static void apply_xkb_state(LinuxWindow *w, uint32_t base, uint32_t latched, uint32_t locked,
                            uint32_t base_group, uint32_t latched_group, uint32_t locked_group) {
  if (w->xkb_state == NULL || g_xkb.state_update_mask == NULL) return;
  g_xkb.state_update_mask(w->xkb_state, base, latched, locked, base_group, latched_group, locked_group);
  update_mods(w);
}

static void update_mods(LinuxWindow *w) {
  if (w->xkb_state == NULL) return;
  int shift = g_xkb.state_mod_name_is_active(w->xkb_state, XKB_MOD_NAME_SHIFT, XKB_STATE_MODS_EFFECTIVE);
  int ctrl = g_xkb.state_mod_name_is_active(w->xkb_state, XKB_MOD_NAME_CTRL, XKB_STATE_MODS_EFFECTIVE);
  int alt = g_xkb.state_mod_name_is_active(w->xkb_state, XKB_MOD_NAME_ALT, XKB_STATE_MODS_EFFECTIVE);
  int logo = g_xkb.state_mod_name_is_active(w->xkb_state, XKB_MOD_NAME_LOGO, XKB_STATE_MODS_EFFECTIVE);
  w->mods = linux_window_mods(shift, ctrl, alt, logo);
}

static void deliver(LinuxWindow *w, int32_t ev) {
  if (w->host.event != NULL) w->host.event(w->host.ctx, ev);
}

static void deliver_pointer(LinuxWindow *w) {
  if (w->host.pointer != NULL) {
    w->host.pointer(w->host.ctx, w->pointer_x, w->pointer_y, w->pointer_dx, w->pointer_dy,
                    w->clicks, w->mods);
  }
}

static void notify_fullscreen(LinuxWindow *w, int fullscreen) {
  if (w->fullscreen == fullscreen) return;
  w->fullscreen = fullscreen;
  if (w->host.fullscreen != NULL) w->host.fullscreen(w->host.ctx, fullscreen);
  else deliver(w, LINUX_EV_FULLSCREEN);
}

static void deliver_resize(LinuxWindow *w) {
  if (w->host.resize != NULL) w->host.resize(w->host.ctx, w->width, w->height);
}

static xcb_atom_t intern(LinuxWindow *w, const char *name) {
  xcb_intern_atom_cookie_t cookie = xcb_intern_atom(w->conn, 0, (uint16_t)strlen(name), name);
  xcb_intern_atom_reply_t *reply = xcb_intern_atom_reply(w->conn, cookie, NULL);
  if (reply == NULL) return XCB_ATOM_NONE;
  xcb_atom_t atom = reply->atom;
  free(reply);
  return atom;
}

static void set_property_string(LinuxWindow *w, xcb_atom_t property, xcb_atom_t type, const char *text) {
  xcb_change_property(w->conn, XCB_PROP_MODE_REPLACE, w->win, property, type, 8,
                      (uint32_t)strlen(text), text);
}

static void send_client_message(LinuxWindow *w, xcb_atom_t type, uint32_t a, uint32_t b,
                                uint32_t c, uint32_t d, uint32_t e) {
  xcb_client_message_event_t event;
  memset(&event, 0, sizeof(event));
  event.response_type = XCB_CLIENT_MESSAGE;
  event.format = 32;
  event.window = w->win;
  event.type = type;
  event.data.data32[0] = a;
  event.data.data32[1] = b;
  event.data.data32[2] = c;
  event.data.data32[3] = d;
  event.data.data32[4] = e;
  xcb_send_event(w->conn, 0, w->screen->root,
                 XCB_EVENT_MASK_SUBSTRUCTURE_REDIRECT | XCB_EVENT_MASK_SUBSTRUCTURE_NOTIFY,
                 (const char *)&event);
  xcb_flush(w->conn);
}

static void write_size_hints(LinuxWindow *w) {
  uint32_t hints[18];
  memset(hints, 0, sizeof(hints));
  uint32_t flags = 0;
  // X11 sizes are device pixels; the limits the page asks for are logical pixels.
  double scale = w->scale > 0 ? w->scale : 1.0;
  if (!w->resizable) {
    hints[5] = hints[7] = (uint32_t)(w->width * scale + 0.5);
    hints[6] = hints[8] = (uint32_t)(w->height * scale + 0.5);
    flags |= 16u | 32u; // PMinSize | PMaxSize
  } else if (w->min_w > 0 || w->min_h > 0 || w->max_w > 0 || w->max_h > 0) {
    hints[5] = (uint32_t)(w->min_w > 0 ? w->min_w * scale + 0.5 : 1);
    hints[6] = (uint32_t)(w->min_h > 0 ? w->min_h * scale + 0.5 : 1);
    hints[7] = (uint32_t)(w->max_w > 0 ? w->max_w * scale + 0.5 : 32767);
    hints[8] = (uint32_t)(w->max_h > 0 ? w->max_h * scale + 0.5 : 32767);
    flags |= 16u | 32u;
  }
  hints[0] = flags;
  xcb_change_property(w->conn, XCB_PROP_MODE_REPLACE, w->win, w->wm_normal_hints, w->wm_size_hints,
                      32, 18, hints);
}

/** Reads Xft.dpi from the root RESOURCE_MANAGER string, and GDK_SCALE when it is set. */
static double read_scale(LinuxWindow *w) {
  const char *gdk = getenv("GDK_SCALE");
  if (gdk != NULL && gdk[0] != '\0') {
    int v = atoi(gdk);
    if (v > 0) return (double)v;
  }
  const char *override = getenv("NATIVE_SCALE");
  if (override != NULL && override[0] != '\0') {
    double v = atof(override);
    if (v > 0) return v;
  }
  xcb_get_property_cookie_t cookie =
      xcb_get_property(w->conn, 0, w->screen->root, w->resource_manager, w->string, 0, 4096);
  xcb_get_property_reply_t *reply = xcb_get_property_reply(w->conn, cookie, NULL);
  if (reply == NULL) return 1.0;
  int length = xcb_get_property_value_length(reply);
  const char *text = (const char *)xcb_get_property_value(reply);
  double scale = 1.0;
  if (length > 0 && text != NULL) {
    const char *at = strstr(text, "Xft.dpi:");
    if (at != NULL) {
      double dpi = atof(at + 8);
      if (dpi >= 48 && dpi <= 768) scale = dpi / 96.0;
    }
  }
  free(reply);
  return scale;
}

static void read_refresh(LinuxWindow *w) {
  w->refresh_ms = 1000.0 / 60.0;
  xcb_randr_get_screen_info_cookie_t cookie = xcb_randr_get_screen_info(w->conn, w->screen->root);
  xcb_randr_get_screen_info_reply_t *reply = xcb_randr_get_screen_info_reply(w->conn, cookie, NULL);
  if (reply == NULL) return;
  uint16_t rate = reply->rate;
  if (rate > 0) w->refresh_ms = 1000.0 / (double)rate;
  w->until_refresh_ms = w->refresh_ms;
  free(reply);
}

int linux_window_x11_available(void) {
  if (!linux_xcb_loaded()) return 0;
  if (!load_xkb()) return 0;
  return 1;
}

LinuxWindow *linux_window_x11_open(double width, double height, const uint8_t *title,
                                   size_t title_len, const LinuxWindowHost *host) {
  if (!linux_window_x11_available()) return NULL;
  LinuxWindow *w = (LinuxWindow *)calloc(1, sizeof(LinuxWindow));
  if (w == NULL) return NULL;
  if (host != NULL) w->host = *host;
  w->width = width > 0 ? width : 800;
  w->height = height > 0 ? height : 600;
  w->resizable = 1;
  size_t n = title_len < sizeof(w->title) - 1 ? title_len : sizeof(w->title) - 1;
  if (title != NULL && n > 0) memcpy(w->title, title, n);
  w->title[n] = '\0';

  w->conn = xcb_connect(NULL, NULL);
  if (w->conn == NULL || xcb_connection_has_error(w->conn)) {
    if (w->conn != NULL) xcb_disconnect(w->conn);
    free(w);
    return NULL;
  }
  w->screen = xcb_setup_roots_iterator(xcb_get_setup(w->conn)).data;
  if (w->screen == NULL) { linux_window_x11_destroy(w); return NULL; }

  w->wm_protocols = intern(w, "WM_PROTOCOLS");
  w->wm_delete = intern(w, "WM_DELETE_WINDOW");
  w->wm_name = intern(w, "WM_NAME");
  w->net_wm_name = intern(w, "_NET_WM_NAME");
  w->utf8_string = intern(w, "UTF8_STRING");
  w->net_wm_state = intern(w, "_NET_WM_STATE");
  w->net_wm_state_fullscreen = intern(w, "_NET_WM_STATE_FULLSCREEN");
  w->net_wm_state_max_vert = intern(w, "_NET_WM_STATE_MAXIMIZED_VERT");
  w->net_wm_state_max_horz = intern(w, "_NET_WM_STATE_MAXIMIZED_HORZ");
  w->wm_change_state = intern(w, "WM_CHANGE_STATE");
  w->net_wm_moveresize = intern(w, "_NET_WM_MOVERESIZE");
  w->wm_normal_hints = intern(w, "WM_NORMAL_HINTS");
  w->wm_size_hints = intern(w, "WM_SIZE_HINTS");
  w->resource_manager = intern(w, "RESOURCE_MANAGER");
  w->string = intern(w, "STRING");
  // The DPI query reads the root RESOURCE_MANAGER property, so it runs after those atoms exist.
  w->scale = read_scale(w);
  if (w->scale <= 0) w->scale = 1.0;

  w->win = xcb_generate_id(w->conn);
  uint32_t mask = XCB_CW_EVENT_MASK;
  uint32_t values[1] = {
    XCB_EVENT_MASK_EXPOSURE | XCB_EVENT_MASK_STRUCTURE_NOTIFY | XCB_EVENT_MASK_KEY_PRESS |
    XCB_EVENT_MASK_KEY_RELEASE | XCB_EVENT_MASK_BUTTON_PRESS | XCB_EVENT_MASK_BUTTON_RELEASE |
    XCB_EVENT_MASK_POINTER_MOTION | XCB_EVENT_MASK_ENTER_WINDOW | XCB_EVENT_MASK_LEAVE_WINDOW |
    XCB_EVENT_MASK_FOCUS_CHANGE | XCB_EVENT_MASK_PROPERTY_CHANGE | XCB_EVENT_MASK_VISIBILITY_CHANGE,
  };
  xcb_void_cookie_t created = xcb_create_window(
      w->conn, XCB_COPY_FROM_PARENT, w->win, w->screen->root, 0, 0,
      (uint16_t)(w->width * w->scale + 0.5), (uint16_t)(w->height * w->scale + 0.5), 0,
      XCB_WINDOW_CLASS_INPUT_OUTPUT, w->screen->root_visual, mask, values);
  xcb_generic_error_t *error = xcb_request_check(w->conn, created);
  if (error != NULL) {
    free(error);
    linux_window_x11_destroy(w);
    return NULL;
  }
  xcb_change_window_attributes(w->conn, w->win, mask, values);
  xcb_atom_t protocols[1] = { w->wm_delete };
  xcb_change_property(w->conn, XCB_PROP_MODE_REPLACE, w->win, w->wm_protocols, XCB_ATOM_ATOM, 32,
                      1, protocols);
  set_property_string(w, w->wm_name, XCB_ATOM_STRING, w->title);
  if (w->net_wm_name != XCB_ATOM_NONE) set_property_string(w, w->net_wm_name, w->utf8_string, w->title);
  if (w->wm_change_state != XCB_ATOM_NONE) write_size_hints(w);

  if (g_xkb.x11_setup != NULL) {
    uint16_t major = 0, minor = 0;
    uint8_t base = 0, errors = 0;
    if (g_xkb.x11_setup(w->conn, XKB_X11_MIN_MAJOR_XKB_VERSION, XKB_X11_MIN_MINOR_XKB_VERSION, 0,
                        &major, &minor, &base, &errors)) {
      w->xkb_device = g_xkb.x11_device != NULL ? (int)g_xkb.x11_device(w->conn) : -1;
      w->xkb_event_base = base;
      w->xkb_context = g_xkb.context_new(XKB_CONTEXT_NO_FLAGS);
      if (w->xkb_context != NULL) {
        w->xkb_keymap = g_xkb.x11_keymap(w->xkb_context, w->conn, w->xkb_device,
                                         XKB_KEYMAP_COMPILE_NO_FLAGS);
        if (w->xkb_keymap != NULL) {
          w->xkb_state = g_xkb.x11_state(w->xkb_keymap, w->conn, w->xkb_device);
        }
      }
    }
  }
  // StateNotify is authoritative: a modifier release while this client is unfocused still
  // arrives, so the state cannot stay logically pressed after the key is up.
  if (w->xkb_state != NULL && w->xkb_device >= 0) {
    xcb_xkb_select_events_details_t details;
    memset(&details, 0, sizeof(details));
    // affectWhich names the classes this request changes; selectAll is the class to select.
    // Passing zero for selectAll selected nothing, so no StateNotify ever arrived.
    xcb_xkb_select_events(w->conn, (xcb_xkb_device_spec_t)w->xkb_device,
                          XCB_XKB_EVENT_TYPE_STATE_NOTIFY, 0, XCB_XKB_EVENT_TYPE_STATE_NOTIFY,
                          0, 0, &details);
    xcb_flush(w->conn);
  }
  read_refresh(w);
  xcb_map_window(w->conn, w->win);
  xcb_flush(w->conn);
  w->configured = 1;
  deliver_resize(w);
  return w;
}

void linux_window_x11_destroy(LinuxWindow *w) {
  if (w == NULL) return;
  if (w->conn != NULL && w->win != 0) {
    xcb_destroy_window(w->conn, w->win);
    xcb_flush(w->conn);
  }
  if (w->xkb_state != NULL && g_xkb.state_unref != NULL) g_xkb.state_unref(w->xkb_state);
  if (w->xkb_keymap != NULL && g_xkb.keymap_unref != NULL) g_xkb.keymap_unref(w->xkb_keymap);
  if (w->xkb_context != NULL && g_xkb.context_unref != NULL) g_xkb.context_unref(w->xkb_context);
  if (w->conn != NULL) xcb_disconnect(w->conn);
  free(w);
}

int linux_window_x11_fd(LinuxWindow *w) {
  return w != NULL && w->conn != NULL ? xcb_get_file_descriptor(w->conn) : -1;
}

void *linux_window_x11_connection(LinuxWindow *w) { return w != NULL ? (void *)w->conn : NULL; }
uint32_t linux_window_x11_window_id(LinuxWindow *w) { return w != NULL ? (uint32_t)w->win : 0; }

static void handle_event(LinuxWindow *w, xcb_generic_event_t *event) {
  int kind = event->response_type & 0x7f;
  // The XKB extension uses one X event code (base_event_out) and puts the actual event kind in
  // the event's xkbType byte; StateNotify is base + xkbType 2, not base + 2.
  if (w->xkb_event_base != 0 && kind == (int)w->xkb_event_base) {
    xcb_xkb_state_notify_event_t *state = (xcb_xkb_state_notify_event_t *)event;
    if (state->xkbType == XCB_XKB_STATE_NOTIFY) {
      w->xkb_state_notifies++;
      apply_xkb_state(w, state->baseMods, state->latchedMods, state->lockedMods,
                      (uint32_t)(state->baseGroup < 0 ? 0 : state->baseGroup),
                      (uint32_t)(state->latchedGroup < 0 ? 0 : state->latchedGroup),
                      state->lockedGroup);
      return;
    }
  }
  switch (kind) {
    case XCB_CONFIGURE_NOTIFY: {
      xcb_configure_notify_event_t *e = (xcb_configure_notify_event_t *)event;
      double width = w->scale > 0 ? (double)e->width / w->scale : (double)e->width;
      double height = w->scale > 0 ? (double)e->height / w->scale : (double)e->height;
      if (width > 0 && height > 0 && (width != w->width || height != w->height)) {
        w->width = width;
        w->height = height;
        deliver_resize(w);
        deliver(w, LINUX_EV_RESIZE);
      }
      break;
    }
    case XCB_CLIENT_MESSAGE: {
      xcb_client_message_event_t *e = (xcb_client_message_event_t *)event;
      if (e->type == w->wm_protocols && e->data.data32[0] == w->wm_delete) {
        w->closed = 1;
        deliver(w, LINUX_EV_WINDOWCLOSED);
      } else if (e->type == w->net_wm_state) {
        int on = e->data.data32[0] == 1;
        if (e->data.data32[1] == w->net_wm_state_fullscreen ||
            e->data.data32[2] == w->net_wm_state_fullscreen) {
          notify_fullscreen(w, on);
        }
      }
      break;
    }
    case XCB_KEY_PRESS:
    case XCB_KEY_RELEASE: {
      xcb_key_press_event_t *e = (xcb_key_press_event_t *)event;
      int pressed = kind == XCB_KEY_PRESS;
      w->last_time = e->time;
      char utf8[64] = "";
      uint32_t keysym = 0;
      int is_text = 0;
      if (w->xkb_state != NULL) {
        // xkbcommon-x11 delivers core key events, so the state must be told about each key to
        // keep Shift/Ctrl/Alt and the text lookup current.
        if (g_xkb.state_update_key != NULL) {
          g_xkb.state_update_key(w->xkb_state, e->detail, pressed ? 1 : 0);
        }
        g_xkb.state_key_get_utf8(w->xkb_state, e->detail, utf8, sizeof(utf8));
        if (g_xkb.state_key_get_one_sym != NULL) keysym = g_xkb.state_key_get_one_sym(w->xkb_state, e->detail);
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
      break;
    }
    case XCB_BUTTON_PRESS:
    case XCB_BUTTON_RELEASE: {
      xcb_button_press_event_t *e = (xcb_button_press_event_t *)event;
      int pressed = kind == XCB_BUTTON_PRESS;
      w->last_time = e->time;
      w->pointer_x = (double)e->event_x / (w->scale > 0 ? w->scale : 1.0);
      w->pointer_y = (double)e->event_y / (w->scale > 0 ? w->scale : 1.0);
      uint32_t button = e->detail;
      int32_t wheel_dx = 0, wheel_dy = 0;
      if (linux_window_x11_wheel_delta(button, &wheel_dx, &wheel_dy)) {
        // X11's wheel is buttons 4..7; a press is a notch, a release is nothing.
        if (!pressed) break;
        w->clicks = 0;
        w->pointer_dx = wheel_dx;
        w->pointer_dy = wheel_dy;
        deliver_pointer(w);
        deliver(w, LINUX_EV_WHEEL);
        break;
      }
      w->clicks = pressed ? 1 : 0;
      deliver_pointer(w);
      int32_t ev = button >= 1 && button <= 3 ? (pressed ? LINUX_EV_DOWN : LINUX_EV_UP) : LINUX_EV_OTHER;
      deliver(w, ev);
      break;
    }
    case XCB_MOTION_NOTIFY: {
      xcb_motion_notify_event_t *e = (xcb_motion_notify_event_t *)event;
      double x = (double)e->event_x / (w->scale > 0 ? w->scale : 1.0);
      double y = (double)e->event_y / (w->scale > 0 ? w->scale : 1.0);
      w->pointer_dx = x - w->pointer_x;
      w->pointer_dy = y - w->pointer_y;
      w->pointer_x = x;
      w->pointer_y = y;
      deliver_pointer(w);
      deliver(w, LINUX_EV_MOVE);
      break;
    }
    case XCB_ENTER_NOTIFY: {
      xcb_enter_notify_event_t *e = (xcb_enter_notify_event_t *)event;
      w->pointer_x = (double)e->event_x / (w->scale > 0 ? w->scale : 1.0);
      w->pointer_y = (double)e->event_y / (w->scale > 0 ? w->scale : 1.0);
      deliver_pointer(w);
      deliver(w, LINUX_EV_MOVE);
      break;
    }
    case XCB_LEAVE_NOTIFY:
      deliver(w, LINUX_EV_LEAVE);
      break;
    case XCB_FOCUS_IN: {
      w->focused = 1;
      // Keys pressed while another window had focus are not delivered here, so ask the server for
      // the device's current modifier/layout state instead of trusting our last key event.
      if (w->xkb_state != NULL && w->xkb_device >= 0) {
        xcb_xkb_get_state_cookie_t cookie = xcb_xkb_get_state(w->conn, (xcb_xkb_device_spec_t)w->xkb_device);
        xcb_xkb_get_state_reply_t *state = xcb_xkb_get_state_reply(w->conn, cookie, NULL);
        if (state != NULL) {
          apply_xkb_state(w, state->baseMods, state->latchedMods, state->lockedMods,
                          (uint32_t)(state->baseGroup < 0 ? 0 : state->baseGroup),
                          (uint32_t)(state->latchedGroup < 0 ? 0 : state->latchedGroup),
                          state->lockedGroup);
          free(state);
        }
      }
      if (w->host.focus != NULL) w->host.focus(w->host.ctx, 1);
      deliver(w, LINUX_EV_FOCUS);
      break;
    }
    case XCB_FOCUS_OUT:
      w->focused = 0;
      if (w->host.focus != NULL) w->host.focus(w->host.ctx, 0);
      deliver(w, LINUX_EV_BLUR);
      break;
    case XCB_DESTROY_NOTIFY:
      w->closed = 1;
      deliver(w, LINUX_EV_WINDOWCLOSED);
      break;
    case XCB_MAP_NOTIFY:
      w->hidden = 0;
      break;
    case XCB_UNMAP_NOTIFY:
      w->hidden = 1;
      deliver(w, LINUX_EV_VISIBILITY);
      break;
    case XCB_PROPERTY_NOTIFY: {
      xcb_property_notify_event_t *e = (xcb_property_notify_event_t *)event;
      if (e->atom == w->net_wm_state) {
        xcb_get_property_cookie_t cookie =
            xcb_get_property(w->conn, 0, w->win, w->net_wm_state, XCB_ATOM_ATOM, 0, 64);
        xcb_get_property_reply_t *reply = xcb_get_property_reply(w->conn, cookie, NULL);
        if (reply != NULL) {
          int on = 0;
          xcb_atom_t *atoms = (xcb_atom_t *)xcb_get_property_value(reply);
          int count = xcb_get_property_value_length(reply) / (int)sizeof(xcb_atom_t);
          for (int i = 0; i < count; i++) {
            if (atoms[i] == w->net_wm_state_fullscreen) on = 1;
          }
          notify_fullscreen(w, on);
          free(reply);
        }
      }
      break;
    }
    default:
      break;
  }
}

int linux_window_x11_poll(LinuxWindow *w, double timeout_ms, void (*tick)(void)) {
  if (w == NULL || w->conn == NULL) return 0;
  if (timeout_ms > 0) {
    struct pollfd p = { xcb_get_file_descriptor(w->conn), POLLIN, 0 };
    poll(&p, 1, (int)timeout_ms);
  }
  int count = 0;
  for (;;) {
    xcb_generic_event_t *event = xcb_poll_for_event(w->conn);
    if (event == NULL) break;
    handle_event(w, event);
    free(event);
    count++;
  }
  xcb_flush(w->conn);
  if (tick != NULL) tick();
  if (xcb_connection_has_error(w->conn)) return -1;
  return count;
}

double linux_window_x11_backing_scale(LinuxWindow *w) { return w != NULL && w->scale > 0 ? w->scale : 1.0; }
double linux_window_x11_refresh_interval(LinuxWindow *w) { return w != NULL ? w->refresh_ms : 1000.0 / 60.0; }
double linux_window_x11_until_refresh(LinuxWindow *w) { return w != NULL ? w->until_refresh_ms : 0; }
double linux_window_x11_width(LinuxWindow *w) { return w != NULL ? w->width : 0; }
double linux_window_x11_height(LinuxWindow *w) { return w != NULL ? w->height : 0; }

void linux_window_x11_set_title(LinuxWindow *w, const uint8_t *title, size_t title_len) {
  if (w == NULL) return;
  size_t n = title_len < sizeof(w->title) - 1 ? title_len : sizeof(w->title) - 1;
  if (title != NULL && n > 0) memcpy(w->title, title, n);
  w->title[n] = '\0';
  set_property_string(w, w->wm_name, XCB_ATOM_STRING, w->title);
  if (w->net_wm_name != XCB_ATOM_NONE) set_property_string(w, w->net_wm_name, w->utf8_string, w->title);
  xcb_flush(w->conn);
}

void linux_window_x11_set_size(LinuxWindow *w, double width, double height) {
  if (w == NULL) return;
  w->width = width;
  w->height = height;
  uint32_t values[2] = { (uint32_t)(width * w->scale + 0.5), (uint32_t)(height * w->scale + 0.5) };
  xcb_configure_window(w->conn, w->win, XCB_CONFIG_WINDOW_WIDTH | XCB_CONFIG_WINDOW_HEIGHT, values);
  xcb_flush(w->conn);
  deliver_resize(w);
}

void linux_window_x11_set_resizable(LinuxWindow *w, int resizable) {
  if (w == NULL) return;
  w->resizable = resizable != 0;
  write_size_hints(w);
}

int linux_window_x11_resizable(LinuxWindow *w) { return w != NULL && w->resizable; }

void linux_window_x11_set_size_limits(LinuxWindow *w, double min_w, double min_h, double max_w,
                                      double max_h) {
  if (w == NULL) return;
  w->min_w = min_w;
  w->min_h = min_h;
  w->max_w = max_w;
  w->max_h = max_h;
  write_size_hints(w);
}

void linux_window_x11_set_fullscreen(LinuxWindow *w, int fullscreen) {
  if (w == NULL) return;
  send_client_message(w, w->net_wm_state, fullscreen ? 1 : 0, w->net_wm_state_fullscreen, 0, 1, 0);
  // X11 has no configure to wait for (the WM may not answer at all), so the request settles the
  // backend/host state here; a WM's property change later re-settles it through notify_fullscreen.
  notify_fullscreen(w, fullscreen != 0);
}

int linux_window_x11_fullscreen(LinuxWindow *w) { return w != NULL && w->fullscreen; }

void linux_window_x11_set_hidden(LinuxWindow *w, int hidden) {
  if (w == NULL) return;
  w->hidden = hidden != 0;
  if (hidden) xcb_unmap_window(w->conn, w->win);
  else xcb_map_window(w->conn, w->win);
  xcb_flush(w->conn);
  deliver(w, LINUX_EV_VISIBILITY);
}

void linux_window_x11_minimize(LinuxWindow *w) {
  if (w == NULL) return;
  send_client_message(w, w->wm_change_state, 3 /* IconicState */, 0, 0, 0, 0);
}

void linux_window_x11_zoom(LinuxWindow *w) {
  if (w == NULL) return;
  int on = !w->fullscreen;
  send_client_message(w, w->net_wm_state, on ? 1 : 0, w->net_wm_state_max_vert,
                      w->net_wm_state_max_horz, 1, 0);
}

void linux_window_x11_focus(LinuxWindow *w, int focused) {
  if (w == NULL) return;
  if (focused) xcb_set_input_focus(w->conn, XCB_INPUT_FOCUS_POINTER_ROOT, w->win, XCB_CURRENT_TIME);
  xcb_flush(w->conn);
  deliver(w, focused ? LINUX_EV_FOCUS : LINUX_EV_BLUR);
}

void linux_window_x11_start_drag(LinuxWindow *w) {
  if (w == NULL) return;
  // _NET_WM_MOVERESIZE: x, y, direction 8 (move), button 1, source 1.
  send_client_message(w, w->net_wm_moveresize, (uint32_t)(w->pointer_x * w->scale),
                      (uint32_t)(w->pointer_y * w->scale), 8, 1, 1);
}

int linux_window_x11_clipboard_read_begin(LinuxWindow *w) {
  (void)w;
  return 0; // no X selection is read yet; the host's file clipboard is the fallback
}

int linux_window_x11_clipboard_read_status(LinuxWindow *w) {
  (void)w;
  return LINUX_CLIPBOARD_IDLE;
}

char *linux_window_x11_clipboard_read_take(LinuxWindow *w, size_t *len) {
  (void)w;
  if (len != NULL) *len = 0;
  return NULL;
}

void linux_window_x11_clipboard_read_cancel(LinuxWindow *w) { (void)w; }

void linux_window_x11_clipboard_write(LinuxWindow *w, const char *text) {
  (void)w;
  (void)text;
}

#ifdef NATIVE_WINDOW_TEST
uint32_t linux_window_x11_test_window(LinuxWindow *w) { return w != NULL ? w->win : 0; }
#endif

#ifdef NATIVE_WINDOW_TEST
/** Test hook: how many XKB StateNotify events the decoder has handled. */
int linux_window_x11_test_state_notifies(LinuxWindow *w) { return w != NULL ? w->xkb_state_notifies : 0; }
/** Test hook: the modifier bits the host would report for the next event. */
int linux_window_x11_test_mods(LinuxWindow *w) { return w != NULL ? w->mods : 0; }
/** Test hook: applies a modifier mask as the FocusIn resync would. */
void linux_window_x11_test_apply_mods(LinuxWindow *w, uint32_t base, uint32_t latched, uint32_t locked) {
  apply_xkb_state(w, base, latched, locked, 0, 0, 0);
}
#endif
