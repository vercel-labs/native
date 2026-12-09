// The Windows host's file dialogs: the shell's IFileOpenDialog and IFileSaveDialog, with
// FOS_PICKFOLDERS for a folder, FOS_ALLOWMULTISELECT for several files, and COMDLG_FILTERSPEC for
// the accept list. A test run's NATIVE_PICKER_FILES answers instead (host/picker-stub.h).
//
// This file is built only for an app that can open a picker (see hostSources in
// compiler/native-host.ts), so an app that never opens one doesn't link it.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shlobj.h>
#include <knownfolders.h>
#include <objbase.h>
#include <objidl.h>
#include <propvarutil.h>
#include <propsys.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "picker-stub.h"

typedef void (*str_cb)(const uint8_t *, size_t);

/** A run of UTF-8 bytes as UTF-16, which is what the Windows text APIs take. */
static wchar_t *picker_utf8_to_utf16(const uint8_t *s, size_t n, size_t *out_len) {
  wchar_t *out = (wchar_t *)malloc((n * 2 + 1) * sizeof(wchar_t));
  if (!out) return NULL;
  int wide = MultiByteToWideChar(CP_UTF8, 0, (const char *)s, (int)n, out, (int)(n * 2));
  if (wide <= 0) { free(out); return NULL; }
  out[wide] = 0;
  if (out_len) *out_len = (size_t)wide;
  return out;
}

/** A run of UTF-16 as UTF-8, with a NUL the caller frees. */
static char *picker_utf16_to_utf8(const wchar_t *s, size_t len, size_t *out_len) {
  int n = len == 0 ? 0 : WideCharToMultiByte(CP_UTF8, 0, s, (int)len, NULL, 0, NULL, NULL);
  if (n == 0 && len > 0) return NULL;
  char *out = (char *)malloc((size_t)n + 1);
  if (!out) return NULL;
  if (n > 0 && WideCharToMultiByte(CP_UTF8, 0, s, (int)len, out, n, NULL, NULL) != n) {
    free(out);
    return NULL;
  }
  out[n] = '\0';
  if (out_len) *out_len = (size_t)n;
  return out;
}

// ---------------------------------------------------------------------------
// File dialogs
//
// The shell's IFileOpenDialog and IFileSaveDialog are the system's file dialogs: FOS_PICKFOLDERS
// makes an open dialog choose a directory, FOS_ALLOWMULTISELECT lets it choose several files,
// and COMDLG_FILTERSPEC is the accept list. A well-known folder from the web's startIn option is
// the dialog's starting folder. A test run's NATIVE_PICKER_FILES answers instead (host/picker-
// stub.h).

/** The folder a picker starts in, or NULL for the dialog's own default. */
static IShellItem *picker_start_item(const uint8_t *start_in, size_t len) {
  if (len == 0 || len >= 64) return NULL;
  char key[64];
  memcpy(key, start_in, len);
  key[len] = '\0';
  KNOWNFOLDERID folder;
  if (strcmp(key, "desktop") == 0) folder = FOLDERID_Desktop;
  else if (strcmp(key, "documents") == 0) folder = FOLDERID_Documents;
  else if (strcmp(key, "downloads") == 0) folder = FOLDERID_Downloads;
  else if (strcmp(key, "music") == 0) folder = FOLDERID_Music;
  else if (strcmp(key, "pictures") == 0) folder = FOLDERID_Pictures;
  else if (strcmp(key, "videos") == 0) folder = FOLDERID_Videos;
  else return NULL;
  PWSTR path = NULL;
  if (FAILED(SHGetKnownFolderPath(folder, 0, NULL, &path)) || path == NULL) return NULL;
  IShellItem *item = NULL;
  SHCreateItemFromParsingName(path, NULL, IID_PPV_ARGS(&item));
  CoTaskMemFree(path);
  return item;
}

/**
 * One extension of an accept list at *at, its bytes and length. The list is NUL-separated and its
 * bytes aren't NUL-terminated, so every read stays inside `len`. NULL at the end of the list.
 */
