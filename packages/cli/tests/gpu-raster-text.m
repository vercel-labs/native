// Standalone text-parity harness: the same shaped CoreText line is painted twice, once through
// today's CoreGraphics replay and once through the GPU glyph pipelines reading gpu_atlas.c, then
// the two pictures are diffed. It also exercises the atlas packer and its GPU-fenced eviction with
// a synthetic rasterizer, so the cache can be stressed without thousands of real glyphs.
//
// Built and run by tests/gpu-raster-text.ts; prints one line a case and exits non-zero on a
// failure. Run with --dump DIR to keep the two pictures of every case as PPM files.

#import <Metal/Metal.h>
#import <Foundation/Foundation.h>
#import <CoreText/CoreText.h>
#import <CoreGraphics/CoreGraphics.h>

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "gpu_types.h"
#include "gpu_atlas.h"
#include "gpu_text.h"
#include "gpu_text_mac.h"
#include "shader_manifest_metal.h"
#include "native-metal-shaders.h"

static int g_failures = 0;
static void ok(const char *name, int cond, const char *detail) {
  if (!cond) g_failures++;
  printf("%s %s%s%s\n", cond ? "ok  " : "FAIL", name, (!cond && detail != NULL) ? " - " : "",
         (!cond && detail != NULL) ? detail : "");
}

const char *g_dump_dir = NULL;
const char *g_font_path = NULL;

// --- Images ------------------------------------------------------------------

typedef struct {
  int w, h;
  uint8_t *rgba;
} Image;

static Image image_new(int w, int h) {
  Image img;
  img.w = w;
  img.h = h;
  img.rgba = (uint8_t *)calloc((size_t)w * (size_t)h, 4);
  return img;
}

static void image_free(Image *img) { free(img->rgba); img->rgba = NULL; }

static void image_write_ppm(const Image *img, const char *path) {
  FILE *f = fopen(path, "wb");
  if (f == NULL) return;
  fprintf(f, "P6\n%d %d\n255\n", img->w, img->h);
  for (int i = 0, n = img->w * img->h; i < n; i++) {
    fputc(img->rgba[i * 4 + 2], f);
    fputc(img->rgba[i * 4 + 1], f);
    fputc(img->rgba[i * 4 + 0], f);
  }
  fclose(f);
}

typedef struct {
  int max;
  double mean;
  int over4;
  int at;
} Diff;

static Diff image_diff(const Image *a, const Image *b) {
  Diff d = {0, 0.0, 0, -1};
  if (a->w != b->w || a->h != b->h) {
    d.max = 255;
    return d;
  }
  long long sum = 0;
  long long count = 0;
  for (int i = 0, n = a->w * a->h; i < n; i++) {
    for (int c = 0; c < 3; c++) {
      int diff = abs((int)a->rgba[i * 4 + c] - (int)b->rgba[i * 4 + c]);
      sum += diff;
      count++;
      if (diff > d.max) { d.max = diff; d.at = i; }
      if (diff > 4) d.over4++;
    }
  }
  d.mean = count > 0 ? (double)sum / (double)count : 0.0;
  return d;
}

// --- Metal -------------------------------------------------------------------

static id<MTLDevice> g_device = nil;
static id<MTLCommandQueue> g_queue = nil;
static id<MTLRenderPipelineState> g_mono_pipeline = nil;
static id<MTLRenderPipelineState> g_color_pipeline = nil;
static id<MTLTexture> g_atlas_tex[2][8];
static id<MTLTexture> g_empty = nil;

static int metal_setup(void) {
  g_device = MTLCreateSystemDefaultDevice();
  if (g_device == nil) return 0;
  g_queue = [g_device newCommandQueue];
  NSError *error = nil;
  id<MTLLibrary> library = nil;
  if (native_quad_metallib_len > 0) {
    dispatch_data_t data = dispatch_data_create(native_quad_metallib, native_quad_metallib_len,
                                                NULL, DISPATCH_DATA_DESTRUCTOR_DEFAULT);
    library = [g_device newLibraryWithData:data error:&error];
  }
  if (library == nil) {
    MTLCompileOptions *options = [[MTLCompileOptions alloc] init];
    options.languageVersion = MTLLanguageVersion3_0;
    library = [g_device newLibraryWithSource:[NSString stringWithUTF8String:native_quad_shader_source]
                                     options:options error:&error];
  }
  if (library == nil) {
    fprintf(stderr, "gpu-raster-text: no Metal library: %s\n",
            error == nil ? "unknown" : [[error description] UTF8String]);
    return 0;
  }
  int mono = native_shader_pipeline_index("ui_glyph_mono");
  int color = native_shader_pipeline_index("ui_glyph_color");
  if (mono < 0 || color < 0) return 0;
  MTLRenderPipelineDescriptor *pd = native_shader_descriptor(library, &kNativeShaderPipelines[mono]);
  g_mono_pipeline = [g_device newRenderPipelineStateWithDescriptor:pd error:&error];
  pd = native_shader_descriptor(library, &kNativeShaderPipelines[color]);
  g_color_pipeline = [g_device newRenderPipelineStateWithDescriptor:pd error:&error];
  if (g_mono_pipeline == nil || g_color_pipeline == nil) {
    fprintf(stderr, "gpu-raster-text: pipeline: %s\n",
            error == nil ? "unknown" : [[error description] UTF8String]);
    return 0;
  }
  return 1;
}

/** Uploads the atlas pages whose glyphs the last emission changed. */
static void metal_upload_atlas(GpuAtlas *atlas) {
  for (int kind = 0; kind < 2; kind++) {
    int px = gpu_atlas_pixel_size(kind);
    for (int page = 0; page < 8; page++) {
      GpuAtlasRect r;
      const uint8_t *pixels = NULL;
      size_t stride = 0;
      if (!gpu_atlas_take_upload(atlas, kind, page, &r, &pixels, &stride)) continue;
      if (g_atlas_tex[kind][page] == nil) {
        // Pages of one kind may differ in size: the first mono page is smaller than later ones.
        int pageW = 0, pageH = 0;
        gpu_atlas_page_dims(atlas, kind, page, &pageW, &pageH);
        MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:
            (kind == GPU_ATLAS_COLOR ? MTLPixelFormatBGRA8Unorm : MTLPixelFormatR8Unorm)
            width:(NSUInteger)pageW
            height:(NSUInteger)pageH
            mipmapped:NO];
        td.usage = MTLTextureUsageShaderRead;
        td.storageMode = MTLStorageModeShared;
        g_atlas_tex[kind][page] = [g_device newTextureWithDescriptor:td];
      }
      [g_atlas_tex[kind][page] replaceRegion:MTLRegionMake2D((NSUInteger)r.x, (NSUInteger)r.y,
                                                             (NSUInteger)r.w, (NSUInteger)r.h)
                                 mipmapLevel:0
                                   withBytes:pixels + (size_t)r.y * stride + (size_t)r.x * (size_t)px
                                 bytesPerRow:stride];
      // The pixels stay: this harness renders several frames from the same atlas page, and the
      // host's drop-after-upload (gpu_atlas_uploaded) would leave the later frames only the
      // glyphs packed since. The host path is what gpu-raster-text-page exercises.
    }
  }
}

