// Box-shadow parity: every case is drawn into the same-sized sRGB premultiplied BGRA8 bitmap by
// a replay of today's CoreGraphics shadow path and by the ui_shadow Metal shader, and, when the
// Chrome references are present, compared with Chrome's screenshot of the same page. Interiors
// and axis-aligned edges are exact; curved and rotated anti-aliased edges and CoreGraphics's
// punch-edge artifact are recorded as the expected flag-on delta. The artifact: the replay clears
// the punch while a zero-offset, zero-blur shadow is still set, so CoreGraphics draws the punch's
// own shadow under the Clear blend too and the punch edge is cleared twice (a 56.5%-covered pixel
// comes out 81.2% cleared instead of 56.5%). Chrome clears once, and the shader follows Chrome.
//
// The CoreGraphics side repeats the CMD_SHADOW and CMD_SHADOW_INSET branches of the host replay
// (and the geometry helpers they call), because that is the output the stage must match; the
// Metal side encodes the same shadow with gpu_shadow.h and draws it with shaders.metal.
//
// Usage: gpu-raster-shadow-primitive <gpu_types.h> <shaders.metal>
//   npm test (tests/gpu-raster-shadows.ts builds and runs it)

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "gpu_shadow.h"
#include "shader_manifest_metal.h"

// The bitmap both sides draw into: 140x110 CSS px at 2x.
static const int VIEW_W = 140, VIEW_H = 110, SCALE = 2;
static const int PIX_W = VIEW_W * SCALE, PIX_H = VIEW_H * SCALE;

// ---------------------------------------------------------------------------
// Today's CoreGraphics path, as the replay draws it.

static void cg_set_fill(CGContextRef ctx, uint32_t c) {
  CGContextSetRGBFillColor(ctx, ((c >> 24) & 255) / 255.0, ((c >> 16) & 255) / 255.0,
                           ((c >> 8) & 255) / 255.0, (c & 255) / 255.0);
}

static void cg_set_shadow(CGContextRef ctx, uint32_t c, double dx, double dy, double blur) {
  static CGColorSpaceRef cs = NULL;
  if (!cs) cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGFloat comps[4] = {
    ((c >> 24) & 255) / 255.0, ((c >> 16) & 255) / 255.0, ((c >> 8) & 255) / 255.0, (c & 255) / 255.0,
  };
  CGColorRef col = CGColorCreate(cs, comps);
  CGAffineTransform m = CGContextGetCTM(ctx);
  double scale = sqrt(fabs(m.a * m.d - m.b * m.c));
  CGContextSetShadowWithColor(ctx, CGSizeMake(dx * scale, -dy * scale), blur * scale, col);
  CGColorRelease(col);
}

static CGRect cg_snapped_rect(double x, double y, double w, double h) {
  double x0 = round(x), y0 = round(y), x1 = round(x + w), y1 = round(y + h);
  return CGRectMake(x0, y0, x1 - x0, y1 - y0);
}

static int cg_square_radii(const double *r) {
  for (int k = 0; k < 8; k++) if (r[k] != 0) return 0;
  return 1;
}

static double cg_shadow_coverage(double rw, double rh, double w, double h) {
  double a = 2 * rw / w, b = 2 * rh / h;
  if (isnan(a) || isnan(b)) return 0;
  return a < b ? a : b;
}

static double cg_spread_radius(double r, double spread, double coverage) {
  if (!(r > 0)) return 0;
  if (r > spread || coverage > 1) return r + spread;
  double q = 1 - r / spread;
  return r + spread * (1 - q * q * q * (1 - coverage * coverage * coverage));
}

static double cg_inset_radius(double r, double spread) {
  if (!(r > 0)) return 0;
  double d = -spread;
  if (!(d > 0)) {
    double v = r + d;
    return v > 0 ? v : 0;
  }
  return cg_spread_radius(r, d, 0);
}

