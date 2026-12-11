// The host's line cache under the address sanitizer: a second pass over 1200 strings, a flood that
// evicts a line the caller still holds, a reused buffer whose length and size change, a generation
// bump, eight threads with bumps in flight, and the per-thread font table at its bound. The host is
// included, not copied: these are the line_for_text, clear_text_caches and font_ref the app uses.
//
// Built by tests/text-line-cache.ts with address sanitizer.

#include "../host/macos.m"
#include "compositor/gpu_text.h"
#include "compositor/gpu_text_mac.h"

#include <pthread.h>
#include <stdio.h>
#include <unistd.h>

static int g_failures = 0;

static void ok(const char *name, int cond, const char *detail) {
  if (!cond) g_failures++;
  printf("%s %s%s%s\n", cond ? "ok  " : "FAIL", name, (!cond && detail != NULL) ? " - " : "",
         (!cond && detail != NULL) ? detail : "");
}

static CTLineRef take_line(const char *s, size_t n, double size, double weight) {
  return line_for_text(s, n, size, weight, 0, 0, YES);
}

static void release_line(CTLineRef line) {
  if (line != NULL) CFRelease(line);
}

/** A second pass over the same text in fresh buffers: the pointer cache cannot match, so the
 *  content table has to answer. */
static void second_pass(void) {
  enum { N = 1200 };
  static char first[N][24];
  static char second[N][24];
  for (int i = 0; i < N; i++) {
    snprintf(first[i], sizeof(first[i]), "line-%04d", i);
    snprintf(second[i], sizeof(second[i]), "line-%04d", i);
  }
  for (int i = 0; i < N; i++) {
    release_line(take_line(first[i], strlen(first[i]), 12, 400));
  }
  HTextCache *cache = thread_text_cache();
  uint64_t before_hits = cache->line_hits + cache->line_ptr_hits;
  int hits = 0;
  for (int i = 0; i < N; i++) {
    uint64_t before = cache->line_hits + cache->line_ptr_hits;
    release_line(take_line(second[i], strlen(second[i]), 12, 400));
    if (cache->line_hits + cache->line_ptr_hits > before) hits++;
  }
  (void)before_hits;
  char detail[128];
  snprintf(detail, sizeof(detail), "%d of %d second-pass lookups hit", hits, N);
  ok("line cache: 95% of a 1200-string second pass hits", hits >= (N * 95) / 100, detail);
}

/** A line the caller holds stays valid after the table evicts it. */
static void evicted_line_survives(void) {
  const char *held_text = "held-line";
  CTLineRef held = take_line(held_text, strlen(held_text), 14, 400);
  if (held == NULL) {
    ok("line cache: a held line survives a flood", 0, "the held line did not shape");
    return;
  }
  // The caller's reference plus the table's: two. After the flood evicts the entry, the caller's
  // is the one that stays.
  CFIndex before = CFGetRetainCount(held);
  char *buf = (char *)malloc(32);
  for (int i = 0; i < 20000; i++) {
    int n = snprintf(buf, 32, "flood-%d-%d", 7, i);
    release_line(take_line(buf, (size_t)n, 11 + (i % 5), 400));
  }
  free(buf);
  CFIndex after = CFGetRetainCount(held);
  CFIndex glyphs = CTLineGetGlyphCount(held);
  char detail[160];
  snprintf(detail, sizeof(detail), "retain %ld then %ld, glyphs %ld after 20000 evictions",
           (long)before, (long)after, (long)glyphs);
  ok("line cache: a held line survives a flood",
     before == 2 && after == 1 && glyphs > 0, detail);
  release_line(held);
}

/** A line checked against the text and size it was asked for. */
static int line_matches_request(CTLineRef line, size_t len, double size) {
  if (line == NULL) return 0;
  CFRange range = CTLineGetStringRange(line);
  if ((size_t)range.length != len) return 0;
  CFArrayRef runs = CTLineGetGlyphRuns(line);
  if (runs == NULL || CFArrayGetCount(runs) == 0) return 0;
  CTRunRef run = (CTRunRef)CFArrayGetValueAtIndex(runs, 0);
  CTFontRef font = (CTFontRef)CFDictionaryGetValue(CTRunGetAttributes(run), kCTFontAttributeName);
  return font != NULL && fabs(CTFontGetSize(font) - size) < 1e-6;
}

/** The same buffer, reused with new text and a new length or size, must not be read past the
 *  length the table stored, and must answer the right line. */
