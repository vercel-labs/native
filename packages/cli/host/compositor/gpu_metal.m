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
#include "metal.h"

/** How much fallback span texture memory the cache may hold. */
#define GPU_FALLBACK_BUDGET_BYTES (64u * 1024u * 1024u)
/** How much group render-target memory the pool may hold in total, and how much one frame's
 *  groups may take (new textures and reused ones alike). */
#define GPU_GROUP_BUDGET_BYTES (64u * 1024u * 1024u)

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

/** One reusable render-target texture for a group (a mask image, a group's content, a blur
 *  scratch): the frame it was last handed to tells the pool which ones this frame is using. */
@interface GpuGroupTex : NSObject
@property(nonatomic, strong) id<MTLTexture> tex;
@property(nonatomic) int w, h;
@property(nonatomic) uint64_t lastFrame;
@end

@implementation GpuGroupTex
@end


@interface GpuMetal : NSObject {
@public
  CompBackend *backend;
  id<MTLDevice> device;
  id<MTLCommandQueue> queue;
  id<MTLRenderPipelineState> quadPipeline;
  id<MTLRenderPipelineState> polyPipeline;
  id<MTLRenderPipelineState> imagePipeline;
  id<MTLRenderPipelineState> maskPipeline;
  NSMutableArray *maskContentTex;
  NSMutableArray *maskMaskTex;
  // Filtered groups: two textures per effect, the content/final one then the blur's scratch, in
  // the order the frame's scenes name them (a scene's effect_slot is the first pair's index).
  NSMutableArray *effectTex;
  // Render targets for the groups, reused across frames when a box of the same size appears
  // again (a lyric column has the same line boxes every frame).
  NSMutableArray *groupTexPool;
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
  id<MTLTexture> stageTexture;
  int lastWidth, lastHeight;
  int lastStatsDraws, lastStatsInstances, lastStatsFallbacks, lastStatsTracked;
  int lastStatsGroups; // mask and filter groups rendered offscreen this frame
  double lastCpuMs;
  BOOL frameOpen;
  BOOL lastOffscreen;

  // The last command buffer that sampled each GPU_IMAGE_TRACKED texture (a video frame or a
  // canvas), by backend texture id.
  NSMutableDictionary *readers;
  // The command buffer being encoded, so a cancelled frame can drop the readers it registered
  // before committing (an uncommitted reader would make a later canvas reuse wait forever).
  id<MTLCommandBuffer> frameCb;
  size_t groupBytesFrame;
  // Total bytes of the textures in groupTexPool: the pool is bounded by memory, not entries, so
  // a page of many group sizes cannot keep a gigabyte of shared textures across frames.
  size_t groupPoolBytes;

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
  [enc setRenderPipelineState:m->shadowPipeline];
  [enc setVertexBuffer:buf offset:shOff atIndex:0];
  [enc setVertexBuffer:buf offset:xfOff atIndex:1];
  [enc setVertexBytes:view length:sizeof(view) atIndex:3];
  [enc setFragmentBuffer:buf offset:shOff atIndex:0];
  [enc setFragmentBuffer:buf offset:xfOff atIndex:1];
  [enc setFragmentBuffer:buf offset:clOff atIndex:2];
  [enc setFragmentTexture:m->erfLut atIndex:1];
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
  m->quadPipeline = mt_backend_pipeline(backend, "ui_quad");
  m->polyPipeline = mt_backend_pipeline(backend, "ui_poly");
  m->imagePipeline = mt_backend_pipeline(backend, "ui_image");
  m->maskPipeline = mt_backend_pipeline(backend, "ui_mask");
  m->maskContentTex = [NSMutableArray array];
  m->maskMaskTex = [NSMutableArray array];
  m->effectTex = [NSMutableArray array];
  m->groupTexPool = [NSMutableArray array];
  m->gradientPipeline = mt_backend_pipeline(backend, "ui_gradient");
  m->shadowPipeline = mt_backend_pipeline(backend, "ui_shadow");
  m->glyphMonoPipeline = mt_backend_pipeline(backend, "ui_glyph_mono");
  m->glyphColorPipeline = mt_backend_pipeline(backend, "ui_glyph_color");
  m->erfLut = gpu_make_erf_lut(m->device);
  if (m->device == nil || m->queue == nil || m->quadPipeline == nil ||
      m->polyPipeline == nil || m->imagePipeline == nil || m->maskPipeline == nil ||
      m->gradientPipeline == nil ||
      m->shadowPipeline == nil || m->erfLut == nil ||
      m->glyphMonoPipeline == nil || m->glyphColorPipeline == nil) {
    return NULL;
  }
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
  size_t cap = GPU_RING_INITIAL_BYTES;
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
  m->frameOpen = YES;
  m->lastStatsDraws = 0;
  m->lastStatsInstances = 0;
  m->lastStatsFallbacks = 0;
  m->lastStatsGroups = 0;
  m->groupBytesFrame = 0;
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
  return m != NULL && m->glyphMonoPipeline != nil && m->glyphColorPipeline != nil;
}

