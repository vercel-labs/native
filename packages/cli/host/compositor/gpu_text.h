// Text for the GPU rasterizer: a shaped CoreText line becomes GpuGlyph instances that sample the
// dual atlas. Shaping stays CoreText's (the host already caches one CTLineRef per run), so this
// layer only walks the line's runs, quantizes the horizontal subpixel phase, asks the atlas for
// each glyph's pixels, and places the quad. Everything platform-specific is behind
// gpu_text_rasterizer(); the rest of the stage can be tested with any rasterizer.

#ifndef NATIVE_GPU_TEXT_H
#define NATIVE_GPU_TEXT_H

#include "gpu_atlas.h"
#include "gpu_types.h"

#ifdef __OBJC__
#import <CoreText/CoreText.h>
#endif

#ifdef __cplusplus
extern "C" {
#endif

/** The two ends of the text coverage curve the glyph pipeline reads. The shader declares the same
 *  scalar array; the host binds it at fragment buffer 4. */
typedef struct {
  float gamma_dark;
  float gamma_light;
  float pad[2];
} GlyphTune;

/** A face table: stable ids for resolved fonts (descriptor, variation axes, palette), plus one
 *  cached font at the last device size each was rasterized at. Bounded, because an animated
 *  font-variation-settings would otherwise allocate a CoreText font per frame forever.
 *
 *  Single owner: one thread at a time mutates a GpuTextFonts (the compositor serializes glyph
 *  emission per atlas). The table holds no mutable file statics, so two atlases on two threads
 *  each own their own instance. */
typedef struct GpuTextFonts GpuTextFonts;

GpuTextFonts *gpu_text_fonts_create(void);
void gpu_text_fonts_destroy(GpuTextFonts *fonts);
/** The rasterizer the atlas calls, bound to `fonts`. Copy it into a local; it holds no state. */
GpuGlyphRasterizer gpu_text_rasterizer(GpuTextFonts *fonts);
/** The face id for a resolved font, adding it to the table on first use. */
uint32_t gpu_text_face_id(GpuTextFonts *fonts, CTFontRef font);
/** How many faces the table holds, and how many it has dropped, for tests and stats. */
int gpu_text_face_count(GpuTextFonts *fonts);
uint64_t gpu_text_face_evictions(GpuTextFonts *fonts);

/** Glyph-cache counters: resolved-font probe hits and misses, face keys built, and COLR table
 *  probes. For tests and stats; the struct is plain data the caller owns. */
typedef struct {
  uint64_t font_hits, font_misses, key_builds, colr_queries;
} GpuTextCacheCounts;
void gpu_text_cache_counts(GpuTextFonts *fonts, GpuTextCacheCounts *out);

/** Test hook: make gpu_text_add_line copy the run's glyphs and positions even when CoreText
 *  offers its own arrays, so the stack and heap copy paths can run under a sanitizer. */
void gpu_text_force_copies(GpuTextFonts *fonts, int on);

/** Where a command's glyphs go. `color` is straight 0xRRGGBBAA; `scale` the device scale. */
typedef struct {
  GpuTextFonts *fonts;
  GpuAtlas *atlas;
  const GpuGlyphRasterizer *rasterizer;
  double scale;
  uint32_t color;
  int fake_bold;
  int fake_italic;
  GpuGlyph *out;
  int cap;
  int count;
  /** Set when a glyph has to be drawn by CoreGraphics (too large for the atlas). */
  int fallback;
  /** Set when a page is still in flight; the caller waits for this frame and calls again. */
  uint64_t wait_frame;
} GpuTextRun;

void gpu_text_run_init(GpuTextRun *run, GpuTextFonts *fonts, GpuAtlas *atlas,
                       const GpuGlyphRasterizer *rasterizer, double scale, uint32_t color,
                       int fake_bold, int fake_italic, GpuGlyph *out, int cap);

/** Emits the glyphs of one shaped line whose origin is `x` CSS px and whose baseline is `baseline`
 *  CSS px. Answers the number added, or -1 when the caller must wait (see wait_frame). Calling it
 *  again after the wait is safe: glyphs packed on the first pass are cache hits. */
int gpu_text_add_line(GpuTextRun *run, CTLineRef line, double x, double baseline);

#ifdef __cplusplus
}
#endif

#endif
