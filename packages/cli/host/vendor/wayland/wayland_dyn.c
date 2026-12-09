// The libwayland-client ABI, resolved at run time. linux_wayland.c compiles against the vendored
// headers and calls the ordinary names; this file supplies those names by forwarding to the
// library opened with dlopen("libwayland-client.so.0"), so a host binary has no hard Wayland
// dependency and a machine without a compositor never loads it.
//
// wl_proxy_marshal_flags is variadic. The generated request helpers pass their arguments in the
// interface's declared types, so the shim unpacks them from the message signature into the
// union wl_argument array wl_proxy_marshal_array_flags takes; that is the same translation the
// library's own variadic entry point performs.

#include "wayland-client-core.h"
#include "wayland-client-protocol.h"

#include <dlfcn.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static void *g_lib;
static int g_state; // 0 unknown, 1 ready, -1 failed

typedef struct wl_event_queue *(*CreateQueue)(struct wl_display *);
typedef int (*PrepareReadQueue)(struct wl_display *, struct wl_event_queue *);
typedef int (*DispatchQueuePending)(struct wl_display *, struct wl_event_queue *);
typedef int (*RoundtripQueue)(struct wl_display *, struct wl_event_queue *);
typedef int (*DispatchQueue)(struct wl_display *, struct wl_event_queue *);
typedef int (*DispatchQueueTimeout)(struct wl_display *, struct wl_event_queue *, const struct timespec *);
typedef uint32_t (*GetProtocolError)(struct wl_display *, const struct wl_interface **, uint32_t *);

static CreateQueue p_create_queue;
static PrepareReadQueue p_prepare_read_queue;
static DispatchQueuePending p_dispatch_queue_pending;
static RoundtripQueue p_roundtrip_queue;
static DispatchQueue p_dispatch_queue;
static DispatchQueueTimeout p_dispatch_queue_timeout;
static GetProtocolError p_get_protocol_error;
static struct wl_event_queue *g_default_queue;

static struct wl_display *(*p_display_connect)(const char *);
static struct wl_display *(*p_display_connect_to_fd)(int);
static void (*p_display_disconnect)(struct wl_display *);
static int (*p_display_get_fd)(struct wl_display *);
static int (*p_display_dispatch)(struct wl_display *);
static int (*p_display_dispatch_pending)(struct wl_display *);
static int (*p_display_flush)(struct wl_display *);
static int (*p_display_roundtrip)(struct wl_display *);
static int (*p_display_prepare_read)(struct wl_display *);
static void (*p_display_cancel_read)(struct wl_display *);
static int (*p_display_read_events)(struct wl_display *);
static int (*p_display_get_error)(struct wl_display *);
static void (*p_event_queue_destroy)(struct wl_event_queue *);
static struct wl_proxy *(*p_proxy_marshal_array_flags)(struct wl_proxy *, uint32_t,
                                                       const struct wl_interface *, uint32_t,
                                                       uint32_t, union wl_argument *);
static void (*p_proxy_destroy)(struct wl_proxy *);
static int (*p_proxy_add_listener)(struct wl_proxy *, void (**)(void), void *);
static void (*p_proxy_set_user_data)(struct wl_proxy *, void *);
static void *(*p_proxy_get_user_data)(struct wl_proxy *);
static uint32_t (*p_proxy_get_version)(struct wl_proxy *);
static const struct wl_interface *(*p_proxy_get_interface)(struct wl_proxy *);
static struct wl_proxy *(*p_proxy_create_wrapper)(void *);
static void (*p_proxy_wrapper_destroy)(void *);

