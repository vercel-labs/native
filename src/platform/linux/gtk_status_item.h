#ifndef NATIVE_SDK_GTK_STATUS_ITEM_H
#define NATIVE_SDK_GTK_STATUS_ITEM_H

/* One Linux status item: an org.kde.StatusNotifierItem and its
 * com.canonical.dbusmenu menu, served over GDBus. Included by
 * gtk_host.c (the gtk_pixels.h arrangement) so every build graph that
 * already compiles the host gets it without naming a second source.
 *
 * Each item owns a PRIVATE session-bus connection. The protocol has no
 * unregister call: watchers drop an item when the bus name that
 * registered it vanishes, so closing the connection is the only removal
 * they all honor, and GApplication's shared connection cannot be closed
 * for one item. Registering by object path (the sender supplies the bus
 * name) also needs no well-known name, which sandboxes deny.
 *
 * Everything runs on the GLib main loop. A callback may free the item it
 * came from, so the D-Bus handlers hold a reference while they run, and
 * `bus` turns NULL once the item is freed. */

#include <gdk-pixbuf/gdk-pixbuf.h>
#include <gio/gio.h>
#include <stdint.h>
#include <string.h>

#define NATIVE_SDK_SNI_WATCHER "org.kde.StatusNotifierWatcher"
#define NATIVE_SDK_SNI_WATCHER_PATH "/StatusNotifierWatcher"
#define NATIVE_SDK_SNI_ITEM "org.kde.StatusNotifierItem"
#define NATIVE_SDK_SNI_ITEM_PATH "/StatusNotifierItem"
#define NATIVE_SDK_SNI_MENU "com.canonical.dbusmenu"
#define NATIVE_SDK_SNI_MENU_PATH "/MenuBar"

typedef struct {
    void (*action)(void *context, uint32_t status_item_id, uint32_t tray_item_id);
    void (*command)(void *context, uint32_t status_item_id, const char *command);
    /* Primary activation of an item that declares no activation command. */
    void (*activated)(void *context);
    /* Wayland focus permission from the tray host for the window the
     * current click is about to show. */
    void (*activation_token)(void *context, const char *token);
    void (*availability_changed)(void *context);
} native_sdk_status_item_callbacks_t;

/* A menu row as the caller passes it. Strings are copied. */
typedef struct {
    uint32_t tray_item_id;
    const char *label;
    size_t label_len;
    /* Key name in GDK spelling, empty for no shortcut. */
    const char *key;
    int control, alt, shift, super;
    int separator;
    int enabled;
    int radio;
    int selected;
} native_sdk_status_item_row_t;

typedef struct {
    int32_t menu_id;
    uint32_t tray_item_id;
    int separator;
    int enabled;
    int radio;
    /* Set while replacing the menu: a new row took over this menu id. */
    int carried_over;
    GVariant *properties; /* a{sv} */
} native_sdk_status_item_menu_row_t;

typedef struct {
    uint32_t id;
    const native_sdk_status_item_callbacks_t *callbacks;
    void *context;
    GDBusConnection *bus;
    guint item_object;
    guint menu_object;
    guint watch;
    guint host_signals;
    /* Cancels replies that belong to a vanished watcher or a freed item. */
    GCancellable *pending;
    int registered;
    int host_present;
    int visible;
    char *app_id;
    char *app_name;
    char *title;
    char *tooltip;
    char *activation_command;
    char *alternate_activation_command;
    char *open_command;
    GVariant *icon; /* a(iiay) */
    native_sdk_status_item_menu_row_t *rows;
    size_t row_count;
    int32_t next_menu_id;
    guint32 menu_revision;
} native_sdk_status_item_t;

