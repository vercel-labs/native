// The headless side of the file pickers (host_pick_open, host_pick_save, host_pick_dir).
//
// A test run can't open a real OS dialog, so NATIVE_PICKER_FILES names what the picker "chooses":
// one absolute path per line. An open picker that allows several files takes every line, and one
// for a single file, a save picker or a directory picker takes the first. The variable set to no
// paths at all is a dismissed dialog. When it isn't set, the host shows its real dialog, and on a
// host that has none (the headless Linux host) the picker answers as a dismissed one.
//
//   NATIVE_PICKER_FILES='/tmp/a.txt
//   /tmp/b.png' ./app
//
// This header is shared by all three hosts so the hook reads identically on each: the test one
// platform runs is the test every platform runs.

#ifndef NATIVE_PICKER_STUB_H
#define NATIVE_PICKER_STUB_H

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/** An open picker that may choose more than one file. */
#define PICK_MULTIPLE 1
/** An open picker that chooses a directory rather than files. */
#define PICK_DIRECTORY 2
/** A picker with no "All files" filter beside the accept list. */
#define PICK_EXCLUDE_ALL 4

/**
 * The paths NATIVE_PICKER_FILES names, as a malloc'd list of NUL-separated strings, at most
 * `max` of them (-1 for every line), written to *text with its byte length in *len. Returns 1
 * when the variable is set — an empty *text is a dismissed dialog — and 0 when it isn't, which
 * means the caller shows a real dialog. The caller frees *text.
 */
static int picker_env_paths(int max, uint8_t **text, size_t *len) {
  const char *env = getenv("NATIVE_PICKER_FILES");
  if (env == NULL) {
    *text = NULL;
    *len = 0;
    return 0;
  }
  size_t cap = strlen(env) + 1;
  uint8_t *out = (uint8_t *)malloc(cap);
  if (out == NULL) {
    *text = NULL;
    *len = 0;
    return 1;
  }
  size_t at = 0;
  int taken = 0;
  const char *p = env;
  while (*p != '\0' && (max < 0 || taken < max)) {
    const char *line = p;
    while (*p != '\0' && *p != '\n') p++;
    size_t n = (size_t)(p - line);
    // A trailing carriage return is what a file written on Windows carries.
    while (n > 0 && line[n - 1] == '\r') n--;
    if (n > 0) {
      if (at > 0) out[at++] = '\0';
      memcpy(out + at, line, n);
      at += n;
      taken++;
    }
    if (*p == '\n') p++;
  }
  *text = out;
  *len = at;
  return 1;
}

#endif
