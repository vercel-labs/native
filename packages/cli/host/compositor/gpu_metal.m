// The GPU rasterizer's Metal encoder: a triple-buffered frame ring, the ui_quad and ui_image
// pipelines, the CoreGraphics fallback texture cache, and one frame's scene.
//
// It shares the compositor's device, queue and texture table (metal.h accessors), so a backend
// texture id is a valid render target and the window's CAMetalLayer belongs to the same device.
// Under NATIVE_GPU_RASTER=1 the frame is drawn straight into the drawable on the calling thread;
// there is no retained stage and no presenter copy.

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <CoreText/CoreText.h>

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "backend.h"
#include "gpu_metal.h"
#include "gpu_atlas.h"
#include "gpu_text.h"
#include "gpu_scene.h"
#include "gpu_types.h"

/** The deepest group nesting the scratch pool holds, and the bytes of scratch textures it may
 *  keep across frames. Deeper nesting keeps the replay rather than growing the pool. */
#define GPU_SCRATCH_MAX_DEPTH 24
#define GPU_SCRATCH_BUDGET_BYTES (64u * 1024u * 1024u)
/** How many replaced scratch textures may wait for their frame's command buffer to complete. */
#define GPU_SCRATCH_RETIRED 64
#include "metal.h"
#include "shader_manifest.h"

/** The frame ring's first slot size on this host. The shared GPU_RING_INITIAL_BYTES (2 MB) sizes
 *  the Windows ring; a page here should not pay six megabytes across its slots before its first
 *  frame, so this host starts at 256 KB and doubles when a frame outgrows it. */
#define GPU_METAL_RING_SEED_BYTES (256u * 1024u)

/** How much fallback span texture memory the cache may hold. */
#define GPU_FALLBACK_BUDGET_BYTES (64u * 1024u * 1024u)

/** The shape a shadow mask is rendered from: everything that decides its coverage plus the
 *  subpixel phase of its device placement. Position and colour are not part of the key. */
typedef struct {
  float cast_box[4], cast_r0[4], cast_r1[4];
  float clip_box[4], clip_r0[4], clip_r1[4];
  float sigma, scale, phase_x, phase_y;
  uint32_t flags;
} ShadowMaskKey;

typedef struct {
  ShadowMaskKey key;
  int tex;      // backend texture id
  int w, h;     // device pixels
  float ox, oy; // device pixel of the texture's (0, 0)
  uint64_t lastUsed;
  uint8_t queued; // needs its mask pass this frame
  int shadowIndex; // the instance the mask was first made from
} ShadowMask;


@interface GpuMetal : NSObject {
@public
  CompBackend *backend;
  id<MTLDevice> device;
  id<MTLCommandQueue> queue;
  id<MTLRenderPipelineState> quadPipeline;
  id<MTLRenderPipelineState> polyPipeline;
  id<MTLRenderPipelineState> imagePipeline;
  id<MTLRenderPipelineState> gradientPipeline;
  id<MTLRenderPipelineState> shadowPipeline;
  id<MTLRenderPipelineState> glyphMonoPipeline;
  id<MTLRenderPipelineState> glyphColorPipeline;
  id<MTLTexture> erfLut; // erf over [-4, 4], sampled by the shadow shader
  CAMetalLayer *layer;

  // The glyph atlases: one texture per page of each kind, created when the page first packs a
  // glyph.
  id<MTLTexture> atlasTex[2][8];
  int atlasPages;

  // The shadow mask cache: one rendered coverage texture per unique shadow shape (a repeated
  // shadow is then a tinted textured quad instead of the whole analytic convolution).
  ShadowMask *masks;
  int maskCount, maskCap;
  size_t maskBytes;

  // The frame ring: three slots of shared memory, reused once the frame that ran in a slot has
  // completed (the semaphore has three permits, as the layer has three drawables).
  NSMutableArray *ring;
  NSUInteger ringCap[GPU_RING_SLOTS];
  size_t ringCursor;
  int ringSlot;   // the slot this frame encodes into
  int ringNext;   // the slot the next submitted frame will use; cancels do not consume one
  dispatch_semaphore_t inFlight;

  uint64_t frameSeq;
  id<MTLCommandBuffer> lastCommandBuffer;

  // Mask groups: the mask image and the masked content, rendered into their own textures each
  // frame and composited as one quad. The arrays are filled by gpu_render_scene_masks.
  NSMutableArray *maskContentTex;
  NSMutableArray *maskMaskTex;
  id<MTLRenderPipelineState> maskPipeline;

  // Opacity and filter groups: one layer texture and one blur temp per nesting depth. A group is
  // rendered into its depth's layer and composited before the next group at that depth starts, so
  // siblings share the texture; the frame that last used each entry is kept so a texture an
  // in-flight frame may still sample is never overwritten.
  id<MTLTexture> scratchTex[GPU_SCRATCH_MAX_DEPTH][3];
  int scratchW[GPU_SCRATCH_MAX_DEPTH][3];
  int scratchH[GPU_SCRATCH_MAX_DEPTH][3];
  uint64_t scratchFrame[GPU_SCRATCH_MAX_DEPTH][3];
  size_t scratchBytes;
  /** The pool's byte budget: GPU_SCRATCH_BUDGET_BYTES unless a test asked for a smaller one. */
  size_t scratchBudget;
  // Textures replaced while the frame that last sampled them may still be in flight: Metal keeps
  // the old allocation alive until that command buffer completes, so its bytes stay in
  // scratchBytes until the frame's ring slot has completed (finding 97).
  struct { size_t bytes; uint64_t frame; } scratchRetired[GPU_SCRATCH_RETIRED];
  int scratchRetiredCount;

  id<MTLTexture> stageTexture;
  int lastWidth, lastHeight;
  int lastStatsDraws, lastStatsInstances, lastStatsFallbacks, lastStatsTracked;
  int lastStatsGroups;
  // Pixels the frame's scratch passes covered: each group layer's clear and content, and both
  // blur passes, counted at the group's own extent (not the pooled texture's allocation). A test
  // reads it to prove a small group beside a large one does small work.
  uint64_t lastStatsPassPixels;
  double lastCpuMs;
  BOOL frameOpen;
  BOOL lastOffscreen;

  // The last command buffer that sampled each GPU_IMAGE_TRACKED texture (a video frame or a
  // canvas), by backend texture id.
  NSMutableDictionary *readers;

  // The fallback cache: backend texture ids keyed by the span's content hash.
  NSMutableArray<NSNumber *> *fbKey;
  NSMutableArray<NSNumber *> *fbTex;
  NSMutableArray<NSNumber *> *fbW;
  NSMutableArray<NSNumber *> *fbH;
  NSMutableArray<NSNumber *> *fbX;
  NSMutableArray<NSNumber *> *fbY;
  NSMutableArray<NSNumber *> *fbUsed;
  size_t fbBytes;
}
@end

static size_t gpu_align16(size_t n) { return (n + 15u) & ~(size_t)15u; }
static void gpu_scratch_sweep(GpuMetal *m);

/** erf(x) over [-4, 4] in a one-row float texture, so a shadow fragment pays a filtered fetch
 *  instead of a divide and an exp. The ends hold +-1; |erf(error)| < 4.7e-8 beyond them. */
static id<MTLTexture> gpu_make_erf_lut(id<MTLDevice> device) {
  const int N = 2048;
  MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatR32Float
                                                                                width:N height:1 mipmapped:NO];
  td.usage = MTLTextureUsageShaderRead;
  td.storageMode = MTLStorageModeShared;
  id<MTLTexture> t = [device newTextureWithDescriptor:td];
  float *vals = (float *)malloc(sizeof(float) * (size_t)N);
  if (t == nil || vals == NULL) { free(vals); return nil; }
  for (int i = 0; i < N; i++) vals[i] = (float)erf(-4.0 + 8.0 * (double)i / (double)(N - 1));
  [t replaceRegion:MTLRegionMake2D(0, 0, N, 1) mipmapLevel:0 withBytes:vals
       bytesPerRow:sizeof(float) * (size_t)N];
  free(vals);
  return t;
}

static id<MTLBuffer> gpu_ring_alloc(GpuMetal *m, size_t bytes, NSUInteger *offOut);

/** A pipeline the draws need, built on the frame that first draws with it. The rasterizer no
 *  longer compiles the whole set when it is created: a page of plain boxes pays for the quad
 *  pipeline alone, and a page that never draws text, shadows, masks or groups never pays for
 *  theirs. Answers nil when the metallib carries no such pipeline. */
enum {
  GPU_PIPE_QUAD = 0,
  GPU_PIPE_POLY,
  GPU_PIPE_IMAGE,
  GPU_PIPE_GRADIENT,
  GPU_PIPE_SHADOW,
  GPU_PIPE_GLYPH_MONO,
  GPU_PIPE_GLYPH_COLOR,
  GPU_PIPE_MASK,
};

static id<MTLRenderPipelineState> gpu_pipeline(GpuMetal *m, int which) {
  if (m == NULL || m->backend == NULL) return nil;
  switch (which) {
    case GPU_PIPE_QUAD:
      if (m->quadPipeline == nil) m->quadPipeline = mt_backend_pipeline(m->backend, "ui_quad");
      return m->quadPipeline;
    case GPU_PIPE_POLY:
      if (m->polyPipeline == nil) m->polyPipeline = mt_backend_pipeline(m->backend, "ui_poly");
      return m->polyPipeline;
    case GPU_PIPE_IMAGE:
      if (m->imagePipeline == nil) m->imagePipeline = mt_backend_pipeline(m->backend, "ui_image");
      return m->imagePipeline;
    case GPU_PIPE_GRADIENT:
      if (m->gradientPipeline == nil) {
        m->gradientPipeline = mt_backend_pipeline(m->backend, "ui_gradient");
      }
      return m->gradientPipeline;
    case GPU_PIPE_SHADOW:
      if (m->shadowPipeline == nil) m->shadowPipeline = mt_backend_pipeline(m->backend, "ui_shadow");
      return m->shadowPipeline;
    case GPU_PIPE_GLYPH_MONO:
      if (m->glyphMonoPipeline == nil) {
        m->glyphMonoPipeline = mt_backend_pipeline(m->backend, "ui_glyph_mono");
      }
      return m->glyphMonoPipeline;
    case GPU_PIPE_GLYPH_COLOR:
      if (m->glyphColorPipeline == nil) {
        m->glyphColorPipeline = mt_backend_pipeline(m->backend, "ui_glyph_color");
      }
      return m->glyphColorPipeline;
    case GPU_PIPE_MASK:
      if (m->maskPipeline == nil) m->maskPipeline = mt_backend_pipeline(m->backend, "ui_mask");
      return m->maskPipeline;
    default:
      return nil;
  }
}

/** The erf lookup table the shadow shader samples, made when a shadow first draws. */
static id<MTLTexture> gpu_erf_lut(GpuMetal *m) {
  if (m == NULL) return nil;
  if (m->erfLut == nil) m->erfLut = gpu_make_erf_lut(m->device);
  return m->erfLut;
}

/** How many mask textures the cache may hold, and how much memory they may take. */
#define GPU_MASK_MAX 64
#define GPU_MASK_BUDGET_BYTES (16u * 1024u * 1024u)

/** The mask key and the padded device bbox for a shadow, or 0 when its transform is not the
 *  axis-aligned uniform scale a mask can be rendered at. */
