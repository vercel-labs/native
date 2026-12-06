// CoreText behind gpu_text.h: it resolves a face id, measures a glyph, and rasterizes it into the
// atlas at a quarter-pixel horizontal phase. Included by macos.m; the standalone text test compiles
// it directly, so it uses no AppKit and no file-static state from the host.

#include "gpu_text.h"

#import <CoreGraphics/CoreGraphics.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define GPU_TEXT_MAX_FACES 256

// The glyph instance the shader reads is a scalar-array layout; a float4 on either side would move
// every field after pos_size. The atlas's hit and the emitter both fill these offsets.
_Static_assert(sizeof(GpuGlyph) == 48, "GpuGlyph must be 48 bytes");
_Static_assert(offsetof(GpuGlyph, pos_size) == 0, "GpuGlyph.pos_size must start at 0");
_Static_assert(offsetof(GpuGlyph, uv_rect) == 16, "GpuGlyph.uv_rect must start at 16");
_Static_assert(offsetof(GpuGlyph, color_rgba8) == 32, "GpuGlyph.color_rgba8 must start at 32");
_Static_assert(offsetof(GpuGlyph, xform_id) == 36, "GpuGlyph.xform_id must start at 36");
_Static_assert(offsetof(GpuGlyph, clip_id) == 40, "GpuGlyph.clip_id must start at 40");
_Static_assert(offsetof(GpuGlyph, flags) == 44, "GpuGlyph.flags must start at 44");

// CoreText exports these though the SDK headers do not declare them.
extern const CFStringRef kCTFontPaletteAttribute;
extern const CFStringRef kCTFontPaletteColorsAttribute;

typedef struct {
  char *key;
  uint32_t id;
  CTFontDescriptorRef desc;
  CTFontRef scaled;   // the face at scaled_size, kept for the next glyph at that size
  double scaled_size;
  uint64_t used;
} GpuTextFace;

struct GpuTextFonts {
  GpuTextFace faces[GPU_TEXT_MAX_FACES];
  int count;
  uint32_t next_id;
  uint64_t tick;
  uint64_t evictions;
};

// --- Face keys ---------------------------------------------------------------

static int axis_cmp(const void *a, const void *b) {
  int32_t x = *(const int32_t *)a, y = *(const int32_t *)b;
  return x < y ? -1 : x > y ? 1 : 0;
}

static void append_num(CFMutableStringRef s, const char *label, double v) {
  CFStringRef piece = CFStringCreateWithFormat(NULL, NULL, CFSTR("|%s%.6g"), label, v);
  if (piece != NULL) {
    CFStringAppend(s, piece);
    CFRelease(piece);
  }
}

static void append_u32(CFMutableStringRef s, const char *label, uint32_t v) {
  CFStringRef piece = CFStringCreateWithFormat(NULL, NULL, CFSTR("|%s%u"), label, (unsigned)v);
  if (piece != NULL) {
    CFStringAppend(s, piece);
    CFRelease(piece);
  }
}

/** A canonical string for everything a face id stands for: the PostScript name, the variation
 *  axes quantized the way the atlas quantizes them, and the palette. Two fonts with the same
 *  string rasterize the same outline, whatever CoreText object they are. */
