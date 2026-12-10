// The clipboard transfer state machines (see clipboard_transfer.h). Every fd is non-blocking and
// every step returns immediately, so a peer that never reads or never writes costs the event loop
// nothing but poll() returning at its deadline.
#include "clipboard_transfer.h"

#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/** The read buffer's first size and its growth step: a paste is usually a sentence, and the cap
 *  is the ceiling. */
#define CLIP_READ_INITIAL 4096

static int set_nonblocking(int fd) {
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags < 0) return 0;
  if ((flags & O_NONBLOCK) != 0) return 1;
  return fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

static void close_fd(int *fd) {
  if (*fd >= 0) {
    close(*fd);
    *fd = -1;
  }
}

void clip_read_init(ClipRead *r) {
  memset(r, 0, sizeof(*r));
  r->fd = -1;
}

int clip_read_begin(ClipRead *r, int fd, uint64_t now_ms) {
  clip_read_drop(r);
  if (fd < 0) return 0;
  if (!set_nonblocking(fd)) {
    close(fd);
    return 0;
  }
  char *buf = (char *)malloc(CLIP_READ_INITIAL);
  if (buf == NULL) {
    close(fd);
    return 0;
  }
  r->fd = fd;
  r->data = buf;
  r->len = 0;
  r->cap = CLIP_READ_INITIAL;
  r->deadline_ms = now_ms + CLIP_TIMEOUT_MS;
  r->active = 1;
  return 1;
}

ClipStatus clip_read_poll(ClipRead *r, uint64_t now_ms) {
  if (!r->active) return CLIP_FAILED;
  if (now_ms >= r->deadline_ms) {
    clip_read_drop(r);
    return CLIP_FAILED;
  }
  for (;;) {
    // Keep one byte for the terminator the caller appends, and treat a value that fills the cap
    // as too large to paste.
    if (r->len + 1 >= CLIP_MAX_BYTES) {
      clip_read_drop(r);
      return CLIP_FAILED;
    }
    if (r->len + 1 >= r->cap) {
      size_t grown = r->cap * 2;
      if (grown > CLIP_MAX_BYTES) grown = CLIP_MAX_BYTES;
      char *p = (char *)realloc(r->data, grown);
      if (p == NULL) {
        clip_read_drop(r);
        return CLIP_FAILED;
      }
      r->data = p;
      r->cap = grown;
    }
    ssize_t n = read(r->fd, r->data + r->len, r->cap - r->len - 1);
    if (n > 0) {
      r->len += (size_t)n;
      // Bound the time a peer may spend trickling: the deadline is absolute, not per byte.
      if (now_ms >= r->deadline_ms) {
        clip_read_drop(r);
        return CLIP_FAILED;
      }
      continue;
    }
    if (n == 0) {
      close_fd(&r->fd);
      r->active = 0;
      return CLIP_DONE;
    }
    if (errno == EINTR) continue;
    if (errno == EAGAIN || errno == EWOULDBLOCK) return CLIP_PENDING;
    clip_read_drop(r);
    return CLIP_FAILED;
  }
}

char *clip_read_take(ClipRead *r, size_t *len) {
  char *out = r->data;
  size_t used = r->len;
  if (out == NULL) {
    if (len != NULL) *len = 0;
    return NULL;
  }
  out[used] = '\0';
  r->data = NULL;
  r->len = 0;
  r->cap = 0;
  r->active = 0;
  close_fd(&r->fd);
  if (used == 0) {
    free(out);
    if (len != NULL) *len = 0;
    return NULL;
  }
  if (len != NULL) *len = used;
  return out;
}

void clip_read_drop(ClipRead *r) {
  close_fd(&r->fd);
  free(r->data);
  r->data = NULL;
  r->len = 0;
  r->cap = 0;
  r->active = 0;
}

void clip_sends_init(ClipSends *q) {
  memset(q, 0, sizeof(*q));
  for (int i = 0; i < CLIP_MAX_SENDS; i++) q->jobs[i].fd = -1;
}

static void send_release(ClipSend *j) {
  close_fd(&j->fd);
  free(j->data);
  j->data = NULL;
  j->len = 0;
  j->sent = 0;
  j->deadline_ms = 0;
}

int clip_send_add(ClipSends *q, int fd, const char *text, size_t len, uint64_t now_ms) {
  if (fd < 0) return 0;
  if (text == NULL || len == 0) {
    // Nothing to send: closing is all the recipient is waiting for.
    close(fd);
    return 1;
  }
  if (len > CLIP_MAX_BYTES || q->count >= CLIP_MAX_SENDS) {
    close(fd);
    return 0;
  }
  if (!set_nonblocking(fd)) {
    close(fd);
    return 0;
  }
  char *copy = (char *)malloc(len);
  if (copy == NULL) {
    close(fd);
    return 0;
  }
  memcpy(copy, text, len);
  ClipSend *j = &q->jobs[q->count++];
  j->fd = fd;
  j->data = copy;
  j->len = len;
  j->sent = 0;
  j->deadline_ms = now_ms + CLIP_TIMEOUT_MS;
  return 1;
}

void clip_sends_poll(ClipSends *q, uint64_t now_ms) {
  for (int i = 0; i < q->count; i++) {
    ClipSend *j = &q->jobs[i];
    int finished = 0;
    int blocked = 0;
    if (now_ms >= j->deadline_ms) {
      finished = 1;
    }
    while (!finished && !blocked) {
      ssize_t n = write(j->fd, j->data + j->sent, j->len - j->sent);
      if (n > 0) {
        j->sent += (size_t)n;
        if (j->sent >= j->len) finished = 1;
        if (now_ms >= j->deadline_ms) finished = 1;
        continue;
      }
      if (n < 0 && errno == EINTR) continue;
      if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
        blocked = 1;
        continue;
      }
      // A recipient that closed its end, or a real error: nothing more to do.
      finished = 1;
    }
    if (finished) {
      send_release(j);
      // Compact the queue: keep the jobs that are still running.
      memmove(&q->jobs[i], &q->jobs[i + 1], (size_t)(q->count - i - 1) * sizeof(ClipSend));
      q->count--;
      q->jobs[q->count].fd = -1;
      q->jobs[q->count].data = NULL;
      i--;
    }
  }
}

void clip_sends_drop(ClipSends *q) {
  for (int i = 0; i < q->count; i++) send_release(&q->jobs[i]);
  q->count = 0;
  for (int i = 0; i < CLIP_MAX_SENDS; i++) q->jobs[i].fd = -1;
}

uint64_t clip_sends_deadline(const ClipSends *q) {
  uint64_t earliest = 0;
  for (int i = 0; i < q->count; i++) {
    uint64_t d = q->jobs[i].deadline_ms;
    if (d != 0 && (earliest == 0 || d < earliest)) earliest = d;
  }
  return earliest;
}