static CGRect cg_snapped_for_ctm(CGContextRef ctx, double x, double y, double w, double h,
                                 int transformed) {
  if (!transformed) return cg_snapped_rect(x, y, w, h);
  CGAffineTransform t = CGContextGetCTM(ctx);
  int diagonal = t.b == 0 && t.c == 0 && t.a != 0 && t.d != 0;
  int anti = t.a == 0 && t.d == 0 && t.b != 0 && t.c != 0;
  if (!diagonal && !anti) return cg_snapped_rect(x, y, w, h);
  double px[2] = {x, x + w}, py[2] = {y, y + h};
  double dx[4], dy[4];
  for (int i = 0; i < 4; i++) {
    dx[i] = t.a * px[i & 1] + t.c * py[i >> 1] + t.tx;
    dy[i] = t.b * px[i & 1] + t.d * py[i >> 1] + t.ty;
  }
  double x0 = fmin(fmin(dx[0], dx[1]), fmin(dx[2], dx[3]));
  double x1 = fmax(fmax(dx[0], dx[1]), fmax(dx[2], dx[3]));
  double y0 = fmin(fmin(dy[0], dy[1]), fmin(dy[2], dy[3]));
  double y1 = fmax(fmax(dy[0], dy[1]), fmax(dy[2], dy[3]));
  x0 = round(x0); y0 = round(y0); x1 = round(x1); y1 = round(y1);
  double den = t.a * t.d - t.b * t.c;
  double ux[4], uy[4];
  for (int i = 0; i < 4; i++) {
    double X = (i & 1) ? x1 : x0, Y = (i >> 1) ? y1 : y0;
    double rx = X - t.tx, ry = Y - t.ty;
    ux[i] = (t.d * rx - t.c * ry) / den;
    uy[i] = (t.a * ry - t.b * rx) / den;
  }
  double X0 = fmin(fmin(ux[0], ux[1]), fmin(ux[2], ux[3]));
  double X1 = fmax(fmax(ux[0], ux[1]), fmax(ux[2], ux[3]));
  double Y0 = fmin(fmin(uy[0], uy[1]), fmin(uy[2], uy[3]));
  double Y1 = fmax(fmax(uy[0], uy[1]), fmax(uy[2], uy[3]));
  return CGRectMake(X0, Y0, X1 - X0, Y1 - Y0);
}

static CGPathRef cg_round_path(double x, double y, double w, double h, const double *r) {
  if (w < 0) w = 0;
  if (h < 0) h = 0;
  double tlx = r[0], tly = r[1], trx = r[2], trY = r[3], brx = r[4], bry = r[5], blx = r[6], bly = r[7];
  if (tlx < 0) tlx = 0; if (tly < 0) tly = 0;
  if (trx < 0) trx = 0; if (trY < 0) trY = 0;
  if (brx < 0) brx = 0; if (bry < 0) bry = 0;
  if (blx < 0) blx = 0; if (bly < 0) bly = 0;
  if (tlx > w) tlx = w; if (trx > w) trx = w; if (brx > w) brx = w; if (blx > w) blx = w;
  if (tly > h) tly = h; if (trY > h) trY = h; if (bry > h) bry = h; if (bly > h) bly = h;
  static const double k = 0.5522847498307936;
  CGMutablePathRef p = CGPathCreateMutable();
  CGPathMoveToPoint(p, NULL, x + tlx, y);
  CGPathAddLineToPoint(p, NULL, x + w - trx, y);
  if (trx > 0 || trY > 0) {
    CGPathAddCurveToPoint(p, NULL, x + w - trx + k * trx, y, x + w, y + trY - k * trY, x + w, y + trY);
  }
  CGPathAddLineToPoint(p, NULL, x + w, y + h - bry);
  if (brx > 0 || bry > 0) {
    CGPathAddCurveToPoint(p, NULL, x + w, y + h - bry + k * bry, x + w - brx + k * brx, y + h, x + w - brx, y + h);
  }
  CGPathAddLineToPoint(p, NULL, x + blx, y + h);
  if (blx > 0 || bly > 0) {
    CGPathAddCurveToPoint(p, NULL, x + blx - k * blx, y + h, x, y + h - bly + k * bly, x, y + h - bly);
  }
  CGPathAddLineToPoint(p, NULL, x, y + tly);
  if (tlx > 0 || tly > 0) {
    CGPathAddCurveToPoint(p, NULL, x, y + tly - k * tly, x + tlx - k * tlx, y, x + tlx, y);
  }
  CGPathCloseSubpath(p);
  return p;
}

static void cg_fill_rect_clamped(CGContextRef ctx, CGRect r) {
  if (r.size.width <= 0 || r.size.height <= 0) return;
  CGContextFillRect(ctx, r);
}