static int gpu_shadow_mask_key(const GpuShadow *s, const GpuTransform *x, ShadowMaskKey *k,
                               float lo[2], float hi[2]) {
  if (fabsf(x->m[1]) > 1e-6f || fabsf(x->m[2]) > 1e-6f) return 0;
  if (!(x->m[0] > 1e-6f) || fabsf(x->m[0] - x->m[3]) > 1e-4f * fabsf(x->m[0])) return 0;
  memset(k, 0, sizeof(*k));
  // The key is position-free: the caster relative to the clip box, the two boxes' sizes and
  // radii, and the subpixel phase of the clip box's device origin. Two identical shadows at
  // different whole-pixel positions share one mask.
  k->cast_box[0] = s->cast_box[0] - s->clip_box[0];
  k->cast_box[1] = s->cast_box[1] - s->clip_box[1];
  k->cast_box[2] = s->cast_box[2];
  k->cast_box[3] = s->cast_box[3];
  memcpy(k->cast_r0, s->cast_r0, sizeof(k->cast_r0));
  memcpy(k->cast_r1, s->cast_r1, sizeof(k->cast_r1));
  k->clip_box[0] = 0.0f;
  k->clip_box[1] = 0.0f;
  k->clip_box[2] = s->clip_box[2];
  k->clip_box[3] = s->clip_box[3];
  memcpy(k->clip_r0, s->clip_r0, sizeof(k->clip_r0));
  memcpy(k->clip_r1, s->clip_r1, sizeof(k->clip_r1));
  k->sigma = s->sigma;
  k->flags = s->flags;
  k->scale = x->m[0];
  float px = x->m[0] * s->clip_box[0] + x->t[0];
  float py = x->m[3] * s->clip_box[1] + x->t[1];
  k->phase_x = px - floorf(px);
  k->phase_y = py - floorf(py);
  float e = 3.0f * s->sigma;
  float x0 = fminf(s->cast_box[0] - e, s->clip_box[0]);
  float y0 = fminf(s->cast_box[1] - e, s->clip_box[1]);
  float x1 = fmaxf(s->cast_box[0] + s->cast_box[2] + e, s->clip_box[0] + s->clip_box[2]);
  float y1 = fmaxf(s->cast_box[1] + s->cast_box[3] + e, s->clip_box[1] + s->clip_box[3]);
  lo[0] = fminf(x->m[0] * x0, x->m[0] * x1) + x->t[0];
  hi[0] = fmaxf(x->m[0] * x0, x->m[0] * x1) + x->t[0];
  lo[1] = fminf(x->m[3] * y0, x->m[3] * y1) + x->t[1];
  hi[1] = fmaxf(x->m[3] * y0, x->m[3] * y1) + x->t[1];
  lo[0] -= 1.5f; lo[1] -= 1.5f; hi[0] += 1.5f; hi[1] += 1.5f;
  return 1;
}

/** The cached mask for a key, or -1. */
static int gpu_mask_find(GpuMetal *m, const ShadowMaskKey *k) {
  for (int i = 0; i < m->maskCount; i++) {
    if (memcmp(&m->masks[i].key, k, sizeof(*k)) == 0) return i;
  }
  return -1;
}

/** Interns a mask for `key`, creating its texture; the mask pass is encoded by the caller. */
static int gpu_mask_intern(GpuMetal *m, const ShadowMaskKey *k, const float lo[2], const float hi[2],
                           int shadow_index) {
  int found = gpu_mask_find(m, k);
  if (found >= 0) {
    m->masks[found].lastUsed = m->frameSeq;
    return found;
  }
  float ox = floorf(lo[0]) - 2.0f, oy = floorf(lo[1]) - 2.0f;
  int w = (int)ceilf(hi[0] + 2.0f) - (int)ox;
  int h = (int)ceilf(hi[1] + 2.0f) - (int)oy;
  if (w <= 0 || h <= 0 || w > 4096 || h > 4096) return -1;
  while (m->maskCount >= GPU_MASK_MAX ||
         m->maskBytes + (size_t)w * (size_t)h * 4u > GPU_MASK_BUDGET_BYTES) {
    int lru = -1;
    uint64_t best = UINT64_MAX;
    for (int i = 0; i < m->maskCount; i++) {
      if (m->masks[i].queued || m->masks[i].lastUsed >= m->frameSeq) continue;
      if (m->masks[i].lastUsed < best) { best = m->masks[i].lastUsed; lru = i; }
    }
    if (lru < 0) return -1;
    m->backend->vt->tex_destroy(m->backend, m->masks[lru].tex);
    m->maskBytes -= (size_t)m->masks[lru].w * (size_t)m->masks[lru].h * 4u;
    memmove(&m->masks[lru], &m->masks[lru + 1],
            (size_t)(m->maskCount - lru - 1) * sizeof(ShadowMask));
    m->maskCount--;
  }
  if (m->maskCount == m->maskCap) {
    int grown = m->maskCap == 0 ? 16 : m->maskCap * 2;
    ShadowMask *p = (ShadowMask *)realloc(m->masks, (size_t)grown * sizeof(ShadowMask));
    if (p == NULL) return -1;
    m->masks = p;
    m->maskCap = grown;
  }
  int tex = m->backend->vt->tex_create(m->backend, w, h);
  if (tex < 0) return -1;
  ShadowMask *entry = &m->masks[m->maskCount];
  entry->key = *k;
  entry->tex = tex;
  entry->w = w;
  entry->h = h;
  entry->ox = ox;
  entry->oy = oy;
  entry->lastUsed = m->frameSeq;
  entry->queued = 1;
  entry->shadowIndex = shadow_index;
  m->maskBytes += (size_t)w * (size_t)h * 4u;
  return m->maskCount++;
}

/** Renders one mask's coverage into its texture with the analytic shadow shader, white, over the
 *  mask's own pixel grid. */
static int gpu_mask_render(GpuMetal *m, id<MTLCommandBuffer> cb, const ShadowMask *mask,
                           const GpuShadow *s, const GpuTransform *x) {
  id<MTLTexture> tex = mt_backend_texture(m->backend, mask->tex);
  if (tex == nil) return 0;
  NSUInteger shOff = 0, xfOff = 0, clOff = 0;
  id<MTLBuffer> a = gpu_ring_alloc(m, sizeof(GpuShadow), &shOff);
  if (a == nil || gpu_ring_alloc(m, sizeof(GpuTransform), &xfOff) == nil ||
      gpu_ring_alloc(m, sizeof(GpuClip), &clOff) == nil) return 0;
  id<MTLBuffer> buf = m->ring[(NSUInteger)m->ringSlot];
  GpuShadow ms = *s;
  ms.color[0] = ms.color[1] = ms.color[2] = ms.color[3] = 1.0f;
  ms.xform_id = 0;
  ms.clip_id = 0;
  // Place the shadow so its padded box starts at the texture's corner: shifting the local boxes
  // by the origin in local units moves every device pixel by the same integer the transform
  // would have, without touching the transform's inverse.
  float inv = 1.0f / x->m[0];
  float sx = mask->ox * inv, sy = mask->oy * inv;
  ms.cast_box[0] -= sx;
  ms.cast_box[1] -= sy;
  ms.clip_box[0] -= sx;
  ms.clip_box[1] -= sy;
  memcpy((unsigned char *)buf.contents + shOff, &ms, sizeof(ms));
  memcpy((unsigned char *)buf.contents + xfOff, x, sizeof(*x));
  GpuClip cl;
  memset(&cl, 0, sizeof(cl));
  cl.rect[0] = -2.0f; cl.rect[1] = -2.0f;
  cl.rect[2] = (float)mask->w + 2.0f; cl.rect[3] = (float)mask->h + 2.0f;
  cl.curve0_mode = GPU_CLIP_CURVE_NONE;
  cl.curve1_mode = GPU_CLIP_CURVE_NONE;
  memcpy((unsigned char *)buf.contents + clOff, &cl, sizeof(cl));

  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = tex;
  pass.colorAttachments[0].loadAction = MTLLoadActionClear;
  pass.colorAttachments[0].storeAction = MTLStoreActionStore;
  pass.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
  [enc setViewport:(MTLViewport){0.0, 0.0, (double)mask->w, (double)mask->h, 0.0, 1.0}];
  float view[2] = {(float)mask->w, (float)mask->h};
  id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_SHADOW);
  if (pl == nil) { [enc endEncoding]; return 0; }
  [enc setRenderPipelineState:pl];
  [enc setVertexBuffer:buf offset:shOff atIndex:0];
  [enc setVertexBuffer:buf offset:xfOff atIndex:1];
  [enc setVertexBytes:view length:sizeof(view) atIndex:3];
  [enc setFragmentBuffer:buf offset:shOff atIndex:0];
  [enc setFragmentBuffer:buf offset:xfOff atIndex:1];
  [enc setFragmentBuffer:buf offset:clOff atIndex:2];
  [enc setFragmentTexture:gpu_erf_lut(m) atIndex:1];
  [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:1];
  [enc endEncoding];
  return 1;
}

@implementation GpuMetal
@end

GpuMetal *gpu_metal_create(CompBackend *backend, void *layer) {
  if (backend == NULL) return NULL;
  GpuMetal *m = [[GpuMetal alloc] init];
  m->backend = backend;
  m->device = mt_backend_device(backend);
  m->queue = mt_backend_queue(backend);
  m->scratchBudget = GPU_SCRATCH_BUDGET_BYTES;
  const char *budget_kb = getenv("NATIVE_GPU_GROUP_BUDGET_KB");
  if (budget_kb != NULL) {
    long kb = strtol(budget_kb, NULL, 10);
    if (kb > 0) m->scratchBudget = (size_t)kb * 1024u;
  }
  // The pipelines are built by the draws that first need them (see gpu_pipeline), so a page that
  // never draws text or a shadow does not compile their shaders on its first frame.
  m->maskContentTex = [NSMutableArray array];
  m->maskMaskTex = [NSMutableArray array];
  if (m->device == nil || m->queue == nil) return NULL;
  if (layer != NULL) m->layer = (__bridge CAMetalLayer *)layer;
  m->ring = [NSMutableArray arrayWithCapacity:GPU_RING_SLOTS];
  for (int i = 0; i < GPU_RING_SLOTS; i++) {
    [m->ring addObject:[NSNull null]];
    m->ringCap[i] = 0;
  }
  m->inFlight = dispatch_semaphore_create(GPU_RING_SLOTS);
  m->fbKey = [NSMutableArray array];
  m->fbTex = [NSMutableArray array];
  m->fbW = [NSMutableArray array];
  m->fbH = [NSMutableArray array];
  m->fbX = [NSMutableArray array];
  m->fbY = [NSMutableArray array];
  m->fbUsed = [NSMutableArray array];
  m->readers = [NSMutableDictionary dictionary];
  return m;
}

void gpu_metal_destroy(GpuMetal *m) {
  if (m == NULL) return;
  for (int i = 0; i < m->maskCount; i++) {
    if (m->masks[i].tex >= 0) m->backend->vt->tex_destroy(m->backend, m->masks[i].tex);
  }
  free(m->masks);
  m->masks = NULL;
  m->maskCount = m->maskCap = 0;
  for (NSUInteger i = 0; i < m->fbTex.count; i++) {
    int tex = m->fbTex[i].intValue;
    if (tex >= 0) m->backend->vt->tex_destroy(m->backend, tex);
  }
  for (int i = 0; i < GPU_RING_SLOTS; i++) {
    id held = m->ring[(NSUInteger)i];
    if (held != [NSNull null]) [m->ring replaceObjectAtIndex:(NSUInteger)i withObject:[NSNull null]];
  }
}

