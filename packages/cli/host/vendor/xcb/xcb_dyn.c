// The libxcb and libxcb-randr entry points the X11 window backend uses, resolved with dlopen.
// linux_window_x11.c compiles against the vendored headers and calls the ordinary names; this
// file supplies them by forwarding to the loaded libraries, so a host binary has no hard X11
// dependency and a headless or Wayland-only machine never loads libxcb.
#include <xcb/xcb.h>
#include <xcb/randr.h>
#include <xcb/xkb.h>

#include <dlfcn.h>
#include <stdlib.h>
#include <string.h>

static void *g_xcb;
static void *g_randr;
static void *g_xkb;
static int g_state;

#define XCB_FN(name) static __typeof__(&name) p_##name
XCB_FN(xcb_connect);
XCB_FN(xcb_connection_has_error);
XCB_FN(xcb_disconnect);
XCB_FN(xcb_get_setup);
XCB_FN(xcb_generate_id);
XCB_FN(xcb_create_window);
XCB_FN(xcb_change_window_attributes);
XCB_FN(xcb_map_window);
XCB_FN(xcb_unmap_window);
XCB_FN(xcb_destroy_window);
XCB_FN(xcb_change_property);
XCB_FN(xcb_intern_atom);
XCB_FN(xcb_intern_atom_reply);
XCB_FN(xcb_send_event);
XCB_FN(xcb_poll_for_event);
XCB_FN(xcb_wait_for_event);
XCB_FN(xcb_flush);
XCB_FN(xcb_get_file_descriptor);
XCB_FN(xcb_set_input_focus);
XCB_FN(xcb_configure_window);
XCB_FN(xcb_get_property);
XCB_FN(xcb_get_property_reply);
XCB_FN(xcb_request_check);
XCB_FN(xcb_discard_reply);
XCB_FN(xcb_randr_get_screen_info);
XCB_FN(xcb_randr_get_screen_info_reply);
XCB_FN(xcb_xkb_get_state);
XCB_FN(xcb_xkb_get_state_reply);
XCB_FN(xcb_xkb_select_events);
XCB_FN(xcb_setup_roots_iterator);
XCB_FN(xcb_get_property_value);
XCB_FN(xcb_get_image);
XCB_FN(xcb_get_image_reply);
XCB_FN(xcb_get_property_value_length);
#undef XCB_FN

int linux_xcb_loaded(void) {
  if (g_state != 0) return g_state > 0;
  g_state = -1;
  g_xcb = dlopen("libxcb.so.1", RTLD_NOW | RTLD_LOCAL);
  g_randr = dlopen("libxcb-randr.so.0", RTLD_NOW | RTLD_LOCAL);
  g_xkb = dlopen("libxcb-xkb.so.1", RTLD_NOW | RTLD_LOCAL);
  if (g_xcb == NULL) return 0;
#define LOAD(name) *(void **)(&p_##name) = dlsym(g_xcb, #name)
  LOAD(xcb_connect);
  LOAD(xcb_connection_has_error);
  LOAD(xcb_disconnect);
  LOAD(xcb_get_setup);
  LOAD(xcb_generate_id);
  LOAD(xcb_create_window);
  LOAD(xcb_change_window_attributes);
  LOAD(xcb_map_window);
  LOAD(xcb_unmap_window);
  LOAD(xcb_destroy_window);
  LOAD(xcb_change_property);
  LOAD(xcb_intern_atom);
  LOAD(xcb_intern_atom_reply);
  LOAD(xcb_send_event);
  LOAD(xcb_poll_for_event);
  LOAD(xcb_wait_for_event);
  LOAD(xcb_flush);
  LOAD(xcb_get_file_descriptor);
  LOAD(xcb_set_input_focus);
  LOAD(xcb_configure_window);
  LOAD(xcb_get_property);
  LOAD(xcb_get_property_reply);
  LOAD(xcb_request_check);
  LOAD(xcb_discard_reply);
  LOAD(xcb_setup_roots_iterator);
  LOAD(xcb_get_property_value);
  LOAD(xcb_get_image);
  LOAD(xcb_get_image_reply);
  LOAD(xcb_get_property_value_length);
#undef LOAD
  if (g_randr != NULL) {
    *(void **)(&p_xcb_randr_get_screen_info) = dlsym(g_randr, "xcb_randr_get_screen_info");
    *(void **)(&p_xcb_randr_get_screen_info_reply) = dlsym(g_randr, "xcb_randr_get_screen_info_reply");
  }
  if (g_xkb != NULL) {
    *(void **)(&p_xcb_xkb_get_state) = dlsym(g_xkb, "xcb_xkb_get_state");
    *(void **)(&p_xcb_xkb_get_state_reply) = dlsym(g_xkb, "xcb_xkb_get_state_reply");
    *(void **)(&p_xcb_xkb_select_events) = dlsym(g_xkb, "xcb_xkb_select_events");
  }
  if (p_xcb_connect == NULL || p_xcb_disconnect == NULL || p_xcb_create_window == NULL ||
      p_xcb_poll_for_event == NULL || p_xcb_flush == NULL) {
    dlclose(g_xcb);
    g_xcb = NULL;
    if (g_randr != NULL) dlclose(g_randr);
    g_randr = NULL;
    return 0;
  }
  g_state = 1;
  return 1;
}

