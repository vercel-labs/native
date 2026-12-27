// The macOS host's file dialogs: NSOpenPanel and NSSavePanel, with the accept list as the
// panel's allowed content types and a well-known folder as its start. A user's choice in a panel
// is the scoped access a sandboxed app gets without a TCC prompt. A test run's
// NATIVE_PICKER_FILES answers instead (host/picker-stub.h).
//
// This file is built only for an app that can open a picker (see hostSources in
// compiler/native-host.ts), so an app that never opens one doesn't link it.

#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <Foundation/Foundation.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "picker-stub.h"

typedef void (*text_cb)(const uint8_t *, size_t);

static NSString *picker_str(const uint8_t *s, size_t n) {
  NSString *str = [[NSString alloc] initWithBytes:s length:n encoding:NSUTF8StringEncoding];
  return str ? str : @"";
}

// ---------------------------------------------------------------------------
// File dialogs
//
// NSOpenPanel and NSSavePanel are the system's own file dialogs, and a user's choice in one is
// the scoped access a sandboxed app gets without a TCC prompt. A well-known folder from the
// web's startIn option is the panel's starting directory, and an accept list is its allowed
// content types. A test run's NATIVE_PICKER_FILES answers instead (host/picker-stub.h).

/** The folder a picker starts in, or nil for the panel's own default. */
static NSURL *picker_start_url(const uint8_t *start_in, size_t len) {
  if (len == 0) return nil;
  NSString *key = picker_str(start_in, len);
  NSSearchPathDirectory which;
  if ([key isEqualToString:@"desktop"]) which = NSDesktopDirectory;
  else if ([key isEqualToString:@"documents"]) which = NSDocumentDirectory;
  else if ([key isEqualToString:@"downloads"]) which = NSDownloadsDirectory;
  else if ([key isEqualToString:@"music"]) which = NSMusicDirectory;
  else if ([key isEqualToString:@"pictures"]) which = NSPicturesDirectory;
  else if ([key isEqualToString:@"videos"]) which = NSMoviesDirectory;
  else return nil;
  NSArray<NSString *> *dirs = NSSearchPathForDirectoriesInDomains(which, NSUserDomainMask, YES);
  if (dirs.count == 0) return nil;
  return [NSURL fileURLWithPath:dirs[0] isDirectory:YES];
}

/** The content types an accept list's bare extensions name. The list is NUL-separated and its
 *  bytes aren't NUL-terminated, so every read stays inside `len`. */
static NSArray<UTType *> *picker_types(const uint8_t *extensions, size_t len) {
  NSMutableArray<UTType *> *types = [NSMutableArray array];
  size_t at = 0;
  while (at < len) {
    const char *name = (const char *)extensions + at;
    size_t n = 0;
    while (at + n < len && name[n] != '\0') n++;
    if (n > 0) {
      NSString *ext = [[NSString alloc] initWithBytes:name length:n encoding:NSUTF8StringEncoding];
      UTType *type = ext == nil ? nil : [UTType typeWithFilenameExtension:ext];
      if (type != nil && ![types containsObject:type]) [types addObject:type];
    }
    at += n + 1;
  }
  return types;
}

/** Hands the chosen files' absolute paths to the runtime, NUL-separated. */
static void picker_send(NSArray<NSURL *> *urls, text_cb cb) {
  size_t total = 0;
  for (NSURL *url in urls) {
    const char *p = url.path.UTF8String;
    if (p != NULL && p[0] != '\0') total += strlen(p) + 1;
  }
  uint8_t *out = (uint8_t *)malloc(total > 0 ? total : 1);
  if (out == NULL) {
    if (cb != NULL) cb((const uint8_t *)"", 0);
    return;
  }
  size_t at = 0;
  for (NSURL *url in urls) {
    const char *p = url.path.UTF8String;
    if (p == NULL || p[0] == '\0') continue;
    size_t n = strlen(p);
    if (at > 0) out[at++] = '\0';
    memcpy(out + at, p, n);
    at += n;
  }
  if (cb != NULL) cb(out, at);
  free(out);
}