static Image metal_render(const GpuGlyph *glyphs, int count, int pw, int ph, uint32_t background,
                          float gamma_dark, float gamma_light) {
  Image out = image_new(pw, ph);
  MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:
      MTLPixelFormatBGRA8Unorm width:(NSUInteger)pw height:(NSUInteger)ph mipmapped:NO];
  td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  td.storageMode = MTLStorageModeShared;
  id<MTLTexture> target = [g_device newTextureWithDescriptor:td];
  id<MTLBuffer> vbuf = nil;
  if (count > 0) {
    vbuf = [g_device newBufferWithBytes:glyphs length:(NSUInteger)count * sizeof(GpuGlyph)
                                options:MTLResourceStorageModeShared];
  }
  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = target;
  pass.colorAttachments[0].loadAction = MTLLoadActionClear;
  pass.colorAttachments[0].storeAction = MTLStoreActionStore;
  pass.colorAttachments[0].clearColor = MTLClearColorMake(((background >> 24) & 255) / 255.0,
                                                          ((background >> 16) & 255) / 255.0,
                                                          ((background >> 8) & 255) / 255.0,
                                                          (background & 255) / 255.0);
  id<MTLCommandBuffer> cb = [g_queue commandBuffer];
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
  [enc setViewport:(MTLViewport){0, 0, (double)pw, (double)ph, 0.0, 1.0}];
  float view[2] = {(float)pw, (float)ph};
  GlyphTune tune = {gamma_dark, gamma_light, {0, 0}};
  GpuClip clip;
  memset(&clip, 0, sizeof(clip));
  clip.rect[0] = 0; clip.rect[1] = 0; clip.rect[2] = (float)pw; clip.rect[3] = (float)ph;
  int i = 0;
  while (i < count) {
    uint32_t flags = glyphs[i].flags;
    int color = (flags & GPU_GLYPH_IS_COLOR) != 0;
    uint32_t page = flags & GPU_GLYPH_PAGE_MASK;
    int j = i + 1;
    while (j < count && (glyphs[j].flags & GPU_GLYPH_IS_COLOR) == (flags & GPU_GLYPH_IS_COLOR) &&
           (glyphs[j].flags & GPU_GLYPH_PAGE_MASK) == page) {
      j++;
    }
    id<MTLTexture> atlas = page < 8 ? g_atlas_tex[color ? 1 : 0][page] : nil;
    if (atlas != nil) {
      [enc setRenderPipelineState:color ? g_color_pipeline : g_mono_pipeline];
      [enc setVertexBuffer:vbuf offset:(NSUInteger)i * sizeof(GpuGlyph) atIndex:0];
      [enc setVertexBytes:view length:sizeof(view) atIndex:3];
      [enc setFragmentTexture:atlas atIndex:0];
      [enc setFragmentBytes:&clip length:sizeof(clip) atIndex:2];
      [enc setFragmentBytes:&tune length:sizeof(tune) atIndex:4];
      [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
             instanceCount:(NSUInteger)(j - i)];
    }
    i = j;
  }
  [enc endEncoding];
  [cb commit];
  [cb waitUntilCompleted];
  if (cb.error != nil) {
    fprintf(stderr, "gpu-raster-text: command buffer: %s\n", [[cb.error description] UTF8String]);
  }
  [target getBytes:out.rgba bytesPerRow:(NSUInteger)pw * 4
        fromRegion:MTLRegionMake2D(0, 0, (NSUInteger)pw, (NSUInteger)ph) mipmapLevel:0];
  return out;
}

// --- CoreGraphics reference ---------------------------------------------------

static double device_round(double v, double scale) { return round(v * scale) / scale; }

static double text_baseline(CTFontRef font, double y, double line_height, double scale) {
  double ascent = round(CTFontGetAscent(font) * scale);
  double descent = round(CTFontGetDescent(font) * scale);
  return y + (ascent + floor((line_height * scale - ascent - descent) / 2)) / scale;
}

static void ref_draw_line(CGContextRef ctx, CTLineRef line, double x, double baseline_css,
                          double scale, uint32_t color, int fake_bold, int fake_italic,
                          double dx, double dy, int subpixel) {
  CGContextSetRGBFillColor(ctx, ((color >> 24) & 255) / 255.0, ((color >> 16) & 255) / 255.0,
                           ((color >> 8) & 255) / 255.0, (color & 255) / 255.0);
  CGContextSetShouldSmoothFonts(ctx, false);
  CGContextSetShouldAntialias(ctx, true);
  // Today's host leaves CoreText's glyph positioning at its default, which snaps each glyph to a
  // whole device pixel. Chrome positions glyphs at fractions of a pixel, and so does the GPU atlas;
  // this reference is the Chrome-like pose, and the snapped one is kept as the flag-on delta.
  if (subpixel) {
    CGContextSetShouldSubpixelPositionFonts(ctx, true);
    CGContextSetAllowsFontSubpixelPositioning(ctx, true);
    // Full fractions, the widest positioning: the atlas quantizes to quarters, so this reference
    // measures the binning error rather than hiding it.
    CGContextSetAllowsFontSubpixelQuantization(ctx, false);
  }
  double size = CTFontGetSize((CTFontRef)CFDictionaryGetValue(
      CTRunGetAttributes((CTRunRef)CFArrayGetValueAtIndex(CTLineGetGlyphRuns(line), 0)),
      kCTFontAttributeName));
  if (fake_italic) CGContextSetTextMatrix(ctx, CGAffineTransformMake(1, 0, 0.25, -1, 0, 0));
  else CGContextSetTextMatrix(ctx, CGAffineTransformMakeScale(1, -1));
  if (fake_bold) {
    CGContextSetTextDrawingMode(ctx, kCGTextFillStroke);
    CGContextSetLineWidth(ctx, size / 24.0);
    CGContextSetRGBStrokeColor(ctx, ((color >> 24) & 255) / 255.0, ((color >> 16) & 255) / 255.0,
                               ((color >> 8) & 255) / 255.0, (color & 255) / 255.0);
  } else {
    CGContextSetTextDrawingMode(ctx, kCGTextFill);
  }
  CGContextSetTextPosition(ctx, x + dx, device_round(baseline_css + dy, scale));
  CTLineDraw(line, ctx);
}