static void reused_pointer(void) {
  char *buf = (char *)malloc(64);
  if (buf == NULL) return;
  int bad = 0;
  memcpy(buf, "short", 5);
  CTLineRef a = take_line(buf, 5, 12, 400);
  if (!line_matches_request(a, 5, 12)) bad++;
  for (int passes = 0; passes < 8; passes++) {
    memset(buf, 'H', 40);
    CTLineRef h = take_line(buf, 40, 20 + passes, 400);
    if (!line_matches_request(h, 40, 20 + passes)) bad++;
    release_line(h);
    memset(buf, 'W', 40);
    CTLineRef w = take_line(buf, 40, 20 + passes, 400);
    if (!line_matches_request(w, 40, 20 + passes)) bad++;
    release_line(w);
    memset(buf, 'x', 9);
    CTLineRef x = take_line(buf, 9, 12, 400);
    if (!line_matches_request(x, 9, 12)) bad++;
    release_line(x);
  }
  char detail[128];
  snprintf(detail, sizeof(detail), "%d lookups answered the wrong line", bad);
  ok("line cache: a reused buffer with a new length or size is safe", bad == 0, detail);
  release_line(a);
  free(buf);
}

/** A pointer-cache hit refreshes the line's stamp, so a hot line survives a flood of its own
 *  probe window. */
static void pointer_hit_refreshes_stamp(void) {
  clear_text_caches();
  HTextCache *cache = thread_text_cache();
  const double size = 13;
  char *a_text = (char *)malloc(64);
  if (a_text == NULL) return;
  int a_len = snprintf(a_text, 64, "stable-line-%d", 99);
  CTLineRef a = line_for_text(a_text, (size_t)a_len, size, 400, 0, 0, YES);
  if (a == NULL) {
    ok("line cache: a pointer hit keeps a hot line fresh", 0, "the line did not shape");
    free(a_text);
    return;
  }
  uint64_t h = line_hash(a_text, (uint32_t)a_len, 1, size, 400, 0, 0);
  uint32_t home = (uint32_t)(h & (LINE_SLOTS - 1));
  uint32_t a_ptr = (uint32_t)(((((uintptr_t)a_text) >> 4) ^ (uintptr_t)a_len) & (PTR_SLOTS - 1));
  // Fifteen lines that hash to the same home fill the rest of A's probe window, and none of them
  // takes A's pointer slot.
  static char warm[15][32];
  int found = 0;
  for (int k = 0; k < 200000 && found < 15; k++) {
    char candidate[32];
    int n = snprintf(candidate, sizeof(candidate), "warm-%d", k);
    uint64_t ch = line_hash(candidate, (uint32_t)n, 1, size, 400, 0, 0);
    if ((uint32_t)(ch & (LINE_SLOTS - 1)) != home) continue;
    uint32_t widx = (uint32_t)(((((uintptr_t)warm[found]) >> 4) ^ (uintptr_t)n) & (PTR_SLOTS - 1));
    if (widx == a_ptr) continue;
    memcpy(warm[found], candidate, (size_t)n + 1);
    found++;
  }
  for (int i = 0; i < found; i++) {
    release_line(take_line(warm[i], strlen(warm[i]), size, 400));
  }
  // Touch A through its own pointer after the window is full. Without the refresh its old stamp
  // is the smallest in the window and the next insert evicts it.
  uint64_t ptr_before = cache->line_ptr_hits;
  release_line(take_line(a_text, (size_t)a_len, size, 400));
  int ptr_hit = cache->line_ptr_hits > ptr_before;
  // One more line for the same window, in a buffer that leaves A's pointer slot alone.
  char *last = (char *)malloc(64);
  int last_home = 0;
  int last_len = 0;
  for (int k = 0; last != NULL && k < 200000 && !last_home; k++) {
    last_len = snprintf(last, 64, "last-%d", k);
    uint64_t lh = line_hash(last, (uint32_t)last_len, 1, size, 400, 0, 0);
    uint32_t lidx =
        (uint32_t)(((((uintptr_t)last) >> 4) ^ (uintptr_t)last_len) & (PTR_SLOTS - 1));
    last_home = (uint32_t)(lh & (LINE_SLOTS - 1)) == home && lidx != a_ptr;
  }
  if (last_home) release_line(take_line(last, (size_t)last_len, size, 400));
  free(last);
  int keep = found == 15 && last_home && ptr_hit && cache->lines[home].line == a;
  uint64_t misses_before = cache->line_misses;
  release_line(take_line(a_text, (size_t)a_len, size, 400));
  char detail[200];
  snprintf(detail, sizeof(detail), "window %d, pointer hit %d, cached %d, missed %d", found,
           ptr_hit, cache->lines[home].line == a,
           (int)(cache->line_misses - misses_before));
  ok("line cache: a pointer hit keeps a hot line fresh",
     keep && cache->line_misses == misses_before, detail);
  release_line(a);
  free(a_text);
}