xcb_connection_t *xcb_connect(const char *displayname, int *screenp) {
  return linux_xcb_loaded() ? p_xcb_connect(displayname, screenp) : NULL;
}
int xcb_connection_has_error(xcb_connection_t *c) {
  return linux_xcb_loaded() ? p_xcb_connection_has_error(c) : 1;
}
void xcb_disconnect(xcb_connection_t *c) {
  if (linux_xcb_loaded()) p_xcb_disconnect(c);
}
const struct xcb_setup_t *xcb_get_setup(xcb_connection_t *c) {
  return linux_xcb_loaded() ? p_xcb_get_setup(c) : NULL;
}
uint32_t xcb_generate_id(xcb_connection_t *c) {
  return linux_xcb_loaded() ? p_xcb_generate_id(c) : 0;
}
xcb_void_cookie_t xcb_create_window(xcb_connection_t *c, uint8_t depth, xcb_window_t wid,
                                    xcb_window_t parent, int16_t x, int16_t y, uint16_t width,
                                    uint16_t height, uint16_t border_width, uint16_t _class,
                                    xcb_visualid_t visual, uint32_t value_mask,
                                    const void *value_list) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_create_window(c, depth, wid, parent, x, y, width, height,
                                                  border_width, _class, visual, value_mask, value_list)
                            : cookie;
}
xcb_void_cookie_t xcb_change_window_attributes(xcb_connection_t *c, xcb_window_t window,
                                               uint32_t value_mask, const void *value_list) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_change_window_attributes(c, window, value_mask, value_list) : cookie;
}
xcb_void_cookie_t xcb_map_window(xcb_connection_t *c, xcb_window_t window) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_map_window(c, window) : cookie;
}
xcb_void_cookie_t xcb_unmap_window(xcb_connection_t *c, xcb_window_t window) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_unmap_window(c, window) : cookie;
}
xcb_void_cookie_t xcb_destroy_window(xcb_connection_t *c, xcb_window_t window) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_destroy_window(c, window) : cookie;
}
xcb_void_cookie_t xcb_change_property(xcb_connection_t *c, uint8_t mode, xcb_window_t window,
                                      xcb_atom_t property, xcb_atom_t type, uint8_t format,
                                      uint32_t data_len, const void *data) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_change_property(c, mode, window, property, type, format, data_len, data)
                            : cookie;
}
xcb_intern_atom_cookie_t xcb_intern_atom(xcb_connection_t *c, uint8_t only_if_exists,
                                         uint16_t name_len, const char *name) {
  xcb_intern_atom_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_intern_atom(c, only_if_exists, name_len, name) : cookie;
}
xcb_intern_atom_reply_t *xcb_intern_atom_reply(xcb_connection_t *c, xcb_intern_atom_cookie_t cookie,
                                               xcb_generic_error_t **e) {
  return linux_xcb_loaded() ? p_xcb_intern_atom_reply(c, cookie, e) : NULL;
}
xcb_void_cookie_t xcb_send_event(xcb_connection_t *c, uint8_t propagate, xcb_window_t destination,
                                 uint32_t event_mask, const char *event) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_send_event(c, propagate, destination, event_mask, event) : cookie;
}
xcb_generic_event_t *xcb_poll_for_event(xcb_connection_t *c) {
  return linux_xcb_loaded() ? p_xcb_poll_for_event(c) : NULL;
}
xcb_generic_event_t *xcb_wait_for_event(xcb_connection_t *c) {
  return linux_xcb_loaded() ? p_xcb_wait_for_event(c) : NULL;
}
int xcb_flush(xcb_connection_t *c) { return linux_xcb_loaded() ? p_xcb_flush(c) : -1; }
int xcb_get_file_descriptor(xcb_connection_t *c) {
  return linux_xcb_loaded() ? p_xcb_get_file_descriptor(c) : -1;
}
xcb_void_cookie_t xcb_set_input_focus(xcb_connection_t *c, uint8_t revert_to, xcb_window_t focus,
                                      xcb_timestamp_t time) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_set_input_focus(c, revert_to, focus, time) : cookie;
}
xcb_void_cookie_t xcb_configure_window(xcb_connection_t *c, xcb_window_t window, uint16_t value_mask,
                                       const void *value_list) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_configure_window(c, window, value_mask, value_list) : cookie;
}
xcb_get_property_cookie_t xcb_get_property(xcb_connection_t *c, uint8_t _delete, xcb_window_t window,
                                           xcb_atom_t property, xcb_atom_t type, uint32_t long_offset,
                                           uint32_t long_length) {
  xcb_get_property_cookie_t cookie = {0};
  return linux_xcb_loaded() ? p_xcb_get_property(c, _delete, window, property, type, long_offset, long_length)
                            : cookie;
}
xcb_get_property_reply_t *xcb_get_property_reply(xcb_connection_t *c,
                                                 xcb_get_property_cookie_t cookie,
                                                 xcb_generic_error_t **e) {
  return linux_xcb_loaded() ? p_xcb_get_property_reply(c, cookie, e) : NULL;
}
xcb_generic_error_t *xcb_request_check(xcb_connection_t *c, xcb_void_cookie_t cookie) {
  return linux_xcb_loaded() ? p_xcb_request_check(c, cookie) : NULL;
}
void xcb_discard_reply(xcb_connection_t *c, unsigned int sequence) {
  if (linux_xcb_loaded()) p_xcb_discard_reply(c, sequence);
}
xcb_randr_get_screen_info_cookie_t xcb_randr_get_screen_info(xcb_connection_t *c,
                                                             xcb_window_t window) {
  xcb_randr_get_screen_info_cookie_t cookie = {0};
  return linux_xcb_loaded() && p_xcb_randr_get_screen_info != NULL
             ? p_xcb_randr_get_screen_info(c, window)
             : cookie;
}
xcb_randr_get_screen_info_reply_t *xcb_randr_get_screen_info_reply(
    xcb_connection_t *c, xcb_randr_get_screen_info_cookie_t cookie, xcb_generic_error_t **e) {
  return linux_xcb_loaded() && p_xcb_randr_get_screen_info_reply != NULL
             ? p_xcb_randr_get_screen_info_reply(c, cookie, e)
             : NULL;
}