/** Makes sure the current slot has a buffer of at least `need` bytes. */
static id<MTLBuffer> gpu_ring_reserve(GpuMetal *m, size_t need) {
  id held = m->ring[(NSUInteger)m->ringSlot];
  id<MTLBuffer> buf = held == [NSNull null] ? nil : (id<MTLBuffer>)held;
  if (buf != nil && m->ringCap[m->ringSlot] >= need) return buf;
  size_t cap = GPU_METAL_RING_SEED_BYTES;
  while (cap < need) cap *= 2;
  if (cap > GPU_RING_MAX_BYTES) return nil;
  id<MTLBuffer> grown = [m->device newBufferWithLength:(NSUInteger)cap
                                               options:MTLResourceStorageModeShared];
  if (grown == nil) return nil;
  // A frame that outgrows its slot keeps what it already wrote: the tables and any instance runs
  // encoded before this point are copied to the same offsets in the larger buffer.
  if (buf != nil && m->ringCursor > 0) memcpy(grown.contents, buf.contents, m->ringCursor);
  [m->ring replaceObjectAtIndex:(NSUInteger)m->ringSlot withObject:grown];
  m->ringCap[m->ringSlot] = (NSUInteger)cap;
  return grown;
}

/** Bump-allocates `bytes` (16-byte aligned) in the current slot; nil when the frame outgrew the
 *  ring's 32 MB ceiling. The caller writes at buf.contents + *offOut. */
static id<MTLBuffer> gpu_ring_alloc(GpuMetal *m, size_t bytes, NSUInteger *offOut) {
  size_t at = gpu_align16(m->ringCursor);
  size_t need = at + gpu_align16(bytes);
  id<MTLBuffer> buf = gpu_ring_reserve(m, need);
  if (buf == nil) return nil;
  m->ringCursor = need;
  *offOut = (NSUInteger)at;
  return buf;
}

int gpu_metal_begin_frame(GpuMetal *m) {
  if (m == NULL || m->frameOpen) return 0;
  dispatch_semaphore_wait(m->inFlight, DISPATCH_TIME_FOREVER);
  m->frameSeq++;
  // A cancelled frame must not consume a slot: ringNext advances only when a command buffer is
  // submitted, so the next frame cannot reuse a buffer an in-flight frame still reads.
  m->ringSlot = m->ringNext;
  m->ringCursor = 0;
  gpu_scratch_sweep(m);
  m->frameOpen = YES;
  m->lastStatsDraws = 0;
  m->lastStatsInstances = 0;
  m->lastStatsFallbacks = 0;
  m->lastStatsTracked = 0;
  m->lastStatsGroups = 0;
  m->lastStatsPassPixels = 0;
  m->lastCommandBuffer = nil;
  m->lastOffscreen = NO;
  m->lastCpuMs = 0;
  return 1;
}

void gpu_metal_fallback_begin_frame(GpuMetal *m) { (void)m; }

/** Removes one cache entry and its texture. */
static void gpu_fallback_remove(GpuMetal *m, NSUInteger i) {
  int tex = m->fbTex[i].intValue;
  size_t bytes = (size_t)m->fbW[i].intValue * (size_t)m->fbH[i].intValue * 4u;
  if (tex >= 0) m->backend->vt->tex_destroy(m->backend, tex);
  m->fbBytes = m->fbBytes > bytes ? m->fbBytes - bytes : 0;
  [m->fbKey removeObjectAtIndex:i];
  [m->fbTex removeObjectAtIndex:i];
  [m->fbW removeObjectAtIndex:i];
  [m->fbH removeObjectAtIndex:i];
  [m->fbX removeObjectAtIndex:i];
  [m->fbY removeObjectAtIndex:i];
  [m->fbUsed removeObjectAtIndex:i];
}

/** Enforces the 64 MB cap: evicts the least-recently-used entries that this frame does not use.
 *  An entry the current frame did use stays, since a command buffer may still sample it; the next
 *  frame evicts it once it is cold. */
void gpu_metal_fallback_end_frame(GpuMetal *m) {
  if (m == NULL) return;
  while (m->fbBytes > GPU_FALLBACK_BUDGET_BYTES) {
    NSUInteger pick = NSNotFound;
    uint64_t oldest = UINT64_MAX;
    for (NSUInteger i = 0; i < m->fbUsed.count; i++) {
      uint64_t used = m->fbUsed[i].unsignedLongLongValue;
      if (used == m->frameSeq) continue; // in this frame's scene
      if (used < oldest) { oldest = used; pick = i; }
    }
    if (pick == NSNotFound) break; // every byte belongs to the frame being drawn
    gpu_fallback_remove(m, pick);
  }
  // Under the cap, entries no frame has used for a while still go.
  for (NSUInteger i = 0; i < m->fbUsed.count;) {
    uint64_t used = m->fbUsed[i].unsignedLongLongValue;
    if (used != m->frameSeq && m->frameSeq - used > GPU_FALLBACK_IDLE_FRAMES) {
      gpu_fallback_remove(m, i);
      continue;
    }
    i++;
  }
}

int gpu_metal_fallback_lookup(GpuMetal *m, uint64_t key, int *x, int *y, int *w, int *h) {
  if (m == NULL) return -1;
  NSNumber *want = @(key);
  for (NSUInteger i = 0; i < m->fbKey.count; i++) {
    if ([m->fbKey[i] isEqualToNumber:want]) {
      m->fbUsed[i] = @(m->frameSeq);
      if (x != NULL) *x = m->fbX[i].intValue;
      if (y != NULL) *y = m->fbY[i].intValue;
      if (w != NULL) *w = m->fbW[i].intValue;
      if (h != NULL) *h = m->fbH[i].intValue;
      return m->fbTex[i].intValue;
    }
  }
  return -1;
}

int gpu_metal_fallback_texture(GpuMetal *m, uint64_t key, const unsigned char *rgba, int w, int h,
                               int x, int y) {
  if (m == NULL || rgba == NULL || w <= 0 || h <= 0) return -1;
  NSNumber *want = @(key);
  for (NSUInteger i = 0; i < m->fbKey.count; i++) {
    if ([m->fbKey[i] isEqualToNumber:want]) {
      m->fbUsed[i] = @(m->frameSeq);
      return m->fbTex[i].intValue;
    }
  }
  int tex = m->backend->vt->tex_create(m->backend, w, h);
  if (tex < 0) return -1;
  m->backend->vt->tex_upload(m->backend, tex, (CompRect){0, 0, w, h}, rgba, w * 4);
  [m->fbKey addObject:want];
  [m->fbTex addObject:@(tex)];
  [m->fbW addObject:@(w)];
  [m->fbH addObject:@(h)];
  [m->fbX addObject:@(x)];
  [m->fbY addObject:@(y)];
  [m->fbUsed addObject:@(m->frameSeq)];
  m->fbBytes += (size_t)w * (size_t)h * 4u;
  return tex;
}

uint64_t gpu_metal_frame_seq(GpuMetal *m) { return m == NULL ? 0 : m->frameSeq; }

int gpu_metal_glyphs_available(GpuMetal *m) {
  // A capability answer, not a build: the glyph pipelines compile on the first frame that draws
  // text.
  return m != NULL && m->backend != NULL &&
         native_shader_pipeline_index("ui_glyph_mono") >= 0 &&
         native_shader_pipeline_index("ui_glyph_color") >= 0;
}

int gpu_metal_atlas_pages(GpuMetal *m) { return m == NULL ? 0 : m->atlasPages; }

int gpu_metal_atlas_upload(GpuMetal *m, int color, int page, int pageW, int pageH, int x, int y,
                           int w, int h, const void *pixels, int stride) {
  if (m == NULL || pixels == NULL || page < 0 || page >= 8 || w <= 0 || h <= 0) return 0;
  if (m->atlasTex[color][page] == nil) {
    int pw = pageW > 0 ? pageW : (color ? GPU_ATLAS_COLOR_PAGE_W : GPU_ATLAS_MONO_PAGE_W);
    int ph = pageH > 0 ? pageH : (color ? GPU_ATLAS_COLOR_PAGE_H : GPU_ATLAS_MONO_PAGE_H);
    MTLTextureDescriptor *td = [MTLTextureDescriptor
        texture2DDescriptorWithPixelFormat:(color ? MTLPixelFormatBGRA8Unorm : MTLPixelFormatR8Unorm)
                                     width:(NSUInteger)pw
                                    height:(NSUInteger)ph
                                 mipmapped:NO];
    td.usage = MTLTextureUsageShaderRead;
    td.storageMode = MTLStorageModeShared;
    m->atlasTex[color][page] = [m->device newTextureWithDescriptor:td];
    if (m->atlasTex[color][page] == nil) return 0;
    m->atlasPages++;
  }
  [m->atlasTex[color][page] replaceRegion:MTLRegionMake2D((NSUInteger)x, (NSUInteger)y,
                                                          (NSUInteger)w, (NSUInteger)h)
                              mipmapLevel:0 withBytes:pixels bytesPerRow:(NSUInteger)stride];
  return 1;
}

void gpu_metal_set_stage_texture(GpuMetal *m, void *texture) {
  if (m == NULL) return;
  m->stageTexture = (__bridge id<MTLTexture>)texture;
}


/** Packs the scene's transform, clip and gradient-stop tables into the frame ring slot and answers
 *  the buffer holding them (with their offsets), or nil when the ring cannot hold them. */
static id<MTLBuffer> gpu_tables(GpuMetal *m, const GpuScene *scene, NSUInteger *xformOff,
                                NSUInteger *clipOff, NSUInteger *stopOff) {
  *xformOff = 0;
  *clipOff = 0;
  *stopOff = 0;
  size_t tableBytes = sizeof(GpuTransform) * (size_t)scene->transform_count +
                      sizeof(GpuClip) * (size_t)scene->clip_count;
  if (gpu_ring_reserve(m, gpu_align16(m->ringCursor) + gpu_align16(tableBytes)) == nil) return nil;
  id<MTLBuffer> tableBuf = gpu_ring_alloc(m, sizeof(GpuTransform) * (size_t)scene->transform_count, xformOff);
  if (tableBuf == nil) return nil;
  memcpy((unsigned char *)tableBuf.contents + *xformOff, scene->transforms,
         sizeof(GpuTransform) * (size_t)scene->transform_count);
  if (gpu_ring_alloc(m, sizeof(GpuClip) * (size_t)scene->clip_count, clipOff) == nil) return nil;
  // The slot's buffer may have been replaced by the allocations above; bind the current one.
  tableBuf = m->ring[(NSUInteger)m->ringSlot];
  memcpy((unsigned char *)tableBuf.contents + *clipOff, scene->clips,
         sizeof(GpuClip) * (size_t)scene->clip_count);
  if (scene->stop_count > 0) {
    if (gpu_ring_alloc(m, sizeof(GpuGradientStop) * (size_t)scene->stop_count, stopOff) == nil) {
      return nil;
    }
    tableBuf = m->ring[(NSUInteger)m->ringSlot];
    memcpy((unsigned char *)tableBuf.contents + *stopOff, scene->stops,
           sizeof(GpuGradientStop) * (size_t)scene->stop_count);
  }

  return tableBuf;
}

/** One scene's render pass. A group's layer is rendered between two segments of its parent's
 *  pass, so the pass is closed while the nested scene encodes and reopened on top of what it has
 *  already painted. */
typedef struct {
  GpuMetal *m;
  id<MTLCommandBuffer> cb;
  id<MTLTexture> target;
  int w, h;      // the target's pixels
  int vw, vh;    // the device-space extent the scene's coordinates span
  MTLClearColor clear;
  int depth;
  id<MTLRenderCommandEncoder> enc;
  /** A damaged frame's rectangle: the pass draws only inside it, so the picture it loads keeps
   *  everything else. */
  int clipped;
  int cx, cy, cw, ch;
} ScenePass;

