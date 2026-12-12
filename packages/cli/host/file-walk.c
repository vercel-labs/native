// A folder walk that never follows a link out of the folder. The runtime calls this for a
// directory upload (webkitdirectory and a dropped folder) with the folder the user chose. Each
// directory is opened without following a link and its entries are read through that open
// directory: a real directory swapped for a link between the stat and the listing cannot make
// the walk read the link's target. Files are re-opened without following a link and their
// identity is checked against the entry that was found before they are reported.
//
// This source is compiled into an app only when the app can use a picker; an app with no file
// features links none of it.

#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <limits.h>

typedef void (*str_cb)(const uint8_t *, size_t);

#define WALK_MAX_DEPTH 64
#define WALK_MAX_FILES 100000

/** Sends one callback value: a kind byte followed by a UTF-8 string. */
static void send_kind(str_cb cb, char kind, const char *text, size_t len) {
  char *buf = (char *)malloc(len + 2);
  if (buf == NULL) return;
  buf[0] = kind;
  if (len > 0) memcpy(buf + 1, text, len);
  buf[len + 1] = '\0';
  cb((const uint8_t *)buf, len + 1);
  free(buf);
}

/** Sends a file's relative path ("f…"), then its size ("s…"). */
static void send_file(str_cb cb, const char *rel, long long size) {
  send_kind(cb, 'f', rel, strlen(rel));
  char num[32];
  int n = snprintf(num, sizeof num, "%lld", size);
  if (n > 0) send_kind(cb, 's', num, (size_t)n);
}

#ifdef _WIN32

#include <windows.h>

/** A UTF-8 run as UTF-16, refusing invalid input. */
static wchar_t *utf8_to_utf16(const uint8_t *s, size_t n) {
  if (n >= (size_t)INT_MAX) return NULL;
  int len = n == 0 ? 0 : MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)s, (int)n, NULL, 0);
  if (len == 0 && n > 0) return NULL;
  wchar_t *out = (wchar_t *)malloc(((size_t)len + 1) * sizeof(wchar_t));
  if (out == NULL) return NULL;
  if (len > 0 && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)s, (int)n, out, len) != len) {
    free(out);
    return NULL;
  }
  out[len] = 0;
  return out;
}

/** A UTF-16 run as UTF-8, each surrogate pair kept together. */
static char *utf16_to_utf8(const wchar_t *s, size_t len, size_t *out_len) {
  if (len >= (size_t)INT_MAX) return NULL;
  int n = len == 0 ? 0 : WideCharToMultiByte(CP_UTF8, 0, s, (int)len, NULL, 0, NULL, NULL);
  if (n == 0 && len > 0) return NULL;
  char *out = (char *)malloc((size_t)n + 1);
  if (out == NULL) return NULL;
  if (n > 0 && WideCharToMultiByte(CP_UTF8, 0, s, (int)len, out, n, NULL, NULL) != n) {
    free(out);
    return NULL;
  }
  out[n] = '\0';
  if (out_len != NULL) *out_len = (size_t)n;
  return out;
}

typedef struct {
  wchar_t *name;
  char *utf8;
  DWORD attributes;
  long long size;
} WalkEntry;

static int cmp_entry(const void *a, const void *b) {
  const WalkEntry *x = (const WalkEntry *)a;
  const WalkEntry *y = (const WalkEntry *)b;
  return strcmp(x->utf8, y->utf8);
}

static void free_entries(WalkEntry *entries, size_t n) {
  for (size_t i = 0; i < n; i++) {
    free(entries[i].name);
    free(entries[i].utf8);
  }
  free(entries);
}

/** Opens a directory or file by name without following a reparse point at its end. Answers a
 *  handle, or INVALID_HANDLE_VALUE for a link, a missing entry or a different object. */
static HANDLE open_no_reparse(const wchar_t *path, DWORD access, int directory) {
  DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT | (directory ? FILE_FLAG_BACKUP_SEMANTICS : 0);
  // No FILE_SHARE_DELETE: while this handle is held another process cannot rename the entry,
  // so the path cannot be swapped for a junction between the check and the enumeration.
  HANDLE h = CreateFileW(path, access, FILE_SHARE_READ | FILE_SHARE_WRITE,
    NULL, OPEN_EXISTING, flags, NULL);
  if (h == INVALID_HANDLE_VALUE) return h;
  FILE_ATTRIBUTE_TAG_INFO info;
  if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &info, sizeof info) || info.ReparseTag != 0) {
    CloseHandle(h);
    return INVALID_HANDLE_VALUE;
  }
  return h;
}

