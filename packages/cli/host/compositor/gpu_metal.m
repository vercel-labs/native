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

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "backend.h"
#include "gpu_metal.h"
#include "gpu_scene.h"
#include "gpu_types.h"
#include "metal.h"

/** How much fallback span texture memory the cache may hold. */
#define GPU_FALLBACK_BUDGET_BYTES (64u * 1024u * 1024u)

@interface GpuMetal : NSObject {
@public
  CompBackend *backend;
  id<MTLDevice> device;
  id<MTLCommandQueue> queue;
  id<MTLRenderPipelineState> quadPipeline;
  id<MTLRenderPipelineState> polyPipeline;
  id<MTLRenderPipelineState> imagePipeline;
  id<MTLRenderPipelineState> gradientPipeline;
  CAMetalLayer *layer;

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
  int lastWidth, lastHeight;
  int lastStatsDraws, lastStatsInstances, lastStatsFallbacks, lastStatsTracked;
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
  m->gradientPipeline = mt_backend_pipeline(backend, "ui_gradient");
  if (m->device == nil || m->queue == nil || m->quadPipeline == nil ||
      m->polyPipeline == nil || m->imagePipeline == nil || m->gradientPipeline == nil) {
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
  m->lastStatsTracked = 0;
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

int gpu_metal_draw_scene(GpuMetal *m, const GpuScene *scene, int target, int pw, int ph) {
  if (m == NULL || scene == NULL || !m->frameOpen || pw <= 0 || ph <= 0) return 0;
  double started = CACurrentMediaTime() * 1000.0;
  m->lastWidth = pw;
  m->lastHeight = ph;

  // The indirection tables and the instance runs all live in the current ring slot.
  NSUInteger xformOff = 0, clipOff = 0;
  size_t tableBytes = sizeof(GpuTransform) * (size_t)scene->transform_count +
                      sizeof(GpuClip) * (size_t)scene->clip_count;
  if (gpu_ring_reserve(m, gpu_align16(m->ringCursor) + gpu_align16(tableBytes)) == nil) return 0;
  id<MTLBuffer> tableBuf = gpu_ring_alloc(m, sizeof(GpuTransform) * (size_t)scene->transform_count, &xformOff);
  if (tableBuf == nil) return 0;
  memcpy((unsigned char *)tableBuf.contents + xformOff, scene->transforms,
         sizeof(GpuTransform) * (size_t)scene->transform_count);
  if (gpu_ring_alloc(m, sizeof(GpuClip) * (size_t)scene->clip_count, &clipOff) == nil) return 0;
  // The slot's buffer may have been replaced by the allocations above; bind the current one.
  tableBuf = m->ring[(NSUInteger)m->ringSlot];
  memcpy((unsigned char *)tableBuf.contents + clipOff, scene->clips,
         sizeof(GpuClip) * (size_t)scene->clip_count);
  NSUInteger stopOff = 0;
  if (scene->stop_count > 0) {
    if (gpu_ring_alloc(m, sizeof(GpuGradientStop) * (size_t)scene->stop_count, &stopOff) == nil) {
      return 0;
    }
    tableBuf = m->ring[(NSUInteger)m->ringSlot];
    memcpy((unsigned char *)tableBuf.contents + stopOff, scene->stops,
           sizeof(GpuGradientStop) * (size_t)scene->stop_count);
  }

  id<MTLTexture> tex = nil;
  id<CAMetalDrawable> drawable = nil;
  m->lastOffscreen = target >= 0;
  if (target >= 0) {
    tex = mt_backend_texture(m->backend, target);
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
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
  [enc setViewport:(MTLViewport){0.0, 0.0, (double)pw, (double)ph, 0.0, 1.0}];
  float view[2] = {(float)pw, (float)ph};
  id<MTLBuffer> ringBuf = nil;
  NSUInteger ringOff = 0;

  int instances = 0;
  for (int i = 0; i < scene->draw_count;) {
    const GpuDraw *draw = &scene->draws[i];
    // Every draw names a slot the scene builder published. An unknown kind or an index outside
    // the scene's arrays means the scene is inconsistent: encode nothing, and the frame takes the
    // existing replay, rather than reading a draw the builder never filled in.
    if (draw->kind != GPU_BATCH_QUAD && draw->kind != GPU_BATCH_GRADIENT &&
        draw->kind != GPU_BATCH_POLY && draw->kind != GPU_BATCH_IMAGE) {
      [enc endEncoding];
      return 0;
    }
    if (draw->kind == GPU_BATCH_QUAD) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_QUAD) run++;
      for (int r = 0; r < run; r++) {
        if ((size_t)scene->draws[i + r].index >= (size_t)scene->quad_count) {
          [enc endEncoding];
          return 0;
        }
      }
      ringBuf = gpu_ring_alloc(m, sizeof(GpuQuad) * (size_t)run, &ringOff);
      if (ringBuf == nil) { [enc endEncoding]; return 0; }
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
      [enc setVertexBytes:view length:sizeof(view) atIndex:3];
      [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4
             instanceCount:(NSUInteger)run];
      instances += run;
      m->lastStatsDraws++;
      i += run;
      continue;
    }
    if (draw->kind == GPU_BATCH_GRADIENT) {
      if ((size_t)draw->index >= (size_t)scene->gradient_count) {
        [enc endEncoding];
        return 0;
      }
      ringBuf = gpu_ring_alloc(m, sizeof(GpuGradient), &ringOff);
      if (ringBuf == nil) { [enc endEncoding]; return 0; }
      GpuGradient g = scene->gradients[draw->index];
      memcpy((unsigned char *)ringBuf.contents + ringOff, &g, sizeof(g));
      [enc setRenderPipelineState:m->gradientPipeline];
      [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setVertexBytes:view length:sizeof(view) atIndex:3];
      [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setFragmentBuffer:tableBuf offset:stopOff atIndex:4];
      [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
      instances++;
      m->lastStatsDraws++;
      i++;
      continue;
    }
    // A fallback span or any other image primitive: one textured quad.
    if (draw->kind == GPU_BATCH_POLY) {
      int run = 0;
      while (i + run < scene->draw_count && scene->draws[i + run].kind == GPU_BATCH_POLY) run++;
      ringBuf = gpu_ring_alloc(m, sizeof(GpuPoly) * (size_t)run, &ringOff);
      if (ringBuf == nil) { [enc endEncoding]; return 0; }
      unsigned char *dst = (unsigned char *)ringBuf.contents + ringOff;
      for (int r = 0; r < run; r++) {
        GpuPoly g = scene->polys[scene->draws[i + r].index];
        memcpy(dst + (size_t)r * sizeof(GpuPoly), &g, sizeof(g));
      }
      [enc setRenderPipelineState:m->polyPipeline];
      [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [enc setVertexBytes:view length:sizeof(view) atIndex:3];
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
    // A fallback span or any later image primitive: one textured quad.
    // A fallback span or a decoded image: one textured quad.
    if (draw->kind != GPU_BATCH_IMAGE || (size_t)draw->index >= (size_t)scene->image_count) {
      [enc endEncoding];
      return 0;
    }
    ringBuf = gpu_ring_alloc(m, sizeof(GpuImage), &ringOff);
    if (ringBuf == nil) { [enc endEncoding]; return 0; }
    GpuImage im = scene->images[draw->index];
    memcpy((unsigned char *)ringBuf.contents + ringOff, &im, sizeof(im));
    id<MTLTexture> src = mt_backend_texture(m->backend, (int)im.texture_id);
    if (src != nil) {
      [enc setRenderPipelineState:m->imagePipeline];
      [enc setVertexBuffer:ringBuf offset:ringOff atIndex:0];
      [enc setVertexBuffer:tableBuf offset:xformOff atIndex:1];
      [enc setVertexBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setFragmentBuffer:tableBuf offset:clipOff atIndex:2];
      [enc setVertexBytes:view length:sizeof(view) atIndex:3];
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

int gpu_metal_end_frame(GpuMetal *m) {
  if (m == NULL || !m->frameOpen) return 0;
  m->frameOpen = NO;
  // An offscreen frame (a snapshot or a headless run) is read back right after this, so wait for
  // it here. A drawable frame presents asynchronously and the ring's semaphore paces the next.
  if (m->lastOffscreen && m->lastCommandBuffer != nil) {
    id<MTLCommandBuffer> cb = m->lastCommandBuffer;
    if (cb.status < MTLCommandBufferStatusCompleted) [cb waitUntilCompleted];
  }
  if (gpu_raster_stats()) {
    double gpuMs = 0.0;
    id<MTLCommandBuffer> cb = m->lastCommandBuffer;
    if (cb != nil && cb.GPUStartTime > 0 && cb.GPUEndTime >= cb.GPUStartTime) {
      gpuMs = (cb.GPUEndTime - cb.GPUStartTime) * 1000.0;
    }
    fprintf(stderr, "native: gpu_raster: draws=%d instances=%d fallbacks=%d tracked=%d atlas_pages=0 cpu_ms=%.2f gpu_ms=%.2f\n",
            m->lastStatsDraws, m->lastStatsInstances, m->lastStatsFallbacks, m->lastStatsTracked,
            m->lastCpuMs, gpuMs);
  }
  return 1;
}

void gpu_metal_wait_texture(GpuMetal *m, int tex) {
  if (m == NULL) return;
  id<MTLCommandBuffer> cb = m->readers[@(tex)];
  if (cb != nil && cb.status < MTLCommandBufferStatusCompleted) [cb waitUntilCompleted];
  [m->readers removeObjectForKey:@(tex)];
}

void gpu_metal_cancel_frame(GpuMetal *m) {
  if (m == NULL || !m->frameOpen) return;
  m->frameOpen = NO;
  m->lastCommandBuffer = nil;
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
