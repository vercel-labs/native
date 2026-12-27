// The headless Linux host's file dialogs: this host has no window, so it has no dialog of its
// own to show, and the headless hook (host/picker-stub.h) is the whole picker. With
// NATIVE_PICKER_FILES unset, every picker answers as a dismissed dialog. A windowed Linux host
// (xdg-desktop-portal over libdbus-1) plugs in where these three functions are.
//
// This file is built only for an app that can open a picker (see hostSources in
// compiler/native-host.ts): a build that never opens one doesn't link it, so it pays nothing for
// it.

#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include "picker-stub.h"

typedef void (*str_cb)(const uint8_t *, size_t);

// ---------------------------------------------------------------------------
// File dialogs
//
// This host has no window, so it has no dialog of its own to show: the headless hook is the
// whole picker here. NATIVE_PICKER_FILES names what a picker chooses (host/picker-stub.h); with
// it unset, every picker answers as a dismissed dialog. A windowed Linux host (xdg-desktop-
// portal over libdbus-1) plugs in where these three functions are.

/** The chosen paths, or the dismissal the hook names. */
static int32_t picker_answer(int max, str_cb cb) {
  uint8_t *text = NULL;
  size_t len = 0;
  if (!picker_env_paths(max, &text, &len)) return 1;
  if (cb != NULL && text != NULL) cb(text, len);
  free(text);
  return len == 0 ? 1 : 0;
}

int32_t host_pick_open(const uint8_t *title, size_t title_len, const uint8_t *extensions,
                       size_t extensions_len, const uint8_t *start_in, size_t start_in_len,
                       int32_t flags, str_cb cb) {
  (void)title; (void)title_len; (void)extensions; (void)extensions_len;
  (void)start_in; (void)start_in_len;
  return picker_answer((flags & PICK_MULTIPLE) != 0 ? -1 : 1, cb);
}

int32_t host_pick_save(const uint8_t *title, size_t title_len, const uint8_t *name, size_t name_len,
                       const uint8_t *extensions, size_t extensions_len, const uint8_t *start_in,
                       size_t start_in_len, str_cb cb) {
  (void)title; (void)title_len; (void)name; (void)name_len;
  (void)extensions; (void)extensions_len; (void)start_in; (void)start_in_len;
  return picker_answer(1, cb);
}

int32_t host_pick_dir(const uint8_t *title, size_t title_len, const uint8_t *start_in,
                      size_t start_in_len, str_cb cb) {
  (void)title; (void)title_len; (void)start_in; (void)start_in_len;
  return picker_answer(1, cb);
}