static const char *picker_next_ext(const uint8_t *extensions, size_t len, size_t *at, size_t *n) {
  while (*at < len) {
    const char *bytes = (const char *)extensions + *at;
    size_t size = 0;
    while (*at + size < len && bytes[size] != '\0') size++;
    *at += size + 1;
    if (size > 0) {
      *n = size;
      return bytes;
    }
  }
  return NULL;
}

/**
 * The dialog's filters: one "Files" entry of the accept list's extensions, and — unless the
 * picker excludes it — an "All Files" entry. `specs` holds at most two entries; the caller frees
 * the pattern and the array after Show(). Returns how many entries it holds (0 for none).
 */
static int picker_filters(const uint8_t *extensions, size_t len, int32_t flags,
                          COMDLG_FILTERSPEC specs[2], wchar_t **pattern_out) {
  specs[0].pszName = L"Files";
  specs[0].pszSpec = L"*.*";
  *pattern_out = NULL;
  // The accept list as one "*.png;*.jpg" pattern, built in UTF-8 and converted once.
  size_t exts = 0;
  size_t bytes = 0;
  size_t at = 0;
  size_t n = 0;
  const char *ext;
  while ((ext = picker_next_ext(extensions, len, &at, &n)) != NULL) {
    exts++;
    bytes += 2 + n + 1;
  }
  int count = 0;
  if (exts > 0 && bytes > 0) {
    char *joined = (char *)malloc(bytes + 1);
    if (joined != NULL) {
      size_t write = 0;
      int first = 1;
      at = 0;
      while ((ext = picker_next_ext(extensions, len, &at, &n)) != NULL) {
        if (!first) joined[write++] = ';';
        joined[write++] = '*';
        joined[write++] = '.';
        memcpy(joined + write, ext, n);
        write += n;
        first = 0;
      }
      size_t wide_len = 0;
      wchar_t *wide = picker_utf8_to_utf16((const uint8_t *)joined, write, &wide_len);
      free(joined);
      if (wide != NULL) {
        *pattern_out = wide;
        specs[0].pszSpec = wide;
        count = 1;
      }
    }
  }
  if ((flags & PICK_EXCLUDE_ALL) == 0 || count == 0) {
    specs[count].pszName = L"All Files";
    specs[count].pszSpec = L"*.*";
    count++;
  }
  return count;
}

/** Hands one chosen path back inside the call. */
static void picker_send_one(IShellItem *item, str_cb cb) {
  if (item == NULL) {
    if (cb != NULL) cb((const uint8_t *)"", 0);
    return;
  }
  PWSTR wide = NULL;
  if (FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &wide)) || wide == NULL) {
    if (cb != NULL) cb((const uint8_t *)"", 0);
    return;
  }
  size_t n = 0;
  char *utf8 = picker_utf16_to_utf8(wide, wcslen(wide), &n);
  CoTaskMemFree(wide);
  if (cb != NULL) cb((const uint8_t *)(utf8 == NULL ? "" : utf8), utf8 == NULL ? 0 : n);
  free(utf8);
}