static int gpu_encode_draws(ScenePass *p, const GpuScene *scene, id<MTLBuffer> tableBuf,
                            NSUInteger xformOff, NSUInteger clipOff, NSUInteger stopOff);
static int gpu_encode_scene(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *scene,
                            id<MTLTexture> tex, int w, int h, int viewW, int viewH, int depth,
                            MTLClearColor clear, int clearFirst, int cx, int cy, int cw, int ch,
                            int masks);
static int gpu_render_scene_masks(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *scene,
                                  int depth);

/** A render-target texture of the mask's device box or a group's layer (shader-readable), or
 *  nil. */
static id<MTLTexture> gpu_mask_texture(GpuMetal *m, int w, int h) {
  if (m == nil || w <= 0 || h <= 0) return nil;
  MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                 width:(NSUInteger)w
                                                                                height:(NSUInteger)h
                                                                             mipmapped:NO];
  td.usage = MTLTextureUsageShaderRead | MTLTextureUsageRenderTarget;
  td.storageMode = MTLStorageModeShared;
  return [m->device newTextureWithDescriptor:td];
}

/** Opens the pass's encoder: a clear for a scene's first segment, a load for one resumed after a
 *  nested group painted into its own texture. */
static int scene_pass_open(ScenePass *p, int clear) {
  MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
  rp.colorAttachments[0].texture = p->target;
  rp.colorAttachments[0].loadAction = clear ? MTLLoadActionClear : MTLLoadActionLoad;
  rp.colorAttachments[0].storeAction = MTLStoreActionStore;
  rp.colorAttachments[0].clearColor = p->clear;
  p->enc = [p->cb renderCommandEncoderWithDescriptor:rp];
  if (p->enc == nil) return 0;
  [p->enc setViewport:(MTLViewport){0.0, 0.0, (double)p->w, (double)p->h, 0.0, 1.0}];
  // A damaged frame's pass draws only its rectangle: the picture it loads keeps the rest.
  if (p->clipped) {
    [p->enc setScissorRect:(MTLScissorRect){(NSUInteger)p->cx, (NSUInteger)p->cy,
                                            (NSUInteger)p->cw, (NSUInteger)p->ch}];
  }
  return 1;
}

/** Ends the pass's encoder, keeping its contents for the next segment. */
static void scene_pass_close(ScenePass *p) {
  if (p->enc != nil) [p->enc endEncoding];
  p->enc = nil;
}

/** Refunds the scratch textures whose frame's command buffer has completed. */
static void gpu_scratch_sweep(GpuMetal *m) {
  int w = 0;
  for (int i = 0; i < m->scratchRetiredCount; i++) {
    if (m->scratchRetired[i].frame + GPU_RING_SLOTS <= m->frameSeq) {
      m->scratchBytes -= m->scratchRetired[i].bytes;
      continue;
    }
    m->scratchRetired[w++] = m->scratchRetired[i];
  }
  m->scratchRetiredCount = w;
}

/** The scratch layer for a group at `depth` (slot 0) or its blur temp (slot 1): the pooled
 *  texture when it is large enough and no in-flight frame may still sample it, otherwise a
 *  texture grown to the larger of the two sizes. Answers nil when the pool's byte budget is
 *  full. */
/** Drops every pooled scratch texture this frame has not used and whose command buffer has
 *  completed, and answers how many it freed. A page may arrive after one that used much larger
 *  layers; its own layers would fit the budget, but the cold textures the earlier page left would
 *  make the pool refuse them. */
static int gpu_scratch_evict_cold(GpuMetal *m) {
  int freed = 0;
  for (int d = 0; d < GPU_SCRATCH_MAX_DEPTH; d++) {
    for (int s = 0; s < 3; s++) {
      if (m->scratchTex[d][s] == nil) continue;
      if (m->scratchFrame[d][s] == m->frameSeq || m->scratchFrame[d][s] + GPU_RING_SLOTS > m->frameSeq) {
        continue; // in use now, or a frame that may still sample it
      }
      m->scratchBytes -= (size_t)m->scratchW[d][s] * (size_t)m->scratchH[d][s] * 4u;
      m->scratchTex[d][s] = nil;
      m->scratchW[d][s] = m->scratchH[d][s] = 0;
      m->scratchFrame[d][s] = 0;
      freed++;
    }
  }
  return freed;
}

static id<MTLTexture> gpu_scratch(GpuMetal *m, int depth, int slot, int w, int h) {
  if (m == nil || depth < 0 || depth >= GPU_SCRATCH_MAX_DEPTH || slot < 0 || slot > 2) return nil;
  if (w <= 0 || h <= 0 || w > 16384 || h > 16384) return nil;
  id<MTLTexture> cur = m->scratchTex[depth][slot];
  int cw = m->scratchW[depth][slot], ch = m->scratchH[depth][slot];
  // A texture this frame already used can be reused at once: the draws that sampled it were
  // encoded earlier in this same command buffer, so Metal orders the new work after them. One an
  // older frame may still sample waits until that frame has completed.
  uint64_t used = m->scratchFrame[depth][slot];
  int reusable = used == m->frameSeq || used + GPU_RING_SLOTS <= m->frameSeq;
  if (cur != nil && reusable && cw >= w && ch >= h) {
    m->scratchFrame[depth][slot] = m->frameSeq;
    return cur;
  }
  int nw = cw > w ? cw : w, nh = ch > h ? ch : h;
  size_t oldBytes = (size_t)cw * (size_t)ch * 4u;
  size_t need = (size_t)nw * (size_t)nh * 4u;
  gpu_scratch_sweep(m);
  // A texture whose command buffer may still sample it keeps its bytes charged until that frame
  // has completed: Metal holds the old allocation either way, and a page of growing sibling
  // layers would otherwise hide its own memory behind the refund.
  int keepOld = cur != nil && oldBytes > 0 && used + GPU_RING_SLOTS > m->frameSeq;
  size_t held = keepOld ? m->scratchBytes : (m->scratchBytes > oldBytes ? m->scratchBytes - oldBytes : 0);
  if (held + need > m->scratchBudget ||
      (keepOld && m->scratchRetiredCount >= GPU_SCRATCH_RETIRED)) {
    // The pool may hold layers an earlier page left behind: drop the ones this frame has not
    // used and whose frames have completed, then look at this slot again.
    if (gpu_scratch_evict_cold(m) == 0) return nil;
    cur = m->scratchTex[depth][slot];
    cw = m->scratchW[depth][slot];
    ch = m->scratchH[depth][slot];
    used = m->scratchFrame[depth][slot];
    if (cur != nil && cw >= w && ch >= h && (used == m->frameSeq || used + GPU_RING_SLOTS <= m->frameSeq)) {
      m->scratchFrame[depth][slot] = m->frameSeq;
      return cur;
    }
    nw = cw > w ? cw : w;
    nh = ch > h ? ch : h;
    oldBytes = (size_t)cw * (size_t)ch * 4u;
    need = (size_t)nw * (size_t)nh * 4u;
    keepOld = cur != nil && oldBytes > 0 && used + GPU_RING_SLOTS > m->frameSeq;
    held = keepOld ? m->scratchBytes : (m->scratchBytes > oldBytes ? m->scratchBytes - oldBytes : 0);
    if (held + need > m->scratchBudget ||
        (keepOld && m->scratchRetiredCount >= GPU_SCRATCH_RETIRED)) {
      return nil;
    }
  }
  id<MTLTexture> tex = gpu_mask_texture(m, nw, nh);
  if (tex == nil) return nil;
  if (cur != nil && !keepOld) m->scratchBytes -= oldBytes;
  if (keepOld) {
    m->scratchRetired[m->scratchRetiredCount].bytes = oldBytes;
    m->scratchRetired[m->scratchRetiredCount].frame = used;
    m->scratchRetiredCount++;
  }
  m->scratchBytes += need;
  m->scratchTex[depth][slot] = tex;
  m->scratchW[depth][slot] = nw;
  m->scratchH[depth][slot] = nh;
  m->scratchFrame[depth][slot] = m->frameSeq;
  return tex;
}

/** Renders one group into its depth's scratch layer and blurs it when it has a filter. A sigma
 *  wider than the kernel's 128 taps makes the builder lay the group out at 1/k, so this renders
 *  the smaller scene as-is and blurs it at sigma/k; the composite samples the picture back up
 *  with linear filtering. `reach` comes back in the layer's own texels and `k` as the scale. */
static id<MTLTexture> gpu_render_effect(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *es,
                                        const GpuEffect *ef, int depth, int *outW, int *outH,
                                        double *outReach, double *outK, int *outLinear) {
  if (m == NULL || cb == nil || es == NULL) return nil;
  int bw = (int)ceil(ef->box[2]), bh = (int)ceil(ef->box[3]);
  double sigma = (double)ef->sigma;
  int reach = (int)ceil(3.0 * sigma);
  if (bw <= 0 || bh <= 0 || reach > 8192) return nil;
  int k = 1;
  while ((int)ceil(3.0 * sigma / (double)k) > 128) k++;
  int tw = bw + 2 * reach, th = bh + 2 * reach;
  int lw = (tw + k - 1) / k, lh = (th + k - 1) / k;
  if (lw > 8192 || lh > 8192) return nil;
  id<MTLTexture> a = gpu_scratch(m, depth, 0, lw, lh);
  if (a == nil) return nil;
  // The pooled texture can be larger than this group (a smaller sibling reuses the large one a
  // previous group left). Every pass then covers only the group's own lw by lh extent: the clear,
  // the content and both blur passes. Clearing the allocation instead would let modest markup
  // drive work proportional to the pooled size for every sibling, inside the memory budget.
  int pooled = (int)a.width > lw || (int)a.height > lh;
  m->lastStatsPassPixels += (uint64_t)lw * (uint64_t)lh;
  if (pooled) {
    m->lastStatsPassPixels += (uint64_t)lw * (uint64_t)lh;
    if (!mt_tex_clear_region_cb(m->backend, cb, a, lw, lh)) return nil;
  }
  // The group's content is laid out for this layer's size (the builder scaled it by 1/k), with
  // the padding at its origin; only the group's box is sampled back. A pooled texture was just
  // cleared over the group's extent, so the pass loads instead of clearing the allocation.
  if (!gpu_encode_scene(m, cb, es, a, lw, lh, lw, lh, depth + 1, MTLClearColorMake(0.0, 0.0, 0.0, 0.0),
                        pooled ? 0 : 1, 0, 0, 0, 0, 1)) {
    return nil;
  }
  if (reach > 0) {
    id<MTLTexture> tmp = gpu_scratch(m, depth, 1, lw, lh);
    if (tmp == nil || tmp == a) return nil;
    double blurSigma = sigma / (double)k;
    int taps = (int)ceil(3.0 * blurSigma);
    if (taps > 128) taps = 128;
    m->lastStatsPassPixels += 2u * (uint64_t)lw * (uint64_t)lh;
    if (!mt_tex_blur_cb(m->backend, cb, a, tmp, a, blurSigma, taps, lw, lh)) return nil;
  }
  // The composite samples normalized coordinates over the allocation: the group's box sits at
  // texels reach..reach+cw of the top-left lw by lh extent, so the extent the UVs divide by is
  // the texture's own size, not the group's.
  *outW = (int)a.width;
  *outH = (int)a.height;
  *outReach = (double)reach / (double)k;
  *outK = (double)k;
  *outLinear = k > 1 ? 1 : 0;
  return a;
}

