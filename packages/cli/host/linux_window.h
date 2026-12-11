// The Linux host's native windowing layer, loaded at run time with zero toolkit libraries: the
// Wayland backend opens libwayland-client.so.0 and libxkbcommon.so.0 with dlopen, exactly as the
// host already opens FFmpeg, and a headless run never loads either. The protocol headers and
// their marshalling code are checked in under vendor/wayland, so a build needs no
// wayland-scanner and no protocol development package.
//
// The host chooses this layer only when a display is present (WAYLAND_DISPLAY set) and the run is
// not headless (NATIVE_HEADLESS=1 or NATIVE_STEPS). Everything the layer reports is in device
// pixels: backing_scale is the compositor's fractional scale (120ths exact), refresh_interval is
// the presentation clock's period.

#ifndef NATIVE_LINUX_WINDOW_H
#define NATIVE_LINUX_WINDOW_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** The window servers this host can speak. */
enum {
  LINUX_WINDOW_NONE = 0,
  LINUX_WINDOW_WAYLAND = 1,
  LINUX_WINDOW_X11 = 2,
};

/** The events the window delivers, numbered as runtime/host.ts numbers them. */
enum {
  LINUX_EV_NONE = 0, LINUX_EV_QUIT = 1, LINUX_EV_DOWN = 2, LINUX_EV_UP = 3, LINUX_EV_MOVE = 4,
  LINUX_EV_RESIZE = 5, LINUX_EV_LEAVE = 6, LINUX_EV_OTHER = 7, LINUX_EV_KEY = 8, LINUX_EV_WHEEL = 9,
  LINUX_EV_SETTINGS = 10, LINUX_EV_DROP = 13, LINUX_EV_MENU = 14, LINUX_EV_CONTEXT = 15,
  LINUX_EV_WINDOWMOVE = 16, LINUX_EV_FULLSCREEN = 17, LINUX_EV_FOCUS = 18, LINUX_EV_BLUR = 19,
  LINUX_EV_VISIBILITY = 20, LINUX_EV_MESSAGE = 21, LINUX_EV_WINDOWCLOSED = 22,
  LINUX_EV_APPQUIT = 23, LINUX_EV_COMPOSE = 24, LINUX_EV_KEYUP = 25,
};

/** Keys reported by linux_window_key. They match runtime/host.ts's KEY_* values. */
enum {
  LINUX_KEY_TEXT = 0, LINUX_KEY_BACKSPACE = 1, LINUX_KEY_ENTER = 2, LINUX_KEY_LEFT = 3,
  LINUX_KEY_RIGHT = 4, LINUX_KEY_UP = 5, LINUX_KEY_DOWN = 6, LINUX_KEY_HOME = 7,
  LINUX_KEY_END = 8, LINUX_KEY_ESCAPE = 9, LINUX_KEY_TAB = 10, LINUX_KEY_DELETE = 11,
  LINUX_KEY_SELECT_ALL = 12, LINUX_KEY_OTHER = 13, LINUX_KEY_COPY = 14, LINUX_KEY_CUT = 15,
  LINUX_KEY_PASTE = 16,
};

/** Modifier bits, as runtime/host.ts reports them. */
enum { LINUX_MOD_META = 1, LINUX_MOD_SHIFT = 2, LINUX_MOD_ALT = 4, LINUX_MOD_CTRL = 8 };

/** What the window tells the host. Every callback is optional. `x`/`y` are device pixels. */
typedef struct {
  void *ctx;
  void (*event)(void *ctx, int32_t ev);
  void (*pointer)(void *ctx, double x, double y, double dx, double dy, int clicks, int mods);
  void (*key)(void *ctx, int32_t key, int mods, int repeat, const char *utf8);
  void (*composition)(void *ctx, int phase, const char *utf8);
  void (*focus)(void *ctx, int focused);
  void (*resize)(void *ctx, double width, double height);
  /** The compositor confirmed a fullscreen state change (or made one itself). */
  void (*fullscreen)(void *ctx, int fullscreen);
} LinuxWindowHost;

typedef struct LinuxWindow LinuxWindow;