/** A generation bump drops every line in the thread cache on its next lookup. */
static void generation_bump(void) {
  HTextCache *cache = thread_text_cache();
  const char *text = "generation-line";
  release_line(take_line(text, strlen(text), 12, 400));
  int old_generation = cache->generation;
  clear_text_caches();
  HTextCache *fresh = thread_text_cache();
  int empty = 1;
  for (int i = 0; i < LINE_SLOTS; i++) {
    if (fresh->lines[i].line != NULL) empty = 0;
  }
  char detail[128];
  snprintf(detail, sizeof(detail), "generation %d to %d", old_generation, fresh->generation);
  ok("line cache: a generation bump empties the thread's lines",
     fresh == cache && fresh->generation != old_generation && empty, detail);
  release_line(take_line(text, strlen(text), 12, 400));
}

typedef struct {
  int id;
  int ops;
  int failed;
} ThreadArg;

static void *thread_main(void *raw) {
  ThreadArg *arg = (ThreadArg *)raw;
  @autoreleasepool {
    char buf[48];
    for (int i = 0; i < arg->ops; i++) {
      int n = snprintf(buf, sizeof(buf), "t%d-line-%d", arg->id, i);
      CTLineRef line = line_for_text(buf, (size_t)n, 10 + (i % 7), 400, 0, 0, YES);
      if (line == NULL) {
        arg->failed++;
        continue;
      }
      CFRelease(line);
    }
  }
  return NULL;
}

/** Eight threads, each with its own cache, while the main thread keeps bumping the generation. */
static void concurrent_stress(void) {
  enum { THREADS = 8, OPS = 300 };
  pthread_t threads[THREADS];
  ThreadArg args[THREADS];
  int started = 0;
  for (int i = 0; i < THREADS; i++) {
    args[i].id = i;
    args[i].ops = OPS;
    args[i].failed = 0;
    if (pthread_create(&threads[i], NULL, thread_main, &args[i]) == 0) started++;
  }
  for (int i = 0; i < 50; i++) {
    clear_text_caches();
    usleep(1000);
  }
  int failed = 0;
  for (int i = 0; i < started; i++) pthread_join(threads[i], NULL);
  for (int i = 0; i < started; i++) failed += args[i].failed;
  char detail[128];
  snprintf(detail, sizeof(detail), "threads %d, failures %d", started, failed);
  ok("line cache: eight threads and generation bumps stay consistent",
     started == THREADS && failed == 0, detail);
}

/** The per-thread font table at its bound: 300 sizes in, every returned font is live, the table
 *  stays capped, and the bound's clear gives back exactly the table's reference. */
static void font_eviction(void) {
  clear_text_caches();
  HTextCache *cache = thread_text_cache();
  int bad = 0;
  NSFont *probe = [NSFont fontWithName:@"Helvetica" size:8.0];
  CTFontRef ct = probe != nil ? font_ref(probe) : NULL;
  if (ct == NULL || fabs(CTFontGetSize(ct) - probe.pointSize) > 1e-9) {
    ok("line cache: 300 font sizes evict without a dangling font", 0, "the first font failed");
    return;
  }
  // The table holds one reference; take a second one so the delta at the bound is observable.
  CFRetain(ct);
  CFIndex before = CFGetRetainCount(ct);
  for (int i = 1; i < FONT_CACHE_MAX; i++) {
    NSFont *f = [NSFont fontWithName:@"Helvetica" size:8.0 + i * 0.1];
    CTFontRef c = f != nil ? font_ref(f) : NULL;
    if (c == NULL || fabs(CTFontGetSize(c) - f.pointSize) > 1e-9) bad++;
  }
  // The next font is the first past the bound: the table clears before inserting it, so the
  // returned pointer is not the entry that was just dropped.
  NSFont *extra = [NSFont fontWithName:@"Helvetica" size:40.0];
  CTFontRef ct257 = extra != nil ? font_ref(extra) : NULL;
  if (ct257 == NULL || fabs(CTFontGetSize(ct257) - extra.pointSize) > 1e-9) bad++;
  CFIndex after = CFGetRetainCount(ct);
  NSUInteger retained = [cache.fonts count];
  for (int i = 1; i <= 43; i++) {
    NSFont *f = [NSFont fontWithName:@"Helvetica" size:40.0 + i * 0.1];
    CTFontRef c = f != nil ? font_ref(f) : NULL;
    if (c == NULL || fabs(CTFontGetSize(c) - f.pointSize) > 1e-9) bad++;
  }
  char detail[200];
  snprintf(detail, sizeof(detail),
           "bad %d, retain %ld to %ld, table %lu at the bound", bad, (long)before,
           (long)after, (unsigned long)retained);
  ok("line cache: 300 font sizes evict without a dangling font",
     bad == 0 && before - after == 1 && after >= 1 && retained <= FONT_CACHE_MAX, detail);
  CFRelease(ct);
}

