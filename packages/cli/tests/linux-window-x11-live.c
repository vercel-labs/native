// A live X11 smoke test: sets Xft.dpi on the root window, opens the real XCB backend under Xvfb,
// then injects input and reads window properties to exercise the paths the backend owns:
// scaled size hints, wheel buttons, Shift state, fullscreen requests and WM_DELETE close.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <xcb/xcb.h>
#include <xcb/xproto.h>

#include "linux_window.h"

static int events, configured;
static int32_t last_event = -1, last_key = -1, last_mods = 0;
static double last_dy = 0;
static char last_text[64];

static void on_event(void *ctx, int32_t ev) { (void)ctx; last_event = ev; events++; }
static void on_pointer(void *ctx, double x, double y, double dx, double dy, int clicks, int mods) {
  (void)ctx; (void)x; (void)y; (void)dx; (void)clicks; (void)mods; last_dy = dy;
}
static void on_key(void *ctx, int32_t key, int mods, int repeat, const char *utf8) {
  (void)ctx; (void)repeat; last_key = key; last_mods = mods;
  snprintf(last_text, sizeof(last_text), "%s", utf8 != NULL ? utf8 : "");
}
static void on_resize(void *ctx, double w, double h) { (void)ctx; (void)h; if (w > 0) configured = 1; }

static xcb_atom_t intern(xcb_connection_t *conn, const char *name) {
  xcb_intern_atom_cookie_t c = xcb_intern_atom(conn, 0, (uint16_t)strlen(name), name);
  xcb_intern_atom_reply_t *r = xcb_intern_atom_reply(conn, c, NULL);
  if (r == NULL) return XCB_ATOM_NONE;
  xcb_atom_t atom = r->atom;
  free(r);
  return atom;
}

static xcb_connection_t *set_dpi(const char *text) {
  xcb_connection_t *conn = xcb_connect(NULL, NULL);
  if (conn == NULL || xcb_connection_has_error(conn)) return conn;
  xcb_screen_t *screen = xcb_setup_roots_iterator(xcb_get_setup(conn)).data;
  xcb_atom_t resource = intern(conn, "RESOURCE_MANAGER");
  xcb_atom_t string = intern(conn, "STRING");
  xcb_change_property(conn, XCB_PROP_MODE_REPLACE, screen->root, resource, string, 8,
                      (uint32_t)strlen(text), text);
  // Keep the connection open: the X server drops RESOURCE_MANAGER when its last setter leaves.
  xcb_flush(conn);
  return conn;
}

static void send_button(xcb_connection_t *conn, xcb_window_t win, uint8_t type, uint8_t button) {
  xcb_button_press_event_t event;
  memset(&event, 0, sizeof(event));
  event.response_type = type;
  event.detail = button;
  event.event = win;
  event.time = 1;
  xcb_send_event(conn, 0, win, XCB_EVENT_MASK_BUTTON_PRESS, (const char *)&event);
  xcb_flush(conn);
}

static void send_key(xcb_connection_t *conn, xcb_window_t win, uint8_t type, uint8_t keycode) {
  xcb_key_press_event_t event;
  memset(&event, 0, sizeof(event));
  event.response_type = type;
  event.detail = keycode;
  event.event = win;
  event.time = 2;
  xcb_send_event(conn, 0, win, XCB_EVENT_MASK_KEY_PRESS, (const char *)&event);
  xcb_flush(conn);
}