/** A selection read's state, as the event loop advances it. */
enum {
  LINUX_CLIPBOARD_IDLE = 0,
  LINUX_CLIPBOARD_PENDING = 1,
  LINUX_CLIPBOARD_READY = 2,
  LINUX_CLIPBOARD_FAILED = 3,
};

// ---------------------------------------------------------------------------
// Pure selection and translation helpers, unit-tested without a compositor.

/** Which window server a run should try. `headless` is NATIVE_HEADLESS/NATIVE_STEPS, `wayland` is
 *  WAYLAND_DISPLAY, `x11` is DISPLAY. A headless run never opens a window. */
int linux_window_kind(int headless, const char *wayland, const char *x11);

/** A wp-fractional-scale-v1 scale (120ths of a logical pixel) as a device scale. A zero or
 *  negative value is the compositor's 1.0 default. */
double linux_window_scale_from_120ths(int32_t scale);

/** A presentation-time period in nanoseconds as a refresh interval in milliseconds; a zero period
 *  answers the 60 Hz default. */
double linux_window_refresh_from_ns(uint64_t period_ns);

/** EV_DOWN or EV_UP for a pointer button, or EV_NONE for a button this host ignores. Linux's
 *  BTN_LEFT/RIGHT/MIDDLE are 0x110..0x112; extra buttons still move as EV_OTHER. */
int32_t linux_window_button_event(uint32_t button, int pressed);

/** A pointer axis delta as the wheel's 120ths. A discrete axis (v120) arrives in 120ths already;
 *  a smooth axis converts by 120 units per whole notch (15 units per scroll step is the
 *  convention xkbcommon and Chromium share). Positive means scroll down/right. */
int32_t linux_window_axis_120ths(double value, int32_t discrete, int horizontal);

/** Modifier bits from the xkbcommon modifier indices a Wayland keyboard state resolves. */
int linux_window_mods(int shift, int ctrl, int alt, int logo);

/** The KEY_* code for an xkbcommon keysym, or KEY_OTHER. Text comes from xkb_state_key_get_utf8. */
int32_t linux_window_key_from_keysym(uint32_t keysym, int *is_text);

/** X11 reports a wheel notch as buttons 4..7 (up, down, left, right). Answers 1 and the wheel's
 *  120ths when `button` is one of them, 0 otherwise; 120ths follow the runtime's deltaY sign. */
int linux_window_x11_wheel_delta(uint32_t button, int32_t *dx, int32_t *dy);

/** Records a fullscreen request. Answers 1 when it differs from the pending request, 0 when it is
 *  a repeat (which the host drops); `requested` becomes `on`. */
int linux_window_fullscreen_request(int32_t *requested, int32_t on);

/** One host event with the payload it arrived with. A window dispatch can deliver several input
 *  events in a row, so the queue keeps the payload beside the type rather than in globals the next
 *  event overwrites. */
typedef struct {
  int32_t ev;
  double x, y, dx, dy;
  int clicks, mods, key, repeat;
  int32_t compose_phase;
  char text[256];
  char compose_text[512];
} LinuxHostEvent;

/** A fixed ring of host events, oldest first; a full ring drops the newest. */
typedef struct {
  LinuxHostEvent items[64];
  int head, tail;
} LinuxHostEventQueue;

void linux_host_event_queue_push(LinuxHostEventQueue *queue, const LinuxHostEvent *event);
/** Pops the oldest event into `event`; answers 0 when the queue is empty. */
int linux_host_event_queue_pop(LinuxHostEventQueue *queue, LinuxHostEvent *event);

// ---------------------------------------------------------------------------
// The window backends. These are internal to linux_window_backend.c, which picks one for the run.

int linux_window_wayland_available(void);
LinuxWindow *linux_window_wayland_open(double width, double height, const uint8_t *title,
                                       size_t title_len, const LinuxWindowHost *host);