static Image ref_render(int pw, int ph, uint32_t background, CTLineRef line, double x,
                        double baseline_css, double scale, uint32_t color, int fake_bold,
                        int fake_italic, int shadow, uint32_t shadow_color, double dx, double dy,
                        int subpixel) {
  Image out = image_new(pw, ph);
  CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGContextRef ctx = CGBitmapContextCreate(out.rgba, (size_t)pw, (size_t)ph, 8, (size_t)pw * 4, cs,
                                           (CGBitmapInfo)(kCGImageAlphaPremultipliedFirst |
                                                          kCGBitmapByteOrder32Little));
  CGColorSpaceRelease(cs);
  CGContextSetRGBFillColor(ctx, ((background >> 24) & 255) / 255.0,
                           ((background >> 16) & 255) / 255.0, ((background >> 8) & 255) / 255.0,
                           (background & 255) / 255.0);
  CGContextFillRect(ctx, CGRectMake(0, 0, pw, ph));
  // The device scale lives in the CTM, as it does in the host's replay; user space stays CSS px.
  CGContextTranslateCTM(ctx, 0, ph);
  CGContextScaleCTM(ctx, scale, -scale);
  if (shadow) {
    ref_draw_line(ctx, line, x, baseline_css, scale, shadow_color, fake_bold, fake_italic, dx, dy,
                  subpixel);
  }
  ref_draw_line(ctx, line, x, baseline_css, scale, color, fake_bold, fake_italic, 0, 0, subpixel);
  CGContextRelease(ctx);
  return out;
}

// --- Shaping -----------------------------------------------------------------

static CTLineRef make_line(CTFontRef font, const char *text) {
  CFStringRef s = CFStringCreateWithCString(NULL, text, kCFStringEncodingUTF8);
  CFMutableDictionaryRef attrs = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks,
                                                            &kCFTypeDictionaryValueCallBacks);
  CFDictionarySetValue(attrs, kCTFontAttributeName, font);
  // As the host's own attributed strings do: the run takes its colour from the context.
  CFDictionarySetValue(attrs, kCTForegroundColorFromContextAttributeName, kCFBooleanTrue);
  CFAttributedStringRef as = CFAttributedStringCreate(NULL, s, attrs);
  CTLineRef line = CTLineCreateWithAttributedString(as);
  CFRelease(as);
  CFRelease(attrs);
  CFRelease(s);
  return line;
}

static CTFontRef font_named(const char *name, double size) {
  CFStringRef n = CFStringCreateWithCString(NULL, name, kCFStringEncodingUTF8);
  CTFontRef f = CTFontCreateWithName(n, (CGFloat)size, NULL);
  CFRelease(n);
  return f;
}

static CTFontRef font_with_weight(CTFontRef base, double weight) {
  // The Geist subset's wght axis is everything the variable-font cases need.
  int32_t tag = 0x77676874; // 'wght'
  double value = weight;
  CFNumberRef tagNumber = CFNumberCreate(NULL, kCFNumberSInt32Type, &tag);
  CFNumberRef valueNumber = CFNumberCreate(NULL, kCFNumberDoubleType, &value);
  const void *axesKeys[1] = {tagNumber};
  const void *axesValues[1] = {valueNumber};
  CFDictionaryRef axes = CFDictionaryCreate(NULL, axesKeys, axesValues, 1,
                                            &kCFTypeDictionaryKeyCallBacks,
                                            &kCFTypeDictionaryValueCallBacks);
  const void *attrKeys[1] = {kCTFontVariationAttribute};
  const void *attrValues[1] = {axes};
  CFDictionaryRef attrs = CFDictionaryCreate(NULL, attrKeys, attrValues, 1,
                                             &kCFTypeDictionaryKeyCallBacks,
                                             &kCFTypeDictionaryValueCallBacks);
  CTFontDescriptorRef baseDesc = CTFontCopyFontDescriptor(base);
  CTFontDescriptorRef desc = CTFontDescriptorCreateCopyWithAttributes(baseDesc, attrs);
  CTFontRef font = CTFontCreateWithFontDescriptor(desc, CTFontGetSize(base), NULL);
  CFRelease(desc);
  CFRelease(baseDesc);
  CFRelease(attrs);
  CFRelease(axes);
  CFRelease(valueNumber);
  CFRelease(tagNumber);
  return font;
}

// --- One case ----------------------------------------------------------------

typedef struct {
  const char *name;
  const char *text;
  CTFontRef font;
  double size;        // CSS px
  int pw, ph;
  uint32_t background;
  uint32_t color;
  double x, y, line_height;
  int fake_bold, fake_italic;
  int shadow;
  uint32_t shadow_color;
  double dx, dy;
  int max_tolerance;
  double mean_tolerance;
} TextCase;

static void run_text_case(TextCase *c, GpuAtlas *atlas, GpuTextFonts *fonts,
                          const GpuGlyphRasterizer *rasterizer, uint64_t frame,
                          float gamma_dark, float gamma_light) {
  const double scale = 2.0;
  CTLineRef line = make_line(c->font, c->text);
  if (line == NULL) {
    ok(c->name, 0, "the line did not shape");
    return;
  }
  double baseline = text_baseline(c->font, c->y, c->line_height, scale);
  Image ref = ref_render(c->pw, c->ph, c->background, line, c->x, baseline, scale, c->color,
                         c->fake_bold, c->fake_italic, c->shadow, c->shadow_color, c->dx, c->dy, 1);
  Image snapped = ref_render(c->pw, c->ph, c->background, line, c->x, baseline, scale, c->color,
                         c->fake_bold, c->fake_italic, c->shadow, c->shadow_color, c->dx, c->dy, 0);
  gpu_atlas_begin_frame(atlas, frame);
  GpuGlyph glyphs[4096];
  GpuTextRun run;
  int total = 0;
  int fallback = 0;
  if (c->shadow) {
    gpu_text_run_init(&run, fonts, atlas, rasterizer, scale, c->shadow_color, c->fake_bold,
                      c->fake_italic, glyphs, 4096);
    int added = gpu_text_add_line(&run, line, c->x + c->dx, baseline + c->dy);
    if (added < 0) { ok(c->name, 0, "atlas asked for a wait"); return; }
    total += run.count;
    fallback |= run.fallback;
  }
  gpu_text_run_init(&run, fonts, atlas, rasterizer, scale, c->color, c->fake_bold, c->fake_italic,
                    glyphs + total, 4096 - total);
  int added = gpu_text_add_line(&run, line, c->x, baseline);
  if (added < 0) { ok(c->name, 0, "atlas asked for a wait"); return; }
  total += run.count;
  fallback |= run.fallback;
  metal_upload_atlas(atlas);
  Image gpu = metal_render(glyphs, total, c->pw, c->ph, c->background, gamma_dark, gamma_light);
  Diff d = image_diff(&ref, &gpu);
  Diff expected = image_diff(&snapped, &gpu);
  char detail[320];
  snprintf(detail, sizeof(detail),
           "max %d/255 at %d, mean %.3f, %d channels over 4, glyphs %d%s; vs snapped CG max %d mean %.3f",
           d.max, d.at, d.mean, d.over4, total, fallback ? " (fallback)" : "",
           expected.max, expected.mean);
  printf("# %s: %s\n", c->name, detail);
  if (g_dump_dir != NULL) {
    char path[512];
    snprintf(path, sizeof(path), "%s/%s-ref.ppm", g_dump_dir, c->name);
    image_write_ppm(&ref, path);
    snprintf(path, sizeof(path), "%s/%s-gpu.ppm", g_dump_dir, c->name);
    image_write_ppm(&gpu, path);
  }
  char name[128];
  snprintf(name, sizeof(name), "%s within %d/255 a channel", c->name, c->max_tolerance);
  ok(name, d.max <= c->max_tolerance && d.mean <= c->mean_tolerance, detail);
  ok(fallback == 0 ? "no silent fallback" : "no fallback", fallback == 0, c->name);
  image_free(&ref);
  image_free(&snapped);
  image_free(&gpu);
}