/** Renders every mask group a scene holds, recursively, into its two textures: the mask image and
 *  the masked content are scenes of their own. */
static int gpu_render_scene_masks(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *scene,
                                  int depth) {
  if (scene == NULL || scene->mask_count <= 0) return 1;
  if (native_shader_pipeline_index("ui_mask") < 0) return 0;
  NSUInteger base = m->maskMaskTex.count;
  ((GpuScene *)scene)->mask_slot = (int)base;
  for (int i = 0; i < scene->mask_count; i++) {
    [m->maskMaskTex addObject:[NSNull null]];
    [m->maskContentTex addObject:[NSNull null]];
  }
  for (int i = 0; i < scene->mask_count; i++) {
    const GpuMask *mk = &scene->masks[i];
    int gw = (int)ceil(mk->box[2]), gh = (int)ceil(mk->box[3]);
    const GpuScene *ms = (int)mk->mask_scene < scene->sub_count ? scene->subs[mk->mask_scene] : NULL;
    const GpuScene *cs = (int)mk->content_scene < scene->sub_count ? scene->subs[mk->content_scene] : NULL;
    id<MTLTexture> mtex = gpu_mask_texture(m, gw, gh);
    id<MTLTexture> ctex = gpu_mask_texture(m, gw, gh);
    if (mtex == nil || ctex == nil || ms == NULL || cs == NULL) return 0;
    // Each side renders its own groups and masks first, so a group inside the mask composites its
    // texture instead of drawing nothing.
    if (!gpu_encode_scene(m, cb, ms, mtex, gw, gh, gw, gh, depth + 1,
                          MTLClearColorMake(0.0, 0.0, 0.0, 0.0), 1, 0, 0, 0, 0, 1)) {
      return 0;
    }
    if (!gpu_encode_scene(m, cb, cs, ctex, gw, gh, gw, gh, depth + 1,
                          MTLClearColorMake(0.0, 0.0, 0.0, 0.0), 1, 0, 0, 0, 0, 1)) {
      return 0;
    }
    [m->maskMaskTex replaceObjectAtIndex:base + (NSUInteger)i withObject:mtex];
    [m->maskContentTex replaceObjectAtIndex:base + (NSUInteger)i withObject:ctex];
  }
  return 1;
}

/** Encodes a whole scene into `tex`: its masks first, then one pass (or more, when a group's
 *  layer has to be rendered in between) of its draw list. */
static int gpu_encode_scene(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *scene,
                            id<MTLTexture> tex, int w, int h, int viewW, int viewH, int depth,
                            MTLClearColor clear, int clearFirst, int cx, int cy, int cw, int ch,
                            int masks) {
  if (m == NULL || cb == nil || scene == NULL || tex == nil) return 0;
  // A damaged frame draws the same scene once per damaged rectangle: the shadow masks are the
  // scene's, not a rectangle's, so the first pass renders them and the rest draw with them.
  if (masks && !gpu_render_scene_masks(m, cb, scene, depth)) return 0;
  NSUInteger xformOff = 0, clipOff = 0, stopOff = 0;
  id<MTLBuffer> tb = gpu_tables(m, scene, &xformOff, &clipOff, &stopOff);
  if (tb == nil) return 0;
  ScenePass p;
  p.m = m;
  p.cb = cb;
  p.target = tex;
  p.w = w;
  p.h = h;
  p.vw = viewW;
  p.vh = viewH;
  p.clear = clear;
  p.depth = depth;
  p.enc = nil;
  p.clipped = cw > 0 && ch > 0;
  p.cx = cx;
  p.cy = cy;
  p.cw = cw;
  p.ch = ch;
  // A pooled texture the caller already cleared over its active extent loads instead.
  if (!scene_pass_open(&p, clearFirst)) return 0;
  int n = gpu_encode_draws(&p, scene, tb, xformOff, clipOff, stopOff);
  scene_pass_close(&p);
  if (n >= 0) m->lastStatsInstances = n;
  return n >= 0;
}

/** Encodes a scene's draw list into the open encoder. Answers the instances drawn, or -1 when a
 *  draw names a slot the scene does not hold. */