static const char native_sdk_status_item_xml[] =
    "<node>"
    "<interface name='" NATIVE_SDK_SNI_ITEM "'>"
    "<property name='Category' type='s' access='read'/>"
    "<property name='Id' type='s' access='read'/>"
    "<property name='Title' type='s' access='read'/>"
    "<property name='Status' type='s' access='read'/>"
    "<property name='WindowId' type='i' access='read'/>"
    "<property name='IconName' type='s' access='read'/>"
    "<property name='IconPixmap' type='a(iiay)' access='read'/>"
    "<property name='ToolTip' type='(sa(iiay)ss)' access='read'/>"
    "<property name='ItemIsMenu' type='b' access='read'/>"
    "<property name='Menu' type='o' access='read'/>"
    "<property name='XAyatanaLabel' type='s' access='read'/>"
    "<property name='XAyatanaLabelGuide' type='s' access='read'/>"
    "<method name='Activate'><arg type='i' direction='in'/><arg type='i' direction='in'/></method>"
    "<method name='SecondaryActivate'><arg type='i' direction='in'/><arg type='i' direction='in'/></method>"
    "<method name='ContextMenu'><arg type='i' direction='in'/><arg type='i' direction='in'/></method>"
    "<method name='Scroll'><arg type='i' direction='in'/><arg type='s' direction='in'/></method>"
    "<method name='ProvideXdgActivationToken'><arg type='s' direction='in'/></method>"
    "<signal name='NewIcon'/>"
    "<signal name='NewToolTip'/>"
    "<signal name='NewStatus'><arg type='s'/></signal>"
    "<signal name='XAyatanaNewLabel'><arg type='s'/><arg type='s'/></signal>"
    "</interface>"
    "<interface name='" NATIVE_SDK_SNI_MENU "'>"
    "<property name='Version' type='u' access='read'/>"
    "<property name='TextDirection' type='s' access='read'/>"
    "<property name='Status' type='s' access='read'/>"
    "<property name='IconThemePath' type='as' access='read'/>"
    "<method name='GetLayout'><arg type='i' direction='in'/><arg type='i' direction='in'/><arg type='as' direction='in'/>"
    "<arg type='u' direction='out'/><arg type='(ia{sv}av)' direction='out'/></method>"
    "<method name='GetGroupProperties'><arg type='ai' direction='in'/><arg type='as' direction='in'/><arg type='a(ia{sv})' direction='out'/></method>"
    "<method name='GetProperty'><arg type='i' direction='in'/><arg type='s' direction='in'/><arg type='v' direction='out'/></method>"
    "<method name='Event'><arg type='i' direction='in'/><arg type='s' direction='in'/><arg type='v' direction='in'/><arg type='u' direction='in'/></method>"
    "<method name='EventGroup'><arg type='a(isvu)' direction='in'/><arg type='ai' direction='out'/></method>"
    "<method name='AboutToShow'><arg type='i' direction='in'/><arg type='b' direction='out'/></method>"
    "<method name='AboutToShowGroup'><arg type='ai' direction='in'/><arg type='ai' direction='out'/><arg type='ai' direction='out'/></method>"
    "<signal name='ItemsPropertiesUpdated'><arg type='a(ia{sv})'/><arg type='a(ias)'/></signal>"
    "<signal name='LayoutUpdated'><arg type='u'/><arg type='i'/></signal>"
    "</interface>"
    "</node>";

static void native_sdk_status_item_clear_rows(native_sdk_status_item_menu_row_t *rows, size_t count) {
    for (size_t i = 0; i < count; i++) g_variant_unref(rows[i].properties);
    g_free(rows);
}

static void native_sdk_status_item_finalize(gpointer data) {
    native_sdk_status_item_t *item = data;
    native_sdk_status_item_clear_rows(item->rows, item->row_count);
    g_clear_pointer(&item->icon, g_variant_unref);
    g_free(item->app_id);
    g_free(item->app_name);
    g_free(item->title);
    g_free(item->tooltip);
    g_free(item->activation_command);
    g_free(item->alternate_activation_command);
    g_free(item->open_command);
}

static void native_sdk_status_item_release(native_sdk_status_item_t *item) {
    g_rc_box_release_full(item, native_sdk_status_item_finalize);
}

/* Whether a click on this item can reach the app right now: a watcher
 * accepted it, a tray host is displaying items, and the app has not
 * hidden it. */
static int native_sdk_status_item_available(const native_sdk_status_item_t *item) {
    return item && item->registered && item->host_present && item->visible;
}

static void native_sdk_status_item_set_state(native_sdk_status_item_t *item, int registered, int host_present, int visible) {
    const int was_available = native_sdk_status_item_available(item);
    item->registered = registered;
    item->host_present = host_present;
    item->visible = visible;
    if (native_sdk_status_item_available(item) != was_available) item->callbacks->availability_changed(item->context);
}

static void native_sdk_status_item_signal(native_sdk_status_item_t *item, const char *path, const char *interface, const char *name, GVariant *parameters) {
    g_dbus_connection_emit_signal(item->bus, NULL, path, interface, name, parameters, NULL);
}

/* -------------------------------------------------------------- icon */

/* A relative asset path names a file under the working directory in a
 * dev run; a packaged artifact keeps the asset directory's contents in
 * <prefix>/resources next to <prefix>/bin. */
static char *native_sdk_status_item_resolve_icon(const char *path) {
    if (!path || !path[0]) return NULL;
    if (g_file_test(path, G_FILE_TEST_IS_REGULAR)) return g_strdup(path);
    if (g_path_is_absolute(path)) return NULL;
    char *executable = g_file_read_link("/proc/self/exe", NULL);
    if (!executable) return NULL;
    char *bin = g_path_get_dirname(executable);
    char *packaged = g_build_filename(bin, "..", "resources", g_str_has_prefix(path, "assets/") ? path + strlen("assets/") : path, NULL);
    g_free(bin);
    g_free(executable);
    if (g_file_test(packaged, G_FILE_TEST_IS_REGULAR)) return packaged;
    g_free(packaged);
    return NULL;
}

/* The protocol's pixmap format: ARGB32 in network byte order. Several
 * sizes let the host pick one near its panel height. */