static void walk_win(const wchar_t *dir, const char *prefix, int depth, str_cb cb, int *count) {
  if (depth > WALK_MAX_DEPTH || *count >= WALK_MAX_FILES) return;
  size_t dir_len = wcslen(dir);
  wchar_t *pattern = (wchar_t *)malloc((dir_len + 3) * sizeof(wchar_t));
  if (pattern == NULL) return;
  memcpy(pattern, dir, dir_len * sizeof(wchar_t));
  pattern[dir_len] = L'\\';
  pattern[dir_len + 1] = L'*';
  pattern[dir_len + 2] = 0;

  WIN32_FIND_DATAW data;
  HANDLE find = FindFirstFileExW(pattern, FindExInfoBasic, &data, FindExSearchNameMatch, NULL,
    FIND_FIRST_EX_LARGE_FETCH);
  free(pattern);
  if (find == INVALID_HANDLE_VALUE) return;

  WalkEntry *entries = NULL;
  size_t n = 0, cap = 0;
  do {
    if (wcscmp(data.cFileName, L".") == 0 || wcscmp(data.cFileName, L"..") == 0 ||
        wcscmp(data.cFileName, L".DS_Store") == 0) continue;
    if ((data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) continue;
    if (n == cap) {
      size_t next = cap == 0 ? 32 : cap * 2;
      WalkEntry *grown = (WalkEntry *)realloc(entries, next * sizeof(WalkEntry));
      if (grown == NULL) break;
      entries = grown;
      cap = next;
    }
    size_t name_len = wcslen(data.cFileName);
    wchar_t *name = (wchar_t *)malloc((name_len + 1) * sizeof(wchar_t));
    char *utf8 = utf16_to_utf8(data.cFileName, name_len, NULL);
    if (name == NULL || utf8 == NULL) {
      free(name);
      free(utf8);
      continue;
    }
    memcpy(name, data.cFileName, (name_len + 1) * sizeof(wchar_t));
    entries[n].name = name;
    entries[n].utf8 = utf8;
    entries[n].attributes = data.dwFileAttributes;
    entries[n].size = ((long long)data.nFileSizeHigh << 32) | data.nFileSizeLow;
    n++;
  } while (FindNextFileW(find, &data));
  FindClose(find);
  qsort(entries, n, sizeof(WalkEntry), cmp_entry);

  for (size_t i = 0; i < n && *count < WALK_MAX_FILES; i++) {
    WalkEntry *entry = &entries[i];
    size_t child_len = dir_len + 1 + wcslen(entry->name);
    wchar_t *child = (wchar_t *)malloc((child_len + 1) * sizeof(wchar_t));
    if (child == NULL) continue;
    memcpy(child, dir, dir_len * sizeof(wchar_t));
    child[dir_len] = L'\\';
    memcpy(child + dir_len + 1, entry->name, (wcslen(entry->name) + 1) * sizeof(wchar_t));

    size_t rel_len = strlen(prefix) + (prefix[0] == '\0' ? 0 : 1) + strlen(entry->utf8);
    char *rel = (char *)malloc(rel_len + 1);
    if (rel == NULL) {
      free(child);
      continue;
    }
    if (prefix[0] == '\0') memcpy(rel, entry->utf8, strlen(entry->utf8) + 1);
    else {
      size_t p = strlen(prefix);
      memcpy(rel, prefix, p);
      rel[p] = '/';
      memcpy(rel + p + 1, entry->utf8, strlen(entry->utf8) + 1);
    }

    if ((entry->attributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
      HANDLE held = open_no_reparse(child, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, 1);
      if (held != INVALID_HANDLE_VALUE) {
        walk_win(child, rel, depth + 1, cb, count);
        CloseHandle(held);
      }
    } else {
      HANDLE held = open_no_reparse(child, FILE_READ_ATTRIBUTES, 0);
      if (held != INVALID_HANDLE_VALUE) {
        FILE_STANDARD_INFO info;
        if (GetFileInformationByHandleEx(held, FileStandardInfo, &info, sizeof info) &&
            !info.Directory && info.EndOfFile.QuadPart >= 0 && info.EndOfFile.QuadPart <= 0x7fffffffLL) {
          send_file(cb, rel, (long long)info.EndOfFile.QuadPart);
          (*count)++;
        }
        CloseHandle(held);
      }
    }
    free(rel);
    free(child);
  }
  free_entries(entries, n);
}

void host_dir_walk(const uint8_t *path, size_t n, str_cb cb) {
  char *name = (char *)malloc(n + 1);
  if (name == NULL) return;
  memcpy(name, path, n);
  name[n] = '\0';
  wchar_t *wide = utf8_to_utf16((const uint8_t *)name, n);
  free(name);
  if (wide == NULL) return;
  HANDLE held = open_no_reparse(wide, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, 1);
  if (held != INVALID_HANDLE_VALUE) {
    int count = 0;
    walk_win(wide, "", 0, cb, &count);
    CloseHandle(held);
  }
  free(wide);
}

#else

#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef O_CLOEXEC
#define O_CLOEXEC 0
#endif

static int cmp_name(const void *a, const void *b) {
  const char *const *x = (const char *const *)a;
  const char *const *y = (const char *const *)b;
  return strcmp(*x, *y);
}

static void walk_fd(int fd, const char *prefix, int depth, str_cb cb, int *count) {
  if (depth > WALK_MAX_DEPTH || *count >= WALK_MAX_FILES) return;
  int scan = dup(fd);
  DIR *dir = scan < 0 ? NULL : fdopendir(scan);
  if (dir == NULL) {
    if (scan >= 0) close(scan);
    return;
  }
  char **names = NULL;
  size_t n = 0, cap = 0;
  struct dirent *entry;
  while ((entry = readdir(dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0 ||
        strcmp(entry->d_name, ".DS_Store") == 0) continue;
    if (n == cap) {
      size_t next = cap == 0 ? 32 : cap * 2;
      char **grown = (char **)realloc(names, next * sizeof(char *));
      if (grown == NULL) break;
      names = grown;
      cap = next;
    }
    names[n] = strdup(entry->d_name);
    if (names[n] == NULL) break;
    n++;
  }
  closedir(dir);
  qsort(names, n, sizeof(char *), cmp_name);

  for (size_t i = 0; i < n && *count < WALK_MAX_FILES; i++) {
    const char *name = names[i];
    struct stat found;
    if (fstatat(fd, name, &found, AT_SYMLINK_NOFOLLOW) != 0) continue;
    if (S_ISLNK(found.st_mode)) continue;
    size_t name_len = strlen(name);
    size_t prefix_len = strlen(prefix);
    size_t rel_len = prefix_len + (prefix_len == 0 ? 0 : 1) + name_len;
    char *rel = (char *)malloc(rel_len + 1);
    if (rel == NULL) continue;
    if (prefix_len == 0) memcpy(rel, name, name_len + 1);
    else {
      memcpy(rel, prefix, prefix_len);
      rel[prefix_len] = '/';
      memcpy(rel + prefix_len + 1, name, name_len + 1);
    }
    if (S_ISDIR(found.st_mode)) {
      int child = openat(fd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (child >= 0) {
        walk_fd(child, rel, depth + 1, cb, count);
        close(child);
      }
    } else if (S_ISREG(found.st_mode)) {
      // Open the file without following a link and check that it is the entry fstatat saw: a
      // file swapped for a link between the two calls is refused. O_NONBLOCK makes an open on a
      // FIFO return at once instead of waiting for a writer; the fstat below then rejects it as
      // not a regular file.
      int file = openat(fd, name, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
      if (file >= 0) {
        struct stat opened;
        if (fstat(file, &opened) == 0 && S_ISREG(opened.st_mode) &&
            opened.st_dev == found.st_dev && opened.st_ino == found.st_ino) {
          send_file(cb, rel, (long long)opened.st_size);
          (*count)++;
        }
        close(file);
      }
    }
    free(rel);
  }
  for (size_t i = 0; i < n; i++) free(names[i]);
  free(names);
}

void host_dir_walk(const uint8_t *path, size_t n, str_cb cb) {
  char *name = (char *)malloc(n + 1);
  if (name == NULL) return;
  memcpy(name, path, n);
  name[n] = '\0';
  int fd = open(name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  free(name);
  if (fd < 0) return;
  int count = 0;
  walk_fd(fd, "", 0, cb, &count);
  close(fd);
}

#endif