/** Hands the chosen files back, NUL-separated, in the order the dialog lists them. */
static void picker_send_all(IShellItemArray *items, str_cb cb) {
  if (items == NULL) {
    if (cb != NULL) cb((const uint8_t *)"", 0);
    return;
  }
  DWORD count = 0;
  if (FAILED(items->GetCount(&count)) || count == 0) {
    if (cb != NULL) cb((const uint8_t *)"", 0);
    return;
  }
  // Every path first, so the joined buffer is written once.
  char **paths = (char **)malloc(sizeof(char *) * count);
  size_t *lens = (size_t *)malloc(sizeof(size_t) * count);
  size_t total = 0;
  DWORD kept = 0;
  if (paths != NULL && lens != NULL) {
    for (DWORD i = 0; i < count; i++) {
      IShellItem *item = NULL;
      if (FAILED(items->GetItemAt(i, &item)) || item == NULL) continue;
      PWSTR wide = NULL;
      if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &wide)) && wide != NULL) {
        size_t n = 0;
        char *utf8 = picker_utf16_to_utf8(wide, wcslen(wide), &n);
        CoTaskMemFree(wide);
        if (utf8 != NULL && n > 0) {
          paths[kept] = utf8;
          lens[kept] = n;
          total += n + 1;
          kept++;
        } else {
          free(utf8);
        }
      }
      item->Release();
    }
  }
  uint8_t *out = (uint8_t *)malloc(total > 0 ? total : 1);
  if (out == NULL) {
    if (cb != NULL) cb((const uint8_t *)"", 0);
  } else {
    size_t at = 0;
    for (DWORD i = 0; i < kept; i++) {
      if (at > 0) out[at++] = '\0';
      memcpy(out + at, paths[i], lens[i]);
      at += lens[i];
    }
    if (cb != NULL) cb(out, at);
    free(out);
  }
  if (paths != NULL) for (DWORD i = 0; i < kept; i++) free(paths[i]);
  free(paths);
  free(lens);
}

/** The headless hook's answer, when it has one; 1 when it did (possibly a dismissal). */
static int picker_headless(int max, str_cb cb, int32_t *status) {
  uint8_t *text = NULL;
  size_t len = 0;
  if (!picker_env_paths(max, &text, &len)) return 0;
  if (cb != NULL && text != NULL) cb(text, len);
  free(text);
  *status = len == 0 ? 1 : 0;
  return 1;
}

/** The apartment the dialog runs in: true when Show() may run, with *uninit set if this call
 *  initialized COM and must uninitialize it. */
static bool picker_com(bool *uninit) {
  *uninit = false;
  HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
  if (hr == RPC_E_CHANGED_MODE) return false;
  if (FAILED(hr)) return false;
  *uninit = hr == S_OK;
  return true;
}

extern "C" int32_t host_pick_open(const uint8_t *title, size_t title_len, const uint8_t *extensions,
                       size_t extensions_len, const uint8_t *start_in, size_t start_in_len,
                       int32_t flags, str_cb cb) {
  int32_t status = 0;
  if (picker_headless((flags & PICK_MULTIPLE) != 0 ? -1 : 1, cb, &status)) return status;
  if (GetActiveWindow() == NULL && GetForegroundWindow() == NULL) return 1;
  bool uninit = false;
  if (!picker_com(&uninit)) return 2;
  IFileOpenDialog *dialog = NULL;
  int32_t answer = 2;
  if (SUCCEEDED(CoCreateInstance(CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER,
                                 IID_PPV_ARGS(&dialog)))) {
    DWORD options = 0;
    dialog->GetOptions(&options);
    options |= FOS_FORCEFILESYSTEM;
    if ((flags & PICK_DIRECTORY) != 0) options |= FOS_PICKFOLDERS;
    else options |= FOS_FILEMUSTEXIST;
    if ((flags & PICK_MULTIPLE) != 0 && (flags & PICK_DIRECTORY) == 0) options |= FOS_ALLOWMULTISELECT;
    dialog->SetOptions(options);
    if (title_len > 0) {
      size_t wide_len = 0;
      wchar_t *wide = picker_utf8_to_utf16(title, title_len, &wide_len);
      if (wide != NULL) {
        dialog->SetTitle(wide);
        free(wide);
      }
    }
    COMDLG_FILTERSPEC specs[2];
    wchar_t *pattern = NULL;
    int count = (flags & PICK_DIRECTORY) != 0 ? 0 : picker_filters(extensions, extensions_len, flags, specs, &pattern);
    if (count > 0) dialog->SetFileTypes((UINT)count, specs);
    IShellItem *start = picker_start_item(start_in, start_in_len);
    if (start != NULL) {
      dialog->SetFolder(start);
      start->Release();
    }
    HRESULT shown = dialog->Show(GetActiveWindow());
    if (shown == HRESULT_FROM_WIN32(ERROR_CANCELLED)) {
      answer = 1;
    } else if (SUCCEEDED(shown)) {
      if ((flags & PICK_MULTIPLE) != 0 && (flags & PICK_DIRECTORY) == 0) {
        IShellItemArray *items = NULL;
        if (SUCCEEDED(dialog->GetResults(&items)) && items != NULL) {
          picker_send_all(items, cb);
          items->Release();
          answer = 0;
        }
      } else {
        IShellItem *item = NULL;
        if (SUCCEEDED(dialog->GetResult(&item)) && item != NULL) {
          picker_send_one(item, cb);
          item->Release();
          answer = 0;
        }
      }
    }
    free(pattern);
    dialog->Release();
  }
  if (uninit) CoUninitialize();
  return answer;
}