void linux_window_wayland_destroy(LinuxWindow *window);
int linux_window_wayland_fd(LinuxWindow *window);
void *linux_window_wayland_display(LinuxWindow *window);
void *linux_window_wayland_surface(LinuxWindow *window);
int linux_window_wayland_poll(LinuxWindow *window, double timeout_ms, void (*tick)(void));
double linux_window_wayland_backing_scale(LinuxWindow *window);
double linux_window_wayland_refresh_interval(LinuxWindow *window);
double linux_window_wayland_until_refresh(LinuxWindow *window);
double linux_window_wayland_width(LinuxWindow *window);
double linux_window_wayland_height(LinuxWindow *window);
void linux_window_wayland_set_title(LinuxWindow *window, const uint8_t *title, size_t title_len);
void linux_window_wayland_set_size(LinuxWindow *window, double width, double height);
void linux_window_wayland_set_resizable(LinuxWindow *window, int resizable);
int linux_window_wayland_resizable(LinuxWindow *window);
void linux_window_wayland_set_size_limits(LinuxWindow *window, double min_w, double min_h,
                                           double max_w, double max_h);
void linux_window_wayland_set_fullscreen(LinuxWindow *window, int fullscreen);
int linux_window_wayland_fullscreen(LinuxWindow *window);
void linux_window_wayland_set_hidden(LinuxWindow *window, int hidden);
void linux_window_wayland_minimize(LinuxWindow *window);
void linux_window_wayland_zoom(LinuxWindow *window);
void linux_window_wayland_focus(LinuxWindow *window, int focused);
void linux_window_wayland_start_drag(LinuxWindow *window);
int linux_window_wayland_clipboard_read_begin(LinuxWindow *window);
int linux_window_wayland_clipboard_read_status(LinuxWindow *window);
char *linux_window_wayland_clipboard_read_take(LinuxWindow *window, size_t *len);
void linux_window_wayland_clipboard_read_cancel(LinuxWindow *window);
void linux_window_wayland_clipboard_write(LinuxWindow *window, const char *text);

/** Whether libxcb.so.1, libxcb-randr.so.0 and libxkbcommon-x11.so.0 can be loaded. */
int linux_window_x11_available(void);
LinuxWindow *linux_window_x11_open(double width, double height, const uint8_t *title,
                                   size_t title_len, const LinuxWindowHost *host);
void linux_window_x11_destroy(LinuxWindow *window);
int linux_window_x11_fd(LinuxWindow *window);
void *linux_window_x11_connection(LinuxWindow *window);
uint32_t linux_window_x11_window_id(LinuxWindow *window);
int linux_window_x11_poll(LinuxWindow *window, double timeout_ms, void (*tick)(void));
double linux_window_x11_backing_scale(LinuxWindow *window);
double linux_window_x11_refresh_interval(LinuxWindow *window);
double linux_window_x11_until_refresh(LinuxWindow *window);
double linux_window_x11_width(LinuxWindow *window);
double linux_window_x11_height(LinuxWindow *window);
void linux_window_x11_set_title(LinuxWindow *window, const uint8_t *title, size_t title_len);
void linux_window_x11_set_size(LinuxWindow *window, double width, double height);
void linux_window_x11_set_resizable(LinuxWindow *window, int resizable);
int linux_window_x11_resizable(LinuxWindow *window);
void linux_window_x11_set_size_limits(LinuxWindow *window, double min_w, double min_h,
                                      double max_w, double max_h);
void linux_window_x11_set_fullscreen(LinuxWindow *window, int fullscreen);
int linux_window_x11_fullscreen(LinuxWindow *window);
void linux_window_x11_set_hidden(LinuxWindow *window, int hidden);
void linux_window_x11_minimize(LinuxWindow *window);
void linux_window_x11_zoom(LinuxWindow *window);
void linux_window_x11_focus(LinuxWindow *window, int focused);
void linux_window_x11_start_drag(LinuxWindow *window);
int linux_window_x11_clipboard_read_begin(LinuxWindow *window);
int linux_window_x11_clipboard_read_status(LinuxWindow *window);
char *linux_window_x11_clipboard_read_take(LinuxWindow *window, size_t *len);
void linux_window_x11_clipboard_read_cancel(LinuxWindow *window);
void linux_window_x11_clipboard_write(LinuxWindow *window, const char *text);

// ---------------------------------------------------------------------------
// The window the host uses: either backend above, chosen from the environment.

/** Opens a window on the server linux_window_kind() picked. NULL keeps the headless path. */
LinuxWindow *linux_window_open(double width, double height, const uint8_t *title, size_t title_len,
                               const LinuxWindowHost *host);