static GVariant *native_sdk_status_item_pixmaps(const char *path) {
    static const int sizes[] = { 16, 22, 32, 48 };
    GVariantBuilder pixmaps;
    g_variant_builder_init(&pixmaps, G_VARIANT_TYPE("a(iiay)"));
    for (size_t i = 0; path && i < G_N_ELEMENTS(sizes); i++) {
        GdkPixbuf *pixbuf = gdk_pixbuf_new_from_file_at_size(path, sizes[i], sizes[i], NULL);
        if (!pixbuf) break;
        const int width = gdk_pixbuf_get_width(pixbuf);
        const int height = gdk_pixbuf_get_height(pixbuf);
        const int channels = gdk_pixbuf_get_n_channels(pixbuf);
        if (channels < 3) {
            g_object_unref(pixbuf);
            break;
        }
        const size_t stride = (size_t)gdk_pixbuf_get_rowstride(pixbuf);
        const guchar *pixels = gdk_pixbuf_read_pixels(pixbuf);
        const size_t size = (size_t)width * (size_t)height * 4;
        guchar *argb = g_malloc(size);
        guchar *out = argb;
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < width; x++, out += 4) {
                const guchar *pixel = pixels + (size_t)y * stride + (size_t)x * (size_t)channels;
                out[0] = channels == 4 ? pixel[3] : 0xff;
                memcpy(out + 1, pixel, 3);
            }
        }
        g_variant_builder_add(&pixmaps, "(ii@ay)", width, height, g_variant_new_fixed_array(G_VARIANT_TYPE_BYTE, argb, size, 1));
        g_free(argb);
        g_object_unref(pixbuf);
    }
    return g_variant_ref_sink(g_variant_builder_end(&pixmaps));
}

static GVariant *native_sdk_status_item_load_icon(const char *icon_path, const char *app_icon_path) {
    const char *candidates[] = { icon_path, app_icon_path };
    for (size_t i = 0; i < G_N_ELEMENTS(candidates); i++) {
        char *path = native_sdk_status_item_resolve_icon(candidates[i]);
        if (!path) continue;
        GVariant *icon = native_sdk_status_item_pixmaps(path);
        g_free(path);
        if (g_variant_n_children(icon) > 0) return icon;
        g_variant_unref(icon);
    }
    return native_sdk_status_item_pixmaps(NULL);
}

/* ---------------------------------------- org.kde.StatusNotifierItem */

static const char *native_sdk_status_item_status(const native_sdk_status_item_t *item) {
    return item->visible ? "Active" : "Passive";
}

static void native_sdk_status_item_method(GDBusConnection *connection, const gchar *sender, const gchar *path, const gchar *interface, const gchar *method, GVariant *parameters, GDBusMethodInvocation *invocation, gpointer data) {
    (void)connection;
    (void)sender;
    (void)path;
    (void)interface;
    native_sdk_status_item_t *item = g_rc_box_acquire(data);
    const char *command = "";
    if (strcmp(method, "Activate") == 0) command = item->activation_command;
    if (strcmp(method, "SecondaryActivate") == 0) command = item->alternate_activation_command;
    if (command[0]) {
        char *name = g_strdup(command);
        item->callbacks->command(item->context, item->id, name);
        g_free(name);
    } else if (strcmp(method, "Activate") == 0) {
        item->callbacks->activated(item->context);
    } else if (strcmp(method, "ProvideXdgActivationToken") == 0) {
        const char *token = NULL;
        g_variant_get(parameters, "(&s)", &token);
        item->callbacks->activation_token(item->context, token);
    }
    /* ContextMenu and Scroll need nothing: hosts draw the menu from
     * the Menu property themselves. */
    g_dbus_method_invocation_return_value(invocation, NULL);
    native_sdk_status_item_release(item);
}

static GVariant *native_sdk_status_item_property(GDBusConnection *connection, const gchar *sender, const gchar *path, const gchar *interface, const gchar *property, GError **error, gpointer data) {
    (void)connection;
    (void)sender;
    (void)path;
    (void)interface;
    (void)error;
    native_sdk_status_item_t *item = data;
    if (strcmp(property, "Category") == 0) return g_variant_new_string("ApplicationStatus");
    if (strcmp(property, "Id") == 0) return item->id == 1 ? g_variant_new_string(item->app_id) : g_variant_new_printf("%s-%u", item->app_id, item->id);
    if (strcmp(property, "Title") == 0) return g_variant_new_string(item->app_name);
    if (strcmp(property, "Status") == 0) return g_variant_new_string(native_sdk_status_item_status(item));
    if (strcmp(property, "WindowId") == 0) return g_variant_new_int32(0);
    if (strcmp(property, "IconName") == 0) return g_variant_new_string(g_variant_n_children(item->icon) > 0 ? "" : "application-x-executable");
    if (strcmp(property, "IconPixmap") == 0) return g_variant_ref(item->icon);
    if (strcmp(property, "ToolTip") == 0) {
        return g_variant_new("(s@a(iiay)ss)", "", g_variant_new_array(G_VARIANT_TYPE("(iiay)"), NULL, 0),
            item->tooltip[0] ? item->tooltip : item->app_name, item->title);
    }
    /* True asks the host to open the menu on a primary click instead of
     * calling Activate, which then has nothing to do. */
    if (strcmp(property, "ItemIsMenu") == 0) return g_variant_new_boolean(!item->activation_command[0] && item->row_count > 0);
    if (strcmp(property, "XAyatanaLabel") == 0) return g_variant_new_string(item->title);
    if (strcmp(property, "XAyatanaLabelGuide") == 0) return g_variant_new_string("");
    return g_variant_new_object_path(NATIVE_SDK_SNI_MENU_PATH);
}

