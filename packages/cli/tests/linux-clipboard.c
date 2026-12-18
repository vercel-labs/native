// The clipboard transfer state machines against fake peers: a selection owner that never writes,
// a recipient that never reads, and slow ones of each. The point of every case is that the event
// loop keeps turning: each poll call must return at once, a frame tick must keep firing while a
// transfer waits, and its deadline must drop the transfer rather than hold the thread.
//
// No display, compositor or Wayland library is involved — the same module the Wayland host drives
// its data-offer pipes with, against socketpairs.

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include "clipboard_transfer.h"

static int failed;

static void ok(const char *name, int cond, const char *detail) {
  if (!cond) failed++;
  printf("%s %s%s%s\n", cond ? "ok  " : "FAIL", name,
         cond || detail == NULL ? "" : " — ", cond || detail == NULL ? "" : detail);
}

static double real_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

/** The longest one poll may take: a poll that blocks on a peer would blow past this. */
#define POLL_BUDGET_MS 100.0

static int frames = 0;

/** One event-loop turn: poll every transfer, advance the clock by a frame, and answer the time
 *  the call took. */
static double turn(ClipRead *r, ClipSends *q, uint64_t *now, ClipStatus *read_status) {
  double before = real_ms();
  if (r != NULL && r->active) {
    ClipStatus st = clip_read_poll(r, *now);
    if (read_status != NULL) *read_status = st;
  }
  if (q != NULL) clip_sends_poll(q, *now);
  double spent = real_ms() - before;
  *now += 16;
  frames++;
  return spent;
}

static void read_timeout_while_owner_never_writes(void) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { ok("read timeout: socketpair", 0, strerror(errno)); return; }
  ClipRead r;
  clip_read_init(&r);
  uint64_t now = 0;
  ok("read timeout: the read starts", clip_read_begin(&r, sv[0], now) == 1, NULL);
  frames = 0;
  ClipStatus st = CLIP_PENDING;
  double worst = 0;
  while (st == CLIP_PENDING) {
    double spent = turn(&r, NULL, &now, &st);
    if (spent > worst) worst = spent;
  }
  ok("read timeout: the owner that never writes fails the read", st == CLIP_FAILED, NULL);
  ok("read timeout: the event loop kept running", frames >= CLIP_TIMEOUT_MS / 16 - 2, NULL);
  char detail[96];
  snprintf(detail, sizeof(detail), "worst poll %.1f ms over %d frames", worst, frames);
  ok("read timeout: no poll blocked on the pipe", worst < POLL_BUDGET_MS, detail);
  close(sv[1]);
}

static void read_delivers_what_the_owner_writes(void) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { ok("read delivery: socketpair", 0, strerror(errno)); return; }
  ClipRead r;
  clip_read_init(&r);
  uint64_t now = 0;
  ok("read delivery: the read starts", clip_read_begin(&r, sv[0], now) == 1, NULL);
  // The owner writes across several frames, then closes — as a clipboard owner does.
  const char *parts[3] = { "native ", "clip", "board" };
  ClipStatus st = CLIP_PENDING;
  int part = 0;
  frames = 0;
  while (st == CLIP_PENDING) {
    if (part < 3) {
      ssize_t n = write(sv[1], parts[part], strlen(parts[part]));
      if (n > 0) part++;
    } else {
      shutdown(sv[1], SHUT_WR);
    }
    turn(&r, NULL, &now, &st);
  }
  size_t len = 0;
  char *text = clip_read_take(&r, &len);
  ok("read delivery: the value arrives", st == CLIP_DONE && text != NULL && len == 16 && strcmp(text, "native clipboard") == 0, NULL);
  ok("read delivery: the loop was not held to one frame", frames > 1, NULL);
  free(text);
  close(sv[1]);
}

static void read_drops_an_oversized_value(void) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { ok("read oversize: socketpair", 0, strerror(errno)); return; }
  int flags = fcntl(sv[1], F_GETFL, 0);
  fcntl(sv[1], F_SETFL, flags | O_NONBLOCK);
  static char chunk[65536];
  memset(chunk, 'x', sizeof(chunk));
  ClipRead r;
  clip_read_init(&r);
  uint64_t now = 0;
  ok("read oversize: the read starts", clip_read_begin(&r, sv[0], now) == 1, NULL);
  ClipStatus st = CLIP_PENDING;
  size_t offered = 0;
  double worst = 0;
  while (st == CLIP_PENDING) {
    ssize_t n = write(sv[1], chunk, sizeof(chunk));
    if (n > 0) offered += (size_t)n;
    double spent = turn(&r, NULL, &now, &st);
    if (spent > worst) worst = spent;
    if (offered > CLIP_MAX_BYTES * 2) break; // the read should have failed long before this
  }
  ok("read oversize: the value is dropped at the cap", st == CLIP_FAILED, NULL);
  ok("read oversize: the peer could not push past the cap", offered < CLIP_MAX_BYTES * 2, NULL);
  ok("read oversize: no poll blocked on the pipe", worst < POLL_BUDGET_MS, NULL);
  close(sv[1]);
}