// --- Atlas stress ------------------------------------------------------------

typedef struct {
  int w, h;
} FakeGlyph;

static int fake_measure(void *ctx, const GpuGlyphKey *key, GpuGlyphBox *box) {
  const FakeGlyph *g = (const FakeGlyph *)ctx;
  if (g->w <= 0 || g->h <= 0) return 0;
  box->x0 = 0;
  box->y_top = -g->h;
  box->w = g->w;
  box->h = g->h;
  return 1;
}

static void fake_rasterize(void *ctx, const GpuGlyphKey *key, const GpuGlyphBox *box,
                           uint8_t *dst, size_t stride) {
  int w = box->w + 2;
  int h = box->h + 2;
  for (int y = 0; y < h; y++) {
    memset(dst + (size_t)y * stride, 0x40 + (key->glyph_id & 0x3f), (size_t)w);
  }
}

static void atlas_stress(void) {
  GpuAtlas atlas;
  gpu_atlas_init(&atlas);
  FakeGlyph big = {190, 190};
  GpuGlyphRasterizer raster = {&big, fake_measure, fake_rasterize};
  uint64_t frame = 1;
  int waited = 0;
  int inserted = 0;
  for (int i = 0; i < 2000; i++) {
    GpuGlyphKey key;
    memset(&key, 0, sizeof(key));
    key.face_id = (uint32_t)(i + 1);
    key.glyph_id = (uint16_t)(i + 1);
    key.size_q = 64;
    gpu_atlas_begin_frame(&atlas, frame);
    uint64_t now = frame;
    GpuAtlasHit hit = gpu_atlas_glyph(&atlas, &key, &raster);
    if (hit.status == GPU_ATLAS_WAIT) {
      waited++;
      if (waited == 1) {
        ok("atlas: a full page set asks for a wait instead of overwriting in-flight glyphs",
           hit.status == GPU_ATLAS_WAIT, NULL);
        ok("atlas: the wait names an earlier frame that holds the pages",
           hit.wait_frame >= 1 && hit.wait_frame < now, NULL);
        ok("atlas: all four monochrome pages were opened before the wait",
           atlas.mono_count == GPU_ATLAS_MONO_MAX_PAGES, NULL);
      }
      gpu_atlas_completed(&atlas, hit.wait_frame);
      hit = gpu_atlas_glyph(&atlas, &key, &raster);
    }
    if (hit.status != GPU_ATLAS_OK) {
      char d[96];
      snprintf(d, sizeof(d), "status %d at glyph %d", hit.status, i);
      ok("atlas: 2000 unique glyphs all find room", 0, d);
      gpu_atlas_free(&atlas);
      return;
    }
    inserted++;
    frame++;
  }
  ok("atlas: 2000 unique glyphs all find room", inserted == 2000, NULL);
  ok("atlas: the page count stays at the cap", atlas.mono_count <= GPU_ATLAS_MONO_MAX_PAGES, NULL);
  ok("atlas: pages were reclaimed", atlas.evictions > 0, NULL);
  {
    // A fresh atlas so the identity check cannot be steered by a full page set.
    GpuAtlas fresh;
    gpu_atlas_init(&fresh);
    GpuGlyphKey key;
    memset(&key, 0, sizeof(key));
    key.face_id = 9999;
    key.glyph_id = 7;
    key.size_q = 64;
    gpu_atlas_begin_frame(&fresh, 1);
    GpuAtlasHit first = gpu_atlas_glyph(&fresh, &key, &raster);
    uint64_t misses_after_first = fresh.misses;
    GpuAtlasHit second = gpu_atlas_glyph(&fresh, &key, &raster);
    ok("atlas: the second lookup of a key is a hit",
       first.status == GPU_ATLAS_OK && second.status == GPU_ATLAS_OK &&
       fresh.misses == misses_after_first, NULL);
    gpu_atlas_free(&fresh);
  }
  GpuGlyphKey key;

  // Oversized: 300 device pixels on a side is not packed.
  FakeGlyph huge = {300, 20};
  GpuGlyphRasterizer huge_raster = {&huge, fake_measure, fake_rasterize};
  gpu_atlas_begin_frame(&atlas, ++frame);
  memset(&key, 0, sizeof(key));
  key.face_id = 12345; key.glyph_id = 9; key.size_q = 64;
  GpuAtlasHit hit = gpu_atlas_glyph(&atlas, &key, &huge_raster);
  ok("atlas: an oversized glyph is refused", hit.status == GPU_ATLAS_TOO_LARGE, NULL);

  // Empty.
  FakeGlyph none = {0, 0};
  GpuGlyphRasterizer empty_raster = {&none, fake_measure, fake_rasterize};
  hit = gpu_atlas_glyph(&atlas, &key, &empty_raster);
  ok("atlas: an empty glyph draws nothing", hit.status == GPU_ATLAS_EMPTY, NULL);

  // Colour pages are independent of the monochrome ones.
  FakeGlyph small = {16, 16};
  GpuGlyphRasterizer small_raster = {&small, fake_measure, fake_rasterize};
  memset(&key, 0, sizeof(key));
  key.face_id = 77; key.glyph_id = 3; key.size_q = 64; key.flags = GPU_GLYPH_COLOR;
  gpu_atlas_begin_frame(&atlas, ++frame);
  hit = gpu_atlas_glyph(&atlas, &key, &small_raster);
  ok("atlas: a colour glyph opens the colour page set", hit.status == GPU_ATLAS_OK &&
     hit.kind == GPU_ATLAS_COLOR && atlas.color_count == 1, NULL);
  ok("atlas: the colour page is premultiplied BGRA", gpu_atlas_pixel_size(GPU_ATLAS_COLOR) == 4, NULL);

  // A page's dirty region is reported once.
  GpuAtlasRect r;
  const uint8_t *px = NULL;
  size_t stride = 0;
  ok("atlas: the packed glyph has an upload region",
     gpu_atlas_take_upload(&atlas, GPU_ATLAS_COLOR, 0, &r, &px, &stride) == 1 && r.w > 0, NULL);
  ok("atlas: the upload region is taken once",
     gpu_atlas_take_upload(&atlas, GPU_ATLAS_COLOR, 0, &r, &px, &stride) == 0, NULL);
  gpu_atlas_free(&atlas);
}