/* -------------------------------------------- com.canonical.dbusmenu */

static native_sdk_status_item_menu_row_t *native_sdk_status_item_find_row(native_sdk_status_item_t *item, int32_t menu_id) {
    for (size_t i = 0; i < item->row_count; i++) {
        if (item->rows[i].menu_id == menu_id) return &item->rows[i];
    }
    return NULL;
}

/* Floating a{sv}: the row's (or, for a NULL row, the root's) properties
 * restricted to `names`; an empty list asks for all of them. */
static GVariant *native_sdk_status_item_menu_properties(const native_sdk_status_item_menu_row_t *row, const char *const *names) {
    GVariantBuilder properties;
    g_variant_builder_init(&properties, G_VARIANT_TYPE_VARDICT);
    if (!row) {
        if (!names[0] || g_strv_contains(names, "children-display")) {
            g_variant_builder_add(&properties, "{sv}", "children-display", g_variant_new_string("submenu"));
        }
        return g_variant_builder_end(&properties);
    }
    GVariantIter iter;
    const char *name = NULL;
    GVariant *value = NULL;
    g_variant_iter_init(&iter, row->properties);
    while (g_variant_iter_loop(&iter, "{&sv}", &name, &value)) {
        if (!names[0] || g_strv_contains(names, name)) g_variant_builder_add(&properties, "{sv}", name, value);
    }
    return g_variant_builder_end(&properties);
}

static GVariant *native_sdk_status_item_menu_layout(native_sdk_status_item_t *item, int32_t parent, int32_t depth, const char *const *names) {
    GVariantBuilder children;
    g_variant_builder_init(&children, G_VARIANT_TYPE("av"));
    for (size_t i = 0; parent == 0 && depth != 0 && i < item->row_count; i++) {
        g_variant_builder_add(&children, "v", g_variant_new("(i@a{sv}@av)", item->rows[i].menu_id,
            native_sdk_status_item_menu_properties(&item->rows[i], names),
            g_variant_new_array(G_VARIANT_TYPE_VARIANT, NULL, 0)));
    }
    const native_sdk_status_item_menu_row_t *row = parent == 0 ? NULL : native_sdk_status_item_find_row(item, parent);
    return g_variant_new("(i@a{sv}av)", parent, native_sdk_status_item_menu_properties(row, names), &children);
}

static void native_sdk_status_item_menu_event(native_sdk_status_item_t *item, int32_t menu_id, const char *event) {
    if (!item->bus) return;
    if (menu_id == 0) {
        /* Hosts pair "opened" with AboutToShow; reacting to only one of
         * them keeps the open command to one dispatch per opening. */
        if (strcmp(event, "opened") != 0 || !item->open_command[0]) return;
        char *name = g_strdup(item->open_command);
        item->callbacks->command(item->context, item->id, name);
        g_free(name);
        return;
    }
    const native_sdk_status_item_menu_row_t *row = native_sdk_status_item_find_row(item, menu_id);
    if (!row || strcmp(event, "clicked") != 0) return;
    if (row->separator || !row->enabled || row->tray_item_id == 0) return;
    item->callbacks->action(item->context, item->id, row->tray_item_id);
}

static int native_sdk_status_item_menu_id_exists(native_sdk_status_item_t *item, int32_t menu_id) {
    return menu_id == 0 || native_sdk_status_item_find_row(item, menu_id) != NULL;
}

