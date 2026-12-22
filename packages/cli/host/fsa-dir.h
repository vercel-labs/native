// A folder a page holds through the File System Access API, as the operating system names it: a
// descriptor of the folder itself, never the path string it was opened by. Every child an
// operation reaches is opened from that descriptor (openat on the POSIX hosts, the handle's own
// current path on Windows) and without following a link, so a folder or any of its ancestors
// replaced by a link after the user chose it cannot make an enumeration, a read or a write land
// in a folder nobody chose.
//
// A descriptor pins the inode it was opened on: a rename or a replacement of the name leaves it
// naming the same folder. Each opening also answers the folder's identity (device and inode on
// the POSIX hosts, volume and file index on Windows) as text the runtime keeps, so an entry that
// was swapped for a different one is refused rather than followed.
//
// The statuses below are the conditions Chrome reports as DOMExceptions; the runtime maps them to
// the names it raises, so the mapping of errno to a name lives here, once, beside the calls that
// see it.

#ifndef NATIVE_FSA_DIR_H
#define NATIVE_FSA_DIR_H

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/** Receives bytes or one entry of a folder: the caller copies them before returning. */
typedef void (*fsa_cb)(const uint8_t *data, size_t len);

/** The entry was opened or the operation finished. */
#define FSA_OK 0
/** Nothing at the name (NotFoundError). */
#define FSA_NOT_FOUND 1
/** An entry of the other type (TypeMismatchError). */
#define FSA_TYPE 2
/** The entry is there and may not be made or removed (InvalidModificationError). */
#define FSA_EXISTS 3
/** The operation was refused by the system (NotAllowedError). */
#define FSA_DENIED 4
/** The entry is no longer the one the handle was made for. */
#define FSA_CHANGED 5
/** Anything else: a device error, a full disk, no descriptors left. */
#define FSA_FAILED 6

/** How much of an identity string is kept: "dev:ino" in decimal, well under this. */
#define FSA_ID_CAP 64

// The interface each host implements, and the contract both share:
//
//   fsa_open_dir(path, &fd, id, cap)        the folder at a path, without following a link at its
//                                           last segment; answers its identity
//   fsa_open_entry(fd, name, dir, &fd, …)   a child of an open folder, without following a link
//   fsa_stat_entry(fd, name, &kind, …)      a child's kind ('f', 'd', 'l' for a link, 'o' for
//                                           anything else), identity, size and time
//   fsa_list(fd, cb)                        each regular file and folder under a folder, as
//                                           "kind identity name"
//   fsa_mkdir(fd, name)                     a folder under an open folder
//   fsa_create(fd, name, &fd, id, cap)      a file under an open folder, made exclusively
//   fsa_read(fd, name, identity, cb)        a file's bytes, refused unless it is the entry the
//                                           identity names
//   fsa_write(fd, name, partial, identity, bytes)
//                                           an entry's bytes, through a sibling made exclusively
//                                           and renamed over it, refused unless it is the entry the
//                                           identity names ("" for one that may not exist yet)
//   fsa_remove(fd, name, recursive)         an entry, and with `recursive` a folder's contents
//   fsa_close(fd)                           the descriptor
//
// Every fd handed to these is one of the host's own, opened by fsa_open_dir or fsa_open_entry, and
// the caller closes it.

/** A single path segment: not empty, not "." or "..", and no separator of either platform. An
 *  entry name is one segment by definition, so a name that is not one is never resolved. */
static int fsa_name_ok(const char *name) {
  if (name == NULL) return 0;
  size_t n = strlen(name);
  if (n == 0) return 0;
  if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return 0;
  return strchr(name, '/') == NULL && strchr(name, '\\') == NULL;
}

#ifdef _WIN32

#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <sys/stat.h>

static void fsa_close(int fd);
static int fsa_remove_tree(const wchar_t *path, int depth);

/** A UTF-8 run as UTF-16, refusing invalid input. */
static wchar_t *fsa_utf8_to_utf16(const uint8_t *s, size_t n, size_t *out_len) {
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
  if (out_len != NULL) *out_len = (size_t)len;
  return out;
}