static char *gpu_text_face_key(CTFontRef font) {
  CFMutableStringRef s = CFStringCreateMutable(NULL, 0);
  if (s == NULL) return NULL;
  CFStringRef name = CTFontCopyPostScriptName(font);
  if (name != NULL) {
    CFStringAppend(s, name);
    CFRelease(name);
  }
  CFDictionaryRef variations = CTFontCopyVariation(font);
  if (variations != NULL) {
    CFIndex n = CFDictionaryGetCount(variations);
    if (n > 0) {
      CFTypeRef *keys = (CFTypeRef *)calloc((size_t)n, sizeof(CFTypeRef));
      CFTypeRef *values = (CFTypeRef *)calloc((size_t)n, sizeof(CFTypeRef));
      if (keys != NULL && values != NULL) {
        CFDictionaryGetKeysAndValues(variations, (const void **)keys, (const void **)values);
        int32_t *tags = (int32_t *)calloc((size_t)n, sizeof(int32_t));
        if (tags != NULL) {
          for (CFIndex i = 0; i < n; i++) tags[i] = (int32_t)CFNumberGetValue((CFNumberRef)keys[i],
                                                                            kCFNumberSInt32Type, &tags[i]);
          // The sort orders the axes, so the same settings name the same face.
          int32_t *order = (int32_t *)calloc((size_t)n, sizeof(int32_t));
          if (order != NULL) {
            for (CFIndex i = 0; i < n; i++) order[i] = tags[i];
            qsort(order, (size_t)n, sizeof(int32_t), axis_cmp);
            for (CFIndex i = 0; i < n; i++) {
              for (CFIndex j = 0; j < n; j++) {
                if (tags[j] != order[i]) continue;
                double v = 0;
                CFNumberGetValue((CFNumberRef)values[j], kCFNumberDoubleType, &v);
                // Wide-range axes move in quarters; the narrow ones in hundredths.
                BOOL narrow = tags[j] == (int32_t)0x6974616c /* ital */ ||
                              tags[j] == (int32_t)0x47524144 /* GRAD */;
                double q = narrow ? round(v * 100.0) / 100.0 : round(v * 4.0) / 4.0;
                append_u32(s, "a", (uint32_t)tags[j]);
                append_num(s, "", q);
                break;
              }
            }
            free(order);
          }
          free(tags);
        }
      }
      free(keys);
      free(values);
    }
    CFRelease(variations);
  }
  CFTypeRef palette = CTFontCopyAttribute(font, kCTFontPaletteAttribute);
  if (palette != NULL) {
    int32_t p = -1;
    if (CFGetTypeID(palette) == CFNumberGetTypeID()) CFNumberGetValue((CFNumberRef)palette, kCFNumberSInt32Type, &p);
    append_num(s, "p", (double)p);
    CFRelease(palette);
  }
  CFTypeRef paletteColors = CTFontCopyAttribute(font, kCTFontPaletteColorsAttribute);
  if (paletteColors != NULL) {
    // The overrides are colours, so their description is enough to tell two palettes apart.
    CFStringRef desc = CFCopyDescription(paletteColors);
    if (desc != NULL) {
      CFStringAppend(s, CFSTR("|c"));
      CFStringAppend(s, desc);
      CFRelease(desc);
    }
    CFRelease(paletteColors);
  }
  CFIndex len = CFStringGetLength(s);
  CFIndex bytes = CFStringGetMaximumSizeForEncoding(len, kCFStringEncodingUTF8) + 1;
  char *out = (char *)malloc((size_t)bytes);
  if (out == NULL || !CFStringGetCString(s, out, bytes, kCFStringEncodingUTF8)) {
    free(out);
    out = NULL;
  }
  CFRelease(s);
  return out;
}

static void gpu_text_face_drop(GpuTextFonts *fonts, GpuTextFace *face) {
  if (face->key != NULL) free(face->key);
  if (face->desc != NULL) CFRelease(face->desc);
  if (face->scaled != NULL) CFRelease(face->scaled);
  memset(face, 0, sizeof(*face));
  fonts->evictions++;
}

GpuTextFonts *gpu_text_fonts_create(void) {
  GpuTextFonts *fonts = (GpuTextFonts *)calloc(1, sizeof(*fonts));
  if (fonts == NULL) return NULL;
  fonts->next_id = 1;
  return fonts;
}

void gpu_text_fonts_destroy(GpuTextFonts *fonts) {
  if (fonts == NULL) return;
  for (int i = 0; i < fonts->count; i++) gpu_text_face_drop(fonts, &fonts->faces[i]);
  free(fonts);
}

int gpu_text_face_count(GpuTextFonts *fonts) { return fonts == NULL ? 0 : fonts->count; }
uint64_t gpu_text_face_evictions(GpuTextFonts *fonts) { return fonts == NULL ? 0 : fonts->evictions; }