static void native_sdk_status_item_menu_method(GDBusConnection *connection, const gchar *sender, const gchar *path, const gchar *interface, const gchar *method, GVariant *parameters, GDBusMethodInvocation *invocation, gpointer data) {
    (void)connection;
    (void)sender;
    (void)path;
    (void)interface;
    native_sdk_status_item_t *item = g_rc_box_acquire(data);
    if (strcmp(method, "GetLayout") == 0) {
        int32_t parent = 0, depth = 0;
        const char **names = NULL;
        g_variant_get(parameters, "(ii^a&s)", &parent, &depth, &names);
        if (native_sdk_status_item_menu_id_exists(item, parent)) {
            g_dbus_method_invocation_return_value(invocation, g_variant_new("(u@(ia{sv}av))", item->menu_revision,
                native_sdk_status_item_menu_layout(item, parent, depth, names)));
        } else {
            g_dbus_method_invocation_return_error_literal(invocation, G_DBUS_ERROR, G_DBUS_ERROR_INVALID_ARGS, "unknown menu item");
        }
        g_free(names);
    } else if (strcmp(method, "GetGroupProperties") == 0) {
        GVariantIter *ids = NULL;
        const char **names = NULL;
        int32_t id = 0;
        GVariantBuilder group;
        g_variant_builder_init(&group, G_VARIANT_TYPE("a(ia{sv})"));
        g_variant_get(parameters, "(ai^a&s)", &ids, &names);
        if (g_variant_iter_n_children(ids) == 0) {
            for (size_t i = 0; i < item->row_count; i++) {
                g_variant_builder_add(&group, "(i@a{sv})", item->rows[i].menu_id, native_sdk_status_item_menu_properties(&item->rows[i], names));
            }
        }
        while (g_variant_iter_loop(ids, "i", &id)) {
            if (!native_sdk_status_item_menu_id_exists(item, id)) continue;
            g_variant_builder_add(&group, "(i@a{sv})", id, native_sdk_status_item_menu_properties(native_sdk_status_item_find_row(item, id), names));
        }
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(a(ia{sv}))", &group));
        g_variant_iter_free(ids);
        g_free(names);
    } else if (strcmp(method, "GetProperty") == 0) {
        static const char *const all[] = { NULL };
        int32_t id = 0;
        const char *name = NULL;
        g_variant_get(parameters, "(i&s)", &id, &name);
        GVariant *value = NULL;
        if (native_sdk_status_item_menu_id_exists(item, id)) {
            GVariant *properties = g_variant_ref_sink(native_sdk_status_item_menu_properties(native_sdk_status_item_find_row(item, id), all));
            value = g_variant_lookup_value(properties, name, NULL);
            g_variant_unref(properties);
        }
        if (value) {
            g_dbus_method_invocation_return_value(invocation, g_variant_new("(v)", value));
            g_variant_unref(value);
        } else {
            g_dbus_method_invocation_return_error_literal(invocation, G_DBUS_ERROR, G_DBUS_ERROR_INVALID_ARGS, "unknown menu item or property");
        }
    } else if (strcmp(method, "Event") == 0) {
        int32_t id = 0;
        const char *event = NULL;
        g_variant_get(parameters, "(i&svu)", &id, &event, NULL, NULL);
        if (native_sdk_status_item_menu_id_exists(item, id)) {
            native_sdk_status_item_menu_event(item, id, event);
            g_dbus_method_invocation_return_value(invocation, NULL);
        } else {
            g_dbus_method_invocation_return_error_literal(invocation, G_DBUS_ERROR, G_DBUS_ERROR_INVALID_ARGS, "unknown menu item");
        }
    } else if (strcmp(method, "EventGroup") == 0) {
        GVariantIter *events = NULL;
        int32_t id = 0;
        const char *event = NULL;
        GVariantBuilder unknown;
        g_variant_builder_init(&unknown, G_VARIANT_TYPE("ai"));
        g_variant_get(parameters, "(a(isvu))", &events);
        while (g_variant_iter_loop(events, "(i&svu)", &id, &event, NULL, NULL)) {
            if (native_sdk_status_item_menu_id_exists(item, id)) native_sdk_status_item_menu_event(item, id, event);
            else g_variant_builder_add(&unknown, "i", id);
        }
        g_variant_iter_free(events);
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(ai)", &unknown));
    } else if (strcmp(method, "AboutToShow") == 0) {
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(b)", FALSE));
    } else {
        GVariantIter *ids = NULL;
        int32_t id = 0;
        GVariantBuilder unknown;
        g_variant_builder_init(&unknown, G_VARIANT_TYPE("ai"));
        g_variant_get(parameters, "(ai)", &ids);
        while (g_variant_iter_loop(ids, "i", &id)) {
            if (!native_sdk_status_item_menu_id_exists(item, id)) g_variant_builder_add(&unknown, "i", id);
        }
        g_variant_iter_free(ids);
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(@aiai)", g_variant_new_array(G_VARIANT_TYPE_INT32, NULL, 0), &unknown));
    }
    native_sdk_status_item_release(item);
}

static GVariant *native_sdk_status_item_menu_property(GDBusConnection *connection, const gchar *sender, const gchar *path, const gchar *interface, const gchar *property, GError **error, gpointer data) {
    (void)connection;
    (void)sender;
    (void)path;
    (void)interface;
    (void)error;
    (void)data;
    if (strcmp(property, "Version") == 0) return g_variant_new_uint32(3);
    if (strcmp(property, "TextDirection") == 0) return g_variant_new_string("ltr");
    if (strcmp(property, "Status") == 0) return g_variant_new_string("normal");
    return g_variant_new_strv(NULL, 0);
}