static void cg_draw_shadow(CGContextRef ctx, int inset,
                           double x, double y, double w, double h, const double r[8],
                           double dx, double dy, double blur, double spread, uint32_t color,
                           int transformed) {
  if (!inset) {
    double s = spread;
    double grown[8];
    for (int k = 0; k < 8; k += 2) {
      double cov = cg_shadow_coverage(r[k], r[k + 1], w, h);
      grown[k] = cg_spread_radius(r[k], s, cov);
      grown[k + 1] = cg_spread_radius(r[k + 1], s, cov);
    }
    const double cast = 65536;
    const int hard = !(blur > 0);
    const int square = cg_square_radii(grown);
    CGRect shapeRect = cg_snapped_for_ctm(ctx, x - s + (hard ? dx : -cast),
                                          y - s + (hard ? dy : 0), w + 2 * s, h + 2 * s, transformed);
    CGRect punchRect = cg_snapped_for_ctm(ctx, x, y, w, h, transformed);
    CGPathRef shape = square ? NULL
      : cg_round_path(x - s + (hard ? dx : -cast), y - s + (hard ? dy : 0), w + 2 * s, h + 2 * s, grown);
    CGPathRef punch = cg_square_radii(r) ? NULL : cg_round_path(x, y, w, h, r);
    CGContextSaveGState(ctx);
    CGContextBeginTransparencyLayer(ctx, NULL);
    if (hard) {
      cg_set_fill(ctx, color);
    } else {
      cg_set_shadow(ctx, color, dx + cast, dy, blur);
      CGContextSetRGBFillColor(ctx, 0, 0, 0, 1);
    }
    if (shape) { CGContextAddPath(ctx, shape); CGContextFillPath(ctx); }
    else cg_fill_rect_clamped(ctx, shapeRect);
    CGContextSetShadow(ctx, CGSizeZero, 0);
    CGContextSetBlendMode(ctx, kCGBlendModeClear);
    if (punch) { CGContextAddPath(ctx, punch); CGContextFillPath(ctx); }
    else cg_fill_rect_clamped(ctx, punchRect);
    CGContextSetBlendMode(ctx, kCGBlendModeNormal);
    CGContextEndTransparencyLayer(ctx);
    CGContextRestoreGState(ctx);
    if (shape) CGPathRelease(shape);
    if (punch) CGPathRelease(punch);
  } else {
    double s = spread;
    double in[8];
    for (int k = 0; k < 8; k++) in[k] = cg_inset_radius(r[k], s);
    const double cast = 65536;
    const int hard = !(blur > 0);
    CGRect boxRect = cg_snapped_for_ctm(ctx, x, y, w, h, transformed);
    CGRect holeRect = cg_snapped_for_ctm(ctx, x + s + (hard ? dx : -cast),
                                         y + s + (hard ? dy : 0), w - 2 * s, h - 2 * s, transformed);
    CGPathRef box = cg_square_radii(r) ? NULL
      : cg_round_path(boxRect.origin.x, boxRect.origin.y, boxRect.size.width, boxRect.size.height, r);
    CGPathRef hole = cg_square_radii(in) ? NULL
      : cg_round_path(holeRect.origin.x, holeRect.origin.y, holeRect.size.width, holeRect.size.height, in);
    CGContextSaveGState(ctx);
    CGContextBeginTransparencyLayer(ctx, NULL);
    cg_set_fill(ctx, color);
    if (box) { CGContextAddPath(ctx, box); CGContextFillPath(ctx); }
    else cg_fill_rect_clamped(ctx, boxRect);
    CGContextSetBlendMode(ctx, kCGBlendModeDestinationOut);
    if (!hard) cg_set_shadow(ctx, 0xffffffff, dx + cast, dy, blur);
    CGContextSetRGBFillColor(ctx, 1, 1, 1, 1);
    if (hole) { CGContextAddPath(ctx, hole); CGContextFillPath(ctx); }
    else cg_fill_rect_clamped(ctx, holeRect);
    CGContextSetShadow(ctx, CGSizeZero, 0);
    CGContextSetBlendMode(ctx, kCGBlendModeNormal);
    CGContextEndTransparencyLayer(ctx);
    CGContextRestoreGState(ctx);
    if (box) CGPathRelease(box);
    if (hole) CGPathRelease(hole);
  }
}

// ---------------------------------------------------------------------------
// Cases.

enum { HARD_SQUARE = 0, HARD_ROUNDED = 1, BLURRED = 2 };

typedef struct {
  const char *name;
  int category;
  int inset;
  double x, y, w, h;
  double r[8];
  double dx, dy, blur, spread;
  uint32_t color;
  double angle;  // degrees, about the box centre
} Case;

#define SQUARE {0, 0, 0, 0, 0, 0, 0, 0}
#define R12 {12, 12, 12, 12, 12, 12, 12, 12}
#define PILL {12, 12, 12, 12, 12, 12, 12, 12}
#define ELLIPSE {10, 20, 20, 6, 8, 14, 16, 10}