int gpu_metal_atlas_pages(GpuMetal *m) { return m == NULL ? 0 : m->atlasPages; }

int gpu_metal_atlas_upload(GpuMetal *m, int color, int page, int x, int y, int w, int h,
                           const void *pixels, int stride) {
  if (m == NULL || pixels == NULL || page < 0 || page >= 8 || w <= 0 || h <= 0) return 0;
  if (m->atlasTex[color][page] == nil) {
    int pw = color ? GPU_ATLAS_COLOR_PAGE_W : GPU_ATLAS_MONO_PAGE_W;
    int ph = color ? GPU_ATLAS_COLOR_PAGE_H : GPU_ATLAS_MONO_PAGE_H;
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



/** Packs a scene's transforms, clips and gradient stops into the current ring slot. */
static id<MTLBuffer> gpu_tables(GpuMetal *m, const GpuScene *scene, NSUInteger *xformOff,
                                NSUInteger *clipOff, NSUInteger *stopOff) {
  *xformOff = 0; *clipOff = 0; *stopOff = 0;
  size_t tableBytes = sizeof(GpuTransform) * (size_t)scene->transform_count +
                      sizeof(GpuClip) * (size_t)scene->clip_count;
  if (gpu_ring_reserve(m, gpu_align16(m->ringCursor) + gpu_align16(tableBytes)) == nil) return nil;
  id<MTLBuffer> buf = gpu_ring_alloc(m, sizeof(GpuTransform) * (size_t)scene->transform_count, xformOff);
  if (buf == nil) return nil;
  memcpy((unsigned char *)buf.contents + *xformOff, scene->transforms,
         sizeof(GpuTransform) * (size_t)scene->transform_count);
  if (gpu_ring_alloc(m, sizeof(GpuClip) * (size_t)scene->clip_count, clipOff) == nil) return nil;
  buf = m->ring[(NSUInteger)m->ringSlot];
  memcpy((unsigned char *)buf.contents + *clipOff, scene->clips,
         sizeof(GpuClip) * (size_t)scene->clip_count);
  if (scene->stop_count > 0) {
    if (gpu_ring_alloc(m, sizeof(GpuGradientStop) * (size_t)scene->stop_count, stopOff) == nil) return nil;
    buf = m->ring[(NSUInteger)m->ringSlot];
    memcpy((unsigned char *)buf.contents + *stopOff, scene->stops,
           sizeof(GpuGradientStop) * (size_t)scene->stop_count);
  }
  return buf;
}


static int gpu_encode_runs(GpuMetal *m, const GpuScene *scene, id<MTLCommandBuffer> cb,
                           id<MTLRenderCommandEncoder> enc, id<MTLBuffer> tableBuf,
                           NSUInteger xformOff, NSUInteger clipOff, NSUInteger stopOff,
                           float view[2]);


static int gpu_encode_runs(GpuMetal *m, const GpuScene *scene, id<MTLCommandBuffer> cb,
                           id<MTLRenderCommandEncoder> enc, id<MTLBuffer> tableBuf,
                           NSUInteger xformOff, NSUInteger clipOff, NSUInteger stopOff,
                           float view[2]) {
  int instances = 0;
  id<MTLBuffer> ringBuf = nil;
  NSUInteger ringOff = 0;
  const size_t viewBytes = sizeof(float) * 2;
  for (int i = 0; i < scene->draw_count;) {
    const GpuDraw *draw = &scene->draws[i];
    // Every draw names a slot the scene builder published. An unknown kind, or an index outside
    // the scene's arrays, means the scene is inconsistent: decline the frame rather than read a
    // draw the builder never filled in.
    if (draw->kind != GPU_BATCH_QUAD && draw->kind != GPU_BATCH_GRADIENT &&
        draw->kind != GPU_BATCH_POLY && draw->kind != GPU_BATCH_IMAGE &&
        draw->kind != GPU_BATCH_SHADOW && draw->kind != GPU_BATCH_GLYPH_MONO &&
        draw->kind != GPU_BATCH_GLYPH_COLOR && draw->kind != GPU_BATCH_MASK &&
        draw->kind != GPU_BATCH_EFFECT_BLUR) {
      return -1;
    }
    if (draw->kind == GPU_BATCH_QUAD) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_QUAD) run++;
      for (int r = 0; r < run; r++) {
        if ((size_t)scene->draws[i + r].index >= (size_t)scene->quad_count) return -1;
      }
      ringBuf = gpu_ring_alloc(m, sizeof(GpuQuad) * (size_t)run, &ringOff);
      if (ringBuf == nil) { return -1; }
      unsigned char *dst = (unsigned char *)ringBuf.contents + ringOff;
      for (int r = 0; r < run; r++) {
        GpuQuad q = scene->quads[scene->draws[i + r].index];
        memcpy(dst + (size_t)r * sizeof(GpuQuad), &q, sizeof(q));
      }
      [enc setRenderPipelineState:m->quadPipeline];
      [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setFragmentBuffer:ringBuf offset:ringOff atIndex:0];
      [enc setFragmentBuffer:tableBuf offset:xformOff atIndex:1];
      [enc setVertexBytes:view length:viewBytes atIndex:3];
      [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
             instanceCount:(NSUInteger)run];
      instances += run;
      m->lastStatsDraws++;
      i += run;
      continue;
    }
    if (draw->kind == GPU_BATCH_GRADIENT) {
      if ((size_t)draw->index >= (size_t)scene->gradient_count) return -1;
      ringBuf = gpu_ring_alloc(m, sizeof(GpuGradient), &ringOff);
      if (ringBuf == nil) { return -1; }
      GpuGradient g = scene->gradients[draw->index];
      memcpy((unsigned char *)ringBuf.contents + ringOff, &g, sizeof(g));
      [enc setRenderPipelineState:m->gradientPipeline];
      [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setVertexBytes:view length:viewBytes atIndex:3];
      [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setFragmentBuffer:tableBuf offset:stopOff atIndex:4];
      [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
      instances++;
      m->lastStatsDraws++;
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
      [enc setRenderPipelineState:m->polyPipeline];
      [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setVertexBytes:view length:viewBytes atIndex:3];
      [enc setFragmentBuffer:ringBuf offset:ringOff atIndex:0];
      [enc setFragmentBuffer:tableBuf offset:xformOff atIndex:1];
      [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
             instanceCount:(NSUInteger)run];
      instances += run;
      m->lastStatsDraws++;
      i += run;
      continue;
    }
    if (draw->kind == GPU_BATCH_SHADOW) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_SHADOW) run++;
      for (int q = 0; q < run; q++) {
        const GpuDraw *dq = &scene->draws[i + q];
        if ((size_t)dq->index >= (size_t)scene->shadow_count) return -1;
        const GpuShadow *sq = &scene->shadows[dq->index];
        if (sq->xform_id < 0 || (size_t)sq->xform_id >= (size_t)scene->transform_count) return -1;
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
            [enc setRenderPipelineState:m->imagePipeline];
            [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
            [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
            [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
            [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
            [enc setVertexBytes:view length:viewBytes atIndex:3];
            [enc setFragmentTexture:src atIndex:0];
            [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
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
        [enc setRenderPipelineState:m->shadowPipeline];
        [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
        [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
        [enc setVertexBytes:view length:viewBytes atIndex:3];
        [enc setFragmentBuffer:ringBuf offset:ringOff atIndex:0];
        [enc setFragmentBuffer:tableBuf offset:xformOff atIndex:1];
        [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
        [enc setFragmentTexture:m->erfLut atIndex:1];
        [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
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
        [enc setRenderPipelineState:color ? m->glyphColorPipeline : m->glyphMonoPipeline];
        [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
        [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
        [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
        [enc setVertexBytes:view length:viewBytes atIndex:3];
        [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
        [enc setFragmentTexture:atlas atIndex:0];
        [enc setFragmentBytes:&tune length:sizeof(tune) atIndex:4];
        [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
               instanceCount:(NSUInteger)run];
        instances += run;
        m->lastStatsDraws++;
      } else {
        m->lastStatsFallbacks++;
      }
      i += run;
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
        memcpy((unsigned char *)ringBuf.contents + ringOff, &im, sizeof(im));
        [enc setRenderPipelineState:m->maskPipeline];
        [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
        [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
        [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
        [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
        [enc setVertexBytes:view length:viewBytes atIndex:3];
        [enc setFragmentTexture:(id<MTLTexture>)content atIndex:0];
        [enc setFragmentTexture:(id<MTLTexture>)mask atIndex:1];
        [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
        instances++;
        m->lastStatsDraws++;
      }
      i++;
      continue;
    }
    if (draw->kind == GPU_BATCH_EFFECT_BLUR) {
      if ((size_t)draw->index >= (size_t)scene->effect_count) return -1;
      const GpuEffect *ef = &scene->effects[draw->index];
      NSUInteger ti = (NSUInteger)scene->effect_slot + (NSUInteger)draw->index * 2u;
      id<MTLTexture> src = ti < m->effectTex.count ? m->effectTex[ti] : nil;
      if (src != nil) {
        ringBuf = gpu_ring_alloc(m, sizeof(GpuImage), &ringOff);
        if (ringBuf == nil) return -1;
        GpuImage im;
        memset(&im, 0, sizeof(im));
        im.dst_box[0] = (float)(ef->box[0] / scene->scale);
        im.dst_box[1] = (float)(ef->box[1] / scene->scale);
        im.dst_box[2] = (float)(ef->box[2] / scene->scale);
        im.dst_box[3] = (float)(ef->box[3] / scene->scale);
        im.src_uv[0] = 0.0f; im.src_uv[1] = 0.0f; im.src_uv[2] = 1.0f; im.src_uv[3] = 1.0f;
        im.uv_clamp[0] = 0.0f; im.uv_clamp[1] = 0.0f; im.uv_clamp[2] = 1.0f; im.uv_clamp[3] = 1.0f;
        im.tint[0] = im.tint[1] = im.tint[2] = im.tint[3] = ef->alpha;
        im.clip_id = ef->clip_id;
        im.flags = 0; // the blurred layer is premultiplied; nearest keeps its pixels exact
        memcpy((unsigned char *)ringBuf.contents + ringOff, &im, sizeof(im));
        [enc setRenderPipelineState:m->imagePipeline];
        [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
        [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
        [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
        [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
        [enc setVertexBytes:view length:viewBytes atIndex:3];
        [enc setFragmentTexture:src atIndex:0];
        [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
        instances++;
        m->lastStatsDraws++;
      } else {
        m->lastStatsFallbacks++;
      }
      i++;
      continue;
    }

    // A fallback span or any later image primitive: one textured quad.
    ringBuf = gpu_ring_alloc(m, sizeof(GpuImage), &ringOff);
    if (ringBuf == nil) { return -1; }
    if (draw->kind != GPU_BATCH_IMAGE || (size_t)draw->index >= (size_t)scene->image_count) {
      return -1;
    }
    GpuImage im = scene->images[draw->index];
    memcpy((unsigned char *)ringBuf.contents + ringOff, &im, sizeof(im));
    id<MTLTexture> src = mt_backend_texture(m->backend, (int)im.texture_id);
    if (src != nil) {
      [enc setRenderPipelineState:m->imagePipeline];
      [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setVertexBytes:view length:viewBytes atIndex:3];
      [enc setFragmentTexture:src atIndex:0];
      [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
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

/** Renders one group sub-scene into `tex` (cleared to transparent), in its own pass. */
static int gpu_render_subscene(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *sub,
                               id<MTLTexture> tex, int w, int h);
/** Renders every filter group a scene holds, recursively, into its own offscreen texture and
 *  blurs it: a scene's effect_slot names the first pair of textures the draws use. */
static int gpu_render_scene_effects(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *scene);
static id<MTLTexture> gpu_group_texture(GpuMetal *m, int w, int h);
static id<MTLTexture> gpu_pool_texture(GpuMetal *m, int w, int h);

static int gpu_render_scene_effects(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *scene) {
  if (scene == NULL || scene->effect_count <= 0) return 1;
  m->lastStatsGroups += scene->effect_count;
  NSUInteger base = m->effectTex.count;
  ((GpuScene *)scene)->effect_slot = (int)base;
  // Reserve every group's two slots before rendering any of them: a group's content can hold
  // nested groups, which append their own textures while it renders, and a later sibling must
  // still find its textures at base + index * 2.
  for (int i = 0; i < scene->effect_count * 2; i++) [m->effectTex addObject:[NSNull null]];
  for (int i = 0; i < scene->effect_count; i++) {
    const GpuEffect *e = &scene->effects[i];
    int bw = (int)ceil(e->box[2]), bh = (int)ceil(e->box[3]);
    const GpuScene *es = (int)e->scene < scene->sub_count ? scene->subs[e->scene] : NULL;
    double sigma = (double)e->sigma;
    int reach = (int)ceil(3.0 * sigma);
    if (reach > 128) return 0;
    // A blur needs a scratch texture; an opacity group (sigma 0) does not, and half the frame's
    // group budget would otherwise be spent on a texture nothing samples.
    id<MTLTexture> a = gpu_pool_texture(m, bw, bh);
    id<MTLTexture> b = reach > 0 ? gpu_pool_texture(m, bw, bh) : nil;
    if (a == nil || (reach > 0 && b == nil) || es == NULL) return 0;
    if (!gpu_render_subscene(m, cb, es, a, bw, bh)) return 0;
    if (reach > 0 && !mt_tex_blur_cb(m->backend, cb, a, b, a, sigma, reach)) return 0;
    [m->effectTex replaceObjectAtIndex:base + (NSUInteger)i * 2u withObject:a];
    [m->effectTex replaceObjectAtIndex:base + (NSUInteger)i * 2u + 1u
                             withObject:(b != nil ? (id)b : (id)[NSNull null])];
  }
  return 1;
}

/** Renders every mask group a scene holds, recursively, into its two textures: the mask image and
 *  the masked content are scenes of their own, with their own groups inside. */
static int gpu_render_scene_masks(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *scene) {
  if (scene == NULL || scene->mask_count <= 0) return 1;
  m->lastStatsGroups += scene->mask_count;
  NSUInteger base = m->maskMaskTex.count;
  ((GpuScene *)scene)->mask_slot = (int)base;
  // Reserve every mask's two slots first: a mask's image or content can hold nested groups, and
  // those append textures while it renders; a later sibling must not take their places.
  for (int i = 0; i < scene->mask_count; i++) {
    [m->maskMaskTex addObject:[NSNull null]];
    [m->maskContentTex addObject:[NSNull null]];
  }
  for (int i = 0; i < scene->mask_count; i++) {
    const GpuMask *mk = &scene->masks[i];
    int gw = (int)ceil(mk->box[2]), gh = (int)ceil(mk->box[3]);
    const GpuScene *ms = (int)mk->mask_scene < scene->sub_count ? scene->subs[mk->mask_scene] : NULL;
    const GpuScene *cs = (int)mk->content_scene < scene->sub_count ? scene->subs[mk->content_scene] : NULL;
    id<MTLTexture> mtex = gpu_pool_texture(m, gw, gh);
    id<MTLTexture> ctex = gpu_pool_texture(m, gw, gh);
    if (mtex == nil || ctex == nil || ms == NULL || cs == NULL) return 0;
    if (!gpu_render_subscene(m, cb, ms, mtex, gw, gh)) return 0;
    if (!gpu_render_subscene(m, cb, cs, ctex, gw, gh)) return 0;
    [m->maskMaskTex replaceObjectAtIndex:base + (NSUInteger)i withObject:mtex];
    [m->maskContentTex replaceObjectAtIndex:base + (NSUInteger)i withObject:ctex];
  }
  return 1;
}

/** Renders one group sub-scene into `tex` (cleared to transparent), in its own pass. */
static int gpu_render_subscene(GpuMetal *m, id<MTLCommandBuffer> cb, const GpuScene *sub,
                               id<MTLTexture> tex, int w, int h) {
  if (!gpu_render_scene_effects(m, cb, sub)) return 0;
  if (!gpu_render_scene_masks(m, cb, sub)) return 0;
  NSUInteger xformOff = 0, clipOff = 0, stopOff = 0;
  id<MTLBuffer> tableBuf = gpu_tables(m, sub, &xformOff, &clipOff, &stopOff);
  if (tableBuf == nil) return 0;
  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = tex;
  pass.colorAttachments[0].loadAction = MTLLoadActionClear;
  pass.colorAttachments[0].storeAction = MTLStoreActionStore;
  pass.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
  [enc setViewport:(MTLViewport){0.0, 0.0, (double)w, (double)h, 0.0, 1.0}];
  float view[2] = {(float)w, (float)h};
  int n = gpu_encode_runs(m, sub, cb, enc, tableBuf, xformOff, clipOff, stopOff, view);
  [enc endEncoding];
  return n >= 0;
}

/** A render-target texture for one group, or nil. */
static id<MTLTexture> gpu_group_texture(GpuMetal *m, int w, int h) {
  if (m == nil || w <= 0 || h <= 0) return nil;
  MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                 width:(NSUInteger)w
                                                                                height:(NSUInteger)h
                                                                             mipmapped:NO];
  td.usage = MTLTextureUsageShaderRead | MTLTextureUsageRenderTarget;
  td.storageMode = MTLStorageModeShared;
  return [m->device newTextureWithDescriptor:td];
}

/** Size of a pooled group texture in bytes. */
static size_t gpu_group_tex_bytes(int w, int h) { return (size_t)w * (size_t)h * 4u; }

/** Makes room for `need` more bytes in the pool, dropping the least recently used textures no
 *  frame is using. A texture the frame at or after `frameSeq - GPU_RING_SLOTS` used is left
 *  alone: the ring guarantees only older frames have completed on the GPU. Answers 0 when
 *  everything left is too recent to drop, so the group falls back this frame instead of growing
 *  the pool past the cap. */
static int gpu_pool_make_room(GpuMetal *m, size_t need) {
  while (m->groupPoolBytes + need > GPU_GROUP_BUDGET_BYTES) {
    NSUInteger drop = NSNotFound;
    uint64_t oldest = UINT64_MAX;
    for (NSUInteger i = 0; i < m->groupTexPool.count; i++) {
      GpuGroupTex *c = m->groupTexPool[i];
      if (c.lastFrame == m->frameSeq) continue; // this frame's group layers
      if (c.lastFrame + GPU_RING_SLOTS > m->frameSeq) continue; // a frame may still sample it
      if (c.lastFrame < oldest) { oldest = c.lastFrame; drop = i; }
    }
    if (drop == NSNotFound) return 0;
    GpuGroupTex *c = m->groupTexPool[drop];
    m->groupPoolBytes -= gpu_group_tex_bytes(c.w, c.h);
    c.tex = nil;
    [m->groupTexPool removeObjectAtIndex:drop];
  }
  return 1;
}

/** A group's render target for this frame: a pooled texture of the same size that no other group
 *  has taken this frame, so a column of equal lyric boxes does not make textures every frame. */
static id<MTLTexture> gpu_pool_texture(GpuMetal *m, int w, int h) {
  if (m == nil || w <= 0 || h <= 0) return nil;
  size_t bytes = gpu_group_tex_bytes(w, h);
  for (NSUInteger i = 0; i < m->groupTexPool.count; i++) {
    GpuGroupTex *e = m->groupTexPool[i];
    if (e.w == w && e.h == h && e.lastFrame != m->frameSeq) {
      // A reused layer is one of this frame's group layers too: it is charged to the frame's
      // budget and marked current, so the pool cannot chain another frame's worth of textures
      // past the cap by handing old ones back uncharged.
      if (m->groupBytesFrame + bytes > GPU_GROUP_BUDGET_BYTES) return nil;
      e.lastFrame = m->frameSeq;
      m->groupBytesFrame += bytes;
      return e.tex;
    }
  }
  // A new texture has to fit both the frame's groups and the pool as a whole; the pool drops
  // textures no frame uses before it grows.
  if (m->groupBytesFrame + bytes > GPU_GROUP_BUDGET_BYTES) return nil;
  if (!gpu_pool_make_room(m, bytes)) return nil;
  id<MTLTexture> tex = gpu_group_texture(m, w, h);
  if (tex == nil) return nil;
  m->groupBytesFrame += bytes;
  m->groupPoolBytes += bytes;
  GpuGroupTex *e = [[GpuGroupTex alloc] init];
  e.tex = tex;
  e.w = w;
  e.h = h;
  e.lastFrame = m->frameSeq;
  [m->groupTexPool addObject:e];
  return tex;
}

int gpu_metal_draw_scene(GpuMetal *m, const GpuScene *scene, int target, int pw, int ph) {
  if (m == NULL || scene == NULL || !m->frameOpen || pw <= 0 || ph <= 0) return 0;
  double started = CACurrentMediaTime() * 1000.0;
  m->lastWidth = pw;
  m->lastHeight = ph;

  // The indirection tables and the instance runs all live in the current ring slot.
  NSUInteger xformOff = 0, clipOff = 0, stopOff = 0;
  id<MTLBuffer> tableBuf = gpu_tables(m, scene, &xformOff, &clipOff, &stopOff);
  if (tableBuf == nil) return 0;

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

  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = tex;
  pass.colorAttachments[0].loadAction = MTLLoadActionClear;
  pass.colorAttachments[0].storeAction = MTLStoreActionStore;
  pass.colorAttachments[0].clearColor = MTLClearColorMake(
      (double)((scene->background >> 24) & 255u) / 255.0,
      (double)((scene->background >> 16) & 255u) / 255.0,
      (double)((scene->background >> 8) & 255u) / 255.0,
      (double)(scene->background & 255u) / 255.0);
  id<MTLCommandBuffer> cb = [m->queue commandBuffer];
  m->frameCb = cb;

  // Mask groups: render the mask image and the content into their own textures first, then the
  // frame composites the content through the mask's alpha as one quad.
  [m->maskContentTex removeAllObjects];
  [m->maskMaskTex removeAllObjects];
  // Filter groups first: each renders its content (and any groups inside it) into a texture and
  // blurs it, before the frame's own pass samples the result.
  [m->effectTex removeAllObjects];
  if (!gpu_render_scene_effects(m, cb, scene)) return 0;
  if (!gpu_render_scene_masks(m, cb, scene)) return 0;

  // Shadow masks: intern every cacheable shadow's mask, render the new ones with the analytic
  // shader into their own textures, then the frame draws each repeated shadow as a tinted quad.
  // NATIVE_GPU_NO_MASKS=1 draws every shadow analytically, for an A/B of the mask path.
  const char *no_masks = getenv("NATIVE_GPU_NO_MASKS");
  if (no_masks == NULL || strcmp(no_masks, "0") == 0) {
    for (int i = 0; i < scene->draw_count; i++) {
      if (scene->draws[i].kind != GPU_BATCH_SHADOW) continue;
      const GpuShadow *sh = &scene->shadows[scene->draws[i].index];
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
    const GpuShadow *sh = &scene->shadows[mask->shadowIndex];
    const GpuTransform *x = &scene->transforms[sh->xform_id];
    if (gpu_mask_render(m, cb, mask, sh, x)) m->lastStatsDraws++;
  }

  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
  [enc setViewport:(MTLViewport){0.0, 0.0, (double)pw, (double)ph, 0.0, 1.0}];
  float view[2] = {(float)pw, (float)ph};
  int instances = gpu_encode_runs(m, scene, cb, enc, tableBuf, xformOff, clipOff, stopOff, view);
  if (instances < 0) { [enc endEncoding]; return 0; }

  [enc endEncoding];
  __block dispatch_semaphore_t sem = m->inFlight;
  [cb addCompletedHandler:^(id<MTLCommandBuffer> done) {
    (void)done;
    dispatch_semaphore_signal(sem);
  }];
  if (drawable != nil) [cb presentDrawable:drawable];
  [cb commit];
  m->ringNext = (m->ringSlot + 1) % GPU_RING_SLOTS;
  m->lastStatsInstances = instances;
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
    fprintf(stderr, "native: gpu_raster: draws=%d instances=%d fallbacks=%d tracked=%d atlas_pages=%d cpu_ms=%.2f gpu_ms=%.2f groups=%d groups_kb=%zu fb_kb=%zu pool_kb=%zu\n",
            m->lastStatsDraws, m->lastStatsInstances, m->lastStatsFallbacks, m->lastStatsTracked,
            m->atlasPages, m->lastCpuMs, gpuMs, m->lastStatsGroups, m->groupBytesFrame / 1024u,
            m->fbBytes / 1024u, m->groupPoolBytes / 1024u);
  }
  return 1;
}

int gpu_metal_reader_count(GpuMetal *m) { return m == NULL ? 0 : (int)m->readers.count; }

size_t gpu_metal_group_pool_bytes(GpuMetal *m) { return m == NULL ? 0 : m->groupPoolBytes; }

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
  // The failed draw may have added fallback textures this frame marked as in use; clear that
  // mark so the cache can evict them, or animated content would grow it without bound.
  for (NSUInteger i = 0; i < m->fbUsed.count; i++) {
    if (m->fbUsed[i].unsignedLongLongValue == m->frameSeq) {
      m->fbUsed[i] = @(m->frameSeq > 0 ? m->frameSeq - 1 : 0);
    }
  }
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