/* `label` is already in the protocol's spelling (a doubled underscore is
 * a literal one). Every mutable property is always present: hosts read an
 * omitted one as "unchanged" on update, not as its default. */
static GVariant *native_sdk_status_item_row_properties(const native_sdk_status_item_row_t *row) {
    GVariantBuilder properties;
    g_variant_builder_init(&properties, G_VARIANT_TYPE_VARDICT);
    if (row->separator) {
        g_variant_builder_add(&properties, "{sv}", "type", g_variant_new_string("separator"));
        return g_variant_ref_sink(g_variant_builder_end(&properties));
    }
    g_variant_builder_add(&properties, "{sv}", "label", g_variant_new_take_string(row->label && row->label_len > 0 ? g_utf8_make_valid(row->label, (gssize)row->label_len) : g_strdup("")));
    g_variant_builder_add(&properties, "{sv}", "enabled", g_variant_new_boolean(row->enabled));
    if (row->radio) {
        g_variant_builder_add(&properties, "{sv}", "toggle-type", g_variant_new_string("radio"));
        g_variant_builder_add(&properties, "{sv}", "toggle-state", g_variant_new_int32(row->selected ? 1 : 0));
    }
    GVariantBuilder shortcut;
    g_variant_builder_init(&shortcut, G_VARIANT_TYPE("aas"));
    if (row->key && row->key[0]) {
        g_variant_builder_open(&shortcut, G_VARIANT_TYPE("as"));
        if (row->control) g_variant_builder_add(&shortcut, "s", "Control");
        if (row->alt) g_variant_builder_add(&shortcut, "s", "Alt");
        if (row->shift) g_variant_builder_add(&shortcut, "s", "Shift");
        if (row->super) g_variant_builder_add(&shortcut, "s", "Super");
        g_variant_builder_add(&shortcut, "s", row->key);
        g_variant_builder_close(&shortcut);
    }
    g_variant_builder_add(&properties, "{sv}", "shortcut", g_variant_builder_end(&shortcut));
    return g_variant_ref_sink(g_variant_builder_end(&properties));
}

/* Replace the menu. A row keeps its menu id while its tray item id and
 * kind stay the same, so a click that races an update still names the row
 * the user saw, and an open menu updates in place instead of rebuilding. */
static void native_sdk_status_item_set_menu(native_sdk_status_item_t *item, const native_sdk_status_item_row_t *rows, size_t count) {
    native_sdk_status_item_menu_row_t *old_rows = item->rows;
    const size_t old_count = item->row_count;
    native_sdk_status_item_menu_row_t *new_rows = g_new0(native_sdk_status_item_menu_row_t, count + 1);
    GVariantBuilder updated;
    g_variant_builder_init(&updated, G_VARIANT_TYPE("a(ia{sv})"));
    int layout_changed = count != old_count;
    int properties_changed = 0;
    for (size_t i = 0; i < count; i++) {
        native_sdk_status_item_menu_row_t *row = &new_rows[i];
        row->tray_item_id = rows[i].tray_item_id;
        row->separator = rows[i].separator;
        row->enabled = rows[i].enabled;
        row->radio = rows[i].radio;
        row->properties = native_sdk_status_item_row_properties(&rows[i]);
        for (size_t j = 0; j < old_count && row->menu_id == 0; j++) {
            /* Rows without an action share id 0, so only their position
             * identifies them. */
            if (old_rows[j].carried_over || (row->tray_item_id == 0 && j != i)) continue;
            if (old_rows[j].tray_item_id != row->tray_item_id || old_rows[j].separator != row->separator || old_rows[j].radio != row->radio) continue;
            row->menu_id = old_rows[j].menu_id;
            old_rows[j].carried_over = 1;
            if (!g_variant_equal(old_rows[j].properties, row->properties)) {
                g_variant_builder_add(&updated, "(i@a{sv})", row->menu_id, row->properties);
                properties_changed = 1;
            }
        }
        if (row->menu_id == 0) row->menu_id = ++item->next_menu_id;
        if (i >= old_count || old_rows[i].menu_id != row->menu_id) layout_changed = 1;
    }
    item->rows = new_rows;
    item->row_count = count;
    native_sdk_status_item_clear_rows(old_rows, old_count);
    if (properties_changed) {
        native_sdk_status_item_signal(item, NATIVE_SDK_SNI_MENU_PATH, NATIVE_SDK_SNI_MENU, "ItemsPropertiesUpdated",
            g_variant_new("(a(ia{sv})@a(ias))", &updated, g_variant_new_array(G_VARIANT_TYPE("(ias)"), NULL, 0)));
    } else {
        g_variant_builder_clear(&updated);
    }
    if (layout_changed) {
        native_sdk_status_item_signal(item, NATIVE_SDK_SNI_MENU_PATH, NATIVE_SDK_SNI_MENU, "LayoutUpdated",
            g_variant_new("(ui)", ++item->menu_revision, 0));
    }
}

/* ------------------------------------------------------------ watcher */