static const Case CASES[] = {
  // Hard square shadows.
  { "hard-square", HARD_SQUARE, 0, 40, 30, 40, 30, SQUARE, 12, 8, 0, 0, 0x00AA00FF, 0 },
  { "hard-square-spread", HARD_SQUARE, 0, 40, 30, 40, 30, SQUARE, 6, 4, 0, 10, 0x0000FFFF, 0 },
  { "hard-square-neg-spread", HARD_SQUARE, 0, 40, 30, 40, 30, SQUARE, 14, 2, 0, -6, 0xFF0000FF, 0 },
  { "hard-square-frac", HARD_SQUARE, 0, 40.5, 30.25, 39.5, 29.5, SQUARE, 8, 3.5, 0, 0, 0x00AA00FF, 0 },
  { "hard-square-alpha", HARD_SQUARE, 0, 40, 30, 40, 30, SQUARE, 10, 6, 0, 0, 0x0000AA80, 0 },
  { "hard-square-rot", HARD_SQUARE, 0, 50, 35, 40, 30, SQUARE, 0, 0, 0, 6, 0x00AA00FF, 20 },
  // Hard rounded shadows.
  { "hard-round", HARD_ROUNDED, 0, 50, 30, 50, 40, R12, 10, 6, 0, 0, 0x00AA00FF, 0 },
  { "hard-pill", HARD_ROUNDED, 0, 40, 35, 60, 24, PILL, 8, 4, 0, 0, 0x0000FFFF, 0 },
  { "hard-ellipse", HARD_ROUNDED, 0, 40, 30, 60, 40, ELLIPSE, 8, 5, 0, 0, 0xFF0000FF, 0 },
  { "hard-round-rot", HARD_ROUNDED, 0, 50, 35, 50, 40, R12, 0, 0, 0, 0, 0x00AA00FF, 25 },
  { "hard-round-spread", HARD_ROUNDED, 0, 45, 30, 50, 40, R12, 6, 3, 0, 8, 0x0000FFFF, 0 },
  // Blurred square shadows.
  { "blur-square-1", BLURRED, 0, 40, 30, 40, 30, SQUARE, 8, 5, 1, 0, 0x00AA00FF, 0 },
  { "blur-square-4", BLURRED, 0, 40, 30, 40, 30, SQUARE, 10, 6, 4, 0, 0x00AA00FF, 0 },
  { "blur-square-16", BLURRED, 0, 40, 30, 40, 30, SQUARE, 0, 10, 16, 0, 0x0000AAFF, 0 },
  { "blur-square-32", BLURRED, 0, 45, 35, 40, 30, SQUARE, 0, 0, 32, 0, 0xFF0000FF, 0 },
  { "blur-square-spread", BLURRED, 0, 40, 30, 40, 30, SQUARE, 6, 6, 10, 8, 0x0000FFFF, 0 },
  { "blur-square-alpha", BLURRED, 0, 40, 30, 40, 30, SQUARE, 8, 6, 8, 0, 0x0000AA60, 0 },
  // Blurred rounded shadows.
  { "blur-round-12", BLURRED, 0, 45, 30, 50, 40, R12, 8, 5, 12, 0, 0x00AA00FF, 0 },
  { "blur-pill", BLURRED, 0, 40, 35, 60, 24, PILL, 6, 4, 8, 0, 0x0000FFFF, 0 },
  { "blur-ellipse", BLURRED, 0, 40, 30, 60, 40, ELLIPSE, 6, 4, 10, 0, 0xFF0000FF, 0 },
  { "blur-round-big", BLURRED, 0, 45, 30, 50, 40, R12, 0, 0, 24, 0, 0x0000AAFF, 0 },
  // Hard inset shadows.
  { "inset-hard", HARD_SQUARE, 1, 40, 30, 60, 45, SQUARE, 0, 0, 0, 8, 0xFF0000FF, 0 },
  { "inset-hard-offset", HARD_SQUARE, 1, 40, 30, 60, 45, SQUARE, 8, 4, 0, 6, 0x0000FFFF, 0 },
  { "inset-hard-round", HARD_ROUNDED, 1, 45, 30, 60, 45, R12, 0, 0, 0, 6, 0x00AA00FF, 0 },
  { "inset-hard-ellipse", HARD_ROUNDED, 1, 40, 30, 60, 45, ELLIPSE, 4, 2, 0, 5, 0xFF0000FF, 0 },
  // Blurred inset shadows.
  { "inset-blur", BLURRED, 1, 45, 30, 60, 45, {8, 8, 8, 8, 8, 8, 8, 8}, 0, 0, 10, 0, 0x0000AAFF, 0 },
  { "inset-blur-offset", BLURRED, 1, 40, 30, 60, 45, R12, 6, 4, 8, 4, 0x00AA00FF, 0 },
  { "inset-blur-neg-spread", BLURRED, 1, 40, 30, 60, 45, R12, 0, 0, 6, -6, 0x0000FFFF, 0 },
  { "inset-blur-ellipse", BLURRED, 1, 40, 30, 60, 45, ELLIPSE, 0, 0, 6, 0, 0xFF0000FF, 0 },
};

// ---------------------------------------------------------------------------
// Rendering the two ways.