/** A UTF-16 run as UTF-8, each surrogate pair kept together. */
static char *fsa_utf16_to_utf8(const wchar_t *s, size_t len, size_t *out_len) {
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

/** The identity of an open entry: its volume's serial number and its file index. */
static void fsa_win_id(HANDLE h, char *id, size_t cap) {
  BY_HANDLE_FILE_INFORMATION info;
  if (id == NULL || cap == 0) return;
  id[0] = '\0';
  if (!GetFileInformationByHandle(h, &info)) return;
  snprintf(id, cap, "%lu:%llu", (unsigned long)info.dwVolumeSerialNumber,
           ((unsigned long long)info.nFileIndexHigh << 32) | (unsigned long long)info.nFileIndexLow);
}

/** How long ago an entry was written, in milliseconds since the epoch, as a File reports it. */
static double fsa_win_mtime(const FILETIME *written) {
  ULARGE_INTEGER t;
  t.LowPart = written->dwLowDateTime;
  t.HighPart = written->dwHighDateTime;
  // 100-nanosecond intervals since 1601-01-01, to milliseconds since 1970-01-01.
  return (double)t.QuadPart / 10000.0 - 11644473600000.0;
}

/** The path an open directory names now: its handle's own, so a rename of the name it was opened
 *  by since then is already in the answer, and the string the runtime holds is never resolved. */
static wchar_t *fsa_win_path(HANDLE h) {
  DWORD cap = 512;
  for (int attempt = 0; attempt < 4; attempt++) {
    wchar_t *buf = (wchar_t *)malloc((size_t)cap * sizeof(wchar_t));
    if (buf == NULL) return NULL;
    DWORD n = GetFinalPathNameByHandleW(h, buf, cap, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (n == 0) { free(buf); return NULL; }
    if (n < cap) {
      // The answer is a "\\?\" path; the Win32 form of it is what the other calls take, and a
      // "\\?\UNC\server\share" becomes "\\server\share".
      wchar_t *kept;
      if (wcsncmp(buf, L"\\\\?\\UNC\\", 8) == 0) {
        size_t rest = wcslen(buf + 8);
        kept = (wchar_t *)malloc((rest + 3) * sizeof(wchar_t));
        if (kept != NULL) {
          kept[0] = L'\\'; kept[1] = L'\\';
          memcpy(kept + 2, buf + 8, (rest + 1) * sizeof(wchar_t));
        }
      } else if (wcsncmp(buf, L"\\\\?\\", 4) == 0) {
        size_t rest = wcslen(buf + 4);
        kept = (wchar_t *)malloc((rest + 1) * sizeof(wchar_t));
        if (kept != NULL) memcpy(kept, buf + 4, (rest + 1) * sizeof(wchar_t));
      } else {
        kept = buf;
        buf = NULL;
      }
      free(buf);
      return kept;
    }
    free(buf);
    cap = n + 1;
  }
  return NULL;
}

/** A directory's current path with one entry name after it, as the Win32 calls take it. */
static wchar_t *fsa_win_child(HANDLE dir, const char *name) {
  if (!fsa_name_ok(name)) return NULL;
  size_t name_len = 0;
  wchar_t *wide = fsa_utf8_to_utf16((const uint8_t *)name, strlen(name), &name_len);
  if (wide == NULL) return NULL;
  wchar_t *dir_path = fsa_win_path(dir);
  if (dir_path == NULL) { free(wide); return NULL; }
  size_t dir_len = wcslen(dir_path);
  wchar_t *joined = (wchar_t *)malloc((dir_len + 1 + name_len + 1) * sizeof(wchar_t));
  if (joined != NULL) {
    memcpy(joined, dir_path, dir_len * sizeof(wchar_t));
    joined[dir_len] = L'\\';
    memcpy(joined + dir_len + 1, wide, (name_len + 1) * sizeof(wchar_t));
  }
  free(dir_path);
  free(wide);
  return joined;
}

/** Opens an entry by path without following a reparse point at its end. `directory` asks for a
 *  folder's handle, which needs the backup semantics flag. No FILE_SHARE_DELETE: while the handle
 *  is held the entry cannot be renamed or replaced, so the name cannot be swapped under it.
 *  `reparse` is set when the name is a link or a junction. */
static HANDLE fsa_win_open_path(const wchar_t *path, int directory, int *reparse) {
  if (reparse != NULL) *reparse = 0;
  DWORD access = directory ? (FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
                           : (GENERIC_READ | FILE_READ_ATTRIBUTES);
  DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT | (directory ? FILE_FLAG_BACKUP_SEMANTICS : 0);
  HANDLE h = CreateFileW(path, access, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, flags, NULL);
  if (h == INVALID_HANDLE_VALUE) return h;
  FILE_ATTRIBUTE_TAG_INFO attributes;
  if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &attributes, sizeof attributes) ||
      attributes.ReparseTag != 0) {
    if (reparse != NULL && attributes.ReparseTag != 0) *reparse = 1;
    CloseHandle(h);
    return INVALID_HANDLE_VALUE;
  }
  return h;
}

/** The directory an fd names, or INVALID_HANDLE_VALUE. */
static HANDLE fsa_win_dir(int fd) {
  if (fd < 0) return INVALID_HANDLE_VALUE;
  intptr_t raw = _get_osfhandle(fd);
  return raw == -1 ? INVALID_HANDLE_VALUE : (HANDLE)raw;
}

/** The status a failed Win32 call maps to. */
static int fsa_win_status(DWORD error) {
  switch (error) {
    case ERROR_FILE_NOT_FOUND:
    case ERROR_PATH_NOT_FOUND:
    case ERROR_INVALID_NAME:
      return FSA_NOT_FOUND;
    case ERROR_ALREADY_EXISTS:
    case ERROR_FILE_EXISTS:
    case ERROR_DIR_NOT_EMPTY:
      return FSA_EXISTS;
    case ERROR_ACCESS_DENIED:
    case ERROR_SHARING_VIOLATION:
    case ERROR_PRIVILEGE_NOT_HELD:
      return FSA_DENIED;
    default:
      return FSA_FAILED;
  }
}

/** Answers an fd for a handle, or -1. The fd owns the handle: fsa_close closes both. */
static int fsa_win_fd(HANDLE h) {
  int fd = _open_osfhandle((intptr_t)h, _O_RDONLY | _O_BINARY);
  if (fd < 0) CloseHandle(h);
  return fd;
}

static int fsa_open_dir(const char *path, int *fd_out, char *id, size_t id_cap) {
  if (fd_out != NULL) *fd_out = -1;
  if (id != NULL && id_cap > 0) id[0] = '\0';
  if (path == NULL) return FSA_NOT_FOUND;
  wchar_t *wide = fsa_utf8_to_utf16((const uint8_t *)path, strlen(path), NULL);
  if (wide == NULL) return FSA_NOT_FOUND;
  int reparse = 0;
  HANDLE h = fsa_win_open_path(wide, 1, &reparse);
  free(wide);
  if (h == INVALID_HANDLE_VALUE) {
    // A link at the name is not the folder a handle was made for: the runtime refuses it as a
    // folder that is no longer there, as it refuses one that changed.
    if (reparse) return FSA_NOT_FOUND;
    DWORD error = GetLastError();
    return error == ERROR_ACCESS_DENIED ? FSA_DENIED : fsa_win_status(error);
  }
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(h, &info) || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
    CloseHandle(h);
    return FSA_TYPE;
  }
  fsa_win_id(h, id, id_cap);
  int fd = fsa_win_fd(h);
  if (fd < 0) return FSA_FAILED;
  if (fd_out != NULL) *fd_out = fd;
  else _close(fd);
  return FSA_OK;
}