static int gpu_encode_draws(ScenePass *p, const GpuScene *scene, id<MTLBuffer> tableBuf,
                            NSUInteger xformOff, NSUInteger clipOff, NSUInteger stopOff) {
  GpuMetal *m = p->m;
  id<MTLCommandBuffer> cb = p->cb;
  float view[2] = {(float)p->vw, (float)p->vh};
  int instances = 0;
  id<MTLBuffer> ringBuf = nil;
  NSUInteger ringOff = 0;
  const size_t viewBytes = sizeof(float) * 2;
  for (int i = 0; i < scene->draw_count;) {
    const GpuDraw *draw = &scene->draws[i];
    // Every draw names a slot the scene builder published. An unknown kind or an index outside
    // the scene's arrays means the scene is inconsistent: encode nothing, and the frame takes the
    // existing replay, rather than reading a draw the builder never filled in.
    if (draw->kind != GPU_BATCH_QUAD && draw->kind != GPU_BATCH_GRADIENT &&
        draw->kind != GPU_BATCH_POLY && draw->kind != GPU_BATCH_IMAGE &&
        draw->kind != GPU_BATCH_SHADOW && draw->kind != GPU_BATCH_GLYPH_MONO &&
        draw->kind != GPU_BATCH_GLYPH_COLOR && draw->kind != GPU_BATCH_MASK &&
        draw->kind != GPU_BATCH_EFFECT_BLUR && draw->kind != GPU_BATCH_BACKDROP_BLUR) {
      return -1;
    }
    if (draw->kind == GPU_BATCH_QUAD) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_QUAD) run++;
      for (int r = 0; r < run; r++) {
        if ((size_t)scene->draws[i + r].index >= (size_t)scene->quad_count) {
          return -1;
        }
      }
      ringBuf = gpu_ring_alloc(m, sizeof(GpuQuad) * (size_t)run, &ringOff);
      if (ringBuf == nil) { return -1; }
      unsigned char *dst = (unsigned char *)ringBuf.contents + ringOff;
      for (int r = 0; r < run; r++) {
        GpuQuad q = scene->quads[scene->draws[i + r].index];
        memcpy(dst + (size_t)r * sizeof(GpuQuad), &q, sizeof(q));
      }
      id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_QUAD);
      if (pl == nil) return -1;
      [p->enc setRenderPipelineState:pl];
      [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [p->enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setFragmentBuffer:ringBuf offset:ringOff atIndex:0];
      [p->enc setFragmentBuffer:tableBuf offset:xformOff atIndex:1];
      [p->enc setVertexBytes:view length:sizeof(float) * 2 atIndex:3];
      [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
             instanceCount:(NSUInteger)run];
      instances += run;
      m->lastStatsDraws++;
      i += run;
      continue;
    }
    if (draw->kind == GPU_BATCH_GRADIENT) {
      if ((size_t)draw->index >= (size_t)scene->gradient_count) {
        return -1;
      }
      ringBuf = gpu_ring_alloc(m, sizeof(GpuGradient), &ringOff);
      if (ringBuf == nil) { return -1; }
      GpuGradient g = scene->gradients[draw->index];
      memcpy((unsigned char *)ringBuf.contents + ringOff, &g, sizeof(g));
      id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_GRADIENT);
      if (pl == nil) return -1;
      [p->enc setRenderPipelineState:pl];
      [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [p->enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setVertexBytes:view length:sizeof(float) * 2 atIndex:3];
      [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setFragmentBuffer:tableBuf offset:stopOff atIndex:4];
      [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
      instances++;
      m->lastStatsDraws++;
      i++;
      continue;
    }

    if (draw->kind == GPU_BATCH_EFFECT_BLUR) {
      if ((size_t)draw->index >= (size_t)scene->effect_count) return -1;
      const GpuEffect *ef = &scene->effects[draw->index];
      const GpuScene *es = (int)ef->scene < scene->sub_count ? scene->subs[ef->scene] : NULL;
      // The group's layer is rendered into this depth's scratch texture in passes of its own; the
      // scene's pass is closed for them and resumed on top of what it has painted.
      scene_pass_close(p);
      int texW = 0, texH = 0, linear = 0;
      double reach = 0.0, k = 1.0;
      id<MTLTexture> src = gpu_render_effect(m, cb, es, ef, p->depth, &texW, &texH, &reach, &k,
                                             &linear);
      if (src == nil) return -1;
      if (!scene_pass_open(p, 0)) return -1;
      ringBuf = gpu_ring_alloc(m, sizeof(GpuImage), &ringOff);
      if (ringBuf == nil) return -1;
      tableBuf = m->ring[(NSUInteger)m->ringSlot];
      GpuImage im;
      memset(&im, 0, sizeof(im));
      im.dst_box[0] = (float)(ef->box[0] / scene->scale);
      im.dst_box[1] = (float)(ef->box[1] / scene->scale);
      im.dst_box[2] = (float)(ef->box[2] / scene->scale);
      im.dst_box[3] = (float)(ef->box[3] / scene->scale);
      // A blurred layer carries the kernel's reach as a transparent border; only the central
      // box is the group's picture. An opacity layer has no border and samples all of it.
      float tw = (float)texW, th = (float)texH;
      float cw = (float)((double)ceil((double)ef->box[2]) / k);
      float ch = (float)((double)ceil((double)ef->box[3]) / k);
      im.src_uv[0] = (float)(reach / (double)tw);
      im.src_uv[1] = (float)(reach / (double)th);
      im.src_uv[2] = (float)((reach + cw) / (double)tw);
      im.src_uv[3] = (float)((reach + ch) / (double)th);
      im.uv_clamp[0] = 0.0f; im.uv_clamp[1] = 0.0f; im.uv_clamp[2] = 1.0f; im.uv_clamp[3] = 1.0f;
      im.tint[0] = im.tint[1] = im.tint[2] = im.tint[3] = ef->alpha;
      im.clip_id = ef->clip_id;
      im.flags = linear ? GPU_IMAGE_LINEAR : 0;
      memcpy((unsigned char *)ringBuf.contents + ringOff, &im, sizeof(im));
      id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_IMAGE);
      if (pl == nil) return -1;
      [p->enc setRenderPipelineState:pl];
      [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [p->enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setVertexBytes:view length:viewBytes atIndex:3];
      [p->enc setFragmentTexture:src atIndex:0];
      [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
      instances++;
      m->lastStatsDraws++;
      m->lastStatsGroups++;
      i++;
      continue;
    }
    if (draw->kind == GPU_BATCH_BACKDROP_BLUR) {
      if ((size_t)draw->index >= (size_t)scene->backdrop_count) return -1;
      const GpuBackdrop *bd = &scene->backdrops[draw->index];
      int rx = (int)bd->region[0], ry = (int)bd->region[1];
      int rw = (int)bd->region[2], rh = (int)bd->region[3];
      int bx = (int)bd->box[0], by = (int)bd->box[1];
      int bw = (int)bd->box[2], bh = (int)bd->box[3];
      // The pass ends so the pixels painted behind the element can be read from the target, and
      // resumes on top of them.
      scene_pass_close(p);
      if (rw <= 0 || rh <= 0 || bw <= 0 || bh <= 0) {
        if (!scene_pass_open(p, 0)) return -1;
        i++;
        continue;
      }
      id<MTLTexture> bsrc = gpu_scratch(m, p->depth, 2, rw, rh);
      if (bsrc == nil) return -1;
      m->lastStatsPassPixels += (uint64_t)rw * (uint64_t)rh;
      id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
      if (blit == nil) return -1;
      [blit copyFromTexture:p->target
                sourceSlice:0
                sourceLevel:0
               sourceOrigin:MTLOriginMake((NSUInteger)rx, (NSUInteger)ry, 0)
                 sourceSize:MTLSizeMake((NSUInteger)rw, (NSUInteger)rh, 1)
                  toTexture:bsrc
           destinationSlice:0
           destinationLevel:0
          destinationOrigin:MTLOriginMake(0, 0, 0)];
      [blit endEncoding];
      // The replay's backdrop pass runs ceil(3 sigma) taps, capped at 96: match its kernel so the
      // two paths agree where a wide blur is still fading at the box edge.
      double blurSigma = (double)bd->sigma;
      int taps = (int)ceil(3.0 * blurSigma);
      if (taps > 96) taps = 96;
      if (taps > 0) {
        id<MTLTexture> btmp = gpu_scratch(m, p->depth, 1, rw, rh);
        if (btmp == nil || btmp == bsrc) return -1;
        m->lastStatsPassPixels += 2u * (uint64_t)rw * (uint64_t)rh;
        if (!mt_tex_blur_cb(m->backend, cb, bsrc, btmp, bsrc, blurSigma, taps, rw, rh)) return -1;
      }
      if (!scene_pass_open(p, 0)) return -1;
      ringBuf = gpu_ring_alloc(m, sizeof(GpuImage), &ringOff);
      if (ringBuf == nil) return -1;
      tableBuf = m->ring[(NSUInteger)m->ringSlot];
      GpuImage bim;
      memset(&bim, 0, sizeof(bim));
      bim.dst_box[0] = (float)((double)bx / scene->scale);
      bim.dst_box[1] = (float)((double)by / scene->scale);
      bim.dst_box[2] = (float)((double)bw / scene->scale);
      bim.dst_box[3] = (float)((double)bh / scene->scale);
      // The pooled scratch may be larger than this backdrop: the blit filled only its top-left
      // rw by rh texels, so the box's UVs are against the allocation and sampling is clamped to
      // the copied region. Against rw/rh a smaller backdrop reusing a larger texture would sample
      // the whole allocation and paint the wrong pixels.
      double tw = (double)m->scratchW[p->depth][2], th = (double)m->scratchH[p->depth][2];
      if (tw < (double)rw) tw = (double)rw;
      if (th < (double)rh) th = (double)rh;
      bim.src_uv[0] = (float)((double)(bx - rx) / tw);
      bim.src_uv[1] = (float)((double)(by - ry) / th);
      bim.src_uv[2] = (float)((double)(bx - rx + bw) / tw);
      bim.src_uv[3] = (float)((double)(by - ry + bh) / th);
      bim.uv_clamp[0] = 0.0f;
      bim.uv_clamp[1] = 0.0f;
      bim.uv_clamp[2] = (float)((double)rw / tw);
      bim.uv_clamp[3] = (float)((double)rh / th);
      bim.tint[0] = bim.tint[1] = bim.tint[2] = bim.tint[3] = bd->alpha;
      bim.texture_id = 0;
      bim.xform_id = 0;
      bim.clip_id = bd->clip_id;
      bim.flags = 0;
      memcpy((unsigned char *)ringBuf.contents + ringOff, &bim, sizeof(bim));
      id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_IMAGE);
      if (pl == nil) return -1;
      [p->enc setRenderPipelineState:pl];
      [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [p->enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setVertexBytes:view length:viewBytes atIndex:3];
      [p->enc setFragmentTexture:bsrc atIndex:0];
      [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
      instances++;
      m->lastStatsDraws++;
      i++;
      continue;
    }
    if (draw->kind == GPU_BATCH_MASK) {
      if ((size_t)draw->index >= (size_t)scene->mask_count) return -1;
      const GpuMask *mk = &scene->masks[draw->index];
      NSUInteger mi = (NSUInteger)scene->mask_slot + (NSUInteger)draw->index;
      id content = mi < m->maskContentTex.count ? m->maskContentTex[mi] : [NSNull null];
      id mask = mi < m->maskMaskTex.count ? m->maskMaskTex[mi] : [NSNull null];
      if (content != [NSNull null] && mask != [NSNull null]) {
        ringBuf = gpu_ring_alloc(m, sizeof(GpuImage), &ringOff);
        if (ringBuf == nil) return -1;
        GpuImage im;
        memset(&im, 0, sizeof(im));
        im.dst_box[0] = (float)(mk->box[0] / scene->scale);
        im.dst_box[1] = (float)(mk->box[1] / scene->scale);
        im.dst_box[2] = (float)(mk->box[2] / scene->scale);
        im.dst_box[3] = (float)(mk->box[3] / scene->scale);
        im.src_uv[0] = 0.0f; im.src_uv[1] = 0.0f; im.src_uv[2] = 1.0f; im.src_uv[3] = 1.0f;
        im.uv_clamp[0] = 0.0f; im.uv_clamp[1] = 0.0f; im.uv_clamp[2] = 1.0f; im.uv_clamp[3] = 1.0f;
        im.tint[0] = im.tint[1] = im.tint[2] = im.tint[3] = mk->alpha;
        im.clip_id = mk->clip_id;
        im.flags = 0;
        memcpy((unsigned char *)ringBuf.contents + ringOff, &im, sizeof(im));
        id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_MASK);
        if (pl == nil) return -1;
        [p->enc setRenderPipelineState:pl];
        [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
        [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
        [p->enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
        [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
        [p->enc setVertexBytes:view length:viewBytes atIndex:3];
        [p->enc setFragmentTexture:(id<MTLTexture>)content atIndex:0];
        [p->enc setFragmentTexture:(id<MTLTexture>)mask atIndex:1];
        [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
        instances++;
        m->lastStatsDraws++;
        m->lastStatsGroups++;
      }
      i++;
      continue;
    }
    // A fallback span or any later image primitive: one textured quad.
    if (draw->kind == GPU_BATCH_POLY) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_POLY) run++;
      ringBuf = gpu_ring_alloc(m, sizeof(GpuPoly) * (size_t)run, &ringOff);
      if (ringBuf == nil) { return -1; }
      unsigned char *dst = (unsigned char *)ringBuf.contents + ringOff;
      for (int r = 0; r < run; r++) {
        GpuPoly g = scene->polys[scene->draws[i + r].index];
        memcpy(dst + (size_t)r * sizeof(GpuPoly), &g, sizeof(g));
      }
      id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_POLY);
      if (pl == nil) return -1;
      [p->enc setRenderPipelineState:pl];
      [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [p->enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setVertexBytes:view length:sizeof(float) * 2 atIndex:3];
      [p->enc setFragmentBuffer:ringBuf offset:ringOff atIndex:0];
      [p->enc setFragmentBuffer:tableBuf offset:xformOff atIndex:1];
      [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
             instanceCount:(NSUInteger)run];
      instances += run;
      m->lastStatsDraws++;
      i += run;
      continue;
    }
    if (draw->kind == GPU_BATCH_SHADOW) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_SHADOW) run++;
      // Each instance reads its shadow and its transform through the draw's index: keep the run
      // inside both tables rather than trusting an index the builder should never publish.
      for (int q = 0; q < run; q++) {
        const GpuDraw *dq = &scene->draws[i + q];
        if ((size_t)dq->index >= (size_t)scene->shadow_count) { return -1; }
        const GpuShadow *sq = &scene->shadows[dq->index];
        if (sq->xform_id < 0 || (size_t)sq->xform_id >= (size_t)scene->transform_count) {
          return -1;
        }
      }
      int r = 0;
      while (r < run) {
        const GpuShadow *sh = &scene->shadows[scene->draws[i + r].index];
        const GpuTransform *x = &scene->transforms[sh->xform_id];
        ShadowMaskKey k;
        float lo[2], hi[2];
        int mi = gpu_shadow_mask_key(sh, x, &k, lo, hi) ? gpu_mask_find(m, &k) : -1;
        if (mi >= 0) {
          // A run of consecutive instances sharing this mask: tinted textured quads, one per
          // instance at its own padded device box.
          int n = 0;
          while (r + n < run) {
            const GpuShadow *s2 = &scene->shadows[scene->draws[i + r + n].index];
            const GpuTransform *x2 = &scene->transforms[s2->xform_id];
            ShadowMaskKey k2;
            float l2[2], h2[2];
            if (!gpu_shadow_mask_key(s2, x2, &k2, l2, h2) || gpu_mask_find(m, &k2) != mi) break;
            n++;
          }
          const ShadowMask *mask = &m->masks[mi];
          ringBuf = gpu_ring_alloc(m, sizeof(GpuImage) * (size_t)n, &ringOff);
          if (ringBuf == nil) { return -1; }
          tableBuf = m->ring[(NSUInteger)m->ringSlot];
          unsigned char *idst = (unsigned char *)ringBuf.contents + ringOff;
          for (int q = 0; q < n; q++) {
            const GpuShadow *s2 = &scene->shadows[scene->draws[i + r + q].index];
            const GpuTransform *x2 = &scene->transforms[s2->xform_id];
            ShadowMaskKey k2;
            float l2[2], h2[2];
            gpu_shadow_mask_key(s2, x2, &k2, l2, h2);
            float ox = floorf(l2[0]) - 2.0f, oy = floorf(l2[1]) - 2.0f;
            GpuImage im;
            memset(&im, 0, sizeof(im));
            im.dst_box[0] = (float)(ox / scene->scale);
            im.dst_box[1] = (float)(oy / scene->scale);
            im.dst_box[2] = (float)((double)mask->w / scene->scale);
            im.dst_box[3] = (float)((double)mask->h / scene->scale);
            im.src_uv[0] = 0.0f; im.src_uv[1] = 0.0f; im.src_uv[2] = 1.0f; im.src_uv[3] = 1.0f;
            im.uv_clamp[0] = 0.0f; im.uv_clamp[1] = 0.0f; im.uv_clamp[2] = 1.0f; im.uv_clamp[3] = 1.0f;
            im.tint[0] = s2->color[0]; im.tint[1] = s2->color[1];
            im.tint[2] = s2->color[2]; im.tint[3] = s2->color[3];
            im.texture_id = (gpu_u32)mask->tex;
            im.xform_id = 0;
            im.clip_id = s2->clip_id;
            im.flags = 0; // the mask is premultiplied coverage; nearest keeps the pixels exact
            memcpy(idst + (size_t)q * sizeof(GpuImage), &im, sizeof(im));
          }
          id<MTLTexture> src = mt_backend_texture(m->backend, mask->tex);
          if (src != nil) {
            id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_IMAGE);
      if (pl == nil) return -1;
      [p->enc setRenderPipelineState:pl];
            [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
            [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
            [p->enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
            [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
            [p->enc setVertexBytes:view length:sizeof(float) * 2 atIndex:3];
            [p->enc setFragmentTexture:src atIndex:0];
            [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
                   instanceCount:(NSUInteger)n];
            instances += n;
            m->lastStatsDraws++;
          }
          r += n;
          continue;
        }
        // Consecutive shadows a mask cannot stand in for: the analytic shader, instanced.
        int n = 0;
        while (r + n < run) {
          const GpuShadow *s2 = &scene->shadows[scene->draws[i + r + n].index];
          const GpuTransform *x2 = &scene->transforms[s2->xform_id];
          ShadowMaskKey k2;
          float l2[2], h2[2];
          if (gpu_shadow_mask_key(s2, x2, &k2, l2, h2) && gpu_mask_find(m, &k2) >= 0) break;
          n++;
        }
        ringBuf = gpu_ring_alloc(m, sizeof(GpuShadow) * (size_t)n, &ringOff);
        if (ringBuf == nil) { return -1; }
        tableBuf = m->ring[(NSUInteger)m->ringSlot];
        unsigned char *dst = (unsigned char *)ringBuf.contents + ringOff;
        for (int q = 0; q < n; q++) {
          GpuShadow s2 = scene->shadows[scene->draws[i + r + q].index];
          memcpy(dst + (size_t)q * sizeof(GpuShadow), &s2, sizeof(s2));
        }
        id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_SHADOW);
        if (pl == nil) return -1;
        [p->enc setRenderPipelineState:pl];
        [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
        [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
        [p->enc setVertexBytes:view length:sizeof(float) * 2 atIndex:3];
        [p->enc setFragmentBuffer:ringBuf offset:ringOff atIndex:0];
        [p->enc setFragmentBuffer:tableBuf offset:xformOff atIndex:1];
        [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
        [p->enc setFragmentTexture:gpu_erf_lut(m) atIndex:1];
        [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
               instanceCount:(NSUInteger)n];
        instances += n;
        m->lastStatsDraws++;
        r += n;
      }
      i += run;
      continue;
    }
    if (draw->kind == GPU_BATCH_GLYPH_MONO || draw->kind == GPU_BATCH_GLYPH_COLOR) {
      int color = draw->kind == GPU_BATCH_GLYPH_COLOR;
      uint32_t page = scene->glyphs[draw->index].flags & GPU_GLYPH_PAGE_MASK;
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == draw->kind &&
             (scene->glyphs[scene->draws[i + run].index].flags & GPU_GLYPH_PAGE_MASK) == page) {
        run++;
      }
      id<MTLTexture> atlas = page < 8 ? m->atlasTex[color][page] : nil;
      if (atlas != nil) {
        ringBuf = gpu_ring_alloc(m, sizeof(GpuGlyph) * (size_t)run, &ringOff);
        if (ringBuf == nil) { return -1; }
        unsigned char *dst = (unsigned char *)ringBuf.contents + ringOff;
        for (int r = 0; r < run; r++) {
          GpuGlyph g = scene->glyphs[scene->draws[i + r].index];
          memcpy(dst + (size_t)r * sizeof(GpuGlyph), &g, sizeof(g));
        }
        GlyphTune tune = {1.0f, 1.0f, {0.0f, 0.0f}};
        id<MTLRenderPipelineState> pl = gpu_pipeline(m, color ? GPU_PIPE_GLYPH_COLOR : GPU_PIPE_GLYPH_MONO);
        if (pl == nil) return -1;
        [p->enc setRenderPipelineState:pl];
        [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
        [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
        [p->enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
        [p->enc setVertexBytes:view length:sizeof(float) * 2 atIndex:3];
        [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
        [p->enc setFragmentTexture:atlas atIndex:0];
        [p->enc setFragmentBytes:&tune length:sizeof(tune) atIndex:4];
        [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
               instanceCount:(NSUInteger)run];
        instances += run;
        m->lastStatsDraws++;
      } else {
        m->lastStatsFallbacks++;
      }
      i += run;
      continue;
    }
    // A fallback span or any later image primitive: one textured quad.
    // A fallback span or a decoded image: one textured quad.
    if (draw->kind != GPU_BATCH_IMAGE || (size_t)draw->index >= (size_t)scene->image_count) {
      return -1;
    }
    ringBuf = gpu_ring_alloc(m, sizeof(GpuImage), &ringOff);
    if (ringBuf == nil) { return -1; }
    GpuImage im = scene->images[draw->index];
    memcpy((unsigned char *)ringBuf.contents + ringOff, &im, sizeof(im));
    id<MTLTexture> src = mt_backend_texture(m->backend, (int)im.texture_id);
    if (src != nil) {
      id<MTLRenderPipelineState> pl = gpu_pipeline(m, GPU_PIPE_IMAGE);
      if (pl == nil) return -1;
      [p->enc setRenderPipelineState:pl];
      [p->enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [p->enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [p->enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [p->enc setVertexBytes:view length:sizeof(float) * 2 atIndex:3];
      [p->enc setFragmentTexture:src atIndex:0];
      [p->enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
      instances++;
      m->lastStatsDraws++;
      if ((im.flags & GPU_IMAGE_TRACKED) != 0u) {
        m->readers[@(im.texture_id)] = cb;
        m->lastStatsTracked++;
      }
    }
    i++;
  }
  return instances;
}


int gpu_metal_draw_scene(GpuMetal *m, const GpuScene *scene, int target, int pw, int ph) {
  if (m == NULL || scene == NULL || !m->frameOpen || pw <= 0 || ph <= 0) return 0;
  double started = CACurrentMediaTime() * 1000.0;
  m->lastWidth = pw;
  m->lastHeight = ph;

  id<MTLTexture> tex = nil;
  id<CAMetalDrawable> drawable = nil;
  m->lastOffscreen = target >= 0;
  if (target >= 0) {
    tex = mt_backend_texture(m->backend, target);
  } else if (m->stageTexture != nil) {
    // The presenter's stage: the frame is the picture the window shows and a damaged frame
    // patches, with no picture texture of ours and no copy back to the drawable.
    tex = m->stageTexture;
    m->stageTexture = nil;
  } else if (m->layer != nil) {
    drawable = [m->layer nextDrawable];
    tex = drawable.texture;
  }
  if (tex == nil) return 0;

  MTLClearColor clear = MTLClearColorMake(
      (double)((scene->background >> 24) & 255u) / 255.0,
      (double)((scene->background >> 16) & 255u) / 255.0,
      (double)((scene->background >> 8) & 255u) / 255.0,
      (double)(scene->background & 255u) / 255.0);
  id<MTLCommandBuffer> cb = [m->queue commandBuffer];
  [m->maskContentTex removeAllObjects];
  [m->maskMaskTex removeAllObjects];

  // Shadow masks: intern every cacheable shadow's mask, render the new ones with the analytic
  // shader into their own textures, then the frame draws each repeated shadow as a tinted quad.
  // NATIVE_GPU_NO_MASKS=1 draws every shadow analytically, for an A/B of the mask path.
  const char *no_masks = getenv("NATIVE_GPU_NO_MASKS");
  if (no_masks == NULL || strcmp(no_masks, "0") == 0) {
    for (int i = 0; i < scene->draw_count; i++) {
      if (scene->draws[i].kind != GPU_BATCH_SHADOW) continue;
      // The prepass trusts the draw's shadow index: a draw that names a shadow outside the
      // table would read past it. The scene builder never publishes one, so skip it if it does.
      if ((size_t)scene->draws[i].index >= (size_t)scene->shadow_count) continue;
      const GpuShadow *sh = &scene->shadows[scene->draws[i].index];
      if (sh->xform_id < 0 || (size_t)sh->xform_id >= (size_t)scene->transform_count) continue;
      const GpuTransform *x = &scene->transforms[sh->xform_id];
      ShadowMaskKey k;
      float lo[2], hi[2];
      if (!gpu_shadow_mask_key(sh, x, &k, lo, hi)) continue;
      gpu_mask_intern(m, &k, lo, hi, scene->draws[i].index);
    }
  }
  for (int mi = 0; mi < m->maskCount; mi++) {
    ShadowMask *mask = &m->masks[mi];
    if (!mask->queued) continue;
    mask->queued = 0;
    if (mask->shadowIndex < 0 || (size_t)mask->shadowIndex >= (size_t)scene->shadow_count) continue;
    const GpuShadow *sh = &scene->shadows[mask->shadowIndex];
    if (sh->xform_id < 0 || (size_t)sh->xform_id >= (size_t)scene->transform_count) continue;
    const GpuTransform *x = &scene->transforms[sh->xform_id];
    if (gpu_mask_render(m, cb, mask, sh, x)) m->lastStatsDraws++;
  }

  if (!gpu_encode_scene(m, cb, scene, tex, pw, ph, pw, ph, 0, clear, 1, 0, 0, 0, 0, 1)) return 0;
  __block dispatch_semaphore_t sem = m->inFlight;
  [cb addCompletedHandler:^(id<MTLCommandBuffer> done) {
    (void)done;
    dispatch_semaphore_signal(sem);
  }];
  if (drawable != nil) [cb presentDrawable:drawable];
  [cb commit];
  m->ringNext = (m->ringSlot + 1) % GPU_RING_SLOTS;
  m->lastStatsFallbacks = scene->fallback_count;
  m->lastCommandBuffer = cb;
  m->lastCpuMs = CACurrentMediaTime() * 1000.0 - started;
  return 1;
}

/** Draws a damaged frame's scene into the presenter stage texture: the picture there keeps every
 *  pixel outside the damaged rectangles, and each rectangle is drawn by itself (a scissor, so a
 *  command that paints past it — a fallback raster of a whole box, say — can't reach the rest of
 *  the picture). The host presents the patched picture with the compositor's own present. */
int gpu_metal_draw_scene_damaged(GpuMetal *m, const GpuScene *scene, const int *rects, int count,
                                 int pw, int ph) {
  if (m == NULL || scene == NULL || rects == NULL || count <= 0 || !m->frameOpen) return 0;
  if (pw <= 0 || ph <= 0) return 0;
  double started = CACurrentMediaTime() * 1000.0;
  m->lastWidth = pw;
  m->lastHeight = ph;
  m->lastOffscreen = NO;
  id<MTLTexture> tex = m->stageTexture;
  m->stageTexture = nil;
  if (tex == nil) return 0;
  id<MTLCommandBuffer> cb = [m->queue commandBuffer];
  [m->maskContentTex removeAllObjects];
  [m->maskMaskTex removeAllObjects];
  // The shadow masks are rendered once, into textures of their own; a rectangle's pass then draws
  // the tinted quads the scene names.
  const char *no_masks = getenv("NATIVE_GPU_NO_MASKS");
  if (no_masks == NULL || strcmp(no_masks, "0") == 0) {
    for (int i = 0; i < scene->draw_count; i++) {
      if (scene->draws[i].kind != GPU_BATCH_SHADOW) continue;
      if ((size_t)scene->draws[i].index >= (size_t)scene->shadow_count) continue;
      const GpuShadow *sh = &scene->shadows[scene->draws[i].index];
      if (sh->xform_id < 0 || (size_t)sh->xform_id >= (size_t)scene->transform_count) continue;
      const GpuTransform *x = &scene->transforms[sh->xform_id];
      ShadowMaskKey k;
      float lo[2], hi[2];
      if (!gpu_shadow_mask_key(sh, x, &k, lo, hi)) continue;
      gpu_mask_intern(m, &k, lo, hi, scene->draws[i].index);
    }
  }
  for (int mi = 0; mi < m->maskCount; mi++) {
    ShadowMask *mask = &m->masks[mi];
    if (!mask->queued) continue;
    mask->queued = 0;
    if (mask->shadowIndex < 0 || (size_t)mask->shadowIndex >= (size_t)scene->shadow_count) continue;
    const GpuShadow *sh = &scene->shadows[mask->shadowIndex];
    if (sh->xform_id < 0 || (size_t)sh->xform_id >= (size_t)scene->transform_count) continue;
    const GpuTransform *x = &scene->transforms[sh->xform_id];
    if (gpu_mask_render(m, cb, mask, sh, x)) m->lastStatsDraws++;
  }
  int drawn = 0;
  for (int i = 0; i < count; i++) {
    int x = rects[i * 4 + 0], y = rects[i * 4 + 1];
    int w = rects[i * 4 + 2], h = rects[i * 4 + 3];
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (x + w > pw) w = pw - x;
    if (y + h > ph) h = ph - y;
    if (w <= 0 || h <= 0) continue;
    // Load the picture, not clear it: this pass is a patch over the frame the window shows.
    if (!gpu_encode_scene(m, cb, scene, tex, pw, ph, pw, ph, 0, MTLClearColorMake(0, 0, 0, 0),
                          0, x, y, w, h, drawn == 0)) {
      return 0;
    }
    drawn++;
  }
  if (drawn == 0) return 0;
  __block dispatch_semaphore_t sem = m->inFlight;
  [cb addCompletedHandler:^(id<MTLCommandBuffer> done) {
    (void)done;
    dispatch_semaphore_signal(sem);
  }];
  [cb commit];
  m->ringNext = (m->ringSlot + 1) % GPU_RING_SLOTS;
  m->lastStatsFallbacks = scene->fallback_count;
  m->lastCommandBuffer = cb;
  m->lastCpuMs = CACurrentMediaTime() * 1000.0 - started;
  return 1;
}

/** Timing runs (NATIVE_GPU_TIMING=1) pipeline frames through the ring instead of waiting for each
 *  command buffer: nothing reads the frame back, so the measurement is throughput, not latency.
 *  Readback still waits for the buffer it needs. */
static int gpu_timing_mode(void) {
  static int on = -1;
  if (on < 0) {
    const char *env = getenv("NATIVE_GPU_TIMING");
    on = env != NULL && strcmp(env, "0") != 0;
  }
  return on;
}

int gpu_metal_end_frame(GpuMetal *m) {
  if (m == NULL || !m->frameOpen) return 0;
  m->frameOpen = NO;
  // A page that painted much larger groups than the last one leaves textures the pool no longer
  // needs; drop the ones no in-flight frame can still sample until it fits its budget again.
  if (m->scratchBytes > m->scratchBudget) gpu_scratch_evict_cold(m);
  // An offscreen frame (a snapshot or a headless run) is read back right after this, so wait for
  // it here. A drawable frame presents asynchronously and the ring's semaphore paces the next.
  if (m->lastOffscreen && m->lastCommandBuffer != nil && !gpu_timing_mode()) {
    id<MTLCommandBuffer> cb = m->lastCommandBuffer;
    if (cb.status < MTLCommandBufferStatusCompleted) [cb waitUntilCompleted];
  }
  if (gpu_raster_stats()) {
    double gpuMs = 0.0;
    id<MTLCommandBuffer> cb = m->lastCommandBuffer;
    if (cb != nil && cb.GPUStartTime > 0 && cb.GPUEndTime >= cb.GPUStartTime) {
      gpuMs = (cb.GPUEndTime - cb.GPUStartTime) * 1000.0;
    }
    // The rasterizer's own resources, so the size gates read them instead of a process row that
    // also carries the compositor's drawables and surfaces.
    size_t ring = 0;
    for (int i = 0; i < GPU_RING_SLOTS; i++) ring += m->ringCap[i];
    int atlasKb = 0;
    for (int kind = 0; kind < 2; kind++) {
      for (int page = 0; page < 8; page++) {
        id<MTLTexture> t = m->atlasTex[kind][page];
        if (t == nil) continue;
        atlasKb += (int)(((size_t)t.width * (size_t)t.height *
                          (kind == GPU_ATLAS_COLOR ? 4u : 1u)) / 1024u);
      }
    }
    fprintf(stderr, "native: gpu_raster: draws=%d instances=%d fallbacks=%d tracked=%d atlas_pages=%d groups=%d cpu_ms=%.2f gpu_ms=%.2f pool_kb=%zu scratch_px=%llu atlas_kb=%d ring_kb=%zu scratch_kb=%zu\n",
            m->lastStatsDraws, m->lastStatsInstances, m->lastStatsFallbacks, m->lastStatsTracked,
            m->atlasPages, m->lastStatsGroups, m->lastCpuMs, gpuMs, m->scratchBytes / 1024u,
            (unsigned long long)m->lastStatsPassPixels, atlasKb, ring / 1024u,
            m->scratchBytes / 1024u);
  }
  return 1;
}

int gpu_metal_reader_count(GpuMetal *m) { return m == NULL ? 0 : (int)m->readers.count; }

size_t gpu_metal_group_pool_bytes(GpuMetal *m) { return m == NULL ? 0 : m->scratchBytes; }

void gpu_metal_wait_texture(GpuMetal *m, int tex) {
  if (m == NULL) return;
  id<MTLCommandBuffer> cb = m->readers[@(tex)];
  if (cb != nil && cb.status < MTLCommandBufferStatusCompleted) [cb waitUntilCompleted];
  [m->readers removeObjectForKey:@(tex)];
}

/** Drops the fallback-cache entries this frame inserted or reused, then evicts the cold ones.
 *  A cancelled frame submits no command buffer, and begin_frame waited for every earlier frame's
 *  command buffer, so no GPU work samples any of these textures. Without this, a page whose scene
 *  keeps cancelling (a keyless canvas or video chunk late in the build) inserts new textures on
 *  every frame and never reaches end_frame — the only eviction — so the cache grows without
 *  bound and can exhaust the shared texture slots. */
void gpu_metal_fallback_cancel_frame(GpuMetal *m) {
  if (m == NULL) return;
  for (NSUInteger i = 0; i < m->fbUsed.count;) {
    if (m->fbUsed[i].unsignedLongLongValue == m->frameSeq) {
      gpu_fallback_remove(m, i);
      continue;
    }
    i++;
  }
  gpu_metal_fallback_end_frame(m);
}

void gpu_metal_fallback_stats(GpuMetal *m, int *entries, size_t *bytes) {
  if (entries != NULL) *entries = m == NULL ? 0 : (int)m->fbKey.count;
  if (bytes != NULL) *bytes = m == NULL ? 0 : m->fbBytes;
}

void gpu_metal_cancel_frame(GpuMetal *m) {
  if (m == NULL || !m->frameOpen) return;

  // Readers registered by a command buffer that never committed must not survive the cancel: a
  // later canvas reuse would wait for a frame that will never run. (A command buffer submitted
  // but not yet complete stays registered, so reuse still waits for it.)
  NSMutableArray *drop = [NSMutableArray array];
  for (NSNumber *key in m->readers) {
    id<MTLCommandBuffer> cb = m->readers[key];
    if (cb == nil || cb.status < MTLCommandBufferStatusCommitted) [drop addObject:key];
  }
  for (NSNumber *key in drop) [m->readers removeObjectForKey:key];
  if (getenv("NATIVE_GPU_RASTER_STATS") != NULL) {
    fprintf(stderr, "native: gpu_raster_cancel: readers=%lu\n", (unsigned long)m->readers.count);
  }

  m->stageTexture = nil;
  m->frameOpen = NO;
  m->lastCommandBuffer = nil;
  gpu_metal_fallback_cancel_frame(m);
  dispatch_semaphore_signal(m->inFlight);
}

int gpu_metal_readback(GpuMetal *m, int target, unsigned char *out, int stride) {
  if (m == NULL || out == NULL || target < 0) return 0;
  if (m->lastCommandBuffer != nil && m->lastCommandBuffer.status < MTLCommandBufferStatusCompleted) {
    [m->lastCommandBuffer waitUntilCompleted];
  }
  return m->backend->vt->readback(m->backend, target, (CompRect){0, 0, m->lastWidth, m->lastHeight},
                                 out, stride);
}

// --- The backend-neutral device -----------------------------------------------------------------
//
// gpu_scene.c draws through compositor/gpu_device.h; these one-line adapters keep the scene
// builder from naming Metal. The device borrows the rasterizer, which the host owns.

static int metal_dev_begin_frame(void *impl) { return gpu_metal_begin_frame((__bridge GpuMetal *)impl); }

static int metal_dev_draw_scene(void *impl, const GpuScene *scene, int target, int pw, int ph) {
  return gpu_metal_draw_scene((__bridge GpuMetal *)impl, scene, target, pw, ph);
}

static void metal_dev_set_stage_texture(void *impl, void *texture) {
  gpu_metal_set_stage_texture((__bridge GpuMetal *)impl, texture);
}

static int metal_dev_end_frame(void *impl) { return gpu_metal_end_frame((__bridge GpuMetal *)impl); }

static void metal_dev_cancel_frame(void *impl) { gpu_metal_cancel_frame((__bridge GpuMetal *)impl); }

static int metal_dev_readback(void *impl, int target, unsigned char *out, int stride) {
  return gpu_metal_readback((__bridge GpuMetal *)impl, target, out, stride);
}

static uint64_t metal_dev_frame_seq(void *impl) {
  return gpu_metal_frame_seq((__bridge GpuMetal *)impl);
}

static int metal_dev_glyphs_available(void *impl) {
  return gpu_metal_glyphs_available((__bridge GpuMetal *)impl);
}

static int metal_dev_atlas_upload(void *impl, int color, int page, int pageW, int pageH, int x,
                                  int y, int w, int h, const void *pixels, int stride) {
  return gpu_metal_atlas_upload((__bridge GpuMetal *)impl, color, page, pageW, pageH, x, y, w, h,
                                pixels, stride);
}

static int metal_dev_atlas_pages(void *impl) {
  return gpu_metal_atlas_pages((__bridge GpuMetal *)impl);
}

static void metal_dev_fallback_begin_frame(void *impl) {
  gpu_metal_fallback_begin_frame((__bridge GpuMetal *)impl);
}

static int metal_dev_fallback_lookup(void *impl, uint64_t key, int *x, int *y, int *w, int *h) {
  return gpu_metal_fallback_lookup((__bridge GpuMetal *)impl, key, x, y, w, h);
}

static int metal_dev_fallback_texture(void *impl, uint64_t key, const unsigned char *rgba, int w,
                                      int h, int x, int y) {
  return gpu_metal_fallback_texture((__bridge GpuMetal *)impl, key, rgba, w, h, x, y);
}

static void metal_dev_fallback_end_frame(void *impl) {
  gpu_metal_fallback_end_frame((__bridge GpuMetal *)impl);
}

static void metal_dev_wait_texture(void *impl, int tex) {
  gpu_metal_wait_texture((__bridge GpuMetal *)impl, tex);
}

static int metal_dev_draw_scene_damaged(void *impl, const GpuScene *scene, const int *rects,
                                        int count, int pw, int ph) {
  return gpu_metal_draw_scene_damaged((__bridge GpuMetal *)impl, scene, rects, count, pw, ph);
}

static const GpuRasterDeviceOps kMetalRasterDeviceOps = {
  metal_dev_begin_frame,
  metal_dev_draw_scene,
  metal_dev_set_stage_texture,
  metal_dev_end_frame,
  metal_dev_cancel_frame,
  metal_dev_readback,
  metal_dev_frame_seq,
  metal_dev_glyphs_available,
  metal_dev_atlas_upload,
  metal_dev_atlas_pages,
  metal_dev_fallback_begin_frame,
  metal_dev_fallback_lookup,
  metal_dev_fallback_texture,
  metal_dev_fallback_end_frame,
  metal_dev_wait_texture,
  metal_dev_draw_scene_damaged,
};

GpuRasterDevice *gpu_metal_device(GpuMetal *m) {
  if (m == NULL) return NULL;
  static GpuRasterDevice device;
  device.ops = &kMetalRasterDeviceOps;
  device.impl = (__bridge void *)m;
  return &device;
}