static void read_answers_nothing_for_an_empty_selection(void) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { ok("read empty: socketpair", 0, strerror(errno)); return; }
  ClipRead r;
  clip_read_init(&r);
  uint64_t now = 0;
  ok("read empty: the read starts", clip_read_begin(&r, sv[0], now) == 1, NULL);
  shutdown(sv[1], SHUT_WR);
  ClipStatus st = CLIP_PENDING;
  while (st == CLIP_PENDING) turn(&r, NULL, &now, &st);
  size_t len = 99;
  char *text = clip_read_take(&r, &len);
  ok("read empty: an owner that sends nothing pastes nothing", st == CLIP_DONE && text == NULL && len == 0, NULL);
  close(sv[1]);
}

/** Fills `fd`'s send buffer so the next write must wait: the recipient's queue is full. */
static void fill_socket(int fd) {
  static char chunk[4096];
  memset(chunk, '-', sizeof(chunk));
  int flags = fcntl(fd, F_GETFL, 0);
  fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  while (write(fd, chunk, sizeof(chunk)) > 0) {}
}

static void send_timeout_when_the_recipient_never_reads(void) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { ok("send timeout: socketpair", 0, strerror(errno)); return; }
  fill_socket(sv[0]);
  ClipSends q;
  clip_sends_init(&q);
  uint64_t now = 0;
  ok("send timeout: the transfer is queued", clip_send_add(&q, sv[0], "native clipboard", 16, now) == 1, NULL);
  frames = 0;
  double worst = 0;
  while (q.count > 0) {
    double spent = turn(NULL, &q, &now, NULL);
    if (spent > worst) worst = spent;
    if (frames > CLIP_TIMEOUT_MS / 16 + 10) break;
  }
  ok("send timeout: the transfer is dropped at the deadline", q.count == 0, NULL);
  ok("send timeout: the event loop kept running", frames >= CLIP_TIMEOUT_MS / 16 - 2, NULL);
  char detail[96];
  snprintf(detail, sizeof(detail), "worst poll %.1f ms over %d frames", worst, frames);
  ok("send timeout: no poll blocked on the recipient", worst < POLL_BUDGET_MS, detail);
  close(sv[1]);
}

static void send_reaches_a_slow_reader(void) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { ok("send slow: socketpair", 0, strerror(errno)); return; }
  int small = 4096;
  setsockopt(sv[0], SOL_SOCKET, SO_SNDBUF, &small, sizeof(small));
  setsockopt(sv[1], SOL_SOCKET, SO_RCVBUF, &small, sizeof(small));
  static char payload[256 * 1024];
  memset(payload, 'n', sizeof(payload));
  ClipSends q;
  clip_sends_init(&q);
  uint64_t now = 0;
  ok("send slow: the transfer is queued", clip_send_add(&q, sv[0], payload, sizeof(payload), now) == 1, NULL);
  // The recipient reads a little each frame while the loop writes.
  static char sink[16384];
  size_t received = 0;
  int turns = 0;
  double worst = 0;
  while (q.count > 0 || received < sizeof(payload)) {
    double spent = turn(NULL, &q, &now, NULL);
    if (spent > worst) worst = spent;
    ssize_t n = read(sv[1], sink, sizeof(sink));
    if (n > 0) received += (size_t)n;
    else if (n < 0 && errno != EAGAIN) break;
    turns++;
    if (turns > 1000) break;
  }
  ok("send slow: every byte arrives", received == sizeof(payload), NULL);
  ok("send slow: it took the event loop more than one turn", turns > 1, NULL);
  char detail[96];
  snprintf(detail, sizeof(detail), "worst poll %.1f ms over %d turns", worst, turns);
  ok("send slow: no poll blocked on the recipient", worst < POLL_BUDGET_MS, detail);
  close(sv[1]);
}

static void send_closes_an_empty_value(void) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { ok("send empty: socketpair", 0, strerror(errno)); return; }
  ClipSends q;
  clip_sends_init(&q);
  ok("send empty: an empty value is handled", clip_send_add(&q, sv[0], "", 0, 0) == 1, NULL);
  char b[4];
  ok("send empty: the recipient sees end of stream", read(sv[1], b, sizeof(b)) == 0, NULL);
  close(sv[1]);
}

static void send_caps_the_transfers_in_flight(void) {
  ClipSends q;
  clip_sends_init(&q);
  for (int i = 0; i < CLIP_MAX_SENDS; i++) {
    int sv[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { ok("send cap: socketpair", 0, strerror(errno)); return; }
    if (clip_send_add(&q, sv[0], "x", 1, 0) != 1) { ok("send cap: a transfer is queued", 0, NULL); return; }
    close(sv[1]);
  }
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { ok("send cap: socketpair", 0, strerror(errno)); return; }
  ok("send cap: one more is refused", clip_send_add(&q, sv[0], "y", 1, 0) == 0, NULL);
  char b[4];
  ok("send cap: the refused recipient is closed", read(sv[1], b, sizeof(b)) == 0, NULL);
  close(sv[1]);
  clip_sends_drop(&q);
}

int main(void) {
  read_timeout_while_owner_never_writes();
  read_delivers_what_the_owner_writes();
  read_drops_an_oversized_value();
  read_answers_nothing_for_an_empty_selection();
  send_timeout_when_the_recipient_never_reads();
  send_reaches_a_slow_reader();
  send_closes_an_empty_value();
  send_caps_the_transfers_in_flight();
  if (failed > 0) {
    printf("\n%d failed\n", failed);
    return 1;
  }
  printf("\nall passed\n");
  return 0;
}