static int fsa_open_entry(int dirfd, const char *name, int directory, int *fd_out, char *id, size_t id_cap) {
  if (fd_out != NULL) *fd_out = -1;
  if (id != NULL && id_cap > 0) id[0] = '\0';
  HANDLE dir = fsa_win_dir(dirfd);
  if (dir == INVALID_HANDLE_VALUE) return FSA_FAILED;
  wchar_t *child = fsa_win_child(dir, name);
  if (child == NULL) return FSA_NOT_FOUND;
  HANDLE h = fsa_win_open_path(child, directory, NULL);
  free(child);
  if (h == INVALID_HANDLE_VALUE) {
    DWORD error = GetLastError();
    if (error == ERROR_ACCESS_DENIED && !directory) {
      // A reparse point, or an entry that may not be read: a link is not an entry a page sees.
      return FSA_NOT_FOUND;
    }
    return error == ERROR_ACCESS_DENIED ? FSA_DENIED : fsa_win_status(error);
  }
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(h, &info) ||
      directory ? (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0
                : ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ||
                   (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)) {
    CloseHandle(h);
    return FSA_TYPE;
  }
  fsa_win_id(h, id, id_cap);
  int fd = fsa_win_fd(h);
  if (fd < 0) return FSA_FAILED;
  if (fd_out != NULL) *fd_out = fd;
  else _close(fd);
  return FSA_OK;
}

/** An entry's kind, identity, size and time, from a path opened without following a reparse point
 *  at its end: a link answers 'l', a folder 'd', a regular file 'f', anything else 'o'. */
static int fsa_win_inspect(const wchar_t *path, char *kind, char *id, size_t id_cap,
                           unsigned long long *size, double *mtime_ms) {
  HANDLE h = CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                         OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (h == INVALID_HANDLE_VALUE) return fsa_win_status(GetLastError());
  FILE_ATTRIBUTE_TAG_INFO attributes;
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &attributes, sizeof attributes) ||
      !GetFileInformationByHandle(h, &info)) {
    CloseHandle(h);
    return FSA_FAILED;
  }
  if (kind != NULL) {
    if (attributes.ReparseTag != 0) *kind = 'l';
    else if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) *kind = 'd';
    else *kind = 'f';
  }
  if (size != NULL) *size = ((unsigned long long)info.nFileSizeHigh << 32) | (unsigned long long)info.nFileSizeLow;
  if (mtime_ms != NULL) *mtime_ms = fsa_win_mtime(&info.ftLastWriteTime);
  fsa_win_id(h, id, id_cap);
  CloseHandle(h);
  return FSA_OK;
}

static int fsa_stat_entry(int dirfd, const char *name, char *kind, char *id, size_t id_cap,
                          unsigned long long *size, double *mtime_ms) {
  if (kind != NULL) *kind = 'o';
  if (id != NULL && id_cap > 0) id[0] = '\0';
  if (size != NULL) *size = 0;
  if (mtime_ms != NULL) *mtime_ms = 0;
  HANDLE dir = fsa_win_dir(dirfd);
  if (dir == INVALID_HANDLE_VALUE) return FSA_FAILED;
  wchar_t *child = fsa_win_child(dir, name);
  if (child == NULL) return FSA_NOT_FOUND;
  int status = fsa_win_inspect(child, kind, id, id_cap, size, mtime_ms);
  free(child);
  return status;
}