xcb_screen_iterator_t xcb_setup_roots_iterator(const xcb_setup_t *R) {
  xcb_screen_iterator_t empty;
  memset(&empty, 0, sizeof(empty));
  return linux_xcb_loaded() ? p_xcb_setup_roots_iterator(R) : empty;
}
xcb_get_image_cookie_t xcb_get_image(xcb_connection_t *c, uint8_t format, xcb_drawable_t drawable,
                                    int16_t x, int16_t y, uint16_t width, uint16_t height,
                                    uint32_t plane_mask) {
  xcb_get_image_cookie_t cookie = {0};
  return linux_xcb_loaded() && p_xcb_get_image != NULL
             ? p_xcb_get_image(c, format, drawable, x, y, width, height, plane_mask)
             : cookie;
}
xcb_get_image_reply_t *xcb_get_image_reply(xcb_connection_t *c, xcb_get_image_cookie_t cookie,
                                           xcb_generic_error_t **e) {
  return linux_xcb_loaded() && p_xcb_get_image_reply != NULL
             ? p_xcb_get_image_reply(c, cookie, e)
             : NULL;
}
void *xcb_get_property_value(const xcb_get_property_reply_t *R) {
  return linux_xcb_loaded() ? p_xcb_get_property_value(R) : NULL;
}
int xcb_get_property_value_length(const xcb_get_property_reply_t *R) {
  return linux_xcb_loaded() ? p_xcb_get_property_value_length(R) : 0;
}

xcb_xkb_get_state_cookie_t xcb_xkb_get_state(xcb_connection_t *c, xcb_xkb_device_spec_t deviceSpec) {
  xcb_xkb_get_state_cookie_t cookie = {0};
  return linux_xcb_loaded() && p_xcb_xkb_get_state != NULL ? p_xcb_xkb_get_state(c, deviceSpec) : cookie;
}
xcb_xkb_get_state_reply_t *xcb_xkb_get_state_reply(xcb_connection_t *c,
                                                   xcb_xkb_get_state_cookie_t cookie,
                                                   xcb_generic_error_t **e) {
  return linux_xcb_loaded() && p_xcb_xkb_get_state_reply != NULL
             ? p_xcb_xkb_get_state_reply(c, cookie, e)
             : NULL;
}

xcb_void_cookie_t xcb_xkb_select_events(xcb_connection_t *c, xcb_xkb_device_spec_t deviceSpec,
                                        uint16_t affectWhich, uint16_t clear, uint16_t selectAll,
                                        uint16_t affectMap, uint16_t map, const void *details) {
  xcb_void_cookie_t cookie = {0};
  return linux_xcb_loaded() && p_xcb_xkb_select_events != NULL
             ? p_xcb_xkb_select_events(c, deviceSpec, affectWhich, clear, selectAll, affectMap, map, details)
             : cookie;
}