static void case_transform(const Case *c, double m[4], double t[2]) {
  double rad = c->angle * M_PI / 180.0;
  double cs = cos(rad), sn = sin(rad);
  m[0] = SCALE * cs;
  m[1] = SCALE * sn;
  m[2] = -SCALE * sn;
  m[3] = SCALE * cs;
  double cx = SCALE * (c->x + c->w / 2), cy = SCALE * (c->y + c->h / 2);
  double lx = c->x + c->w / 2, ly = c->y + c->h / 2;
  t[0] = cx - (m[0] * lx + m[2] * ly);
  t[1] = cy - (m[1] * lx + m[3] * ly);
}

static void render_cg(const Case *c, unsigned char *out) {
  CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGContextRef ctx = CGBitmapContextCreate(out, PIX_W, PIX_H, 8, PIX_W * 4, cs,
      kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
  CGColorSpaceRelease(cs);
  if (ctx == NULL) { fprintf(stderr, "no CG context\n"); exit(2); }
  CGContextTranslateCTM(ctx, 0, PIX_H);
  CGContextScaleCTM(ctx, 1, -1);
  double m[4], t[2];
  case_transform(c, m, t);
  CGContextConcatCTM(ctx, CGAffineTransformMake(m[0], m[1], m[2], m[3], t[0], t[1]));
  cg_draw_shadow(ctx, c->inset, c->x, c->y, c->w, c->h, c->r, c->dx, c->dy, c->blur, c->spread,
                 c->color, c->angle != 0);
  CGContextRelease(ctx);
}

typedef struct {
  id<MTLDevice> device;
  id<MTLCommandQueue> queue;
  id<MTLRenderPipelineState> pipeline;
  id<MTLTexture> target;
  id<MTLTexture> erfLut;
} Gpu;

static BOOL read_source(NSString *path, NSString **out) {
  NSString *s = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:NULL];
  if (s == nil) return NO;
  *out = s;
  return YES;
}

static Gpu *gpu_create(NSString *typesPath, NSString *shaderPath) {
  NSError *err = nil;
  Gpu *g = calloc(1, sizeof(Gpu));
  g->device = MTLCreateSystemDefaultDevice();
  if (g->device == nil) { fprintf(stderr, "no Metal device\n"); return NULL; }
  g->queue = [g->device newCommandQueue];

  NSString *types = nil, *shader = nil;
  if (!read_source(typesPath, &types) || !read_source(shaderPath, &shader)) {
    fprintf(stderr, "cannot read the shader sources\n");
    return NULL;
  }
  // The layout header and the shader are one translation unit, as the rasterizer's build
  // compiles them.
  NSMutableString *source = [NSMutableString stringWithString:types];
  [source appendString:@"\n"];
  for (NSString *line in [shader componentsSeparatedByString:@"\n"]) {
    if ([line containsString:@"#include \"gpu_types.h\""]) continue;
    [source appendString:line];
    [source appendString:@"\n"];
  }
  MTLCompileOptions *opt = [[MTLCompileOptions alloc] init];
  opt.languageVersion = MTLLanguageVersion3_0;
  id<MTLLibrary> lib = [g->device newLibraryWithSource:source options:opt error:&err];
  if (lib == nil) {
    fprintf(stderr, "the shader did not compile: %s\n", err.localizedDescription.UTF8String);
    return NULL;
  }
  int idx = native_shader_pipeline_index("ui_shadow");
  if (idx < 0) { fprintf(stderr, "no ui_shadow pipeline\n"); return NULL; }
  MTLRenderPipelineDescriptor *pd = native_shader_descriptor(lib, &kNativeShaderPipelines[idx]);
  g->pipeline = [g->device newRenderPipelineStateWithDescriptor:pd error:&err];
  if (g->pipeline == nil) {
    fprintf(stderr, "no pipeline state: %s\n", err.localizedDescription.UTF8String);
    return NULL;
  }

  // The shadow shader samples erf from this one-row texture (see gpu_metal.m).
  {
    const int N = 2048;
    MTLTextureDescriptor *ld = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatR32Float
                                                                                  width:N height:1 mipmapped:NO];
    ld.usage = MTLTextureUsageShaderRead;
    ld.storageMode = MTLStorageModeShared;
    g->erfLut = [g->device newTextureWithDescriptor:ld];
    float *vals = malloc(sizeof(float) * (size_t)N);
    for (int i = 0; i < N; i++) vals[i] = (float)erf(-4.0 + 8.0 * (double)i / (double)(N - 1));
    [g->erfLut replaceRegion:MTLRegionMake2D(0, 0, N, 1) mipmapLevel:0 withBytes:vals
                 bytesPerRow:sizeof(float) * (size_t)N];
    free(vals);
  }

  MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                width:PIX_W height:PIX_H mipmapped:NO];
  td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  td.storageMode = MTLStorageModeShared;
  g->target = [g->device newTextureWithDescriptor:td];
  return g;
}