static int fsa_list(int dirfd, fsa_cb cb) {
  HANDLE dir = fsa_win_dir(dirfd);
  if (dir == INVALID_HANDLE_VALUE) return FSA_FAILED;
  wchar_t *dir_path = fsa_win_path(dir);
  if (dir_path == NULL) return FSA_FAILED;
  size_t dir_len = wcslen(dir_path);
  wchar_t *pattern = (wchar_t *)malloc((dir_len + 3) * sizeof(wchar_t));
  if (pattern == NULL) { free(dir_path); return FSA_FAILED; }
  memcpy(pattern, dir_path, dir_len * sizeof(wchar_t));
  pattern[dir_len] = L'\\';
  pattern[dir_len + 1] = L'*';
  pattern[dir_len + 2] = 0;
  WIN32_FIND_DATAW data;
  HANDLE find = FindFirstFileExW(pattern, FindExInfoBasic, &data, FindExSearchNameMatch, NULL,
                                 FIND_FIRST_EX_LARGE_FETCH);
  free(pattern);
  if (find == INVALID_HANDLE_VALUE) { free(dir_path); return fsa_win_status(GetLastError()); }
  do {
    if (wcscmp(data.cFileName, L".") == 0 || wcscmp(data.cFileName, L"..") == 0) continue;
    // Links, junctions and the special entries they can stand for are not entries a page sees.
    if ((data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) continue;
    size_t name_len = 0;
    size_t wide_len = wcslen(data.cFileName);
    char *name = fsa_utf16_to_utf8(data.cFileName, wide_len, &name_len);
    if (name == NULL) continue;
    wchar_t *child = (wchar_t *)malloc((dir_len + 1 + wide_len + 1) * sizeof(wchar_t));
    char kind = 'o';
    char id[FSA_ID_CAP];
    id[0] = '\0';
    if (child != NULL) {
      memcpy(child, dir_path, dir_len * sizeof(wchar_t));
      child[dir_len] = L'\\';
      memcpy(child + dir_len + 1, data.cFileName, (wide_len + 1) * sizeof(wchar_t));
      fsa_win_inspect(child, &kind, id, sizeof id, NULL, NULL);
      free(child);
      // Anything but a folder or a regular file is not an entry a page may see.
      if (kind != 'f' && kind != 'd') kind = 'o';
    }
    if (kind == 'f' || kind == 'd') {
      // "kind identity name": the identity is what a handle made from this listing keeps.
      size_t id_len = strlen(id);
      char *line = (char *)malloc(id_len + name_len + 3);
      if (line != NULL) {
        line[0] = kind;
        memcpy(line + 1, id, id_len);
        line[1 + id_len] = ' ';
        memcpy(line + id_len + 2, name, name_len + 1);
        cb((const uint8_t *)line, id_len + name_len + 2);
        free(line);
      }
    }
    free(name);
  } while (FindNextFileW(find, &data));
  FindClose(find);
  free(dir_path);
  return FSA_OK;
}

static int fsa_mkdir(int dirfd, const char *name) {
  HANDLE dir = fsa_win_dir(dirfd);
  if (dir == INVALID_HANDLE_VALUE) return FSA_FAILED;
  wchar_t *child = fsa_win_child(dir, name);
  if (child == NULL) return FSA_NOT_FOUND;
  BOOL made = CreateDirectoryW(child, NULL);
  free(child);
  return made ? FSA_OK : fsa_win_status(GetLastError());
}

static int fsa_create(int dirfd, const char *name, int *fd_out, char *id, size_t id_cap) {
  if (fd_out != NULL) *fd_out = -1;
  if (id != NULL && id_cap > 0) id[0] = '\0';
  HANDLE dir = fsa_win_dir(dirfd);
  if (dir == INVALID_HANDLE_VALUE) return FSA_FAILED;
  wchar_t *child = fsa_win_child(dir, name);
  if (child == NULL) return FSA_NOT_FOUND;
  // CREATE_NEW never opens an entry that is already there, so a link planted at the name is not
  // followed and no file's bytes are cut short.
  HANDLE h = CreateFileW(child, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                         NULL, CREATE_NEW, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  free(child);
  if (h == INVALID_HANDLE_VALUE) return fsa_win_status(GetLastError());
  BY_HANDLE_FILE_INFORMATION info;
  if (GetFileInformationByHandle(h, &info)) fsa_win_id(h, id, id_cap);
  int fd = fsa_win_fd(h);
  if (fd < 0) return FSA_FAILED;
  if (fd_out != NULL) *fd_out = fd;
  else _close(fd);
  return FSA_OK;
}

static int fsa_read(int dirfd, const char *name, const char *expect, fsa_cb cb) {
  int fd = -1;
  char id[FSA_ID_CAP];
  int status = fsa_open_entry(dirfd, name, 0, &fd, id, sizeof id);
  if (status != FSA_OK) return status;
  if (expect != NULL && expect[0] != '\0' && strcmp(expect, id) != 0) {
    fsa_close(fd);
    return FSA_CHANGED;
  }
  HANDLE h = fsa_win_dir(fd);
  uint8_t *buf = (uint8_t *)malloc(65536);
  int result = FSA_OK;
  if (h == INVALID_HANDLE_VALUE || buf == NULL) result = FSA_FAILED;
  while (result == FSA_OK) {
    DWORD got = 0;
    if (!ReadFile(h, buf, 65536, &got, NULL)) { result = fsa_win_status(GetLastError()); break; }
    if (got == 0) break;
    cb(buf, (size_t)got);
  }
  free(buf);
  fsa_close(fd);
  return result;
}

/** Replaces an entry's bytes: the new bytes go to a sibling made exclusively, which is moved over
 *  the name only once they are all there, so a failed write leaves the entry as it was. */
static int fsa_write(int dirfd, const char *name, const char *partial, const char *expect,
                     const uint8_t *bytes, size_t len) {
  if (!fsa_name_ok(partial)) return FSA_FAILED;
  char kind = 'o';
  char id[FSA_ID_CAP];
  int status = fsa_stat_entry(dirfd, name, &kind, id, sizeof id, NULL, NULL);
  int existed = status == FSA_OK;
  if (existed) {
    if (kind != 'f') return FSA_CHANGED;
    if (expect != NULL && expect[0] != '\0' && strcmp(expect, id) != 0) return FSA_CHANGED;
  } else if (status != FSA_NOT_FOUND) {
    return status;
  } else if (expect != NULL && expect[0] != '\0') {
    return FSA_CHANGED;
  }
  HANDLE dir = fsa_win_dir(dirfd);
  if (dir == INVALID_HANDLE_VALUE) return FSA_FAILED;
  wchar_t *part = fsa_win_child(dir, partial);
  wchar_t *target = fsa_win_child(dir, name);
  int result = FSA_OK;
  if (part == NULL || target == NULL) result = FSA_FAILED;
  HANDLE h = INVALID_HANDLE_VALUE;
  if (result == FSA_OK) {
    h = CreateFileW(part, GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_NEW,
                    FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (h == INVALID_HANDLE_VALUE) result = fsa_win_status(GetLastError());
  }
  size_t at = 0;
  while (result == FSA_OK && at < len) {
    DWORD wrote = 0;
    DWORD want = (DWORD)((len - at) > 0x10000000 ? 0x10000000 : (len - at));
    if (!WriteFile(h, bytes + at, want, &wrote, NULL) || wrote == 0) { result = fsa_win_status(GetLastError()); break; }
    at += wrote;
  }
  if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
  if (result == FSA_OK && !MoveFileExW(part, target, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
    result = fsa_win_status(GetLastError());
  }
  if (result != FSA_OK && part != NULL) DeleteFileW(part);
  free(part);
  free(target);
  return result;
}

/** Removes an entry, and with `recursive` everything under a folder, without following a link. */
static int fsa_remove(int dirfd, const char *name, int recursive) {
  char kind = 'o';
  int status = fsa_stat_entry(dirfd, name, &kind, NULL, 0, NULL, NULL);
  if (status != FSA_OK) return status;
  if (kind == 'l' || kind == 'o') return FSA_NOT_FOUND;
  HANDLE dir = fsa_win_dir(dirfd);
  if (dir == INVALID_HANDLE_VALUE) return FSA_FAILED;
  wchar_t *child = fsa_win_child(dir, name);
  if (child == NULL) return FSA_NOT_FOUND;
  if (kind == 'd') {
    if (!recursive) {
      BOOL gone = RemoveDirectoryW(child);
      int result = gone ? FSA_OK : fsa_win_status(GetLastError());
      free(child);
      return result;
    }
    int result = fsa_remove_tree(child, 0);
    free(child);
    return result;
  }
  BOOL gone = DeleteFileW(child);
  int result = gone ? FSA_OK : fsa_win_status(GetLastError());
  free(child);
  return result;
}

static int fsa_remove_tree(const wchar_t *path, int depth) {
  if (depth > 64) return FSA_FAILED;
  size_t len = wcslen(path);
  wchar_t *pattern = (wchar_t *)malloc((len + 3) * sizeof(wchar_t));
  if (pattern == NULL) return FSA_FAILED;
  memcpy(pattern, path, len * sizeof(wchar_t));
  pattern[len] = L'\\';
  pattern[len + 1] = L'*';
  pattern[len + 2] = 0;
  WIN32_FIND_DATAW data;
  HANDLE find = FindFirstFileExW(pattern, FindExInfoBasic, &data, FindExSearchNameMatch, NULL,
                                 FIND_FIRST_EX_LARGE_FETCH);
  free(pattern);
  int result = FSA_OK;
  if (find != INVALID_HANDLE_VALUE) {
    do {
      if (wcscmp(data.cFileName, L".") == 0 || wcscmp(data.cFileName, L"..") == 0) continue;
      size_t name_len = wcslen(data.cFileName);
      wchar_t *child = (wchar_t *)malloc((len + 1 + name_len + 1) * sizeof(wchar_t));
      if (child == NULL) { result = FSA_FAILED; break; }
      memcpy(child, path, len * sizeof(wchar_t));
      child[len] = L'\\';
      memcpy(child + len + 1, data.cFileName, (name_len + 1) * sizeof(wchar_t));
      if ((data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
          (data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
        int inner = fsa_remove_tree(child, depth + 1);
        if (inner != FSA_OK && result == FSA_OK) result = inner;
      } else if (!DeleteFileW(child) && result == FSA_OK) {
        result = fsa_win_status(GetLastError());
      }
      free(child);
    } while (FindNextFileW(find, &data));
    FindClose(find);
  }
  if (result != FSA_OK) return result;
  return RemoveDirectoryW(path) ? FSA_OK : fsa_win_status(GetLastError());
}

static void fsa_close(int fd) {
  if (fd >= 0) _close(fd);
}

#else

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef O_CLOEXEC
#define O_CLOEXEC 0
#endif
#ifndef O_DIRECTORY
#define O_DIRECTORY 0
#endif
#ifndef O_NOFOLLOW
#define O_NOFOLLOW 0
#endif

/** The identity of an open entry: the device it is on and its inode. */
static void fsa_id_of(const struct stat *info, char *id, size_t cap) {
  if (id == NULL || cap == 0) return;
  snprintf(id, cap, "%llu:%llu", (unsigned long long)info->st_dev, (unsigned long long)info->st_ino);
}

/** The condition an errno reports, as the status the runtime raises a DOMException from. */
static int fsa_status_of(int error) {
  switch (error) {
    case 0:
      return FSA_OK;
    case ENOENT:
      return FSA_NOT_FOUND;
    case ENOTDIR:
    case EISDIR:
      return FSA_TYPE;
    case EEXIST:
    case ENOTEMPTY:
      return FSA_EXISTS;
    case EACCES:
    case EPERM:
    case EROFS:
      return FSA_DENIED;
    case ELOOP:
      // A link where the entry must be: never followed, and never an entry a page sees.
      return FSA_NOT_FOUND;
    default:
      return FSA_FAILED;
  }
}

/** When an entry was written, in milliseconds since the epoch, as a File reports it. */
static double fsa_mtime_ms(const struct stat *info) {
#ifdef __APPLE__
  return (double)info->st_mtimespec.tv_sec * 1000.0 + (double)info->st_mtimespec.tv_nsec / 1000000.0;
#else
  return (double)info->st_mtim.tv_sec * 1000.0 + (double)info->st_mtim.tv_nsec / 1000000.0;
#endif
}

static int fsa_open_dir(const char *path, int *fd_out, char *id, size_t id_cap) {
  if (fd_out != NULL) *fd_out = -1;
  if (id != NULL && id_cap > 0) id[0] = '\0';
  if (path == NULL) return FSA_NOT_FOUND;
  int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) {
    // A link at the name, or a name that is a file, is not the folder a handle was made for: the
    // runtime refuses it as a folder that is no longer there, as it refuses one that changed.
    if (errno == ENOTDIR || errno == ELOOP) return FSA_NOT_FOUND;
    return fsa_status_of(errno);
  }
  struct stat info;
  if (fstat(fd, &info) != 0) { int status = fsa_status_of(errno); close(fd); return status; }
  if (!S_ISDIR(info.st_mode)) { close(fd); return FSA_TYPE; }
  fsa_id_of(&info, id, id_cap);
  if (fd_out != NULL) *fd_out = fd;
  else close(fd);
  return FSA_OK;
}

static int fsa_open_entry(int dirfd, const char *name, int directory, int *fd_out, char *id, size_t id_cap) {
  if (fd_out != NULL) *fd_out = -1;
  if (id != NULL && id_cap > 0) id[0] = '\0';
  if (!fsa_name_ok(name)) return FSA_NOT_FOUND;
  // O_NOFOLLOW refuses a link at the entry's own name; O_NONBLOCK makes an open on a FIFO return
  // instead of waiting for a writer, and the descriptor's own type is checked before any use.
  int flags = O_RDONLY | O_NOFOLLOW | O_CLOEXEC | (directory ? O_DIRECTORY : O_NONBLOCK);
  int fd = openat(dirfd, name, flags);
  if (fd < 0) return fsa_status_of(errno);
  struct stat info;
  if (fstat(fd, &info) != 0) { close(fd); return FSA_FAILED; }
  if (directory ? !S_ISDIR(info.st_mode) : !S_ISREG(info.st_mode)) { close(fd); return FSA_TYPE; }
  fsa_id_of(&info, id, id_cap);
  if (fd_out != NULL) *fd_out = fd;
  else close(fd);
  return FSA_OK;
}

static int fsa_stat_entry(int dirfd, const char *name, char *kind, char *id, size_t id_cap,
                          unsigned long long *size, double *mtime_ms) {
  if (kind != NULL) *kind = 'o';
  if (id != NULL && id_cap > 0) id[0] = '\0';
  if (size != NULL) *size = 0;
  if (mtime_ms != NULL) *mtime_ms = 0;
  if (!fsa_name_ok(name)) return FSA_NOT_FOUND;
  struct stat info;
  if (fstatat(dirfd, name, &info, AT_SYMLINK_NOFOLLOW) != 0) return fsa_status_of(errno);
  if (kind != NULL) {
    if (S_ISLNK(info.st_mode)) *kind = 'l';
    else if (S_ISDIR(info.st_mode)) *kind = 'd';
    else if (S_ISREG(info.st_mode)) *kind = 'f';
    else *kind = 'o';
  }
  if (size != NULL) *size = (unsigned long long)(info.st_size < 0 ? 0 : info.st_size);
  if (mtime_ms != NULL) *mtime_ms = fsa_mtime_ms(&info);
  fsa_id_of(&info, id, id_cap);
  return FSA_OK;
}

static int fsa_list(int dirfd, fsa_cb cb) {
  int scan = dup(dirfd);
  if (scan < 0) return fsa_status_of(errno);
  DIR *dir = fdopendir(scan);
  if (dir == NULL) { int status = fsa_status_of(errno); close(scan); return status; }
  // The stream reads the descriptor's own offset, which a listing before this one left at its end:
  // the walk starts at the first entry again.
  rewinddir(dir);
  struct dirent *entry;
  int result = FSA_OK;
  while ((entry = readdir(dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    // Links, FIFOs and devices are not entries a page may see: only a regular file and a folder.
    struct stat info;
    if (fstatat(dirfd, entry->d_name, &info, AT_SYMLINK_NOFOLLOW) != 0) continue;
    char kind;
    if (S_ISDIR(info.st_mode)) kind = 'd';
    else if (S_ISREG(info.st_mode)) kind = 'f';
    else continue;
    // "kind identity name": the identity is what a handle made from this listing keeps, so the
    // entry it names is the one read here and not whatever is at the name when it is used.
    char id[FSA_ID_CAP];
    fsa_id_of(&info, id, sizeof id);
    size_t name_len = strlen(entry->d_name);
    size_t id_len = strlen(id);
    char *line = (char *)malloc(id_len + name_len + 3);
    if (line == NULL) { result = FSA_FAILED; break; }
    line[0] = kind;
    memcpy(line + 1, id, id_len);
    line[1 + id_len] = ' ';
    memcpy(line + id_len + 2, entry->d_name, name_len + 1);
    cb((const uint8_t *)line, id_len + name_len + 2);
    free(line);
  }
  closedir(dir);
  return result;
}

static int fsa_mkdir(int dirfd, const char *name) {
  if (!fsa_name_ok(name)) return FSA_NOT_FOUND;
  if (mkdirat(dirfd, name, 0777) != 0) return fsa_status_of(errno);
  return FSA_OK;
}

static int fsa_create(int dirfd, const char *name, int *fd_out, char *id, size_t id_cap) {
  if (fd_out != NULL) *fd_out = -1;
  if (id != NULL && id_cap > 0) id[0] = '\0';
  if (!fsa_name_ok(name)) return FSA_NOT_FOUND;
  // Exclusive and without following a link at the name: a create either makes a new empty file or
  // fails, so it never opens and truncates an entry that appeared since it was looked for.
  int fd = openat(dirfd, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return fsa_status_of(errno);
  struct stat info;
  if (fstat(fd, &info) == 0) fsa_id_of(&info, id, id_cap);
  if (fd_out != NULL) *fd_out = fd;
  else close(fd);
  return FSA_OK;
}

static int fsa_read(int dirfd, const char *name, const char *expect, fsa_cb cb) {
  int fd = -1;
  char id[FSA_ID_CAP];
  int status = fsa_open_entry(dirfd, name, 0, &fd, id, sizeof id);
  if (status != FSA_OK) return status;
  if (expect != NULL && expect[0] != '\0' && strcmp(expect, id) != 0) {
    close(fd);
    return FSA_CHANGED;
  }
  uint8_t *buf = (uint8_t *)malloc(65536);
  if (buf == NULL) { close(fd); return FSA_FAILED; }
  int result = FSA_OK;
  for (;;) {
    ssize_t got = read(fd, buf, 65536);
    if (got < 0) {
      if (errno == EINTR) continue;
      result = fsa_status_of(errno);
      break;
    }
    if (got == 0) break;
    cb(buf, (size_t)got);
  }
  free(buf);
  close(fd);
  return result;
}

static int fsa_write(int dirfd, const char *name, const char *partial, const char *expect,
                     const uint8_t *bytes, size_t len) {
  if (!fsa_name_ok(name) || !fsa_name_ok(partial)) return FSA_FAILED;
  // The entry must still be the file the handle was made for: a link or a different file put at
  // its name since then is a change, and the bytes are not written through it.
  char kind = 'o';
  char id[FSA_ID_CAP];
  struct stat info;
  int status = fsa_stat_entry(dirfd, name, &kind, id, sizeof id, NULL, NULL);
  int existed = status == FSA_OK;
  if (existed) {
    if (kind != 'f') return FSA_CHANGED;
    if (expect != NULL && expect[0] != '\0' && strcmp(expect, id) != 0) return FSA_CHANGED;
    if (fstatat(dirfd, name, &info, AT_SYMLINK_NOFOLLOW) != 0) return fsa_status_of(errno);
  } else if (status != FSA_NOT_FOUND) {
    return status;
  } else if (expect != NULL && expect[0] != '\0') {
    return FSA_CHANGED;
  }
  int fd = openat(dirfd, partial, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return fsa_status_of(errno);
  int result = FSA_OK;
  if (existed) {
    // The mode and owner the entry had are the ones it keeps, as a save over a file does.
    if (fchmod(fd, info.st_mode & 0777) != 0) result = fsa_status_of(errno);
    if (result == FSA_OK && fchown(fd, info.st_uid, info.st_gid) != 0 && errno != EPERM) result = FSA_FAILED;
  }
  size_t at = 0;
  while (result == FSA_OK && at < len) {
    ssize_t wrote = write(fd, bytes + at, len - at);
    if (wrote < 0) {
      if (errno == EINTR) continue;
      result = fsa_status_of(errno);
      break;
    }
    // A write that took nothing would loop here for ever; a regular file has no reason to.
    if (wrote == 0) { result = FSA_FAILED; break; }
    at += (size_t)wrote;
  }
  if (close(fd) != 0 && result == FSA_OK) result = fsa_status_of(errno);
  if (result == FSA_OK && renameat(dirfd, partial, dirfd, name) != 0) result = fsa_status_of(errno);
  if (result != FSA_OK) unlinkat(dirfd, partial, 0);
  return result;
}

/** Removes a folder's contents and then the folder, all from descriptors: a link met on the way
 *  is removed itself, never followed. */
static int fsa_remove_tree(int dirfd, const char *name, int depth) {
  if (depth > 64) return FSA_FAILED;
  int fd = openat(dirfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return fsa_status_of(errno);
  int scan = dup(fd);
  DIR *dir = scan < 0 ? NULL : fdopendir(scan);
  if (dir == NULL) {
    if (scan >= 0) close(scan);
    close(fd);
    return fsa_status_of(errno);
  }
  rewinddir(dir);
  char **names = NULL;
  size_t count = 0;
  int result = FSA_OK;
  struct dirent *entry;
  while ((entry = readdir(dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    char **grown = (char **)realloc(names, (count + 1) * sizeof(char *));
    if (grown == NULL) { result = FSA_FAILED; break; }
    names = grown;
    names[count] = strdup(entry->d_name);
    if (names[count] == NULL) { result = FSA_FAILED; break; }
    count++;
  }
  closedir(dir);
  for (size_t i = 0; i < count && result == FSA_OK; i++) {
    struct stat info;
    if (fstatat(fd, names[i], &info, AT_SYMLINK_NOFOLLOW) != 0) continue;
    if (S_ISDIR(info.st_mode)) result = fsa_remove_tree(fd, names[i], depth + 1);
    else if (unlinkat(fd, names[i], 0) != 0) result = fsa_status_of(errno);
  }
  for (size_t i = 0; i < count; i++) free(names[i]);
  free(names);
  close(fd);
  if (result != FSA_OK) return result;
  return unlinkat(dirfd, name, AT_REMOVEDIR) == 0 ? FSA_OK : fsa_status_of(errno);
}

static int fsa_remove(int dirfd, const char *name, int recursive) {
  if (!fsa_name_ok(name)) return FSA_NOT_FOUND;
  char kind = 'o';
  int status = fsa_stat_entry(dirfd, name, &kind, NULL, 0, NULL, NULL);
  if (status != FSA_OK) return status;
  if (kind == 'l' || kind == 'o') return FSA_NOT_FOUND;
  if (kind == 'd') {
    if (recursive) return fsa_remove_tree(dirfd, name, 0);
    // A folder goes through rmdir so an empty one needs no recursive flag, as Chrome removes it;
    // one with anything in it then fails as InvalidModificationError.
    return unlinkat(dirfd, name, AT_REMOVEDIR) == 0 ? FSA_OK : fsa_status_of(errno);
  }
  return unlinkat(dirfd, name, 0) == 0 ? FSA_OK : fsa_status_of(errno);
}

static void fsa_close(int fd) {
  if (fd >= 0) close(fd);
}

#endif

#endif