int main(void) {
  // The backend needs libxcb, libxcb-randr and libxkbcommon-x11 at run time; a machine without
  // them cannot test it (CI installs them), so that is a skip, not a failure.
  if (!linux_window_x11_available()) {
    printf("PASS (skipped: the X11 libraries are not installed)\n");
    return 0;
  }
  xcb_connection_t *dpi = set_dpi("Xft.dpi:\t192\n");
  LinuxWindowHost host = { NULL, on_event, on_pointer, on_key, NULL, NULL, on_resize };
  LinuxWindow *w = linux_window_open(320, 240, (const uint8_t *)"native x11", 10, &host);
  if (w == NULL) { printf("FAIL open\n"); return 1; }
  printf("open %.0fx%.0f scale %.3f refresh %.3f\n", linux_window_width(w), linux_window_height(w),
         linux_window_backing_scale(w), linux_window_refresh_interval(w));
  if (!configured || linux_window_width(w) != 320) { printf("FAIL configure\n"); return 1; }
  if (linux_window_backing_scale(w) != 2.0) { printf("FAIL Xft.dpi scale\n"); return 1; }
  linux_window_poll(w, 0, NULL);

  xcb_connection_t *conn = xcb_connect(NULL, NULL);
  if (conn == NULL || xcb_connection_has_error(conn)) { printf("FAIL second connection\n"); return 1; }
  uint32_t win = linux_window_x11_test_window(w);
  if (win == 0) { printf("FAIL window id\n"); return 1; }

  // Size limits are logical pixels and must be scaled to device pixels on the wire.
  linux_window_set_size_limits(w, 100, 100, 800, 600);
  linux_window_poll(w, 0, NULL);
  xcb_atom_t hints_atom = intern(conn, "WM_NORMAL_HINTS");
  xcb_atom_t hints_type = intern(conn, "WM_SIZE_HINTS");
  xcb_get_property_cookie_t hc = xcb_get_property(conn, 0, win, hints_atom, hints_type, 0, 18);
  xcb_get_property_reply_t *hr = xcb_get_property_reply(conn, hc, NULL);
  if (hr == NULL) { printf("FAIL size hints missing\n"); return 1; }
  uint32_t *hints = (uint32_t *)xcb_get_property_value(hr);
  if (xcb_get_property_value_length(hr) < 18 * 4 || hints[5] != 200 || hints[6] != 200 ||
      hints[7] != 1600 || hints[8] != 1200) {
    printf("FAIL size hints min=%u,%u max=%u,%u\n", hints[5], hints[6], hints[7], hints[8]);
    return 1;
  }
  free(hr);

  // X11 wheel button 5 is one notch down (positive deltaY).
  last_event = -1;
  send_button(conn, win, XCB_BUTTON_PRESS, 5);
  for (int i = 0; i < 5; i++) linux_window_poll(w, 5, NULL);
  if (last_event != LINUX_EV_WHEEL || last_dy != 120) {
    printf("FAIL wheel event=%d dy=%.0f\n", last_event, last_dy);
    return 1;
  }

  // Real XKB StateNotify: hold Shift, release it inside the window, and require the state to
  // clear. xdotool drives the X server exactly as a keyboard would; without it the synthetic
  // apply-mods path below still covers the state transition.
  int have_xdotool = system("command -v xdotool >/dev/null 2>&1") == 0;
  if (have_xdotool) {
    char cmd[256];
    snprintf(cmd, sizeof(cmd), "xdotool windowfocus %u >/dev/null 2>&1", win);
    int discarded = system(cmd);
    (void)discarded;
    discarded = system("xdotool keydown Shift_L >/dev/null 2>&1");
    (void)discarded;
    int saw = 0, cleared = 0;
    for (int i = 0; i < 100 && !saw; i++) {
      linux_window_poll(w, 5, NULL);
      if ((linux_window_x11_test_mods(w) & LINUX_MOD_SHIFT) != 0) saw = 1;
    }
    discarded = system("xdotool keyup Shift_L >/dev/null 2>&1");
    (void)discarded;
    for (int i = 0; i < 100 && saw && !cleared; i++) {
      linux_window_poll(w, 5, NULL);
      if ((linux_window_x11_test_mods(w) & LINUX_MOD_SHIFT) == 0) cleared = 1;
    }
    if (!saw || !cleared || linux_window_x11_test_state_notifies(w) == 0) {
      printf("FAIL real StateNotify shift saw=%d cleared=%d notifies=%d\n", saw, cleared,
             linux_window_x11_test_state_notifies(w));
      return 1;
    }
    last_text[0] = '\0';
    send_key(conn, win, XCB_KEY_PRESS, 38);
    for (int i = 0; i < 5; i++) linux_window_poll(w, 5, NULL);
    if (strcmp(last_text, "a") != 0) { printf("FAIL real release text=%s\n", last_text); return 1; }
    send_key(conn, win, XCB_KEY_RELEASE, 38);
    printf("ok   real StateNotify shift press/release (%d notifies)\n", linux_window_x11_test_state_notifies(w));
  }

  // Shift then "a" must produce an uppercase text and the shift modifier.
  last_text[0] = '\0';
  send_key(conn, win, XCB_KEY_PRESS, 50);  // Shift_L
  for (int i = 0; i < 3; i++) linux_window_poll(w, 5, NULL);
  send_key(conn, win, XCB_KEY_PRESS, 38);  // a
  for (int i = 0; i < 5; i++) linux_window_poll(w, 5, NULL);
  if (strcmp(last_text, "A") != 0 || (last_mods & LINUX_MOD_SHIFT) == 0) {
    printf("FAIL shift state text=%s mods=%d\n", last_text, last_mods);
    return 1;
  }
  send_key(conn, win, XCB_KEY_RELEASE, 38);
  send_key(conn, win, XCB_KEY_RELEASE, 50);

  // A modifier change while unfocused is not seen as a key event; the FocusIn resync applies the
  // server's state. Clear the mask, then apply Shift (xkb modifier index 0) and type without a
  // Shift key event.
  linux_window_x11_test_apply_mods(w, 0, 0, 0);
  last_text[0] = '\0';
  send_key(conn, win, XCB_KEY_PRESS, 38);
  for (int i = 0; i < 5; i++) linux_window_poll(w, 5, NULL);
  if (strcmp(last_text, "a") != 0) { printf("FAIL resync clear text=%s\n", last_text); return 1; }
  send_key(conn, win, XCB_KEY_RELEASE, 38);
  linux_window_x11_test_apply_mods(w, 1, 0, 0);
  last_text[0] = '\0';
  send_key(conn, win, XCB_KEY_PRESS, 38);
  for (int i = 0; i < 5; i++) linux_window_poll(w, 5, NULL);
  if (strcmp(last_text, "A") != 0 || (last_mods & LINUX_MOD_SHIFT) == 0) {
    printf("FAIL resync shift text=%s mods=%d\n", last_text, last_mods);
    return 1;
  }
  send_key(conn, win, XCB_KEY_RELEASE, 38);
  // A StateNotify carrying the released mask must clear the logical Shift.
  linux_window_x11_test_apply_mods(w, 0, 0, 0);
  last_text[0] = '\0';
  send_key(conn, win, XCB_KEY_PRESS, 38);
  for (int i = 0; i < 5; i++) linux_window_poll(w, 5, NULL);
  if (strcmp(last_text, "a") != 0 || (last_mods & LINUX_MOD_SHIFT) != 0) {
    printf("FAIL release resync text=%s mods=%d\n", last_text, last_mods);
    return 1;
  }
  send_key(conn, win, XCB_KEY_RELEASE, 38);

  // Fullscreen requests update the backend state in both directions.
  linux_window_set_fullscreen(w, 1);
  if (!linux_window_fullscreen(w)) { printf("FAIL fullscreen on\n"); return 1; }
  linux_window_set_fullscreen(w, 0);
  if (linux_window_fullscreen(w)) { printf("FAIL fullscreen off\n"); return 1; }

  // The window manager's close is a client message to the window.
  xcb_atom_t protocols = intern(conn, "WM_PROTOCOLS");
  xcb_atom_t delete_window = intern(conn, "WM_DELETE_WINDOW");
  xcb_client_message_event_t close;
  memset(&close, 0, sizeof(close));
  close.response_type = XCB_CLIENT_MESSAGE;
  close.format = 32;
  close.window = win;
  close.type = protocols;
  close.data.data32[0] = delete_window;
  last_event = -1;
  xcb_send_event(conn, 0, win, XCB_EVENT_MASK_NO_EVENT, (const char *)&close);
  xcb_flush(conn);
  for (int i = 0; i < 5; i++) linux_window_poll(w, 5, NULL);
  if (last_event != LINUX_EV_WINDOWCLOSED) { printf("FAIL close event=%d\n", last_event); return 1; }

  xcb_disconnect(conn);
  if (dpi != NULL) xcb_disconnect(dpi);
  linux_window_destroy(w);
  printf("PASS events=%d\n", events);
  return 0;
}
