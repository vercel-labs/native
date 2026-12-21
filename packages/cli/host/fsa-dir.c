// The File System Access API's folder handles, as the host calls the runtime makes: the folder is
// opened once as a descriptor (host/fsa-dir.h) and every entry under it is then reached from that
// descriptor, so no operation resolves the path string the page holds.
//
// An opening answers the descriptor as its return value and the entry's identity through the
// call's own callback; every other call answers a status (0, or the condition the runtime raises
// a DOMException from). A call that fails before it has a descriptor answers -status instead, so
// runtime/fsa.ts reads a negative answer as the reason and a descriptor as the answer:
//
//   hostFsaOpenDir(path, report)              -> fd | -status   report: "dev:ino"
//   hostFsaOpenEntry(fd, name, dir, report)   -> fd | -status   report: the entry's identity
//   hostFsaCreate(fd, name, report)           -> fd | -status   report: the made file's identity
//   hostFsaStat(fd, name, report)             -> status         report: "kind identity size mtime"
//   hostFsaList(fd, report)                   -> status         report: one entry, "kind identity name"
//   hostFsaRead(fd, name, identity, report)   -> status         report: the file's bytes
//   hostFsaWrite(fd, name, partial, identity, bytes) -> status
//
// A descriptor belongs to the caller, who closes it with hostFsaClose. An identity is the text
// the runtime keeps for the entry it was given; passing it back refuses an entry that is no longer
// that one, so a file or folder swapped after it was chosen is never used.
//
// This source is compiled into an app only when the app can use a folder handle; an app without
// the File System Access API links none of it.

#include "fsa-dir.h"

/** Sends one report value: the callback copies it before returning. */
static void fsa_send(fsa_cb report, const char *text, size_t len) {
  if (report == NULL) return;
  char *buf = (char *)malloc(len + 1);
  if (buf == NULL) return;
  memcpy(buf, text, len);
  buf[len] = '\0';
  report((const uint8_t *)buf, len);
  free(buf);
}

/** A name the runtime sends, as the C string the calls take. */
static char *fsa_text(const uint8_t *text, size_t n) {
  char *name = (char *)malloc(n + 1);
  if (name == NULL) return NULL;
  memcpy(name, text, n);
  name[n] = '\0';
  return name;
}

/** An opening as the call answers it: the descriptor, or -status when there is none. */
static int32_t fsa_answer(int status, int fd) {
  if (status != FSA_OK) {
    fsa_close(fd);
    return -status;
  }
  return fd;
}

int32_t host_fsa_open_dir(const uint8_t *path, size_t n, fsa_cb report) {
  char *name = fsa_text(path, n);
  if (name == NULL) return -FSA_FAILED;
  char id[FSA_ID_CAP];
  int fd = -1;
  int status = fsa_open_dir(name, &fd, id, sizeof id);
  free(name);
  if (status == FSA_OK) fsa_send(report, id, strlen(id));
  return fsa_answer(status, fd);
}

int32_t host_fsa_open_entry(int32_t dirfd, const uint8_t *name, size_t n, int32_t directory, fsa_cb report) {
  char *text = fsa_text(name, n);
  if (text == NULL) return -FSA_FAILED;
  char id[FSA_ID_CAP];
  int fd = -1;
  int status = fsa_open_entry(dirfd, text, directory != 0, &fd, id, sizeof id);
  free(text);
  if (status == FSA_OK) fsa_send(report, id, strlen(id));
  return fsa_answer(status, fd);
}

int32_t host_fsa_create(int32_t dirfd, const uint8_t *name, size_t n, fsa_cb report) {
  char *text = fsa_text(name, n);
  if (text == NULL) return -FSA_FAILED;
  char id[FSA_ID_CAP];
  int fd = -1;
  int status = fsa_create(dirfd, text, &fd, id, sizeof id);
  free(text);
  if (status == FSA_OK) fsa_send(report, id, strlen(id));
  return fsa_answer(status, fd);
}

int32_t host_fsa_stat(int32_t dirfd, const uint8_t *name, size_t n, fsa_cb report) {
  char *text = fsa_text(name, n);
  if (text == NULL) return FSA_FAILED;
  char kind = 'o';
  char id[FSA_ID_CAP];
  unsigned long long size = 0;
  double mtime = 0;
  int status = fsa_stat_entry(dirfd, text, &kind, id, sizeof id, &size, &mtime);
  free(text);
  if (status != FSA_OK) return status;
  char line[FSA_ID_CAP + 96];
  int len = snprintf(line, sizeof line, "%c %s %llu %.0f", kind, id, size, mtime);
  if (len > 0) fsa_send(report, line, (size_t)len < sizeof line ? (size_t)len : sizeof line - 1);
  return FSA_OK;
}

int32_t host_fsa_list(int32_t dirfd, fsa_cb report) {
  return fsa_list(dirfd, report);
}

int32_t host_fsa_mkdir(int32_t dirfd, const uint8_t *name, size_t n) {
  char *text = fsa_text(name, n);
  if (text == NULL) return FSA_FAILED;
  int status = fsa_mkdir(dirfd, text);
  free(text);
  return status;
}

int32_t host_fsa_remove(int32_t dirfd, const uint8_t *name, size_t n, int32_t recursive) {
  char *text = fsa_text(name, n);
  if (text == NULL) return FSA_FAILED;
  int status = fsa_remove(dirfd, text, recursive != 0);
  free(text);
  return status;
}

int32_t host_fsa_read(int32_t dirfd, const uint8_t *name, size_t n, const uint8_t *expect, size_t expect_n,
                      fsa_cb report) {
  char *path = fsa_text(name, n);
  char *want = fsa_text(expect, expect_n);
  if (path == NULL || want == NULL) {
    free(path);
    free(want);
    return FSA_FAILED;
  }
  int status = fsa_read(dirfd, path, want, report);
  free(path);
  free(want);
  return status;
}

int32_t host_fsa_write(int32_t dirfd, const uint8_t *name, size_t n, const uint8_t *partial, size_t partial_n,
                       const uint8_t *expect, size_t expect_n, const uint8_t *bytes, size_t len) {
  char *path = fsa_text(name, n);
  char *temporary = fsa_text(partial, partial_n);
  char *want = fsa_text(expect, expect_n);
  if (path == NULL || temporary == NULL || want == NULL) {
    free(path);
    free(temporary);
    free(want);
    return FSA_FAILED;
  }
  int status = fsa_write(dirfd, path, temporary, want, bytes, len);
  free(path);
  free(temporary);
  free(want);
  return status;
}

void host_fsa_close(int32_t fd) {
  fsa_close(fd);
}