void linux_window_destroy(LinuxWindow *window);
int linux_window_fd(LinuxWindow *window);
int linux_window_poll(LinuxWindow *window, double timeout_ms, void (*tick)(void));
double linux_window_backing_scale(LinuxWindow *window);
double linux_window_refresh_interval(LinuxWindow *window);
double linux_window_until_refresh(LinuxWindow *window);
double linux_window_width(LinuxWindow *window);
double linux_window_height(LinuxWindow *window);
void linux_window_set_title(LinuxWindow *window, const uint8_t *title, size_t title_len);
void linux_window_set_size(LinuxWindow *window, double width, double height);
void linux_window_set_resizable(LinuxWindow *window, int resizable);
int linux_window_resizable(LinuxWindow *window);
void linux_window_set_size_limits(LinuxWindow *window, double min_w, double min_h,
                                  double max_w, double max_h);
void linux_window_set_fullscreen(LinuxWindow *window, int fullscreen);
int linux_window_fullscreen(LinuxWindow *window);
void linux_window_set_hidden(LinuxWindow *window, int hidden);
void linux_window_minimize(LinuxWindow *window);
void linux_window_zoom(LinuxWindow *window);
void linux_window_focus(LinuxWindow *window, int focused);
void linux_window_start_drag(LinuxWindow *window);
/** Starts reading the selection's text without blocking: answers 1 when the read began and the
 *  state below is polled, 0 when there is no selection to read and the caller should use its own
 *  clipboard. */
int linux_window_clipboard_read_begin(LinuxWindow *window);
/** The read's state: LINUX_CLIPBOARD_*; IDLE when none started. */
int linux_window_clipboard_read_status(LinuxWindow *window);
/** Takes the ready text (malloc'd, `len` set), leaving the read idle. NULL for an empty value. */
char *linux_window_clipboard_read_take(LinuxWindow *window, size_t *len);
/** Abandons the read: its pipe is closed and any taken value dropped. */
void linux_window_clipboard_read_cancel(LinuxWindow *window);
void linux_window_clipboard_write(LinuxWindow *window, const char *text);

/** The native handles a GPU surface is created from: the server in use (LINUX_WINDOW_WAYLAND /
 *  LINUX_WINDOW_X11), the display (wl_display* / xcb_connection_t*) and the surface (wl_surface* /
 *  xcb_window_t as a pointer). LINUX_WINDOW_NONE and NULLs when no window is open. */
int linux_window_surface_kind(LinuxWindow *window);
void *linux_window_surface_display(LinuxWindow *window);
void *linux_window_surface_handle(LinuxWindow *window);

#ifdef NATIVE_WINDOW_TEST
/** The X11 window id, so a live test can send it input and read its properties. */
uint32_t linux_window_x11_test_window(LinuxWindow *window);
/** The modifier bits the X11 backend currently holds. */
int linux_window_x11_test_mods(LinuxWindow *window);
/** How many XKB StateNotify events the X11 decoder has handled. */
int linux_window_x11_test_state_notifies(LinuxWindow *window);
/** Applies an XKB base/latched/locked modifier mask as the FocusIn resync does. */
void linux_window_x11_test_apply_mods(LinuxWindow *window, uint32_t base, uint32_t latched,
                                      uint32_t locked);

/** Registers `count` synthetic event-created offers, as a clipboard flood would. */
void linux_window_wayland_test_flood_offers(int count);
/** The number of registered event-created (offer) entries. */
size_t linux_window_wayland_test_external_count(void);
/** Runs the clipboard data source's send callback and answers the text it wrote. */
int linux_window_wayland_test_clipboard_send(LinuxWindow *window, char *out, size_t cap);
/** Hands the data source a pipe whose reader never drains: the send must queue and time out. */
int linux_window_wayland_test_clipboard_send_stalled(LinuxWindow *window);
/** The clipboard writes still in flight after the event loop has run. */
size_t linux_window_wayland_test_clipboard_pending(LinuxWindow *window);
/** Delivers source_cancelled; answers 1 when the window no longer holds the source. */
int linux_window_wayland_test_clipboard_cancel(LinuxWindow *window);
#endif

#ifdef __cplusplus
}
#endif

#endif