/** A line shaped directly with CoreText, for the glyph-copy checks. */
static CTLineRef shape_ct_line(CTFontRef font, const char *text) {
  CFStringRef s = CFStringCreateWithCString(NULL, text, kCFStringEncodingUTF8);
  if (s == NULL) return NULL;
  CFMutableDictionaryRef attrs =
      CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks,
                                &kCFTypeDictionaryValueCallBacks);
  CFDictionarySetValue(attrs, kCTFontAttributeName, font);
  CFAttributedStringRef as = CFAttributedStringCreate(NULL, s, attrs);
  CTLineRef line = as != NULL ? CTLineCreateWithAttributedString(as) : NULL;
  if (as != NULL) CFRelease(as);
  CFRelease(attrs);
  CFRelease(s);
  return line;
}

/** The glyph emitter's copy paths under the sanitizer: CoreText's borrowed run arrays are forced
 *  off, so a short run copies into the stack buffers and a long one mallocs and frees its own.
 *  A copy path that frees an array it never allocated aborts here. */
static void glyph_copy_paths(void) {
  GpuTextFonts *fonts = gpu_text_fonts_create();
  GpuAtlas atlas;
  gpu_atlas_init(&atlas);
  GpuGlyphRasterizer rasterizer = gpu_text_rasterizer(fonts);
  CTFontRef font = CTFontCreateWithName(CFSTR("Helvetica"), 12, NULL);
  CTLineRef short_line = font != NULL ? shape_ct_line(font, "Hamburgefonstiv") : NULL;
  char long_text[321];
  memset(long_text, 'H', 320);
  long_text[320] = '\0';
  CTLineRef long_line = font != NULL ? shape_ct_line(font, long_text) : NULL;
  if (short_line == NULL || long_line == NULL) {
    ok("glyph copies: the stack and heap paths pack", 0, "a line did not shape");
  } else {
    CFIndex short_n = CTLineGetGlyphCount(short_line);
    CFIndex long_n = CTLineGetGlyphCount(long_line);
    gpu_text_force_copies(fonts, 1);
    GpuGlyph glyphs[512];
    GpuTextRun run;
    gpu_atlas_begin_frame(&atlas, 1);
    gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, glyphs, 512);
    int short_added = gpu_text_add_line(&run, short_line, 10, 20);
    int short_fallback = run.fallback;
    gpu_atlas_begin_frame(&atlas, 2);
    gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, glyphs, 512);
    int long_added = gpu_text_add_line(&run, long_line, 10, 20);
    int long_fallback = run.fallback;
    char detail[160];
    snprintf(detail, sizeof(detail), "short %d/%ld fallback %d, long %d/%ld fallback %d",
             short_added, (long)short_n, short_fallback, long_added, (long)long_n, long_fallback);
    ok("glyph copies: the stack and heap paths pack",
       short_n > 0 && short_n <= 256 && long_n > 256 && short_added == short_n &&
       long_added == long_n && short_fallback == 0 && long_fallback == 0, detail);
  }
  if (short_line != NULL) CFRelease(short_line);
  if (long_line != NULL) CFRelease(long_line);
  if (font != NULL) CFRelease(font);
  gpu_text_fonts_destroy(fonts);
  gpu_atlas_free(&atlas);
}

int main(void) {
  @autoreleasepool {
    glyph_copy_paths();
    second_pass();
    evicted_line_survives();
    reused_pointer();
    pointer_hit_refreshes_stamp();
    generation_bump();
    concurrent_stress();
    font_eviction();
    printf(g_failures == 0 ? "\nall passed\n" : "\n%d failed\n", g_failures);
    return g_failures == 0 ? 0 : 1;
  }
}