uint32_t gpu_text_face_id(GpuTextFonts *fonts, CTFontRef font) {
  if (fonts == NULL || font == NULL) return 0;
  char *key = gpu_text_face_key(font);
  if (key == NULL) return 0;
  for (int i = 0; i < fonts->count; i++) {
    GpuTextFace *face = &fonts->faces[i];
    if (face->key != NULL && strcmp(face->key, key) == 0) {
      face->used = ++fonts->tick;
      free(key);
      return face->id;
    }
  }
  GpuTextFace *slot = NULL;
  if (fonts->count < GPU_TEXT_MAX_FACES) {
    slot = &fonts->faces[fonts->count++];
  } else {
    uint64_t oldest = UINT64_MAX;
    for (int i = 0; i < fonts->count; i++) {
      if (fonts->faces[i].used < oldest) {
        oldest = fonts->faces[i].used;
        slot = &fonts->faces[i];
      }
    }
    if (slot != NULL) gpu_text_face_drop(fonts, slot);
  }
  if (slot == NULL) {
    free(key);
    return 0;
  }
  memset(slot, 0, sizeof(*slot));
  slot->key = key;
  slot->id = fonts->next_id++;
  slot->desc = CTFontCopyFontDescriptor(font);
  slot->used = ++fonts->tick;
  return slot->id;
}

/** The face at `size` device pixels, or NULL for an unknown id. The copy keeps the descriptor's
 *  variation axes and palette. */
static CTFontRef gpu_text_font_at(GpuTextFonts *fonts, uint32_t id, double size) {
  if (fonts == NULL || id == 0 || size <= 0) return NULL;
  for (int i = 0; i < fonts->count; i++) {
    GpuTextFace *face = &fonts->faces[i];
    if (face->id != id) continue;
    face->used = ++fonts->tick;
    if (face->scaled != NULL && fabs(face->scaled_size - size) < 1e-6) return face->scaled;
    if (face->scaled != NULL) CFRelease(face->scaled);
    face->scaled = face->desc != NULL ? CTFontCreateWithFontDescriptor(face->desc, (CGFloat)size, NULL) : NULL;
    face->scaled_size = size;
    return face->scaled;
  }
  return NULL;
}

// --- Measuring and rasterizing ----------------------------------------------

static int gpu_text_measure(void *ctx, const GpuGlyphKey *key, GpuGlyphBox *box) {
  GpuTextFonts *fonts = (GpuTextFonts *)ctx;
  double size = key->size_q / 4.0;
  CTFontRef font = gpu_text_font_at(fonts, key->face_id, size);
  if (font == NULL) return 0;
  CGGlyph glyph = (CGGlyph)key->glyph_id;
  CGRect r = CTFontGetBoundingRectsForGlyphs(font, kCTFontOrientationHorizontal, &glyph, NULL, 1);
  if (r.size.width <= 0 || r.size.height <= 0) {
    if ((key->flags & GPU_GLYPH_COLOR) == 0) return 0;
    // A colour bitmap glyph can answer an empty outline box; use its advance and the em box.
    double advance = CTFontGetAdvancesForGlyphs(font, kCTFontOrientationHorizontal, &glyph, NULL, 1);
    if (advance <= 0) advance = size;
    r = CGRectMake(0, -0.25 * size, advance, size);
  }
  double x0 = floor(r.origin.x);
  double x1 = ceil(r.origin.x + r.size.width);
  double y0 = floor(r.origin.y);
  double y1 = ceil(r.origin.y + r.size.height);
  // The synthetic faces paint outside the outline: a bold stroke adds half its width on every
  // side, and an oblique shear moves the top of the glyph 0.25 of its height to the right (and a
  // descender the same to the left).
  if (key->flags & GPU_GLYPH_FAKE_BOLD) {
    double half = size / 24.0 / 2.0 + 1.0;
    x0 -= half; x1 += half;
    y0 -= half; y1 += half;
  }
  if (key->flags & GPU_GLYPH_FAKE_ITALIC) {
    if (y1 > 0) x1 += y1 * 0.25 + 1.0;
    if (y0 < 0) x0 -= -y0 * 0.25 + 1.0;
  }
  box->x0 = (int)floor(x0);
  box->y_top = (int)-ceil(y1);
  box->w = (int)(ceil(x1) - floor(x0));
  box->h = (int)(ceil(y1) - floor(y0));
  return box->w > 0 && box->h > 0;
}