static void render_gpu(Gpu *g, const Case *c, unsigned char *out) {
  double m[4], t[2];
  case_transform(c, m, t);
  GpuShadow sh;
  gpu_shadow_encode(&sh, c->inset, c->x, c->y, c->w, c->h, c->r, c->dx, c->dy, c->blur,
                    c->spread, c->color, m, t, c->angle != 0, PIX_H, 0, 0);
  GpuTransform xf;
  memset(&xf, 0, sizeof(xf));
  xf.m[0] = (float)m[0]; xf.m[1] = (float)m[1]; xf.m[2] = (float)m[2]; xf.m[3] = (float)m[3];
  xf.t[0] = (float)t[0]; xf.t[1] = (float)t[1];
  gpu_transform_invert(m, t, xf.inv, xf.inv_t);
  xf.scale = (float)sqrt(fabs(m[0] * m[3] - m[1] * m[2]));
  xf.flags = GPU_XFORM_AXIS_ALIGNED | (c->angle != 0 ? GPU_XFORM_HAS_NON_SCROLL_TRANSFORM : 0);

  GpuClip clip;
  memset(&clip, 0, sizeof(clip));
  clip.rect[0] = -1e6f; clip.rect[1] = -1e6f;
  clip.rect[2] = PIX_W + 1e6f; clip.rect[3] = PIX_H + 1e6f;
  clip.curve0_mode = GPU_CLIP_CURVE_NONE;
  clip.curve1_mode = GPU_CLIP_CURVE_NONE;

  id<MTLBuffer> shadowBuf = [g->device newBufferWithBytes:&sh length:sizeof(sh) options:MTLResourceStorageModeShared];
  id<MTLBuffer> xformBuf = [g->device newBufferWithBytes:&xf length:sizeof(xf) options:MTLResourceStorageModeShared];
  id<MTLBuffer> clipBuf = [g->device newBufferWithBytes:&clip length:sizeof(clip) options:MTLResourceStorageModeShared];
  float view[2] = {(float)PIX_W, (float)PIX_H};

  MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
  rp.colorAttachments[0].texture = g->target;
  rp.colorAttachments[0].loadAction = MTLLoadActionClear;
  rp.colorAttachments[0].storeAction = MTLStoreActionStore;
  rp.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0);

  id<MTLCommandBuffer> cb = [g->queue commandBuffer];
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
  [enc setRenderPipelineState:g->pipeline];
  [enc setVertexBuffer:shadowBuf offset:0 atIndex:0];
  [enc setVertexBuffer:xformBuf offset:0 atIndex:1];
  [enc setVertexBytes:view length:sizeof(view) atIndex:3];
  [enc setFragmentBuffer:shadowBuf offset:0 atIndex:0];
  [enc setFragmentBuffer:xformBuf offset:0 atIndex:1];
  [enc setFragmentBuffer:clipBuf offset:0 atIndex:2];
  [enc setFragmentTexture:g->erfLut atIndex:1];
  [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:1];
  [enc endEncoding];
  [cb commit];
  [cb waitUntilCompleted];
  [g->target getBytes:out bytesPerRow:PIX_W * 4 fromRegion:MTLRegionMake2D(0, 0, PIX_W, PIX_H) mipmapLevel:0];
}

// ---------------------------------------------------------------------------
// Chrome references and the page generator.

/**
 * Load a Chrome screenshot (560x440 device px, from a 280x220 CSS window at 2x) and take its
 * top-left PIX_W x PIX_H pixels as premultiplied BGRA, the same layout the other two renderers
 * write. Answers 0 when the file does not decode.
 */
static int load_chrome_png(const char *path, unsigned char *out) {
  CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, (CFIndex)strlen(path), false);
  if (url == NULL) return 0;
  CGImageSourceRef src = CGImageSourceCreateWithURL(url, NULL);
  CFRelease(url);
  if (src == NULL) return 0;
  CGImageRef img = CGImageSourceCreateImageAtIndex(src, 0, NULL);
  CFRelease(src);
  if (img == NULL) return 0;
  size_t w = CGImageGetWidth(img), h = CGImageGetHeight(img);
  unsigned char *full = calloc(w * h * 4, 1);
  CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGContextRef ctx = CGBitmapContextCreate(full, w, h, 8, w * 4, cs,
      kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
  CGColorSpaceRelease(cs);
  CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)w, (CGFloat)h), img);
  CGContextRelease(ctx);
  CGImageRelease(img);
  int ok = w >= PIX_W && h >= PIX_H;
  if (ok) {
    for (int y = 0; y < PIX_H; y++) memcpy(out + (size_t)y * PIX_W * 4, full + (size_t)y * w * 4,
                                           (size_t)PIX_W * 4);
  }
  free(full);
  return ok;
}