/** The headless hook's answer, when it has one; 1 when it did (possibly a dismissal). */
static int picker_headless(int max, text_cb cb, int32_t *status) {
  uint8_t *text = NULL;
  size_t len = 0;
  if (!picker_env_paths(max, &text, &len)) return 0;
  if (cb != NULL && text != NULL) cb(text, len);
  free(text);
  *status = len == 0 ? 1 : 0;
  return 1;
}

int32_t host_pick_open(const uint8_t *title, size_t title_len, const uint8_t *extensions,
                       size_t extensions_len, const uint8_t *start_in, size_t start_in_len,
                       int32_t flags, text_cb cb) {
  int32_t status = 0;
  if (picker_headless((flags & PICK_MULTIPLE) != 0 ? -1 : 1, cb, &status)) return status;
  // A headless run has no window to hang a sheet on, and nothing to pick with.
  if ([NSApp keyWindow] == nil && [NSApp mainWindow] == nil) return 1;
  @autoreleasepool {
    BOOL wantsDir = (flags & PICK_DIRECTORY) != 0;
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    NSString *t = picker_str(title, title_len);
    if (t.length > 0) panel.message = t;
    panel.canChooseFiles = !wantsDir;
    panel.canChooseDirectories = wantsDir;
    panel.canCreateDirectories = wantsDir;
    panel.allowsMultipleSelection = !wantsDir && (flags & PICK_MULTIPLE) != 0;
    panel.resolvesAliases = YES;
    if (!wantsDir) {
      NSArray<UTType *> *types = picker_types(extensions, extensions_len);
      if (types.count > 0) panel.allowedContentTypes = types;
    }
    NSURL *start = picker_start_url(start_in, start_in_len);
    if (start != nil) panel.directoryURL = start;
    if ([panel runModal] != NSModalResponseOK) return 1;
    picker_send(panel.URLs, cb);
  }
  return 0;
}

int32_t host_pick_save(const uint8_t *title, size_t title_len, const uint8_t *name, size_t name_len,
                       const uint8_t *extensions, size_t extensions_len, const uint8_t *start_in,
                       size_t start_in_len, text_cb cb) {
  int32_t status = 0;
  if (picker_headless(1, cb, &status)) return status;
  if ([NSApp keyWindow] == nil && [NSApp mainWindow] == nil) return 1;
  @autoreleasepool {
    NSSavePanel *panel = [NSSavePanel savePanel];
    NSString *t = picker_str(title, title_len);
    if (t.length > 0) panel.message = t;
    NSString *suggested = picker_str(name, name_len);
    if (suggested.length > 0) panel.nameFieldStringValue = suggested;
    NSArray<UTType *> *types = picker_types(extensions, extensions_len);
    if (types.count > 0) panel.allowedContentTypes = types;
    NSURL *start = picker_start_url(start_in, start_in_len);
    if (start != nil) panel.directoryURL = start;
    if ([panel runModal] != NSModalResponseOK) return 1;
    NSURL *url = panel.URL;
    if (url == nil) return 1;
    picker_send([NSArray arrayWithObject:url], cb);
  }
  return 0;
}

int32_t host_pick_dir(const uint8_t *title, size_t title_len, const uint8_t *start_in,
                      size_t start_in_len, text_cb cb) {
  int32_t status = 0;
  if (picker_headless(1, cb, &status)) return status;
  if ([NSApp keyWindow] == nil && [NSApp mainWindow] == nil) return 1;
  @autoreleasepool {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    NSString *t = picker_str(title, title_len);
    if (t.length > 0) panel.message = t;
    panel.canChooseFiles = NO;
    panel.canChooseDirectories = YES;
    panel.canCreateDirectories = YES;
    panel.allowsMultipleSelection = NO;
    panel.prompt = @"Choose";
    NSURL *start = picker_start_url(start_in, start_in_len);
    if (start != nil) panel.directoryURL = start;
    if ([panel runModal] != NSModalResponseOK) return 1;
    picker_send(panel.URLs, cb);
  }
  return 0;
}
