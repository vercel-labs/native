// The host's resolved-font cache under the thread sanitizer: several raster-worker threads churn
// through more than the 256-entry bound while a resetter clears the caches, and every lookup must
// stay inside the cache's lock. Built with ASan and TSan by tests/font-cache-race.ts and linked
// against the real host translation unit.
//
// The host is included, not copied: font_for, the 256-entry order, the fake-face maps and the run
// list are the ones the app uses.

#include "../host/macos.m"

#include <pthread.h>
#include <stdio.h>

#define THREADS 8
#define LOOKUPS 1500

static void *churn(void *arg) {
  long id = (long)arg;
  for (int i = 0; i < LOOKUPS; i++) {
    // More than 256 distinct size/weight keys in total, so the bound evicts while other threads
    // are reading and filling the same maps.
    double size = 10.0 + (double)((id * LOOKUPS + i) % 2048) * 0.01;
    NSFont *font = font_for(size, 0);
    if (font == nil) {
      fprintf(stderr, "font-cache-race: font_for(%g) answered nil\n", size);
      return NULL;
    }
    (void)font_is_fake_bold(size, 0);
    (void)font_is_fake_italic(size, 0);
  }
  return NULL;
}

/** A reset thread: a page that changes faces clears the caches while the workers look up. */
static void *reset(void *arg) {
  (void)arg;
  for (int i = 0; i < 200; i++) host_reset_fonts();
  return NULL;
}

int main(void) {
  @autoreleasepool {
    pthread_t workers[THREADS];
    pthread_t resetter;
    pthread_create(&resetter, NULL, reset, NULL);
    for (long i = 0; i < THREADS; i++) pthread_create(&workers[i], NULL, churn, (void *)i);
    for (int i = 0; i < THREADS; i++) pthread_join(workers[i], NULL);
    pthread_join(resetter, NULL);
    host_reset_fonts();
    fprintf(stderr, "font-cache-race: done\n");
    return 0;
  }
}