/** One page per case, the way tests/canvas-gpu's pages define their Chrome references. */
static void write_pages(const char *dir) {
  NSFileManager *fm = [NSFileManager defaultManager];
  [fm createDirectoryAtPath:[NSString stringWithUTF8String:dir] withIntermediateDirectories:YES attributes:nil error:NULL];
  for (size_t i = 0; i < sizeof(CASES) / sizeof(CASES[0]); i++) {
    const Case *c = &CASES[i];
    unsigned a = c->color & 255, r = (c->color >> 24) & 255, g = (c->color >> 16) & 255, b = (c->color >> 8) & 255;
    NSMutableString *style = [NSMutableString stringWithFormat:
        @"left:%gpx;top:%gpx;width:%gpx;height:%gpx;", c->x, c->y, c->w, c->h];
    if (!(c->r[0] == 0 && c->r[1] == 0 && c->r[2] == 0 && c->r[3] == 0 &&
          c->r[4] == 0 && c->r[5] == 0 && c->r[6] == 0 && c->r[7] == 0)) {
      [style appendFormat:@"border-top-left-radius:%gpx %gpx;border-top-right-radius:%gpx %gpx;"
                          "border-bottom-right-radius:%gpx %gpx;border-bottom-left-radius:%gpx %gpx;",
                          c->r[0], c->r[1], c->r[2], c->r[3], c->r[4], c->r[5], c->r[6], c->r[7]];
    }
    if (c->angle != 0) [style appendFormat:@"transform:rotate(%gdeg);", c->angle];
    [style appendFormat:@"box-shadow:%s%gpx %gpx %gpx %gpx rgba(%u,%u,%u,%.4f);",
                        c->inset ? "inset " : "", c->dx, c->dy, c->blur, c->spread, r, g, b, a / 255.0];
    NSString *html = [NSString stringWithFormat:
        @"<!doctype html><meta charset=utf-8><style>html,body{margin:0;padding:0;"
         "background:transparent;overflow:hidden}#b{position:absolute;%@}</style><div id=b></div>", style];
    NSString *path = [NSString stringWithFormat:@"%s/%s.html", dir, c->name];
    [html writeToFile:path atomically:YES encoding:NSUTF8StringEncoding error:NULL];
  }
}

// ---------------------------------------------------------------------------
// Comparison.

typedef struct {
  int max;           // largest channel difference
  double mean;       // mean channel difference over the whole image
  long edge;         // pixels with partial coverage in either image
  long over16;       // edge pixels whose largest channel difference exceeds 16
  long over8;
  double edge_mean;  // mean largest-channel difference over the edge pixels
} Diff;

static Diff diff_images(const unsigned char *a, const unsigned char *b) {
  Diff d = {0, 0, 0, 0, 0, 0};
  int amax = 1;
  for (int p = 0; p < PIX_W * PIX_H; p++) {
    if (a[p * 4 + 3] > amax) amax = a[p * 4 + 3];
    if (b[p * 4 + 3] > amax) amax = b[p * 4 + 3];
  }
  double sum = 0;
  long count = 0;
  for (int p = 0; p < PIX_W * PIX_H; p++) {
    int m = 0;
    for (int ch = 0; ch < 4; ch++) {
      int v = abs((int)a[p * 4 + ch] - (int)b[p * 4 + ch]);
      if (v > m) m = v;
      sum += v;
      count++;
    }
    if (m > d.max) d.max = m;
    int pa = a[p * 4 + 3], pb = b[p * 4 + 3];
    if ((pa > 0 && pa < amax) || (pb > 0 && pb < amax)) {
      d.edge++;
      d.edge_mean += m;
      if (m > 16) d.over16++;
      if (m > 8) d.over8++;
    }
  }
  d.mean = count ? sum / count : 0;
  if (d.edge) d.edge_mean /= d.edge;
  return d;
}

static void print_diff(const char *label, Diff d) {
  printf("%s max %3d mean %.3f edge %ld mean %.3f >8 %.2f%% >16 %.2f%%", label, d.max, d.mean,
         d.edge, d.edge_mean, d.edge ? 100.0 * d.over8 / d.edge : 0.0,
         d.edge ? 100.0 * d.over16 / d.edge : 0.0);
}


/** Write a premultiplied BGRA buffer as a PNG. */
static void write_png(const char *path, const unsigned char *buf) {
  CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGContextRef ctx = CGBitmapContextCreate((void *)buf, PIX_W, PIX_H, 8, PIX_W * 4, cs,
      kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
  CGColorSpaceRelease(cs);
  CGImageRef img = CGBitmapContextCreateImage(ctx);
  CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, (CFIndex)strlen(path), false);
  CGImageDestinationRef dst = CGImageDestinationCreateWithURL(url, CFSTR("public.png"), 1, NULL);
  CGImageDestinationAddImage(dst, img, NULL);
  CGImageDestinationFinalize(dst);
  CFRelease(dst);
  CFRelease(url);
  CGImageRelease(img);
  CGContextRelease(ctx);
}