static void native_sdk_status_item_host_reply(GObject *source, GAsyncResult *result, gpointer data) {
    GError *error = NULL;
    GVariant *reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error);
    /* A cancelled call may outlive the item: `data` is off limits. */
    if (!g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CANCELLED)) {
        native_sdk_status_item_t *item = data;
        GVariant *value = NULL;
        if (reply) g_variant_get(reply, "(v)", &value);
        const int present = value && g_variant_is_of_type(value, G_VARIANT_TYPE_BOOLEAN) && g_variant_get_boolean(value);
        g_clear_pointer(&value, g_variant_unref);
        native_sdk_status_item_set_state(item, item->registered, present, item->visible);
    }
    g_clear_pointer(&reply, g_variant_unref);
    g_clear_error(&error);
}

static void native_sdk_status_item_query_host(native_sdk_status_item_t *item) {
    g_dbus_connection_call(item->bus, NATIVE_SDK_SNI_WATCHER, NATIVE_SDK_SNI_WATCHER_PATH, "org.freedesktop.DBus.Properties", "Get",
        g_variant_new("(ss)", NATIVE_SDK_SNI_WATCHER, "IsStatusNotifierHostRegistered"), G_VARIANT_TYPE("(v)"),
        G_DBUS_CALL_FLAGS_NONE, -1, item->pending, native_sdk_status_item_host_reply, item);
}

static void native_sdk_status_item_registered(GObject *source, GAsyncResult *result, gpointer data) {
    GError *error = NULL;
    GVariant *reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error);
    if (reply) {
        native_sdk_status_item_t *item = data;
        native_sdk_status_item_set_state(item, 1, item->host_present, item->visible);
        g_variant_unref(reply);
    } else if (!g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CANCELLED)) {
        g_warning("status item registration failed: %s", error->message);
    }
    g_clear_error(&error);
}

static void native_sdk_status_item_cancel_pending(native_sdk_status_item_t *item) {
    g_cancellable_cancel(item->pending);
    g_object_unref(item->pending);
    item->pending = g_cancellable_new();
}

/* Also runs when a new watcher replaces an old one (a panel or shell
 * extension restart): every watcher starts empty. */
static void native_sdk_status_item_watcher_appeared(GDBusConnection *connection, const gchar *name, const gchar *owner, gpointer data) {
    (void)connection;
    (void)name;
    (void)owner;
    native_sdk_status_item_t *item = data;
    native_sdk_status_item_cancel_pending(item);
    g_dbus_connection_call(item->bus, NATIVE_SDK_SNI_WATCHER, NATIVE_SDK_SNI_WATCHER_PATH, NATIVE_SDK_SNI_WATCHER, "RegisterStatusNotifierItem",
        g_variant_new("(s)", NATIVE_SDK_SNI_ITEM_PATH), NULL, G_DBUS_CALL_FLAGS_NONE, -1, item->pending, native_sdk_status_item_registered, item);
    native_sdk_status_item_query_host(item);
}

static void native_sdk_status_item_watcher_vanished(GDBusConnection *connection, const gchar *name, gpointer data) {
    (void)connection;
    (void)name;
    native_sdk_status_item_t *item = data;
    native_sdk_status_item_cancel_pending(item);
    native_sdk_status_item_set_state(item, 0, 0, item->visible);
}

static void native_sdk_status_item_watcher_signal(GDBusConnection *connection, const gchar *sender, const gchar *path, const gchar *interface, const gchar *signal, GVariant *parameters, gpointer data) {
    (void)connection;
    (void)sender;
    (void)path;
    (void)interface;
    (void)parameters;
    if (strcmp(signal, "StatusNotifierHostRegistered") == 0 || strcmp(signal, "StatusNotifierHostUnregistered") == 0) {
        native_sdk_status_item_query_host(data);
    }
}

/* ---------------------------------------------------------- lifecycle */

static void native_sdk_status_item_replace_string(char **field, const char *value, size_t len) {
    g_free(*field);
    /* D-Bus rejects a message carrying invalid UTF-8, which would take
     * the whole item down with it. */
    *field = value && len > 0 ? g_utf8_make_valid(value, (gssize)len) : g_strdup("");
}

static void native_sdk_status_item_set_title(native_sdk_status_item_t *item, const char *title, size_t title_len) {
    native_sdk_status_item_replace_string(&item->title, title, title_len);
    native_sdk_status_item_signal(item, NATIVE_SDK_SNI_ITEM_PATH, NATIVE_SDK_SNI_ITEM, "XAyatanaNewLabel", g_variant_new("(ss)", item->title, ""));
    native_sdk_status_item_signal(item, NATIVE_SDK_SNI_ITEM_PATH, NATIVE_SDK_SNI_ITEM, "NewToolTip", NULL);
}

/* Takes ownership of `icon`. The command fields are the caller's to set
 * first: they only matter when a click arrives. */