static int load(void) {
  if (g_state != 0) return g_state > 0;
  g_state = -1;
  g_lib = dlopen("libwayland-client.so.0", RTLD_NOW | RTLD_LOCAL);
  if (g_lib == NULL) return 0;
#define S(name) *(void **)(&p_##name) = dlsym(g_lib, "wl_" #name)
  S(display_connect);
  S(display_connect_to_fd);
  S(display_disconnect);
  S(display_get_fd);
  S(display_dispatch);
  S(display_dispatch_pending);
  S(display_flush);
  S(display_roundtrip);
  S(display_prepare_read);
  S(display_cancel_read);
  S(display_read_events);
  S(display_get_error);
  S(event_queue_destroy);
  S(proxy_marshal_array_flags);
  S(proxy_destroy);
  S(proxy_add_listener);
  S(proxy_set_user_data);
  S(proxy_get_user_data);
  S(proxy_get_version);
  S(proxy_get_interface);
  S(proxy_create_wrapper);
  S(proxy_wrapper_destroy);
#undef S
  // The queue helpers are newer; their absence only turns off per-queue dispatch.
  *(void **)(&p_create_queue) = dlsym(g_lib, "wl_display_create_queue");
  *(void **)(&p_prepare_read_queue) = dlsym(g_lib, "wl_display_prepare_read_queue");
  *(void **)(&p_dispatch_queue_pending) = dlsym(g_lib, "wl_display_dispatch_queue_pending");
  *(void **)(&p_roundtrip_queue) = dlsym(g_lib, "wl_display_roundtrip_queue");
  *(void **)(&p_dispatch_queue) = dlsym(g_lib, "wl_display_dispatch_queue");
  *(void **)(&p_dispatch_queue_timeout) = dlsym(g_lib, "wl_display_dispatch_queue_timeout");
  *(void **)(&p_get_protocol_error) = dlsym(g_lib, "wl_display_get_protocol_error");
  if (p_display_connect == NULL || p_display_disconnect == NULL || p_proxy_marshal_array_flags == NULL ||
      p_proxy_add_listener == NULL || p_proxy_get_version == NULL || p_display_get_fd == NULL) {
    dlclose(g_lib);
    g_lib = NULL;
    return 0;
  }
  g_state = 1;
  return 1;
}

int linux_wayland_loaded(void) { return load(); }

// The interface of each proxy this shim created, so request marshalling can find its message
// signature even with a libwayland too old for wl_proxy_get_interface. Proxies are created by
// constructors, which pass their interface; wl_proxy_destroy clears the entry.
#define WAYLAND_KNOWN_PROXIES 1024
static struct {
  struct wl_proxy *proxy;
  const struct wl_interface *interface;
  unsigned generation;
} g_known[WAYLAND_KNOWN_PROXIES];
static unsigned g_known_at;
static unsigned g_known_generation;

static void forget_proxy(struct wl_proxy *proxy);

static void remember_proxy(struct wl_proxy *proxy, const struct wl_interface *interface) {
  if (proxy == NULL || interface == NULL) return;
  // A new proxy can reuse a destroyed one's address. Invalidate every older entry for the same
  // address first, then store this one with a new generation; lookup takes the newest generation.
  forget_proxy(proxy);
  unsigned slot = g_known_at++ % WAYLAND_KNOWN_PROXIES;
  g_known[slot].proxy = proxy;
  g_known[slot].interface = interface;
  g_known[slot].generation = ++g_known_generation;
}

static const struct wl_interface *known_proxy_interface(struct wl_proxy *proxy) {
  const struct wl_interface *found = NULL;
  unsigned newest = 0;
  for (unsigned i = 0; i < WAYLAND_KNOWN_PROXIES; i++) {
    if (g_known[i].proxy == proxy && g_known[i].generation >= newest) {
      newest = g_known[i].generation;
      found = g_known[i].interface;
    }
  }
  return found;
}

static void forget_proxy(struct wl_proxy *proxy) {
  if (proxy == NULL) return;
  for (unsigned i = 0; i < WAYLAND_KNOWN_PROXIES; i++) {
    if (g_known[i].proxy == proxy) {
      g_known[i].proxy = NULL;
      g_known[i].interface = NULL;
      g_known[i].generation = 0;
    }
  }
}

/** Lets the host layer register a proxy libwayland created from an event (a data offer), whose
 *  interface it knows but the shim never saw a constructor for. */
void linux_wayland_remember_proxy(void *proxy, const struct wl_interface *interface) {
  remember_proxy((struct wl_proxy *)proxy, interface);
}

#ifdef NATIVE_WINDOW_TEST
// The cache's identity rules are testable without a compositor: an address reused by a newer
// proxy must answer the newer interface, and forget must clear every generation of it.
void linux_wayland_test_remember(void *proxy, const struct wl_interface *interface) {
  remember_proxy((struct wl_proxy *)proxy, interface);
}
void linux_wayland_test_forget(void *proxy) { forget_proxy((struct wl_proxy *)proxy); }
const struct wl_interface *linux_wayland_test_interface(void *proxy) {
  return known_proxy_interface((struct wl_proxy *)proxy);
}
#endif