int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc < 3) {
      fprintf(stderr, "usage: %s <gpu_types.h> <shaders.metal> [pages DIR | chrome DIR]\n", argv[0]);
      return 2;
    }
    if (argc > 5 && strcmp(argv[3], "dump") == 0) {
      NSString *typesPath0 = [NSString stringWithUTF8String:argv[1]];
      NSString *shaderPath0 = [NSString stringWithUTF8String:argv[2]];
      Gpu *g0 = gpu_create(typesPath0, shaderPath0);
      if (g0 == NULL) return 2;
      size_t n = (size_t)PIX_W * PIX_H * 4;
      unsigned char *a = malloc(n), *b = malloc(n);
      for (size_t i = 0; i < sizeof(CASES) / sizeof(CASES[0]); i++) {
        const Case *c = &CASES[i];
        if (strcmp(c->name, argv[4]) != 0) continue;
        memset(a, 0, n); memset(b, 0, n);
        render_cg(c, a);
        render_gpu(g0, c, b);
        char path[1024];
        snprintf(path, sizeof(path), "%s/%s-cg.png", argv[5], c->name);
        write_png(path, a);
        snprintf(path, sizeof(path), "%s/%s-gpu.png", argv[5], c->name);
        write_png(path, b);
        printf("dumped %s\n", c->name);
      }
      return 0;
    }
    if (argc > 4 && strcmp(argv[3], "pages") == 0) { write_pages(argv[4]); return 0; }
    int have_chrome = argc > 4 && strcmp(argv[3], "chrome") == 0;
    const char *chrome_dir = have_chrome ? argv[4] : NULL;
    NSString *typesPath = [NSString stringWithUTF8String:argv[1]];
    NSString *shaderPath = [NSString stringWithUTF8String:argv[2]];
    Gpu *g = gpu_create(typesPath, shaderPath);
    if (g == NULL) return 2;

    size_t bytes = (size_t)PIX_W * PIX_H * 4;
    unsigned char *cg = malloc(bytes), *gpu = malloc(bytes), *chrome = malloc(bytes);
    int failed = 0;
    for (size_t i = 0; i < sizeof(CASES) / sizeof(CASES[0]); i++) {
      const Case *c = &CASES[i];
      memset(cg, 0, bytes);
      memset(gpu, 0, bytes);
      render_cg(c, cg);
      render_gpu(g, c, gpu);

      Diff dc = diff_images(cg, gpu);
      printf("%-24s", c->name);
      print_diff(" cg:", dc);
      // Axis-aligned square shadows at whole-pixel positions are exact. A curved or rotated
      // edge's difference (CoreGraphics squares its Clear coverage at a shadow's punch edge, and
      // its rasterizer quantizes a rotated edge), a fractional position's snapping, and a blurred
      // penumbra's kernel difference are recorded as expected flag-on deltas.
      int integral = c->angle == 0 && c->x == floor(c->x) && c->y == floor(c->y) &&
                     c->w == floor(c->w) && c->h == floor(c->h) && c->dx == floor(c->dx) &&
                     c->dy == floor(c->dy);
      int square = cg_square_radii(c->r);
      int ok = 1;
      if (c->category == HARD_SQUARE && integral && square && dc.max > 1) ok = 0;

      if (have_chrome) {
        char path[1024];
        snprintf(path, sizeof(path), "%s/%s.png", chrome_dir, c->name);
        if (load_chrome_png(path, chrome)) {
          Diff dch = diff_images(chrome, gpu);
          print_diff(" chrome:", dch);
          // Straight edges and interiors are exact against Chrome; a square-caster blurred
          // shadow's profile is held to the design's 3/255. A curved or rotated anti-aliased edge
          // is Chrome's own quantized coverage, and a fractional position snaps differently in
          // Chrome than in today's CoreGraphics path; both are recorded rather than gated.
          if (c->category == HARD_SQUARE && integral && square && dch.max > 1) ok = 0;
          if (c->category == BLURRED && square && dch.max > 3) ok = 0;
        } else {
          printf(" chrome: (no reference)");
        }
      }
      printf("%s\n", ok ? " ok" : "  FAIL");
      if (!ok) failed++;
    }
    if (failed == 0) printf("\nall passed\n");
    else printf("\n%d failed\n", failed);
    free(cg);
    free(gpu);
    free(chrome);
    return failed == 0 ? 0 : 1;
  }
}