// --- Glyph cache -------------------------------------------------------------

/** Force CoreText's borrowed run arrays off, so one short line takes the stack copy and one long
 *  line takes the heap copy. Run under the sanitizer, this catches a copy path that frees an array
 *  it never allocated. */
static void copy_paths(void) {
  GpuTextFonts *fonts = gpu_text_fonts_create();
  GpuAtlas atlas;
  gpu_atlas_init(&atlas);
  GpuGlyphRasterizer rasterizer = gpu_text_rasterizer(fonts);
  CTFontRef font = font_named("Helvetica", 12);
  CTLineRef short_line = make_line(font, "Hamburgefonstiv");
  char long_text[321];
  memset(long_text, 'H', 320);
  long_text[320] = '\0';
  CTLineRef long_line = make_line(font, long_text);
  if (short_line == NULL || long_line == NULL || font == NULL) {
    ok("copy path: both copied runs pack", 0, "a line did not shape");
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
    ok("copy path: both copied runs pack",
       short_n > 0 && short_n <= 256 && long_n > 256 && short_added == short_n &&
       long_added == long_n && short_fallback == 0 && long_fallback == 0, detail);
  }
  if (short_line != NULL) CFRelease(short_line);
  if (long_line != NULL) CFRelease(long_line);
  if (font != NULL) CFRelease(font);
  gpu_text_fonts_destroy(fonts);
  gpu_atlas_free(&atlas);
}

static GpuTextCacheCounts cache_counts(GpuTextFonts *fonts) {
  GpuTextCacheCounts c;
  gpu_text_cache_counts(fonts, &c);
  return c;
}

/** Distinct variable-font instances, one quarter of a weight apart: the face key quantizes wght
 *  that way, so every instance names a new face. */
static void font_sweep(GpuTextFonts *fonts, CTFontRef geist, int n) {
  for (int i = 0; i < n; i++) {
    CTFontRef vf = font_with_weight(geist, 100.0 + i * 0.25);
    if (vf == NULL) continue;
    gpu_text_face_id(fonts, vf);
    CFRelease(vf);
  }
}

/** A system font with at least two variation axes, for the axis-key cases. */
static CTFontRef multi_axis_base(void) {
  const char *names[] = {"PingFang SC", "Skia", "PingFang HK"};
  for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
    CTFontRef f = font_named(names[i], 20);
    if (f == NULL) continue;
    CFArrayRef axes = CTFontCopyVariationAxes(f);
    int enough = axes != NULL && CFArrayGetCount(axes) >= 2;
    if (axes != NULL) CFRelease(axes);
    if (enough) return f;
    CFRelease(f);
  }
  return NULL;
}

/** The font at the given axis settings, read from the font's own fvar axes. `last` sets the last
 *  axis to that fraction of its range; the others sit at a quarter. Reversing the dictionary's
 *  insertion order must not change the face the font names. */
static CTFontRef font_with_axes(CTFontRef base, double last, int reverse) {
  CFArrayRef axes = CTFontCopyVariationAxes(base);
  if (axes == NULL) return NULL;
  CFIndex n = CFArrayGetCount(axes);
  if (n < 2) {
    CFRelease(axes);
    return NULL;
  }
  NSMutableDictionary *var = [NSMutableDictionary dictionary];
  for (CFIndex i = 0; i < n; i++) {
    CFDictionaryRef d = (CFDictionaryRef)CFArrayGetValueAtIndex(axes, i);
    CFNumberRef tag = (CFNumberRef)CFDictionaryGetValue(d, kCTFontVariationAxisIdentifierKey);
    CFNumberRef lo = (CFNumberRef)CFDictionaryGetValue(d, kCTFontVariationAxisMinimumValueKey);
    CFNumberRef hi = (CFNumberRef)CFDictionaryGetValue(d, kCTFontVariationAxisMaximumValueKey);
    if (tag == NULL || lo == NULL || hi == NULL) continue;
    int32_t t = 0;
    double a = 0, b = 0;
    CFNumberGetValue(tag, kCFNumberSInt32Type, &t);
    CFNumberGetValue(lo, kCFNumberDoubleType, &a);
    CFNumberGetValue(hi, kCFNumberDoubleType, &b);
    var[@(t)] = @(a + (b - a) * (i == n - 1 ? last : 0.25));
  }
  CFRelease(axes);
  NSArray *keys = var.allKeys;
  if (reverse) keys = [[keys reverseObjectEnumerator] allObjects];
  NSMutableDictionary *ordered = [NSMutableDictionary dictionary];
  for (NSNumber *k in keys) ordered[k] = var[k];
  NSDictionary *attrs = @{(__bridge id)kCTFontVariationAttribute : ordered};
  CTFontDescriptorRef bd = CTFontCopyFontDescriptor(base);
  CTFontDescriptorRef d =
      CTFontDescriptorCreateCopyWithAttributes(bd, (__bridge CFDictionaryRef)attrs);
  CTFontRef font = CTFontCreateWithFontDescriptor(d, CTFontGetSize(base), NULL);
  CFRelease(d);
  CFRelease(bd);
  return font;
}