static void gpu_text_rasterize(void *ctx, const GpuGlyphKey *key, const GpuGlyphBox *box,
                               uint8_t *dst, size_t stride) {
  GpuTextFonts *fonts = (GpuTextFonts *)ctx;
  double size = key->size_q / 4.0;
  CTFontRef font = gpu_text_font_at(fonts, key->face_id, size);
  if (font == NULL) return;
  int w = box->w + 2 * GPU_ATLAS_GUTTER;
  int h = box->h + 2 * GPU_ATLAS_GUTTER;
  int color = (key->flags & GPU_GLYPH_COLOR) != 0;
  const int m = GPU_ATLAS_GUTTER;
  // The pen: the glyph is drawn at a quarter-pixel phase, so its coverage carries the subpixel
  // position. The context's y-down space makes a user y the bitmap row the host samples.
  double pen_x = m - box->x0 + key->sub_x * 0.25;
  // y_top is -ceil(max y), so the baseline row that puts the ink's top at row `m` is m - y_top.
  double baseline_row = (double)(m - box->y_top);
  CGColorSpaceRef cs = color ? CGColorSpaceCreateWithName(kCGColorSpaceSRGB)
                             : CGColorSpaceCreateDeviceGray();
  CGBitmapInfo info = color
      ? (CGBitmapInfo)(kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little)
      : (CGBitmapInfo)kCGImageAlphaNone;
  CGContextRef c = CGBitmapContextCreateWithData(dst, (size_t)w, (size_t)h, 8, stride, cs, info,
                                                 NULL, NULL);
  if (c != NULL) {
    if (color) {
      CGContextClearRect(c, CGRectMake(0, 0, w, h));
    } else {
      CGContextSetGrayFillColor(c, 0, 1);
      CGContextFillRect(c, CGRectMake(0, 0, w, h));
      CGContextSetGrayFillColor(c, 1, 1);
    }
    // The host draws its lines in a y-down context with this text matrix; a glyph must go through
    // the same pose or CoreText's hinting gives it a different edge coverage.
    CGContextTranslateCTM(c, 0, h);
    CGContextScaleCTM(c, 1, -1);
    CGContextSetShouldAntialias(c, true);
    CGContextSetShouldSmoothFonts(c, false);
    CGContextSetAllowsFontSmoothing(c, false);
    CGContextSetShouldSubpixelPositionFonts(c, true);
    CGContextSetAllowsFontSubpixelPositioning(c, true);
    CGContextSetAllowsFontSubpixelQuantization(c, false);
    CGContextSetTextMatrix(c, CGAffineTransformMakeScale(1, -1));
    if (color) {
      if (key->colr_fg != 0) {
        CGContextSetRGBFillColor(c, ((key->colr_fg >> 24) & 255) / 255.0,
                                 ((key->colr_fg >> 16) & 255) / 255.0,
                                 ((key->colr_fg >> 8) & 255) / 255.0,
                                 (key->colr_fg & 255) / 255.0);
      } else {
        CGContextSetRGBFillColor(c, 1, 1, 1, 1);
      }
    }
    CGGlyph glyph = (CGGlyph)key->glyph_id;
    if (key->flags & GPU_GLYPH_FAKE_ITALIC) {
      CGContextSaveGState(c);
      // Shear about the baseline: a point t rows above it moves 0.25*t to the right, the slant
      // the host's fake_italic_matrix gives a run.
      CGContextTranslateCTM(c, 0, baseline_row);
      CGContextConcatCTM(c, CGAffineTransformMake(1, 0, -0.25, 1, 0, 0));
      CGContextTranslateCTM(c, 0, -baseline_row);
    }
    if (key->flags & GPU_GLYPH_FAKE_BOLD) {
      CGContextSetTextDrawingMode(c, kCGTextFillStroke);
      CGContextSetLineWidth(c, size / 24.0);
      if (color) CGContextSetRGBStrokeColor(c, 1, 1, 1, 1);
      else CGContextSetGrayStrokeColor(c, 1, 1);
    } else {
      CGContextSetTextDrawingMode(c, kCGTextFill);
    }
    // The text matrix turns the glyphs over; a position is transformed by it too, so the y is
    // negated to land on the baseline row.
    CGPoint at = CGPointMake((CGFloat)pen_x, (CGFloat)-baseline_row);
    CTFontDrawGlyphs(font, &glyph, &at, 1, c);
    if (key->flags & GPU_GLYPH_FAKE_ITALIC) CGContextRestoreGState(c);
    CGContextRelease(c);
  }
  if (cs != NULL) CGColorSpaceRelease(cs);
}