// ---------------------------------------------------------------------------
// Variadic request marshalling.

struct wl_proxy *wl_proxy_marshal_flags(struct wl_proxy *proxy, uint32_t opcode,
                                        const struct wl_interface *interface, uint32_t version,
                                        uint32_t flags, ...) {
  if (!load()) return NULL;
  union wl_argument args[32];
  memset(args, 0, sizeof(args));
  // The message's signature belongs to the proxy's own interface. `interface` names the type of a
  // new object a constructor creates, and its method table is unrelated to this request.
  const struct wl_interface *owner = NULL;
  if (proxy != NULL) {
    owner = known_proxy_interface(proxy);
    // NATIVE_WAYLAND_NO_GET_INTERFACE exercises the older-libwayland path: the recall table
    // alone must find every proxy this shim created.
    if (owner == NULL && p_proxy_get_interface != NULL && getenv("NATIVE_WAYLAND_NO_GET_INTERFACE") == NULL) {
      owner = p_proxy_get_interface(proxy);
    }
  }
  if (owner == NULL) owner = interface;
  const char *signature = owner != NULL && owner->methods != NULL ? owner->methods[opcode].signature : NULL;
  va_list ap;
  va_start(ap, flags);
  int at = 0;
  for (const char *s = signature; s != NULL && *s != '\0' && at < 32; ) {
    while (*s >= '0' && *s <= '9') s++;
    int optional = *s == '?';
    if (optional) s++;
    char type = *s;
    if (type == '\0') break;
    switch (type) {
      case 'i': args[at].i = va_arg(ap, int32_t); break;
      case 'u': args[at].u = va_arg(ap, uint32_t); break;
      case 'f': args[at].f = va_arg(ap, int32_t); break;
      case 's': args[at].s = va_arg(ap, const char *); break;
      case 'o': args[at].o = (struct wl_object *)va_arg(ap, void *); break;
      case 'n': args[at].n = va_arg(ap, uint32_t); break;
      case 'a': args[at].a = va_arg(ap, struct wl_array *); break;
      case 'h': args[at].h = va_arg(ap, int32_t); break;
      default: break;
    }
    at++;
    s++;
  }
  va_end(ap);
  struct wl_proxy *created = p_proxy_marshal_array_flags(proxy, opcode, interface, version, flags, args);
  if (created != NULL && interface != NULL) remember_proxy(created, interface);
  // WL_MARSHAL_FLAG_DESTROY frees `proxy` inside libwayland; wl_proxy_destroy is never called, so
  // the cache entry must be dropped here or a later proxy at the same address inherits it.
  if ((flags & WL_MARSHAL_FLAG_DESTROY) != 0) forget_proxy(proxy);
  return created;
}

struct wl_proxy *wl_proxy_marshal_array_flags(struct wl_proxy *proxy, uint32_t opcode,
                                              const struct wl_interface *interface, uint32_t version,
                                              uint32_t flags, union wl_argument *args) {
  if (!load()) return NULL;
  struct wl_proxy *created = p_proxy_marshal_array_flags(proxy, opcode, interface, version, flags, args);
  if (created != NULL && interface != NULL) remember_proxy(created, interface);
  if ((flags & WL_MARSHAL_FLAG_DESTROY) != 0) forget_proxy(proxy);
  return created;
}

void wl_proxy_destroy(struct wl_proxy *proxy) {
  if (!load()) return;
  forget_proxy(proxy);
  p_proxy_destroy(proxy);
}

int wl_proxy_add_listener(struct wl_proxy *proxy, void (**implementation)(void), void *data) {
  if (!load()) return -1;
  return p_proxy_add_listener(proxy, implementation, data);
}

void wl_proxy_set_user_data(struct wl_proxy *proxy, void *user_data) {
  if (load()) p_proxy_set_user_data(proxy, user_data);
}

void *wl_proxy_get_user_data(struct wl_proxy *proxy) {
  return load() ? p_proxy_get_user_data(proxy) : NULL;
}

uint32_t wl_proxy_get_version(struct wl_proxy *proxy) {
  return load() ? p_proxy_get_version(proxy) : 0;
}

