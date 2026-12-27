// The clipboard's pipes, driven without ever blocking the event loop.
//
// A Wayland selection is a stream: a paste opens a pipe the selection's owner writes into, and a
// copy hands the recipient a pipe we write into. Either peer can be a program that never writes or
// never reads, so neither end may be handled with a blocking call on the thread that renders the
// window. This module holds the two state machines the event loop drives:
//
//  - ClipRead: read what the owner sends into a bounded buffer, with a deadline; the loop polls
//    the fd alongside the display's.
//  - ClipSends: write what was copied, incrementally, as the recipient's pipe takes it, with a
//    deadline and a cap on how many transfers may be in flight.
//
// Nothing here sleeps, blocks, or calls into a toolkit: the caller supplies the clock (`now_ms`)
// and drives the fds with poll(), which is what makes both halves testable against a fake peer.

#ifndef NATIVE_CLIPBOARD_TRANSFER_H
#define NATIVE_CLIPBOARD_TRANSFER_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** How much of a selection one read may take, and how much one copy may hand over. A larger
 *  value is dropped rather than buffered: the clipboard is text, not a file transfer. */
#define CLIP_MAX_BYTES (16u * 1024u * 1024u)
/** How long a peer may take to finish a transfer before the transfer is dropped. */
#define CLIP_TIMEOUT_MS 1500
/** How many recipients one selection may be serving at once (a compositor can ask for several
 *  targets, and each ask is its own pipe). */
#define CLIP_MAX_SENDS 8

typedef enum {
  CLIP_PENDING = 0,
  CLIP_DONE = 1,
  CLIP_FAILED = 2,
} ClipStatus;

/** One in-flight read of a selection. */
typedef struct {
  int fd;               // the pipe's read end, non-blocking; -1 when idle
  char *data;
  size_t len;
  size_t cap;
  uint64_t deadline_ms;
  int active;
} ClipRead;

void clip_read_init(ClipRead *r);
/** Takes ownership of `fd` (made non-blocking here) and starts collecting a selection. `now_ms`
 *  is the caller's clock. Answers 1 when the read started, 0 when it could not (fd closed). */
int clip_read_begin(ClipRead *r, int fd, uint64_t now_ms);
/** Reads whatever the peer has sent. Answers CLIP_DONE when the peer closed (r->data holds what it
 *  sent, which may be empty), CLIP_FAILED on a timeout, an oversized value or an error, and
 *  CLIP_PENDING while it is still open. On DONE the fd is closed but the buffer is kept until
 *  clip_read_take; on FAILED everything is released. */
ClipStatus clip_read_poll(ClipRead *r, uint64_t now_ms);
/** Takes the delivered bytes (the caller frees them) and releases the read. Answers NULL when the
 *  peer sent nothing, which is nothing to paste. */
char *clip_read_take(ClipRead *r, size_t *len);
/** Releases the read: closes the fd and frees the buffer. */
void clip_read_drop(ClipRead *r);

/** One in-flight write to a recipient. */
typedef struct {
  int fd;               // the recipient's pipe end, non-blocking; -1 when idle
  char *data;           // a copy: the selection may be replaced while the transfer runs
  size_t len;
  size_t sent;
  uint64_t deadline_ms;
} ClipSend;

typedef struct {
  ClipSend jobs[CLIP_MAX_SENDS];
  int count;
} ClipSends;

void clip_sends_init(ClipSends *q);
/** Queues `text` (copied) for `fd` (made non-blocking here). Answers 1 when the transfer was
 *  queued or finished at once, 0 when the queue is full or the value is over the cap (the fd is
 *  closed then: a recipient that cannot be served promptly gets nothing). */
int clip_send_add(ClipSends *q, int fd, const char *text, size_t len, uint64_t now_ms);
/** Writes what each recipient takes without blocking, and closes and drops the finished, failed
 *  and expired transfers. */
void clip_sends_poll(ClipSends *q, uint64_t now_ms);
/** Drops every transfer: closes the fds and frees their copies (window teardown). */
void clip_sends_drop(ClipSends *q);
/** The earliest deadline among the transfers in flight, or 0 when there are none: the event loop
 *  uses it to wake up before the next timeout even with no fd readable. */
uint64_t clip_sends_deadline(const ClipSends *q);

#ifdef __cplusplus
}
#endif

#endif