GpuGlyphRasterizer gpu_text_rasterizer(GpuTextFonts *fonts) {
  GpuGlyphRasterizer r;
  r.ctx = fonts;
  r.measure = gpu_text_measure;
  r.rasterize = gpu_text_rasterize;
  return r;
}

// --- Emitting a shaped line --------------------------------------------------

void gpu_text_run_init(GpuTextRun *run, GpuTextFonts *fonts, GpuAtlas *atlas,
                       const GpuGlyphRasterizer *rasterizer, double scale, uint32_t color,
                       int fake_bold, int fake_italic, GpuGlyph *out, int cap) {
  memset(run, 0, sizeof(*run));
  run->fonts = fonts;
  run->atlas = atlas;
  run->rasterizer = rasterizer;
  run->scale = scale <= 0 ? 1.0 : scale;
  run->color = color;
  run->fake_bold = fake_bold;
  run->fake_italic = fake_italic;
  run->out = out;
  run->cap = cap;
}

/** Packs a straight colour's run alpha into premultiplied RGBA8, where the shader multiplies by
 *  the coverage. */
static uint32_t gpu_text_premul(uint32_t color, float cov) {
  uint32_t a = color & 255u;
  uint32_t r = (color >> 24) & 255u, g = (color >> 16) & 255u, b = (color >> 8) & 255u;
  uint32_t aa = (uint32_t)(a * cov + 0.5f);
  uint32_t rr = (uint32_t)((r * a) / 255.0f * cov + 0.5f);
  uint32_t gg = (uint32_t)((g * a) / 255.0f * cov + 0.5f);
  uint32_t bb = (uint32_t)((b * a) / 255.0f * cov + 0.5f);
  return (rr << 24) | (gg << 16) | (bb << 8) | aa;
}