const struct wl_interface *wl_proxy_get_interface(struct wl_proxy *proxy) {
  return load() ? p_proxy_get_interface(proxy) : NULL;
}

void *wl_proxy_create_wrapper(void *proxy) {
  return load() ? p_proxy_create_wrapper(proxy) : NULL;
}

void wl_proxy_wrapper_destroy(void *proxy_wrapper) {
  if (load()) p_proxy_wrapper_destroy(proxy_wrapper);
}

void wl_event_queue_destroy(struct wl_event_queue *queue) {
  if (load()) p_event_queue_destroy(queue);
}

// ---------------------------------------------------------------------------
// Display entry points.

struct wl_display *wl_display_connect(const char *name) {
  if (!load()) return NULL;
  struct wl_display *display = p_display_connect(name);
  // The display proxy is untracked by any constructor. Remember it so a request like
  // wl_display_get_registry finds the display's signature even without wl_proxy_get_interface.
  remember_proxy((struct wl_proxy *)display, &wl_display_interface);
  return display;
}

struct wl_display *wl_display_connect_to_fd(int fd) {
  if (!load()) return NULL;
  struct wl_display *display = p_display_connect_to_fd(fd);
  remember_proxy((struct wl_proxy *)display, &wl_display_interface);
  return display;
}

void wl_display_disconnect(struct wl_display *display) {
  if (!load()) return;
  forget_proxy((struct wl_proxy *)display);
  p_display_disconnect(display);
}

int wl_display_get_fd(struct wl_display *display) {
  return load() ? p_display_get_fd(display) : -1;
}

int wl_display_dispatch(struct wl_display *display) {
  return load() ? p_display_dispatch(display) : -1;
}

int wl_display_dispatch_pending(struct wl_display *display) {
  return load() ? p_display_dispatch_pending(display) : -1;
}

int wl_display_flush(struct wl_display *display) {
  return load() ? p_display_flush(display) : -1;
}

int wl_display_roundtrip(struct wl_display *display) {
  return load() ? p_display_roundtrip(display) : -1;
}

int wl_display_prepare_read(struct wl_display *display) {
  return load() ? p_display_prepare_read(display) : -1;
}

void wl_display_cancel_read(struct wl_display *display) {
  if (load()) p_display_cancel_read(display);
}

int wl_display_read_events(struct wl_display *display) {
  return load() ? p_display_read_events(display) : -1;
}

int wl_display_get_error(struct wl_display *display) {
  return load() ? p_display_get_error(display) : -1;
}

struct wl_event_queue *wl_display_create_queue(struct wl_display *display) {
  return load() && p_create_queue != NULL ? p_create_queue(display) : NULL;
}

int wl_display_prepare_read_queue(struct wl_display *display, struct wl_event_queue *queue) {
  return load() && p_prepare_read_queue != NULL ? p_prepare_read_queue(display, queue) : -1;
}

int wl_display_dispatch_queue_pending(struct wl_display *display, struct wl_event_queue *queue) {
  return load() && p_dispatch_queue_pending != NULL ? p_dispatch_queue_pending(display, queue) : -1;
}

int wl_display_dispatch_queue(struct wl_display *display, struct wl_event_queue *queue) {
  return load() && p_dispatch_queue != NULL ? p_dispatch_queue(display, queue) : -1;
}

int wl_display_dispatch_queue_timeout(struct wl_display *display, struct wl_event_queue *queue,
                                      const struct timespec *timeout) {
  return load() && p_dispatch_queue_timeout != NULL ? p_dispatch_queue_timeout(display, queue, timeout) : -1;
}

int wl_display_roundtrip_queue(struct wl_display *display, struct wl_event_queue *queue) {
  return load() && p_roundtrip_queue != NULL ? p_roundtrip_queue(display, queue) : -1;
}

uint32_t wl_display_get_protocol_error(struct wl_display *display, const struct wl_interface **interface,
                                       uint32_t *id) {
  if (!load() || p_get_protocol_error == NULL) return 0;
  return p_get_protocol_error(display, interface, id);
}

// The default queue exists inside the library; this shim's g_default_queue is unused but keeps a
// symbol a caller might link to.
struct wl_event_queue *linux_wayland_default_queue(void) { return g_default_queue; }