extern "C" int32_t host_pick_save(const uint8_t *title, size_t title_len, const uint8_t *name, size_t name_len,
                       const uint8_t *extensions, size_t extensions_len, const uint8_t *start_in,
                       size_t start_in_len, str_cb cb) {
  int32_t status = 0;
  if (picker_headless(1, cb, &status)) return status;
  if (GetActiveWindow() == NULL && GetForegroundWindow() == NULL) return 1;
  bool uninit = false;
  if (!picker_com(&uninit)) return 2;
  IFileSaveDialog *dialog = NULL;
  int32_t answer = 2;
  if (SUCCEEDED(CoCreateInstance(CLSID_FileSaveDialog, NULL, CLSCTX_INPROC_SERVER,
                                 IID_PPV_ARGS(&dialog)))) {
    DWORD options = 0;
    dialog->GetOptions(&options);
    options |= FOS_FORCEFILESYSTEM | FOS_OVERWRITEPROMPT;
    dialog->SetOptions(options);
    if (title_len > 0) {
      size_t wide_len = 0;
      wchar_t *wide = picker_utf8_to_utf16(title, title_len, &wide_len);
      if (wide != NULL) {
        dialog->SetTitle(wide);
        free(wide);
      }
    }
    if (name_len > 0) {
      size_t wide_len = 0;
      wchar_t *wide = picker_utf8_to_utf16(name, name_len, &wide_len);
      if (wide != NULL) {
        dialog->SetFileName(wide);
        free(wide);
      }
    }
    COMDLG_FILTERSPEC specs[2];
    wchar_t *pattern = NULL;
    int count = picker_filters(extensions, extensions_len, 0, specs, &pattern);
    if (count > 0) dialog->SetFileTypes((UINT)count, specs);
    // The first accepted extension is the dialog's default, for a name typed without one.
    size_t first_at = 0;
    size_t first_len = 0;
    const char *first = picker_next_ext(extensions, extensions_len, &first_at, &first_len);
    if (first != NULL) {
      size_t wide_len = 0;
      wchar_t *wide = picker_utf8_to_utf16((const uint8_t *)first, first_len, &wide_len);
      if (wide != NULL) {
        dialog->SetDefaultExtension(wide);
        free(wide);
      }
    }
    IShellItem *start = picker_start_item(start_in, start_in_len);
    if (start != NULL) {
      dialog->SetFolder(start);
      start->Release();
    }
    HRESULT shown = dialog->Show(GetActiveWindow());
    if (shown == HRESULT_FROM_WIN32(ERROR_CANCELLED)) {
      answer = 1;
    } else if (SUCCEEDED(shown)) {
      IShellItem *item = NULL;
      if (SUCCEEDED(dialog->GetResult(&item)) && item != NULL) {
        picker_send_one(item, cb);
        item->Release();
        answer = 0;
      }
    }
    free(pattern);
    dialog->Release();
  }
  if (uninit) CoUninitialize();
  return answer;
}

extern "C" int32_t host_pick_dir(const uint8_t *title, size_t title_len, const uint8_t *start_in,
                      size_t start_in_len, str_cb cb) {
  return host_pick_open(title, title_len, NULL, 0, start_in, start_in_len, PICK_DIRECTORY, cb);
}