int gpu_text_add_line(GpuTextRun *run, CTLineRef line, double x, double baseline) {
  if (run == NULL || line == NULL || run->atlas == NULL) return 0;
  CFArrayRef runs = CTLineGetGlyphRuns(line);
  if (runs == NULL) return 0;
  CFIndex run_count = CFArrayGetCount(runs);
  int added = 0;
  for (CFIndex ri = 0; ri < run_count; ri++) {
    CTRunRef ct_run = (CTRunRef)CFArrayGetValueAtIndex(runs, ri);
    CFIndex n = CTRunGetGlyphCount(ct_run);
    if (n <= 0) continue;
    CFDictionaryRef attrs = CTRunGetAttributes(ct_run);
    CTFontRef font = (CTFontRef)CFDictionaryGetValue(attrs, kCTFontAttributeName);
    if (font == NULL) {
      run->fallback = 1;
      continue;
    }
    double dev_size = CTFontGetSize(font) * run->scale;
    uint32_t face_id = gpu_text_face_id(run->fonts, font);
    int is_color = (CTFontGetSymbolicTraits(font) & kCTFontTraitColorGlyphs) != 0;
    uint32_t colr_fg = 0;
    if (is_color) {
      // Only a COLR face reads currentColor from the fill; an sbix/CBDT bitmap carries its own.
      CFDataRef colr = CTFontCopyTable(font, kCTFontTableCOLR, 0);
      if (colr != NULL) {
        colr_fg = run->color;
        CFRelease(colr);
      }
    }
    CGGlyph stack_glyphs[256];
    CGPoint stack_positions[256];
    CGGlyph *glyphs = n <= 256 ? stack_glyphs : (CGGlyph *)malloc((size_t)n * sizeof(CGGlyph));
    CGPoint *positions = n <= 256 ? stack_positions : (CGPoint *)malloc((size_t)n * sizeof(CGPoint));
    if (glyphs == NULL || positions == NULL) {
      free(glyphs);
      free(positions);
      run->fallback = 1;
      continue;
    }
    CTRunGetGlyphs(ct_run, CFRangeMake(0, n), glyphs);
    CTRunGetPositions(ct_run, CFRangeMake(0, n), positions);
    for (CFIndex i = 0; i < n; i++) {
      double dev_x = (x + positions[i].x) * run->scale;
      double dev_baseline = round((baseline - positions[i].y) * run->scale);
      GpuGlyphKey key;
      memset(&key, 0, sizeof(key));
      key.face_id = face_id;
      key.glyph_id = (uint16_t)glyphs[i];
      key.size_q = (uint16_t)lrint(dev_size * 4.0);
      key.flags = (uint8_t)((run->fake_bold ? GPU_GLYPH_FAKE_BOLD : 0) |
                            (run->fake_italic ? GPU_GLYPH_FAKE_ITALIC : 0) |
                            (is_color ? GPU_GLYPH_COLOR : 0));
      key.colr_fg = colr_fg;
      if (dev_size < 48.0) {
        double frac = dev_x - floor(dev_x);
        int phase = (int)(floor(frac * 4.0 + 0.5));
        key.sub_x = (uint8_t)(phase & 3);
        // A phase that rounded up to a whole pixel starts the glyph one pixel later.
        dev_x = phase >= 4 ? floor(dev_x) + 1.0 : floor(dev_x + 0.125);
      } else {
        key.sub_x = 0;
        dev_x = round(dev_x);
      }
      if (key.size_q == 0) {
        run->fallback = 1;
        continue;
      }
      GpuAtlasHit hit = gpu_atlas_glyph(run->atlas, &key, run->rasterizer);
      if (hit.status == GPU_ATLAS_EMPTY) continue;
      if (hit.status == GPU_ATLAS_WAIT) {
        run->wait_frame = hit.wait_frame;
        if (glyphs != stack_glyphs) free(glyphs);
        if (positions != stack_positions) free(positions);
        return -1;
      }
      if (hit.status != GPU_ATLAS_OK) {
        run->fallback = 1;
        continue;
      }
      if (run->count >= run->cap) {
        run->fallback = 1;
        continue;
      }
      GpuGlyph *g = &run->out[run->count++];
      g->pos_size[0] = (float)(dev_x + hit.x0 - GPU_ATLAS_GUTTER);
      g->pos_size[1] = (float)(dev_baseline + hit.y_top - GPU_ATLAS_GUTTER);
      g->pos_size[2] = (float)hit.w;
      g->pos_size[3] = (float)hit.h;
      g->uv_rect[0] = hit.uv[0];
      g->uv_rect[1] = hit.uv[1];
      g->uv_rect[2] = hit.uv[2];
      g->uv_rect[3] = hit.uv[3];
      g->color_rgba8 = gpu_text_premul(run->color, 1.0f);
      g->xform_id = 0;
      g->clip_id = 0;
      g->flags = (uint32_t)hit.page | (is_color ? GPU_GLYPH_IS_COLOR : 0) |
                 (is_color ? 0 : GPU_GLYPH_APPLY_GAMMA);
      added++;
    }
    if (glyphs != stack_glyphs) free(glyphs);
    if (positions != stack_positions) free(positions);
  }
  return added;
}