static void native_sdk_status_item_set_shell(native_sdk_status_item_t *item, GVariant *icon, const char *tooltip, size_t tooltip_len, int visible) {
    g_clear_pointer(&item->icon, g_variant_unref);
    item->icon = icon;
    native_sdk_status_item_replace_string(&item->tooltip, tooltip, tooltip_len);
    native_sdk_status_item_signal(item, NATIVE_SDK_SNI_ITEM_PATH, NATIVE_SDK_SNI_ITEM, "NewIcon", NULL);
    native_sdk_status_item_signal(item, NATIVE_SDK_SNI_ITEM_PATH, NATIVE_SDK_SNI_ITEM, "NewToolTip", NULL);
    if (visible != item->visible) {
        native_sdk_status_item_set_state(item, item->registered, item->host_present, visible);
        native_sdk_status_item_signal(item, NATIVE_SDK_SNI_ITEM_PATH, NATIVE_SDK_SNI_ITEM, "NewStatus", g_variant_new("(s)", native_sdk_status_item_status(item)));
    }
}

static void native_sdk_status_item_free(native_sdk_status_item_t *item) {
    if (!item) return;
    g_cancellable_cancel(item->pending);
    g_clear_object(&item->pending);
    if (item->watch) g_bus_unwatch_name(item->watch);
    if (item->host_signals) g_dbus_connection_signal_unsubscribe(item->bus, item->host_signals);
    if (item->item_object) g_dbus_connection_unregister_object(item->bus, item->item_object);
    if (item->menu_object) g_dbus_connection_unregister_object(item->bus, item->menu_object);
    if (item->bus) g_dbus_connection_close(item->bus, NULL, NULL, NULL);
    g_clear_object(&item->bus);
    native_sdk_status_item_release(item);
}

/* Returns NULL when there is no session bus to serve the item on. With a
 * bus but no watcher the item exists and registers when one appears. */
static native_sdk_status_item_t *native_sdk_status_item_new(uint32_t id, const char *app_id, const char *app_name, const native_sdk_status_item_callbacks_t *callbacks, void *context) {
    static const GDBusInterfaceVTable item_vtable = { native_sdk_status_item_method, native_sdk_status_item_property, NULL, { 0 } };
    static const GDBusInterfaceVTable menu_vtable = { native_sdk_status_item_menu_method, native_sdk_status_item_menu_property, NULL, { 0 } };
    GError *error = NULL;
    char *address = g_dbus_address_get_for_bus_sync(G_BUS_TYPE_SESSION, NULL, &error);
    GDBusConnection *bus = address ? g_dbus_connection_new_for_address_sync(address,
        G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT | G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION, NULL, NULL, &error) : NULL;
    g_free(address);
    if (!bus) {
        g_warning("status item unavailable without a session bus: %s", error ? error->message : "unknown error");
        g_clear_error(&error);
        return NULL;
    }

    native_sdk_status_item_t *item = g_rc_box_new0(native_sdk_status_item_t);
    item->id = id;
    item->callbacks = callbacks;
    item->context = context;
    item->bus = bus;
    item->pending = g_cancellable_new();
    item->visible = 1;
    item->menu_revision = 1;
    item->app_id = g_utf8_make_valid(app_id, -1);
    item->app_name = g_utf8_make_valid(app_name, -1);
    item->title = g_strdup("");
    item->tooltip = g_strdup("");
    item->activation_command = g_strdup("");
    item->alternate_activation_command = g_strdup("");
    item->open_command = g_strdup("");
    item->icon = native_sdk_status_item_pixmaps(NULL);

    GDBusNodeInfo *node = g_dbus_node_info_new_for_xml(native_sdk_status_item_xml, &error);
    if (node) {
        item->item_object = g_dbus_connection_register_object(bus, NATIVE_SDK_SNI_ITEM_PATH, node->interfaces[0], &item_vtable, item, NULL, &error);
        if (item->item_object) item->menu_object = g_dbus_connection_register_object(bus, NATIVE_SDK_SNI_MENU_PATH, node->interfaces[1], &menu_vtable, item, NULL, &error);
        g_dbus_node_info_unref(node);
    }
    if (!item->menu_object) {
        g_warning("status item could not be exported: %s", error ? error->message : "unknown error");
        g_clear_error(&error);
        native_sdk_status_item_free(item);
        return NULL;
    }
    item->host_signals = g_dbus_connection_signal_subscribe(bus, NATIVE_SDK_SNI_WATCHER, NATIVE_SDK_SNI_WATCHER, NULL, NATIVE_SDK_SNI_WATCHER_PATH, NULL,
        G_DBUS_SIGNAL_FLAGS_NONE, native_sdk_status_item_watcher_signal, item, NULL);
    item->watch = g_bus_watch_name_on_connection(bus, NATIVE_SDK_SNI_WATCHER, G_BUS_NAME_WATCHER_FLAGS_NONE,
        native_sdk_status_item_watcher_appeared, native_sdk_status_item_watcher_vanished, item, NULL);
    return item;
}

#endif