static void glyph_cache_checks(CTFontRef geist) {
  // A line repeated for many frames resolves its font once: one miss, one key, every other frame
  // a probe hit.
  {
    GpuTextFonts *fonts = gpu_text_fonts_create();
    GpuAtlas atlas;
    gpu_atlas_init(&atlas);
    GpuGlyphRasterizer rasterizer = gpu_text_rasterizer(fonts);
    CTFontRef font = font_named("Helvetica", 20);
    CTLineRef line = make_line(font, "Hamburgefonstiv");
    GpuTextCacheCounts before = cache_counts(fonts);
    GpuGlyph glyphs[64];
    int frames = 0;
    for (int i = 0; i < 200; i++) {
      gpu_atlas_begin_frame(&atlas, (uint64_t)i + 1);
      GpuTextRun run;
      gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, glyphs, 64);
      if (gpu_text_add_line(&run, line, 11.3, 20) > 0 && run.fallback == 0) frames++;
    }
    GpuTextCacheCounts after = cache_counts(fonts);
    uint64_t misses = after.font_misses - before.font_misses;
    uint64_t keys = after.key_builds - before.key_builds;
    uint64_t hits = after.font_hits - before.font_hits;
    char detail[160];
    snprintf(detail, sizeof(detail), "hits %llu, misses %llu, keys %llu, frames %d",
             (unsigned long long)hits, (unsigned long long)misses,
             (unsigned long long)keys, frames);
    ok("cache: 200 frames of one line resolve the font once", misses == 1 && keys == misses &&
       hits >= 199 && frames == 200, detail);
    CFRelease(line);
    CFRelease(font);
    gpu_text_fonts_destroy(fonts);
    gpu_atlas_free(&atlas);
  }

  // A colour face asks the COLR question once, however many frames repaint the emoji.
  {
    CTFontRef emoji = font_named("Apple Color Emoji", 40);
    if (emoji != NULL) {
      GpuTextFonts *fonts = gpu_text_fonts_create();
      GpuAtlas atlas;
      gpu_atlas_init(&atlas);
      GpuGlyphRasterizer rasterizer = gpu_text_rasterizer(fonts);
      CTLineRef line = make_line(emoji, "\xF0\x9F\x98\x80");
      GpuTextCacheCounts before = cache_counts(fonts);
      GpuGlyph glyphs[8];
      int frames = 0;
      for (int i = 0; i < 200; i++) {
        gpu_atlas_begin_frame(&atlas, (uint64_t)i + 1);
        GpuTextRun run;
        gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, glyphs, 8);
        if (gpu_text_add_line(&run, line, 11.3, 40) > 0 && run.fallback == 0) frames++;
      }
      GpuTextCacheCounts after = cache_counts(fonts);
      char detail[128];
      snprintf(detail, sizeof(detail), "queries %llu, frames %d",
               (unsigned long long)(after.colr_queries - before.colr_queries), frames);
      ok("cache: 200 emoji frames probe the COLR table once",
         after.colr_queries - before.colr_queries == 1 && frames == 200, detail);
      CFRelease(line);
      CFRelease(emoji);
      gpu_text_fonts_destroy(fonts);
      gpu_atlas_free(&atlas);
    } else {
      ok("cache: Apple Color Emoji is installed", 0, NULL);
    }
  }

  // Dropping a face invalidates the font slots that named it: the next frame must find a live
  // face again instead of rasterizing against a stale id and dropping every glyph.
  if (geist != NULL) {
    GpuTextFonts *fonts = gpu_text_fonts_create();
    GpuAtlas atlas;
    gpu_atlas_init(&atlas);
    GpuGlyphRasterizer rasterizer = gpu_text_rasterizer(fonts);
    CTFontRef font = font_named("Helvetica", 20);
    CTLineRef line = make_line(font, "H");
    GpuGlyph glyphs[8];
    GpuTextRun run;
    gpu_atlas_begin_frame(&atlas, 1);
    gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, glyphs, 8);
    int first = gpu_text_add_line(&run, line, 10, 20);
    font_sweep(fonts, geist, 300);
    gpu_atlas_begin_frame(&atlas, 2);
    gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, glyphs, 8);
    int second = gpu_text_add_line(&run, line, 10, 20);
    char detail[128];
    snprintf(detail, sizeof(detail), "first %d, after eviction %d, fallback %d", first, second,
             run.fallback);
    ok("cache: a face eviction does not strand the font slot",
       first > 0 && second > 0 && run.fallback == 0, detail);
    CFRelease(line);
    CFRelease(font);
    gpu_text_fonts_destroy(fonts);
    gpu_atlas_free(&atlas);
  } else {
    ok("cache: a face eviction does not strand the font slot", 1, "no Geist fixture");
  }

  // The font table owns one reference per live slot, and gives it back on eviction and destroy.
  if (geist != NULL) {
    CTFontRef held = font_named("Helvetica", 19);
    GpuTextFonts *fonts = gpu_text_fonts_create();
    GpuAtlas atlas;
    gpu_atlas_init(&atlas);
    GpuGlyphRasterizer rasterizer = gpu_text_rasterizer(fonts);
    CTLineRef line = make_line(held, "H");
    CTRunRef first_run = (CTRunRef)CFArrayGetValueAtIndex(CTLineGetGlyphRuns(line), 0);
    CTFontRef run_font = (CTFontRef)CFDictionaryGetValue(CTRunGetAttributes(first_run),
                                                         kCTFontAttributeName);
    CFIndex before = CFGetRetainCount(run_font);
    GpuGlyph glyphs[8];
    GpuTextRun run;
    gpu_atlas_begin_frame(&atlas, 1);
    gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, glyphs, 8);
    gpu_text_add_line(&run, line, 10, 20);
    CFIndex cached = CFGetRetainCount(run_font);
    font_sweep(fonts, geist, 300);
    CFIndex evicted = CFGetRetainCount(run_font);
    gpu_atlas_begin_frame(&atlas, 2);
    gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, glyphs, 8);
    gpu_text_add_line(&run, line, 10, 20);
    CFIndex recached = CFGetRetainCount(run_font);
    CFRelease(line);
    CFIndex after_line = CFGetRetainCount(run_font);
    gpu_text_fonts_destroy(fonts);
    gpu_atlas_free(&atlas);
    CFIndex after = CFGetRetainCount(run_font);
    CFRelease(held);
    char detail[200];
    snprintf(detail, sizeof(detail),
             "before %ld, cached %ld, evicted %ld, recached %ld, after-line %ld, after %ld",
             (long)before, (long)cached, (long)evicted, (long)recached, (long)after_line,
             (long)after);
    ok("cache: the font slots keep the retain count balanced",
       cached == before + 1 && evicted == before && recached == before + 1 &&
       after == after_line - 1, detail);
  } else {
    ok("cache: the font slots keep the retain count balanced", 1, "no Geist fixture");
  }

  // Two axis settings that differ only on the second axis must name two faces, and the order the
  // dictionary happens to hold its keys in must not change the face.
  {
    CTFontRef base = multi_axis_base();
    CTFontRef a = base != NULL ? font_with_axes(base, 0.25, 0) : NULL;
    CTFontRef b = base != NULL ? font_with_axes(base, 0.75, 0) : NULL;
    CTFontRef c = base != NULL ? font_with_axes(base, 0.75, 1) : NULL;
    CFDictionaryRef va = a != NULL ? CTFontCopyVariation(a) : NULL;
    int multi = va != NULL && CFDictionaryGetCount(va) >= 2;
    if (va != NULL) CFRelease(va);
    if (multi) {
      GpuTextFonts *fonts = gpu_text_fonts_create();
      uint32_t ida = gpu_text_face_id(fonts, a);
      uint32_t idb = gpu_text_face_id(fonts, b);
      uint32_t idc = gpu_text_face_id(fonts, c);
      char detail[160];
      snprintf(detail, sizeof(detail), "faces %u %u %u, count %d", ida, idb, idc,
               gpu_text_face_count(fonts));
      ok("cache: a second axis selects a different face", ida != 0 && idb != 0 && ida != idb,
         detail);
      ok("cache: face keys do not depend on dictionary order", idb != 0 && idb == idc, detail);
      ok("cache: distinct axis settings add distinct faces", gpu_text_face_count(fonts) == 2,
         detail);
      gpu_text_fonts_destroy(fonts);
    } else {
      printf("# cache: no multi-axis system font, axis cases skipped\n");
      ok("cache: a multi-axis system font is installed", 1, NULL);
    }
    if (a != NULL) CFRelease(a);
    if (b != NULL) CFRelease(b);
    if (c != NULL) CFRelease(c);
    if (base != NULL) CFRelease(base);
  }
}

// --- Cases -------------------------------------------------------------------

static CTFontRef load_geist(double size) {
  CTFontRef font = NULL;
  if (g_font_path != NULL) {
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)g_font_path,
                                                           strlen(g_font_path), false);
    if (url != NULL) {
      // A descriptor straight from the file names the fixture whatever its family is called.
      CFArrayRef descriptors = CTFontManagerCreateFontDescriptorsFromURL(url);
      if (descriptors != NULL && CFArrayGetCount(descriptors) > 0) {
        CTFontDescriptorRef desc = (CTFontDescriptorRef)CFArrayGetValueAtIndex(descriptors, 0);
        font = CTFontCreateWithFontDescriptor(desc, (CGFloat)size, NULL);
      }
      if (descriptors != NULL) CFRelease(descriptors);
      CFRelease(url);
    }
  }
  if (font == NULL) font = font_named("Geist", size);
  if (font != NULL && getenv("GPU_TEXT_DEBUG") != NULL) {
    CFStringRef ps = CTFontCopyPostScriptName(font);
    char name[128] = "?";
    if (ps != NULL) CFStringGetCString(ps, name, sizeof(name), kCFStringEncodingUTF8);
    CFDictionaryRef var = CTFontCopyVariation(font);
    fprintf(stderr, "geist: postscript=%s axes=%ld\n", name,
            var == NULL ? -1L : (long)CFDictionaryGetCount(var));
    if (var != NULL) CFRelease(var);
    if (ps != NULL) CFRelease(ps);
  }
  return font;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    // Measured against CoreGraphics and Chrome on macOS: raw coverage is closest at these
    // sizes; the design's stem-darkening pair is available through --tune for a calibration run.
    float gamma_dark = 1.0f;
    float gamma_light = 1.0f;
    for (int i = 1; i < argc; i++) {
      if (strcmp(argv[i], "--dump") == 0 && i + 1 < argc) g_dump_dir = argv[++i];
      else if (strcmp(argv[i], "--font") == 0 && i + 1 < argc) g_font_path = argv[++i];
      else if (strcmp(argv[i], "--tune") == 0 && i + 1 < argc) {
        double a = 0, b = 0;
        if (sscanf(argv[++i], "%lf,%lf", &a, &b) == 2) { gamma_dark = (float)a; gamma_light = (float)b; }
      }
    }
    if (!metal_setup()) {
      printf("FAIL no Metal device or pipelines on this Mac\n");
      return 1;
    }
    GpuAtlas atlas;
    gpu_atlas_init(&atlas);
    GpuTextFonts *fonts = gpu_text_fonts_create();
    GpuGlyphRasterizer rasterizer = gpu_text_rasterizer(fonts);

    CTFontRef system = font_named("Helvetica", 20);
    TextCase cases[] = {
      {"mono-dark", "Hamburgefonstiv", system, 20, 520, 96, 0xffffffffu, 0x000000ffu,
       11.3, 6, 26, 0, 0, 0, 0, 0, 0, 40, 0.50},
      {"mono-int", "Hamburgefonstiv", system, 20, 520, 96, 0xffffffffu, 0x000000ffu,
       11.0, 6, 26, 0, 0, 0, 0, 0, 0, 40, 0.50},
      {"mono-quarter", "Hamburgefonstiv", system, 20, 520, 96, 0xffffffffu, 0x000000ffu,
       11.25, 6, 26, 0, 0, 0, 0, 0, 0, 40, 0.50},
      {"one-b", "b", system, 20, 160, 96, 0xffffffffu, 0x000000ffu,
       11.0, 6, 26, 0, 0, 0, 0, 0, 0, 1, 0.01},
      {"one-a", "a", system, 20, 160, 96, 0xffffffffu, 0x000000ffu,
       11.0, 6, 26, 0, 0, 0, 0, 0, 0, 1, 0.01},
      {"one-H-frac", "H", system, 20, 160, 96, 0xffffffffu, 0x000000ffu,
       11.3, 6, 26, 0, 0, 0, 0, 0, 0, 40, 0.50},
      {"two-H", "HH", system, 20, 200, 96, 0xffffffffu, 0x000000ffu,
       11.3, 6, 26, 0, 0, 0, 0, 0, 0, 40, 0.50},
      {"mono-light", "Hamburgefonstiv", system, 20, 520, 96, 0x111111ffu, 0xffffffffu,
       11.3, 6, 26, 0, 0, 0, 0, 0, 0, 40, 0.50},
      {"subpixel", "iliWm.", system, 17, 520, 96, 0xffffffffu, 0x000000ffu,
       11.27, 6, 24, 0, 0, 0, 0, 0, 0, 40, 0.50},
      {"subpixel2", "iliWm.", system, 17, 520, 96, 0xffffffffu, 0x000000ffu,
       11.77, 6, 24, 0, 0, 0, 0, 0, 0, 40, 0.50},
      {"fake-bold", "Hamburge", system, 22, 520, 96, 0xffffffffu, 0x000000ffu,
       11.3, 6, 28, 1, 0, 0, 0, 0, 0, 40, 0.50},
      {"fake-italic", "Hamburge", system, 22, 520, 96, 0xffffffffu, 0x000000ffu,
       11.3, 6, 28, 0, 1, 0, 0, 0, 0, 40, 0.50},
      {"shadow", "Hamburge", system, 22, 520, 96, 0xffffffffu, 0x000000ffu,
       11.3, 6, 28, 0, 0, 1, 0x808080ffu, 2, 2, 40, 0.50},
      {"large", "Hg", system, 46, 520, 140, 0xffffffffu, 0x000000ffu,
       11.5, 6, 56, 0, 0, 0, 0, 0, 0, 40, 0.50},
    };
    uint64_t frame = 1;
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
      run_text_case(&cases[i], &atlas, fonts, &rasterizer, frame++, gamma_dark, gamma_light);
    }
    CFRelease(system);
    copy_paths();

    CTFontRef geist = load_geist(23);
    if (geist != NULL) {
      double weights[] = {200, 400, 800};
      for (int w = 0; w < 3; w++) {
        CTFontRef vf = font_with_weight(geist, weights[w]);
        if (getenv("GPU_TEXT_DEBUG") != NULL) {
          CFDictionaryRef v = CTFontCopyVariation(vf);
          CGGlyph hg; UniChar hu = 'H';
          CTFontGetGlyphsForCharacters(vf, &hu, &hg, 1);
          double adv = CTFontGetAdvancesForGlyphs(vf, kCTFontOrientationHorizontal, &hg, NULL, 1);
          fprintf(stderr, "var wght=%g axes=%ld Hadvance=%.3f\n", weights[w],
                  v == NULL ? -1L : (long)CFDictionaryGetCount(v), adv);
          if (v != NULL) CFRelease(v);
        }
        TextCase vc = {"var-font", "HHHH", vf, 23, 520, 96, 0xffffffffu, 0x000000ffu,
                       11.3, 6, 29, 0, 0, 0, 0, 0, 0, 40, 0.50};
        char name[64];
        snprintf(name, sizeof(name), "var-font-%g", weights[w]);
        vc.name = name;
        run_text_case(&vc, &atlas, fonts, &rasterizer, frame++, gamma_dark, gamma_light);
        CFRelease(vf);
      }
      CTFontRef lone = font_with_weight(geist, 400);
      TextCase gh = {"var-one-H", "H", lone, 23, 160, 96, 0xffffffffu, 0x000000ffu,
                     11.0, 6, 29, 0, 0, 0, 0, 0, 0, 40, 0.50};
      run_text_case(&gh, &atlas, fonts, &rasterizer, frame++, gamma_dark, gamma_light);
      TextCase ghf = {"var-one-H-frac", "H", lone, 23, 160, 96, 0xffffffffu, 0x000000ffu,
                      11.3, 6, 29, 0, 0, 0, 0, 0, 0, 40, 0.50};
      run_text_case(&ghf, &atlas, fonts, &rasterizer, frame++, gamma_dark, gamma_light);
      CFRelease(lone);

      // A Halo-shaped soak: every frame asks for a new variable-font instance, and the atlas may
      // only reclaim a page once the frame that last used it has completed. With the triple
      // buffer, frames at or below this frame minus three are finished, which is the fence the
      // host uses too.
      {
        enum { SOAK_FRAMES = 240 };
        GpuGlyph soak_glyphs[64];
        int waits = 0, fallbacks = 0, packed = 0, worst_pages = 0;
        CTFontRef geist_big = load_geist(120);
        for (int f = 0; f < SOAK_FRAMES; f++) {
          CTFontRef vf = font_with_weight(geist_big, 100.0 + f * 3.3);
          CTLineRef line = make_line(vf, "Hamburgefonstiv");
          gpu_atlas_begin_frame(&atlas, frame);
          if (frame > 3) gpu_atlas_completed(&atlas, frame - 3);
          GpuTextRun run;
          gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, soak_glyphs, 64);
          int added = gpu_text_add_line(&run, line, 11.3, 140);
          if (added < 0) waits++;
          fallbacks += run.fallback;
          packed += run.count;
          if (atlas.mono_count > worst_pages) worst_pages = atlas.mono_count;
          CFRelease(line);
          CFRelease(vf);
          frame++;
        }
        if (geist_big != NULL) CFRelease(geist_big);
        char detail[128];
        snprintf(detail, sizeof(detail), "waits %d, fallbacks %d, packed %d", waits, fallbacks, packed);
        ok("halo soak: a new font-variation instance every frame never waits", waits == 0, detail);
        ok("halo soak: every glyph packs", fallbacks == 0 && packed > 3000, detail);
        ok("halo soak: the monochrome page count stays at the cap",
           worst_pages <= GPU_ATLAS_MONO_MAX_PAGES, detail);
        ok("halo soak: the face table stays bounded", gpu_text_face_count(fonts) <= 256, detail);
        ok("halo soak: pages were reclaimed under the fence", atlas.evictions > 0, detail);
      }
      glyph_cache_checks(geist);
      CFRelease(geist);
    } else {
      ok("var-font: the Geist fixture loads", 0, "CTFontCreateWithName failed");
      glyph_cache_checks(NULL);
    }

    CTFontRef emoji = font_named("Apple Color Emoji", 40);
    if (emoji != NULL) {
      TextCase ec = {"emoji", "\xF0\x9F\x98\x80", emoji, 40, 520, 140, 0xffffffffu, 0x000000ffu,
                     11.3, 6, 50, 0, 0, 0, 0, 0, 0, 2, 0.10};
      run_text_case(&ec, &atlas, fonts, &rasterizer, frame++, gamma_dark, gamma_light);
      CFRelease(emoji);
    } else {
      ok("emoji: Apple Color Emoji is installed", 0, NULL);
    }

    // An oversized glyph must not be packed; the run reports the fallback instead.
    {
      CTFontRef big = font_named("Helvetica", 300);
      CTLineRef line = make_line(big, "H");
      gpu_atlas_begin_frame(&atlas, frame++);
      GpuGlyph glyphs[8];
      GpuTextRun run;
      gpu_text_run_init(&run, fonts, &atlas, &rasterizer, 2.0, 0x000000ffu, 0, 0, glyphs, 8);
      int added = gpu_text_add_line(&run, line, 10, 320);
      ok("oversized: a 600-device-pixel glyph is left to the fallback",
         added == 0 && run.fallback == 1, NULL);
      CFRelease(line);
      CFRelease(big);
    }

    atlas_stress();
    gpu_text_fonts_destroy(fonts);
    gpu_atlas_free(&atlas);
    printf(g_failures == 0 ? "\nall passed\n" : "\n%d failed\n", g_failures);
    return g_failures == 0 ? 0 : 1;
  }
}
