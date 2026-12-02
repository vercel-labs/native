// The Metal backend: textures as MTLTextures, every layer as one textured quad drawn with one
// pipeline, into a CAMetalLayer's drawable or an offscreen texture. It implements the same table
// software.c does, with the same pixels at an integer offset, so the Linux oracle and the Mac
// window path run the compositor's own code.

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <IOSurface/IOSurface.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "backend.h"
#include "metal.h"
#include "shader_manifest.h"

// A quad's uniform block. It must match the shader's `Uniforms` byte for byte.
typedef struct {
  float m[16];     // source pixels -> device pixels, column-major
  float params[4]; // opacity, source width, source height, corner radius
  float view[2];   // device width, height
  float flags[2];  // MT_SAMPLE_* bits, then unused
  float tint[4];   // colour multiplied into the sample, white for a plain quad
} MTUniforms;

// How a quad samples its texture: by default the nearest texel, which is the texel itself when
// the quad lands on whole device pixels at scale 1.
#define MT_SAMPLE_PREMULTIPLY 1 // the texels are straight alpha (a WebGL buffer): multiply it in
#define MT_SAMPLE_OPAQUE 2      // the texels' alpha is not the page's: every texel is opaque
#define MT_SAMPLE_LINEAR 4 // the quad scales or turns its texels: filter between them
#define MT_SAMPLE_TRACKED 8 // the host writes the texture itself: remember the frames reading it

#define MT_MAX_TEX 4096

/** One frame the main thread has drawn, on its way to the display: three of them let the
 *  renderer start the next frame while the presenter is waiting for a drawable, and one more
 *  holds the last frame as the picture a damaged frame patches. */
@interface MtStage : NSObject
// 0 free, 1 the main thread is drawing it, 2 drawn and waiting for the presenter, 3 presenting.
@property(nonatomic) int state;
@property(nonatomic) int width;
@property(nonatomic) int height;
// Which frame of the window this stage holds, so a present line names the frame it carried.
@property(nonatomic) int serial;
@property(nonatomic, strong) id<MTLTexture> texture;
// The last frame drawn, kept because the next damaged frame draws it again and patches it. A
// retained stage is never handed out to draw in; the frame after it is.
@property(nonatomic) BOOL retained;
@end

@implementation MtStage
@end

@interface MtBackend : NSObject
@property(nonatomic, strong) id<MTLDevice> device;
@property(nonatomic, strong) id<MTLCommandQueue> queue;
// Every pipeline shader_manifest.h names, in the manifest's order, built with the same
// descriptors the build captured.
@property(nonatomic, strong) NSMutableArray<id<MTLRenderPipelineState>> *pipelines;
// The manifest's "quad" pipeline, the one every layer draws with.
@property(nonatomic, strong) id<MTLRenderPipelineState> quadPipeline;
@property(nonatomic, strong) id<MTLRenderPipelineState> maskPipeline;
// The manifest's "canvas_sdf" pipeline, which draws a 2D canvas's shapes.
@property(nonatomic, strong) id<MTLRenderPipelineState> sdfPipeline;
// The path rasterizer: the multisampled load that starts from the canvas's pixels, the stencil
// pass that counts the path's windings, and the cover pass that paints the shape through them.
@property(nonatomic, strong) id<MTLRenderPipelineState> msLoadPipeline;
@property(nonatomic, strong) id<MTLRenderPipelineState> pathPipeline;
@property(nonatomic, strong) id<MTLRenderPipelineState> coverPipeline;
// The same cover pass painting a linear gradient instead of one colour.
@property(nonatomic, strong) id<MTLRenderPipelineState> coverGradPipeline;
// One stencil state per fill rule for the stencil pass, and the one the cover pass tests with.
@property(nonatomic, strong) id<MTLDepthStencilState> stencilNonzero;
@property(nonatomic, strong) id<MTLDepthStencilState> stencilEvenodd;
@property(nonatomic, strong) id<MTLDepthStencilState> stencilCover;
// The four-sample attachments a path draws through, kept for the canvas size they were made for:
// colour and stencil in tile memory, so they hold nothing in DRAM.
@property(nonatomic, strong) id<MTLTexture> pathMsaa;
@property(nonatomic, strong) id<MTLTexture> pathStencil;
@property(nonatomic) int pathMsaaWidth;
@property(nonatomic) int pathMsaaHeight;
// The attachments hold their pixels in tile memory, so no pass may store them to DRAM: an
// intermediate pass leaves them for the next one. A device that keeps them in private storage
// stores them instead.
@property(nonatomic) BOOL pathMemoryless;
// The command buffer each canvas texture's last batch was drawn with, so a readback waits for it.
@property(nonatomic, strong) NSMutableDictionary *canvasWrites;
@property(nonatomic, strong) id<MTLTexture> white;
// Untyped: a destroyed texture's slot holds NSNull, which a generic array would reject.
@property(nonatomic, strong) NSMutableArray *textures;
// The slots a destroyed texture freed, so a long-running window reuses them instead of growing
// the table until it fills.
@property(nonatomic, strong) NSMutableIndexSet *freeSlots;
@property(nonatomic, strong) id<MTLTexture> target;
// A pass into an offscreen surface the host draws a mask's image and content with, on a command
// buffer of its own so it never shares the frame's pass.
@property(nonatomic, strong) id<MTLCommandBuffer> surfaceBuffer;
@property(nonatomic, strong) id<MTLRenderCommandEncoder> surfaceEncoder;
@property(nonatomic) int surfaceWidth;
@property(nonatomic) int surfaceHeight;
@property(nonatomic, strong) CAMetalLayer *layer;
@property(nonatomic, strong) id<CAMetalDrawable> drawable;
@property(nonatomic, strong) NSLock *canvasLock;
@property(nonatomic, strong) id<MTLCommandBuffer> commandBuffer;
@property(nonatomic, strong) id<MTLCommandBuffer> lastCommandBuffer;
@property(nonatomic, strong) id<MTLRenderCommandEncoder> encoder;
@property(nonatomic) int width;
@property(nonatomic) int height;
@property(nonatomic) int ownsTarget;
// The presenter: frames drawn into stage textures here, handed to a thread that acquires the
// drawable, so the thread doing the page's work never waits for the display.
@property(nonatomic) BOOL presenterOn;
@property(nonatomic, strong) NSCondition *stageLock;
@property(nonatomic, strong) NSMutableArray *stages;
@property(nonatomic, strong) MtStage *drawing;
// The last frame drawn into a stage: the picture a damaged frame patches, at the size it was drawn.
@property(nonatomic, strong) MtStage *retainedStage;
// The frames this window has drawn into a stage, counting from one.
@property(nonatomic) int frameSeq;
@property(nonatomic) BOOL quit;
@property(nonatomic) BOOL presenterDone;
@property(nonatomic) int framesPresented;
@property(nonatomic) int framesDropped;
@property(nonatomic) double drawableWaitMs;
@property(nonatomic) double drawableWaitMax;
// The last command buffer that sampled each MT_SAMPLE_TRACKED texture, by slot.
@property(nonatomic, strong) NSMutableDictionary *readers;
@end


// The build compiles compositor/shaders.metal into the library this header carries, so the
// first launch opens a metallib instead of compiling the shaders. A build with no Metal
// toolchain leaves the library empty, and the header's source is compiled at launch instead.
#include "native-metal-shaders.h"

/** Whether the backend prints what it is drawing to, for a host whose pixels go missing. */
static int mt_debug(void) {
  static int on = -1;
  if (on < 0) {
    const char *env = getenv("NATIVE_METAL_DEBUG");
    on = env != NULL && env[0] != 0;
  }
  return on;
}

static int mt_present_stage(MtBackend *m, MtStage *s);

static MtBackend *impl_of(CompBackend *b) {
  return (__bridge MtBackend *)b->impl;
}

static void mt_end_frame(MtBackend *m) {
  if (m.encoder != nil) {
    [m.encoder endEncoding];
    m.encoder = nil;
  }
  if (m.commandBuffer != nil) {
    if (m.drawable != nil) [m.commandBuffer presentDrawable:m.drawable];
    [m.commandBuffer commit];
    m.lastCommandBuffer = m.commandBuffer;
    m.commandBuffer = nil;
  }
  m.drawable = nil;
  if (m.drawing != nil) {
    // This frame was drawn into a stage of its own: the presenter takes it from here, and this
    // thread goes back to the page. The wait for a drawable is paid over there.
    MtStage *s = m.drawing;
    m.drawing = nil;
    m.target = nil;
    m.ownsTarget = 0;
    [m.stageLock lock];
    // The frame just drawn is the picture a damaged frame patches next: keep it, and let the one it
    // replaces go back to drawing. The queue is serial, so a later pass that writes the released
    // texture runs after the read that made it the base of this frame.
    if (m.retainedStage != nil && m.retainedStage != s) m.retainedStage.retained = NO;
    s.retained = YES;
    m.retainedStage = s;
    s.state = 2;
    [m.stageLock broadcast];
    [m.stageLock unlock];
  }
}

static id<MTLTexture> mt_texture(MtBackend *m, int tex) {
  if (tex < 0 || (NSUInteger)tex >= m.textures.count) return nil;
  id obj = m.textures[(NSUInteger)tex];
  return obj == (id)[NSNull null] ? nil : (id<MTLTexture>)obj;
}

static id<MTLTexture> mt_make_texture_mode(MtBackend *m, int w, int h, MTLTextureUsage usage,
                                           MTLStorageMode storage) {
  MTLTextureDescriptor *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                               width:(NSUInteger)w
                                                                              height:(NSUInteger)h
                                                                           mipmapped:NO];
  d.usage = usage;
  d.storageMode = storage;
  return [m.device newTextureWithDescriptor:d];
}

/** A texture the CPU writes or reads: shared memory, as the upload and readback paths need. */
static id<MTLTexture> mt_make_texture(MtBackend *m, int w, int h, MTLTextureUsage usage) {
  return mt_make_texture_mode(m, w, h, usage, MTLStorageModeShared);
}

/** How many frames can be in flight between the page and the display: one being drawn, one
 *  waiting for the presenter, one the presenter is copying, and one kept as the last picture. */
#define MT_STAGE_SLOTS 4

/** Whether the presenter thread takes the frames: `NATIVE_PRESENTER=0` draws into the drawable
 *  on the calling thread, as before. */
static int mt_presenter_on(void) {
  const char *env = getenv("NATIVE_PRESENTER");
  return !(env != NULL && env[0] == '0' && env[1] == 0);
}

/** Whether NATIVE_FRAME_TIMES asks for the present times too: how long the presenter waited for a
 *  drawable, and when it committed the frame to the display. Same clock as the host's vsync lines,
 *  so a frame that lands past a refresh reads off the two. */
static int mt_frame_times(void) {
  static int on = -1;
  if (on < 0) {
    const char *env = getenv("NATIVE_FRAME_TIMES");
    on = env != NULL && env[0] != 0 && strcmp(env, "0") != 0;
  }
  return on;
}

/** Whether the presenter prints its frame and wait counters. */
static int mt_presenter_debug(void) {
  const char *env = getenv("NATIVE_PRESENTER_DEBUG");
  return env != NULL && env[0] != 0 && env[0] != '0';
}

/** Whether NATIVE_PRESENT_STATS prints a line per presented frame: its size and how many colours
 *  it holds. A frame that painted nothing but the page's background is one colour, so a test that
 *  resizes a window past the display reads these lines to check the page keeps reaching it. */
static int mt_present_stats(void) {
  const char *env = getenv("NATIVE_PRESENT_STATS");
  return env != NULL && env[0] != 0 && env[0] != '0';
}

/** The distinct colours a presented frame holds, on a grid of samples: one for a frame that drew
 *  only its background. Answers -1 when the frame's pixels can't be read. */
static int mt_stage_colours(id<MTLTexture> tex) {
  if (tex == nil || tex.storageMode != MTLStorageModeShared) return -1;
  NSUInteger w = tex.width, h = tex.height;
  if (w == 0 || h == 0) return 0;
  unsigned char *px = (unsigned char *)malloc((size_t)w * 4u * (size_t)h);
  if (px == NULL) return -1;
  [tex getBytes:px bytesPerRow:(NSUInteger)w * 4u
     fromRegion:MTLRegionMake2D(0, 0, w, h) mipmapLevel:0];
  unsigned int keys[4096];
  unsigned char used[4096];
  memset(used, 0, sizeof(used));
  int count = 0;
  NSUInteger stepx = w > 256 ? w / 256 : 1, stepy = h > 256 ? h / 256 : 1;
  for (NSUInteger y = 0; y < h; y += stepy) {
    const unsigned char *row = px + (size_t)y * (size_t)w * 4u;
    for (NSUInteger x = 0; x < w; x += stepx) {
      const unsigned char *p = row + (size_t)x * 4u;
      unsigned int key = ((unsigned int)p[0] << 24) | ((unsigned int)p[1] << 16) |
                         ((unsigned int)p[2] << 8) | (unsigned int)p[3];
      unsigned int slot = (key * 2654435761u) & 4095u;
      // The probe is bounded by the table: a frame with more colours than it has slots stops
      // counting instead of searching for a free slot that isn't there.
      for (int probe = 0; probe < 4096; probe++) {
        if (used[slot] == 0) {
          used[slot] = 1;
          keys[slot] = key;
          count++;
          break;
        }
        if (keys[slot] == key) break;
        slot = (slot + 1) & 4095u;
      }
    }
  }
  free(px);
  return count;
}

/** The stage the next frame draws into, or nil when every one is with the presenter: a frame
 *  with nowhere to go is dropped rather than waited for, which is the point of the whole
 *  arrangement. A frame drawn but not yet presented is the one the display will never show, so
 *  its stage is the one to take. */
static MtStage *mt_stage_take(MtBackend *m, int w, int h) {
  MtStage *pick = nil;
  [m.stageLock lock];
  for (MtStage *s in m.stages) {
    // The retained picture is still what a damaged frame draws over: it stays until the frame
    // after this one draws and takes its place.
    if (s.state == 0 && !s.retained) {
      pick = s;
      break;
    }
  }
  if (pick == nil) {
    // Every stage is with the presenter, and it may be reading any of them right now: drawing
    // into one would show a frame mid-clear (a blank window), and no frame is better than a
    // broken one. This one is dropped and the window keeps the picture it has.
  }
  if (pick != nil) {
    pick.state = 1;
    pick.serial = ++m.frameSeq;
    if (pick.texture == nil || pick.width != w || pick.height != h) {
      // The presenter copies the stage to the drawable, so the GPU alone touches it; private memory
      // is what lets the device keep its lossless framebuffer compression. NATIVE_PRESENT_STATS
      // reads the stage's pixels back, which only a shared texture allows.
      id<MTLTexture> t = mt_make_texture_mode(
          m, w, h, MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead,
          mt_present_stats() ? MTLStorageModeShared : MTLStorageModePrivate);
      if (t == nil) {
        pick.state = 0;
        pick = nil;
      } else {
        pick.texture = t;
        pick.width = w;
        pick.height = h;
      }
    }
  }
  if (pick == nil) m.framesDropped++;
  [m.stageLock unlock];
  return pick;
}

/** Whether a pass is open: a window pass into a stage fails when every stage is with the
 *  presenter, and no draw this frame did anything. */
int mt_pass_open(CompBackend *b) {
  if (b == NULL) return 0;
  MtBackend *m = impl_of(b);
  return m != nil && m.encoder != nil;
}

/** Whether the picture the last frame drew is still held, at this size, for a damaged frame to
 *  draw over and patch. */
int mt_stage_picture_ready(CompBackend *b, int w, int h) {
  if (b == NULL) return 0;
  MtBackend *m = impl_of(b);
  if (m == nil) return 0;
  [m.stageLock lock];
  MtStage *s = m.retainedStage;
  int ready = s != nil && s.texture != nil && s.width == w && s.height == h;
  [m.stageLock unlock];
  return ready;
}

/** Draws the held picture into the open pass as it is, where the host would copy a picture
 *  texture: the same quad, the same premultiplied pixels. */
int mt_draw_stage_picture(CompBackend *b) {
  if (b == NULL) return 0;
  MtBackend *m = impl_of(b);
  if (m == nil || m.encoder == nil) return 0;
  [m.stageLock lock];
  id<MTLTexture> tex = m.retainedStage.texture;
  [m.stageLock unlock];
  if (tex == nil) return 0;
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  for (int i = 0; i < 4; i++) u.m[i * 5] = 1.0f;
  u.params[0] = 1.0f;
  u.params[1] = (float)tex.width;
  u.params[2] = (float)tex.height;
  u.view[0] = (float)m.width;
  u.view[1] = (float)m.height;
  u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
  [m.encoder setRenderPipelineState:m.quadPipeline];
  [m.encoder setVertexBytes:&u length:sizeof(u) atIndex:0];
  [m.encoder setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [m.encoder setFragmentTexture:tex atIndex:0];
  [m.encoder setScissorRect:(MTLScissorRect){0, 0, (NSUInteger)m.width, (NSUInteger)m.height}];
  [m.encoder drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  return 1;
}

/** Lets the held picture go: the window's scale changed, it closed, or a frame could not be drawn
 *  into a stage, so the next frame is painted whole. */
void mt_drop_stage_picture(CompBackend *b) {
  if (b == NULL) return;
  MtBackend *m = impl_of(b);
  if (m == nil) return;
  [m.stageLock lock];
  if (m.retainedStage != nil) m.retainedStage.retained = NO;
  m.retainedStage = nil;
  [m.stageLock unlock];
}

/** Draws a finished stage into the layer's drawable and presents it: the one place a frame waits
 *  for the display, and it is not the thread that runs the page. */

/** Starts a pass into surface `target`, cleared to transparent black, on a command buffer of the
 *  host's own: a mask's image and content are drawn with mt_surface_draw and committed with
 *  mt_surface_end, apart from the frame's pass. */
void mt_surface_begin(CompBackend *backend, int target, int w, int h) {
  if (backend == NULL) return;
  MtBackend *m = (__bridge MtBackend *)backend->impl;
  if (m == nil || w <= 0 || h <= 0) return;
  id<MTLTexture> tex = mt_texture(m, target);
  if (tex == nil) return;
  mt_end_frame(m);
  MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
  rp.colorAttachments[0].texture = tex;
  rp.colorAttachments[0].loadAction = MTLLoadActionClear;
  rp.colorAttachments[0].storeAction = MTLStoreActionStore;
  rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
  m.surfaceBuffer = [m.queue commandBuffer];
  m.surfaceEncoder = [m.surfaceBuffer renderCommandEncoderWithDescriptor:rp];
  m.surfaceWidth = w;
  m.surfaceHeight = h;
  const char *dbg = getenv("NATIVE_MASK_SPLIT_DEBUG");
  if (dbg != NULL && dbg[0] == '1') {
    fprintf(stderr, "native: surface begin target=%d tex=%p %ux%u usage=%lu enc=%d pipe=%p\n",
            target, (__bridge void *)tex, (unsigned)tex.width, (unsigned)tex.height,
            (unsigned long)tex.usage, m.surfaceEncoder != nil, (__bridge void *)m.quadPipeline);
  }
}

/** Draws `tex`'s `src` rectangle into the open surface, as draw_quad would into a frame. */
void mt_surface_draw(CompBackend *backend, int tex, CompRect src, const CompMatrix *matrix,
                     float opacity, const CompRect *clip) {
  if (backend == NULL) return;
  MtBackend *m = (__bridge MtBackend *)backend->impl;
  if (m == nil || m.surfaceEncoder == nil) return;
  id<MTLTexture> t = mt_texture(m, tex);
  if (t == nil || opacity <= 0.0f || src.w <= 0 || src.h <= 0) return;
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  if (matrix != NULL) memcpy(u.m, matrix->m, sizeof(u.m));
  else for (int i = 0; i < 4; i++) u.m[i * 5] = 1.0f;
  u.params[0] = opacity;
  u.params[1] = (float)src.w;
  u.params[2] = (float)src.h;
  u.view[0] = (float)m.surfaceWidth;
  u.view[1] = (float)m.surfaceHeight;
  u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
  [m.surfaceEncoder setRenderPipelineState:m.quadPipeline];
  [m.surfaceEncoder setVertexBytes:&u length:sizeof(u) atIndex:0];
  [m.surfaceEncoder setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [m.surfaceEncoder setFragmentTexture:t atIndex:0];
  MTLScissorRect scissor = {0, 0, (NSUInteger)m.surfaceWidth, (NSUInteger)m.surfaceHeight};
  if (clip != NULL && clip->w > 0 && clip->h > 0) {
    int x0 = clip->x > 0 ? clip->x : 0;
    int y0 = clip->y > 0 ? clip->y : 0;
    int x1 = clip->x + clip->w < m.surfaceWidth ? clip->x + clip->w : m.surfaceWidth;
    int y1 = clip->y + clip->h < m.surfaceHeight ? clip->y + clip->h : m.surfaceHeight;
    if (x1 <= x0 || y1 <= y0) return;
    scissor = (MTLScissorRect){(NSUInteger)x0, (NSUInteger)y0, (NSUInteger)(x1 - x0),
                               (NSUInteger)(y1 - y0)};
  }
  [m.surfaceEncoder setScissorRect:scissor];
  [m.surfaceEncoder drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
}

/** Draws the content through the mask's alpha into the open surface, so the product is rounded
 *  to the surface's eight bits before the frame blends it, as the flat replay's image is. */
int mt_surface_draw_masked(CompBackend *backend, int content, int mask, CompRect src,
                           const CompMatrix *matrix, float opacity) {
  if (backend == NULL) return 0;
  MtBackend *m = (__bridge MtBackend *)backend->impl;
  if (m == nil || m.surfaceEncoder == nil || m.maskPipeline == nil) return 0;
  id<MTLTexture> ct = mt_texture(m, content);
  id<MTLTexture> mt = mt_texture(m, mask);
  if (ct == nil || mt == nil || src.w <= 0 || src.h <= 0) return 0;
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  if (matrix != NULL) memcpy(u.m, matrix->m, sizeof(u.m));
  else for (int i = 0; i < 4; i++) u.m[i * 5] = 1.0f;
  u.params[0] = opacity;
  u.params[1] = (float)src.w;
  u.params[2] = (float)src.h;
  u.view[0] = (float)m.surfaceWidth;
  u.view[1] = (float)m.surfaceHeight;
  u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
  [m.surfaceEncoder setRenderPipelineState:m.maskPipeline];
  [m.surfaceEncoder setVertexBytes:&u length:sizeof(u) atIndex:0];
  [m.surfaceEncoder setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [m.surfaceEncoder setFragmentTexture:ct atIndex:0];
  [m.surfaceEncoder setFragmentTexture:mt atIndex:1];
  [m.surfaceEncoder setScissorRect:(MTLScissorRect){0, 0, (NSUInteger)m.surfaceWidth,
                                                   (NSUInteger)m.surfaceHeight}];
  [m.surfaceEncoder drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  return 1;
}

/** Ends the surface pass and commits it. */
void mt_surface_end(CompBackend *backend) {
  if (backend == NULL) return;
  MtBackend *m = (__bridge MtBackend *)backend->impl;
  if (m == nil) return;
  if (m.surfaceEncoder != nil) {
    [m.surfaceEncoder endEncoding];
    m.surfaceEncoder = nil;
  }
  if (m.surfaceBuffer != nil) {
    [m.surfaceBuffer commit];
    m.lastCommandBuffer = m.surfaceBuffer;
    m.surfaceBuffer = nil;
  }
}

int mt_mask_composite_available(CompBackend *backend) {
  if (backend == NULL) return 0;
  MtBackend *m = (__bridge MtBackend *)backend->impl;
  return m != nil && m.maskPipeline != nil;
}

/**
 * Draws a content texture through a mask image's alpha: one quad sampling both textures over the
 * same rect and multiplying the premultiplied content by the coverage. It is the pass a mask the
 * walk split runs instead of the CPU multiply over the whole masked box.
 */
int mt_draw_quad_masked(CompBackend *backend, int content, int mask, CompRect src,
                        const CompMatrix *matrix, float opacity, const CompRect *clip) {
  if (backend == NULL) return 0;
  MtBackend *m = (__bridge MtBackend *)backend->impl;
  if (m == nil) return 0;
  id<MTLTexture> ct = mt_texture(m, content);
  id<MTLTexture> mt = mt_texture(m, mask);
  if (m.encoder == nil || m.maskPipeline == nil || ct == nil || mt == nil || opacity <= 0.0f ||
      src.w <= 0 || src.h <= 0) {
    return 0;
  }
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  if (matrix != NULL) memcpy(u.m, matrix->m, sizeof(u.m));
  else for (int i = 0; i < 4; i++) u.m[i * 5] = 1.0f;
  u.params[0] = opacity;
  u.params[1] = (float)src.w;
  u.params[2] = (float)src.h;
  u.view[0] = (float)m.width;
  u.view[1] = (float)m.height;
  u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
  [m.encoder setVertexBytes:&u length:sizeof(u) atIndex:0];
  [m.encoder setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [m.encoder setRenderPipelineState:m.maskPipeline];
  [m.encoder setFragmentTexture:ct atIndex:0];
  [m.encoder setFragmentTexture:mt atIndex:1];
  MTLScissorRect scissor = {0, 0, (NSUInteger)m.width, (NSUInteger)m.height};
  if (clip != NULL && clip->w > 0 && clip->h > 0) {
    int x0 = clip->x > 0 ? clip->x : 0;
    int y0 = clip->y > 0 ? clip->y : 0;
    int x1 = clip->x + clip->w < m.width ? clip->x + clip->w : m.width;
    int y1 = clip->y + clip->h < m.height ? clip->y + clip->h : m.height;
    if (x1 <= x0 || y1 <= y0) return 0;
    scissor = (MTLScissorRect){(NSUInteger)x0, (NSUInteger)y0, (NSUInteger)(x1 - x0),
                               (NSUInteger)(y1 - y0)};
  }
  [m.encoder setScissorRect:scissor];
  [m.encoder drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  return 1;
}

static int mt_present_stage(MtBackend *m, MtStage *s) {
  double started = CACurrentMediaTime() * 1000.0;
  id<CAMetalDrawable> d = [m.layer nextDrawable];
  double waited = CACurrentMediaTime() * 1000.0 - started;
  if (d == nil || s.texture == nil) {
    if (mt_present_stats()) fprintf(stderr, "native: present drop %dx%d drawable=%s\n",
                                    s.width, s.height, d == nil ? "none" : "ok");
    return 0;
  }
  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = d.texture;
  pass.colorAttachments[0].loadAction = MTLLoadActionClear;
  pass.colorAttachments[0].storeAction = MTLStoreActionStore;
  pass.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 1.0);
  id<MTLCommandBuffer> cb = [m.queue commandBuffer];
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  double sw = (double)s.texture.width, sh = (double)s.texture.height;
  // The stage is the whole frame at the device scale, so the quad covers the drawable one to one.
  u.m[0] = (float)((double)d.texture.width / (sw > 0 ? sw : 1.0));
  u.m[5] = (float)((double)d.texture.height / (sh > 0 ? sh : 1.0));
  u.m[10] = 1.0f;
  u.m[15] = 1.0f;
  u.params[0] = 1.0f;
  u.params[1] = (float)sw;
  u.params[2] = (float)sh;
  u.view[0] = (float)d.texture.width;
  u.view[1] = (float)d.texture.height;
  u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
  [enc setRenderPipelineState:m.quadPipeline];
  [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
  [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [enc setFragmentTexture:s.texture atIndex:0];
  [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  [enc endEncoding];
  if (mt_frame_times()) {
    fprintf(stderr, "native: stage %d draw ca=%.3f\n", s.serial, CACurrentMediaTime() * 1000.0);
  }
  [cb presentDrawable:d];
  // The stage is free again once the GPU has read it: until then the page would be drawing
  // into a texture this pass is still copying out of.
  MtBackend *mm = m;
  MtStage *ss = s;
  [cb addCompletedHandler:^(id<MTLCommandBuffer> done) {
    // Read the frame back before the stage is free for the page to draw into again.
    if (mt_present_stats() && done.status == MTLCommandBufferStatusCompleted) {
      fprintf(stderr, "native: present %dx%d colours=%d\n", (int)ss.width, (int)ss.height,
              mt_stage_colours(ss.texture));
    }
    [mm.stageLock lock];
    ss.state = 0;
    [mm.stageLock broadcast];
    [mm.stageLock unlock];
  }];
  [cb commit];
  if (mt_frame_times()) {
    fprintf(stderr, "native: stage %d present wait=%.3f acquire=%.3f commit=%.3f\n", s.serial,
            waited, started + waited, CACurrentMediaTime() * 1000.0);
  }
  [m.stageLock lock];
  m.framesPresented++;
  m.drawableWaitMs += waited;
  if (waited > m.drawableWaitMax) m.drawableWaitMax = waited;
  if (mt_presenter_debug() && m.framesPresented % 30 == 0) {
    fprintf(stderr, "native: presenter frames=%d dropped=%d drawable-wait=%.1f ms/frame max=%.1f\n",
            m.framesPresented, m.framesDropped, m.drawableWaitMs / (double)m.framesPresented,
            m.drawableWaitMax);
  }
  [m.stageLock unlock];
  return 1;
}

@implementation MtBackend
/** The presenter: waits for a drawn stage, presents it, hands it back. */
- (void)presentLoop {
  for (;;) {
    @autoreleasepool {
      MtStage *pick = nil;
      [self.stageLock lock];
      while (!self.quit) {
        for (MtStage *s in self.stages) {
          if (s.state == 2) {
            pick = s;
            break;
          }
        }
        if (pick != nil) break;
        [self.stageLock wait];
      }
      if (pick == nil) {
        self.presenterDone = YES;
        [self.stageLock broadcast];
        [self.stageLock unlock];
        return;
      }
      pick.state = 3;
      [self.stageLock unlock];
      if (!mt_present_stage(self, pick)) {
        // No drawable this time: the stage goes straight back, nothing is reading it.
        [self.stageLock lock];
        pick.state = 0;
        [self.stageLock broadcast];
        [self.stageLock unlock];
      }
    }
  }
}
@end

/** Puts a texture into a free slot of the table; -1 when the table is full. */
static int mt_tex_slot(MtBackend *m, id<MTLTexture> t) {
  if (t == nil) return -1;
  if (m.freeSlots.count == 0 && m.textures.count >= MT_MAX_TEX) return -1;
  NSUInteger slot = m.freeSlots.firstIndex;
  if (slot != NSNotFound) {
    [m.freeSlots removeIndex:slot];
    [m.textures replaceObjectAtIndex:slot withObject:t];
    return (int)slot;
  }
  [m.textures addObject:t];
  return (int)m.textures.count - 1;
}

/** Creates a texture the compositor draws into and samples, or uploads or reads back: shared
 *  memory and both usages, the one shape every caller can use. */
static int mt_tex_create_mode(CompBackend *b, int w, int h, MTLTextureUsage usage,
                              MTLStorageMode storage) {
  MtBackend *m = impl_of(b);
  if (w <= 0 || h <= 0) return -1;
  if (m.freeSlots.count == 0 && m.textures.count >= MT_MAX_TEX) return -1;
  id<MTLTexture> t = mt_make_texture_mode(m, w, h, usage, storage);
  if (t == nil) return -1;
  return mt_tex_slot(m, t);
}

static int mt_tex_create(CompBackend *b, int w, int h) {
  return mt_tex_create_mode(b, w, h, MTLTextureUsageShaderRead | MTLTextureUsageRenderTarget,
                            MTLStorageModeShared);
}

/** A surface only the GPU writes and samples: the compositor's picture and stage, and the mask's
 *  surfaces. Private memory is what keeps Apple Silicon's framebuffer compression on them, and the
 *  CPU never touches these pixels. */
int mt_tex_create_private(CompBackend *b, int w, int h) {
  return mt_tex_create_mode(b, w, h, MTLTextureUsageShaderRead | MTLTextureUsageRenderTarget,
                            MTLStorageModePrivate);
}

/** A texture the CPU fills once with tex_upload and the compositor only samples: tiles, the flat
 *  picture and the damage patch. Asking for render-target usage it never uses would cost the
 *  driver the faster read-only layout. */
int mt_tex_create_upload(CompBackend *b, int w, int h) {
  return mt_tex_create_mode(b, w, h, MTLTextureUsageShaderRead, MTLStorageModeShared);
}

static void mt_tex_upload(CompBackend *b, int tex, CompRect dst, const unsigned char *pixels, int stride) {
  MtBackend *m = impl_of(b);
  id<MTLTexture> t = mt_texture(m, tex);
  if (t == nil || pixels == NULL || dst.w <= 0 || dst.h <= 0) return;
  // A rect that reaches past the texture is cut to it, as the software backend cuts one.
  if (dst.x < 0) { pixels += (size_t)(-dst.x) * 4u; dst.w += dst.x; dst.x = 0; }
  if (dst.y < 0) { pixels += (size_t)(-dst.y) * (size_t)stride; dst.h += dst.y; dst.y = 0; }
  if (dst.x + dst.w > (int)t.width) dst.w = (int)t.width - dst.x;
  if (dst.y + dst.h > (int)t.height) dst.h = (int)t.height - dst.y;
  if (dst.w <= 0 || dst.h <= 0) return;
  // The core holds premultiplied RGBA; Metal's BGRA8 wants the channels the other way round.
  unsigned char *rows = (unsigned char *)malloc((size_t)dst.w * 4u * (size_t)dst.h);
  if (rows == NULL) return;
  for (int y = 0; y < dst.h; y++) {
    const unsigned char *src = pixels + (size_t)y * (size_t)stride;
    unsigned char *out = rows + (size_t)y * (size_t)dst.w * 4u;
    for (int x = 0; x < dst.w; x++) {
      out[x * 4 + 0] = src[x * 4 + 2];
      out[x * 4 + 1] = src[x * 4 + 1];
      out[x * 4 + 2] = src[x * 4 + 0];
      out[x * 4 + 3] = src[x * 4 + 3];
    }
  }
  [t replaceRegion:MTLRegionMake2D((NSUInteger)dst.x, (NSUInteger)dst.y, (NSUInteger)dst.w, (NSUInteger)dst.h)
       mipmapLevel:0
             withBytes:rows
           bytesPerRow:(NSUInteger)dst.w * 4u];
  free(rows);
}

static void mt_tex_destroy(CompBackend *b, int tex) {
  MtBackend *m = impl_of(b);
  if (tex < 0 || (NSUInteger)tex >= m.textures.count) return;
  id t = m.textures[(NSUInteger)tex];
  if (t == (id)[NSNull null]) return;
  if (t == m.target) m.target = nil;
  [m.readers removeObjectForKey:@(tex)];
  [m.textures replaceObjectAtIndex:(NSUInteger)tex withObject:[NSNull null]];
  [m.freeSlots addIndex:(NSUInteger)tex];
  (void)t;
}

static void mt_pass_begin(CompBackend *b, int target, int w, int h, uint32_t background) {
  MtBackend *m = impl_of(b);
  mt_end_frame(m);
  if (w <= 0 || h <= 0) return;
  m.width = w;
  m.height = h;
  id<MTLTexture> tex = nil;
  if (target >= 0) {
    tex = mt_texture(m, target);
    m.ownsTarget = 0;
  } else if (m.layer != nil && m.presenterOn) {
    // A stage of its own: the presenter takes the frame to the drawable, so this thread never
    // waits for the display.
    MtStage *s = mt_stage_take(m, w, h);
    if (s == nil) return;
    m.drawing = s;
    tex = s.texture;
    m.ownsTarget = 0;
  } else if (m.layer != nil) {
    // The same frame, drawn on this thread: the wait for a drawable is this thread's to pay.
    double started = CACurrentMediaTime() * 1000.0;
    m.drawable = [m.layer nextDrawable];
    [m.stageLock lock];
    double waited = CACurrentMediaTime() * 1000.0 - started;
    if (mt_frame_times()) {
      fprintf(stderr, "native: drawable wait=%.3f acquire=%.3f\n", waited,
              CACurrentMediaTime() * 1000.0);
    }
    m.framesPresented++;
    m.drawableWaitMs += waited;
    if (waited > m.drawableWaitMax) m.drawableWaitMax = waited;
    if (mt_presenter_debug() && m.framesPresented % 30 == 0) {
      fprintf(stderr, "native: presenter frames=%d dropped=%d drawable-wait=%.1f ms/frame max=%.1f\n",
              m.framesPresented, m.framesDropped, m.drawableWaitMs / (double)m.framesPresented,
              m.drawableWaitMax);
    }
    [m.stageLock unlock];
    tex = m.drawable.texture;
    m.ownsTarget = 0;
  } else {
    tex = mt_make_texture(m, w, h, MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead);
    m.ownsTarget = 1;
  }
  if (tex == nil) return;
  m.target = tex;
  if (mt_debug()) {
    fprintf(stderr, "native: metal pass target=%p %dx%d storage=%d draws=%s\n",
            (__bridge void *)tex, w, h, (int)tex.storageMode,
            m.drawing != nil ? "stage" : (m.layer != nil ? "drawable" : "offscreen"));
  }
  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = tex;
  pass.colorAttachments[0].loadAction = MTLLoadActionClear;
  pass.colorAttachments[0].storeAction = MTLStoreActionStore;
  pass.colorAttachments[0].clearColor = MTLClearColorMake(
      (double)((background >> 24) & 255) / 255.0,
      (double)((background >> 16) & 255) / 255.0,
      (double)((background >> 8) & 255) / 255.0,
      (double)(background & 255) / 255.0);
  m.commandBuffer = [m.queue commandBuffer];
  m.encoder = [m.commandBuffer renderCommandEncoderWithDescriptor:pass];
}

static void mt_draw(CompBackend *b, int tex, CompRect src, const CompMatrix *matrix, float opacity,
                    const CompRect *clip, float radius, const float tint[4], int flags) {
  MtBackend *m = impl_of(b);
  id<MTLTexture> t = mt_texture(m, tex);
  if (m.encoder == nil || t == nil || opacity <= 0.0f || src.w <= 0 || src.h <= 0) return;
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  if (matrix != NULL) memcpy(u.m, matrix->m, sizeof(u.m));
  else for (int i = 0; i < 4; i++) u.m[i * 5] = 1.0f;
  u.params[0] = opacity;
  u.params[1] = (float)src.w;
  u.params[2] = (float)src.h;
  u.params[3] = radius > 0.0f ? radius : 0.0f;
  u.view[0] = (float)m.width;
  u.view[1] = (float)m.height;
  memcpy(u.tint, tint, sizeof(u.tint));
  u.flags[0] = (float)flags;
  if (mt_debug()) {
    fprintf(stderr, "native: metal draw enc=%p tex=%p pipe=%p opacity=%.2f src=%dx%d view=%dx%d\n",
            (__bridge void *)m.encoder, (__bridge void *)t, (__bridge void *)m.quadPipeline,
            opacity, src.w, src.h, m.width, m.height);
  }
  [m.encoder setRenderPipelineState:m.quadPipeline];
  [m.encoder setVertexBytes:&u length:sizeof(u) atIndex:0];
  [m.encoder setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [m.encoder setFragmentTexture:t atIndex:0];
  MTLScissorRect scissor = {0, 0, (NSUInteger)m.width, (NSUInteger)m.height};
  if (clip != NULL && clip->w > 0 && clip->h > 0) {
    int x0 = clip->x > 0 ? clip->x : 0;
    int y0 = clip->y > 0 ? clip->y : 0;
    int x1 = clip->x + clip->w < m.width ? clip->x + clip->w : m.width;
    int y1 = clip->y + clip->h < m.height ? clip->y + clip->h : m.height;
    if (x1 <= x0 || y1 <= y0) return;
    scissor = (MTLScissorRect){(NSUInteger)x0, (NSUInteger)y0, (NSUInteger)(x1 - x0), (NSUInteger)(y1 - y0)};
  }
  [m.encoder setScissorRect:scissor];
  [m.encoder drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  // A texture the host writes into itself (a canvas's buffer) must not be written again while a
  // frame on the GPU still reads it: remember the work, so mt_tex_wait_idle can wait for it.
  if ((flags & MT_SAMPLE_TRACKED) != 0 && m.commandBuffer != nil) {
    if (m.readers == nil) m.readers = [NSMutableDictionary dictionary];
    m.readers[@(tex)] = m.commandBuffer;
  }
}

static void mt_draw_quad(CompBackend *b, int tex, CompRect src, const CompMatrix *matrix, float opacity,
                         const CompRect *clip, float radius) {
  static const float white[4] = {1.0f, 1.0f, 1.0f, 1.0f};
  mt_draw(b, tex, src, matrix, opacity, clip, radius, white, 0);
}

/** mt_draw_quad with MT_SAMPLE_* flags, for the window host's own draws. */
static void mt_draw_quad_sampled(CompBackend *b, int tex, CompRect src, const CompMatrix *matrix,
                                 float opacity, const CompRect *clip, int flags) {
  static const float white[4] = {1.0f, 1.0f, 1.0f, 1.0f};
  mt_draw(b, tex, src, matrix, opacity, clip, 0.0f, white, flags);
}

static void mt_fill_rect(CompBackend *b, CompRect rect, uint32_t color) {
  MtBackend *m = impl_of(b);
  if (m.white == nil || rect.w <= 0 || rect.h <= 0) return;
  CompMatrix mtx = comp_matrix_mul(comp_matrix_translate((float)rect.x, (float)rect.y),
                                   comp_matrix_scale((float)rect.w, (float)rect.h));
  float tint[4] = {
      (float)((color >> 24) & 255) / 255.0f,
      (float)((color >> 16) & 255) / 255.0f,
      (float)((color >> 8) & 255) / 255.0f,
      1.0f,
  };
  mt_draw(b, 0, (CompRect){0, 0, 1, 1}, &mtx, (float)(color & 255) / 255.0f, NULL, 0.0f, tint, 0);
}

static int mt_readback(CompBackend *b, int target, CompRect rect, unsigned char *out, int stride) {
  MtBackend *m = impl_of(b);
  if (out == NULL) return 0;
  mt_end_frame(m);
  // A read waits for the work that drew it, so the pixels are the pass's own.
  if (m.lastCommandBuffer != nil) [m.lastCommandBuffer waitUntilCompleted];
  id<MTLTexture> t = target >= 0 ? mt_texture(m, target) : m.target;
  if (t == nil || t.storageMode != MTLStorageModeShared) return 0;
  // The part of the read that the texture holds; everything else answers transparent black, as
  // the software backend answers for pixels outside the target.
  int rx = rect.x < 0 ? 0 : rect.x;
  int ry = rect.y < 0 ? 0 : rect.y;
  int rw = rect.x < 0 ? rect.w + rect.x : rect.w;
  int rh = rect.y < 0 ? rect.h + rect.y : rect.h;
  if (rx + rw > (int)t.width) rw = (int)t.width - rx;
  if (ry + rh > (int)t.height) rh = (int)t.height - ry;
  if (rw < 0) rw = 0;
  if (rh < 0) rh = 0;
  unsigned char *rows = NULL;
  if (rw > 0 && rh > 0) {
    rows = (unsigned char *)malloc((size_t)rw * 4u * (size_t)rh);
    if (rows == NULL) return 0;
    [t getBytes:rows bytesPerRow:(NSUInteger)rw * 4u
      fromRegion:MTLRegionMake2D((NSUInteger)rx, (NSUInteger)ry, (NSUInteger)rw, (NSUInteger)rh)
     mipmapLevel:0];
    if (mt_debug()) {
      fprintf(stderr, "native: metal readback id=%d tex=%p %dx%d fmt=%d storage=%d cmd=%ld raw=%d,%d,%d,%d\n",
              target, (__bridge void *)t, (int)t.width, (int)t.height, (int)t.pixelFormat,
              (int)t.storageMode, (long)m.lastCommandBuffer.status,
              rows[0], rows[1], rows[2], rows[3]);
    }
  }
  for (int y = 0; y < rect.h; y++) {
    unsigned char *dst = out + (size_t)y * (size_t)stride;
    int insideY = y >= ry && y < ry + rh;
    for (int x = 0; x < rect.w; x++) {
      if (!insideY || x < rx || x >= rx + rw) {
        dst[x * 4 + 0] = dst[x * 4 + 1] = dst[x * 4 + 2] = dst[x * 4 + 3] = 0;
        continue;
      }
      const unsigned char *px = rows + (size_t)(y - ry) * (size_t)rw * 4u + (size_t)(x - rx) * 4u;
      unsigned a = px[3];
      if (a == 0) {
        dst[x * 4 + 0] = dst[x * 4 + 1] = dst[x * 4 + 2] = dst[x * 4 + 3] = 0;
      } else {
        // BGRA premultiplied to straight RGBA.
        dst[x * 4 + 0] = (unsigned char)((px[2] * 255u + a / 2u) / a);
        dst[x * 4 + 1] = (unsigned char)((px[1] * 255u + a / 2u) / a);
        dst[x * 4 + 2] = (unsigned char)((px[0] * 255u + a / 2u) / a);
        dst[x * 4 + 3] = (unsigned char)a;
      }
    }
  }
  free(rows);
  return 1;
}

static void mt_present(CompBackend *b) {
  MtBackend *m = impl_of(b);
  mt_end_frame(m);
}

static void mt_destroy(CompBackend *b) {
  MtBackend *m = (__bridge_transfer MtBackend *)b->impl;
  mt_end_frame(m);
  if (m.presenterOn) {
    [m.stageLock lock];
    m.retainedStage = nil; // the window is going away, and with it the picture
    m.quit = YES;
    [m.stageLock broadcast];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:0.3];
    while (!m.presenterDone && [deadline timeIntervalSinceNow] > 0) [m.stageLock waitUntilDate:deadline];
    [m.stageLock unlock];
  }
  (void)m;
  b->impl = NULL;
  free(b);
}

// Textures the page's canvases draw into, which the window host draws as they are instead of
// rastering the canvas into a chunk: a WebGL drawing buffer shares an IOSurface with GL, and a 2D
// canvas's bitmap is copied in as it is, premultiplied RGBA.

/** A texture over an IOSurface's BGRA pixels, which GL draws into; -1 when Metal can't wrap it. */
static int mt_tex_wrap_iosurface(CompBackend *b, IOSurfaceRef surface) {
  MtBackend *m = impl_of(b);
  if (surface == NULL) return -1;
  MTLTextureDescriptor *d = [MTLTextureDescriptor
      texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                   width:(NSUInteger)IOSurfaceGetWidth(surface)
                                  height:(NSUInteger)IOSurfaceGetHeight(surface)
                               mipmapped:NO];
  d.usage = MTLTextureUsageShaderRead;
  return mt_tex_slot(m, [m.device newTextureWithDescriptor:d iosurface:surface plane:0]);
}

/** A texture holding premultiplied RGBA as a CoreGraphics bitmap stores it, for a 2D canvas. */
static int mt_tex_create_rgba(CompBackend *b, int w, int h) {
  MtBackend *m = impl_of(b);
  if (w <= 0 || h <= 0) return -1;
  MTLTextureDescriptor *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm
                                                                               width:(NSUInteger)w
                                                                              height:(NSUInteger)h
                                                                           mipmapped:NO];
  // A canvas's fills can be drawn straight into it (NATIVE_GPU_CANVAS), so it is a render target
  // as well as something the compositor samples.
  d.usage = MTLTextureUsageShaderRead | MTLTextureUsageRenderTarget;
  d.storageMode = MTLStorageModeShared;
  return mt_tex_slot(m, [m.device newTextureWithDescriptor:d]);
}

/** Copies a bitmap's rows into a texture from mt_tex_create_rgba as they are. */
static void mt_tex_upload_rgba(CompBackend *b, int tex, const unsigned char *pixels, size_t stride) {
  MtBackend *m = impl_of(b);
  id<MTLTexture> t = mt_texture(m, tex);
  if (t == nil || pixels == NULL) return;
  [t replaceRegion:MTLRegionMake2D(0, 0, t.width, t.height) mipmapLevel:0 withBytes:pixels
       bytesPerRow:(NSUInteger)stride];
}

/** Waits until no committed frame still samples `tex`, so the host can write into it. A frame
 *  still being recorded hasn't read it yet: a write now lands before that frame runs. */
static void mt_tex_wait_idle(CompBackend *b, int tex) {
  MtBackend *m = impl_of(b);
  id<MTLCommandBuffer> cb = m.readers[@(tex)];
  if (cb == nil || cb == m.commandBuffer) return;
  if (cb.status < MTLCommandBufferStatusCompleted) [cb waitUntilCompleted];
  [m.readers removeObjectForKey:@(tex)];
}

/** Draws a batch of a canvas's shapes into one of its textures: the previous texture's pixels are
 *  copied in first (or the target is cleared), then every shape is one quad in one draw call. */
/** Whether the backend can draw a path: every pipeline and stencil state the two passes need. */
/** One stencil state from one set of settings, so nothing another state changes can reach it. */
static id<MTLDepthStencilState> mt_stencil_state(id<MTLDevice> device, MTLStencilOperation frontPass,
                                                 MTLStencilOperation backPass,
                                                 MTLCompareFunction compare, uint32_t readMask,
                                                 uint32_t writeMask) {
  MTLStencilDescriptor *front = [[MTLStencilDescriptor alloc] init];
  front.stencilCompareFunction = compare;
  front.stencilFailureOperation = MTLStencilOperationKeep;
  front.depthFailureOperation = MTLStencilOperationKeep;
  front.depthStencilPassOperation = frontPass;
  front.readMask = readMask;
  front.writeMask = writeMask;
  MTLStencilDescriptor *back = [front copy];
  back.depthStencilPassOperation = backPass;
  MTLDepthStencilDescriptor *ds = [[MTLDepthStencilDescriptor alloc] init];
  ds.depthCompareFunction = MTLCompareFunctionAlways;
  ds.depthWriteEnabled = NO;
  ds.frontFaceStencil = front;
  ds.backFaceStencil = back;
  return [device newDepthStencilStateWithDescriptor:ds];
}

static int mt_path_ready(MtBackend *m) {
  return m.pathPipeline != nil && m.coverPipeline != nil && m.msLoadPipeline != nil &&
         m.stencilNonzero != nil && m.stencilEvenodd != nil && m.stencilCover != nil;
}

/** A probe switch: draw the path through attachments in private storage instead of tile memory. */
static int mt_path_plain(void) {
  static int on = -1;
  if (on < 0) {
    const char *env = getenv("NATIVE_PATH_PLAIN");
    on = env != NULL && env[0] == '1' && env[1] == 0;
  }
  return on;
}

/** The four-sample attachments a path draws through, made for the canvas's size and reused for
 *  the next shape. Tile-memory storage keeps them out of DRAM; a device that cannot hold them
 *  that way gets private storage instead. Answers 0 when neither could be made. */
static int mt_path_targets(MtBackend *m, int width, int height) {
  if (m.pathMsaa != nil && m.pathMsaaWidth == width && m.pathMsaaHeight == height) return 1;
  MTLTextureDescriptor *cd =
      [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm
                                                         width:(NSUInteger)width
                                                        height:(NSUInteger)height
                                                     mipmapped:NO];
  cd.textureType = MTLTextureType2DMultisample;
  cd.sampleCount = 4;
  cd.usage = MTLTextureUsageRenderTarget;
  cd.storageMode = MTLStorageModeMemoryless;
  if (mt_path_plain()) cd.storageMode = MTLStorageModePrivate;
  id<MTLTexture> colour = [m.device newTextureWithDescriptor:cd];
  if (colour == nil) {
    cd.storageMode = MTLStorageModePrivate;
    colour = [m.device newTextureWithDescriptor:cd];
  }
  MTLTextureDescriptor *sd =
      [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatStencil8
                                                         width:(NSUInteger)width
                                                        height:(NSUInteger)height
                                                     mipmapped:NO];
  sd.textureType = MTLTextureType2DMultisample;
  sd.sampleCount = 4;
  sd.usage = MTLTextureUsageRenderTarget;
  sd.storageMode = MTLStorageModeMemoryless;
  if (mt_path_plain()) sd.storageMode = MTLStorageModePrivate;
  id<MTLTexture> stencil = [m.device newTextureWithDescriptor:sd];
  if (stencil == nil) {
    sd.storageMode = MTLStorageModePrivate;
    stencil = [m.device newTextureWithDescriptor:sd];
  }
  if (colour == nil || stencil == nil) return 0;
  m.pathMemoryless = colour.storageMode == MTLStorageModeMemoryless;
  m.pathMsaa = colour;
  m.pathStencil = stencil;
  m.pathMsaaWidth = width;
  m.pathMsaaHeight = height;
  return 1;
}

/** A private texture one path's four samples resolve into, made to the canvas's size. */
static id<MTLTexture> mt_path_resolve_texture(MtBackend *m, int width, int height) {
  MTLTextureDescriptor *rd =
      [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm
                                                         width:(NSUInteger)width
                                                        height:(NSUInteger)height
                                                     mipmapped:NO];
  rd.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  rd.storageMode = MTLStorageModePrivate;
  return [m.device newTextureWithDescriptor:rd];
}

/** Draws one triangle range through the stencil and paints it through the cover, resolving the
 *  four samples into `d`. Everything happens in one render pass: a memoryless attachment holds its
 *  pixels in tile memory and cannot be loaded again in a later pass, so the canvas copy, the
 *  stencil pass and the cover pass are three draws of the same pass, in that order. The stencil
 *  written by the second draw is what the third tests. */
static void mt_path_draw(MtBackend *m, id<MTLCommandBuffer> cb, id<MTLTexture> d, const float *pts,
                         int count, const MtCanvasOp *op, const MtGradStop *stops, float view[2],
                         int width, int height) {
  MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
  rp.colorAttachments[0].texture = m.pathMsaa;
  rp.colorAttachments[0].loadAction = MTLLoadActionClear;
  rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
  // A resolve texture of its own for this path: several paths share one command buffer, and the
  // same texture resolved into twice around a blit is a hazard the driver must not be given.
  id<MTLTexture> resolve = mt_path_resolve_texture(m, width, height);
  if (resolve == nil) return;
  [cb addCompletedHandler:^(id<MTLCommandBuffer> done) {
    (void)resolve;
  }];
  rp.colorAttachments[0].storeAction = MTLStoreActionMultisampleResolve;
  rp.colorAttachments[0].resolveTexture = resolve;
  rp.stencilAttachment.texture = m.pathStencil;
  rp.stencilAttachment.loadAction = MTLLoadActionClear;
  rp.stencilAttachment.clearStencil = 0;
  rp.stencilAttachment.storeAction =
      m.pathMemoryless ? MTLStoreActionDontCare : MTLStoreActionStore;
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];

  // The canvas's pixels as the cover's backdrop: every sample of a pixel starts at the colour the
  // canvas holds.
  MTUniforms qu;
  memset(&qu, 0, sizeof(qu));
  qu.m[0] = 1.0f;
  qu.m[5] = 1.0f;
  qu.m[10] = 1.0f;
  qu.m[15] = 1.0f;
  qu.params[0] = 1.0f;
  qu.params[1] = (float)width;
  qu.params[2] = (float)height;
  qu.view[0] = (float)width;
  qu.view[1] = (float)height;
  qu.tint[0] = qu.tint[1] = qu.tint[2] = qu.tint[3] = 1.0f;
  [enc setRenderPipelineState:m.msLoadPipeline];
  [enc setVertexBytes:&qu length:sizeof(qu) atIndex:0];
  [enc setFragmentBytes:&qu length:sizeof(qu) atIndex:0];
  [enc setFragmentTexture:d atIndex:0];
  [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];

  // The stencil pass: the path's triangles, counted the way the fill rule says.
  if (getenv("NATIVE_CANVAS_STATS") != NULL) {
    fprintf(stderr, "native: canvas path verts=%d bounds=%.1f,%.1f %.1fx%.1f rule=%d\n", count,
            op->bounds[0], op->bounds[1], op->bounds[2], op->bounds[3], op->rule);
  }
  id<MTLBuffer> vbuf =
      [m.device newBufferWithBytes:pts
                            length:(NSUInteger)count * sizeof(float) * 2
                           options:MTLResourceStorageModeShared];
  // Held until the command buffer that reads it completes.
  [cb addCompletedHandler:^(id<MTLCommandBuffer> done) {
    (void)vbuf;
  }];
  [enc setRenderPipelineState:m.pathPipeline];
  [enc setDepthStencilState:op->rule != 0 ? m.stencilEvenodd : m.stencilNonzero];
  [enc setFrontFacingWinding:MTLWindingCounterClockwise];
  [enc setCullMode:MTLCullModeNone];
  [enc setVertexBuffer:vbuf offset:0 atIndex:0];
  [enc setVertexBytes:view length:sizeof(float) * 2 atIndex:1];
  [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:(NSUInteger)count];

  // The cover: the shape's bounds painted where the stencil is not zero.
  float bounds[4] = {op->bounds[0], op->bounds[1], op->bounds[2], op->bounds[3]};
  float colour[4] = {op->color[0], op->color[1], op->color[2], op->color[3]};
  int gradient = op->hasGrad != 0 && m.coverGradPipeline != nil && op->stopCount > 0;
  [enc setRenderPipelineState:gradient ? m.coverGradPipeline : m.coverPipeline];
  [enc setDepthStencilState:m.stencilCover];
  [enc setStencilReferenceValue:0];
  [enc setVertexBytes:bounds length:sizeof(bounds) atIndex:0];
  [enc setVertexBytes:view length:sizeof(float) * 2 atIndex:1];
  if (gradient) {
    // p0.xy and p1.xy in canvas texture pixels, the stop count, and the global alpha.
    float info[8] = {op->g0[0], op->g0[1], op->g1[0], op->g1[1],
                     (float)op->stopCount, op->galpha, 0.0f, 0.0f};
    [enc setFragmentBytes:info length:sizeof(info) atIndex:3];
    [enc setFragmentBytes:&stops[op->stopFirst]
                   length:(NSUInteger)op->stopCount * sizeof(MtGradStop)
                  atIndex:4];
  } else {
    [enc setFragmentBytes:colour length:sizeof(colour) atIndex:2];
  }
  int x0 = (int)floorf(bounds[0]), y0 = (int)floorf(bounds[1]);
  int x1 = (int)ceilf(bounds[0] + bounds[2]), y1 = (int)ceilf(bounds[1] + bounds[3]);
  if (x0 < 0) x0 = 0;
  if (y0 < 0) y0 = 0;
  if (x1 > width) x1 = width;
  if (y1 > height) y1 = height;
  if (x1 > x0 && y1 > y0) {
    MTLScissorRect sc = {(NSUInteger)x0, (NSUInteger)y0, (NSUInteger)(x1 - x0),
                         (NSUInteger)(y1 - y0)};
    [enc setScissorRect:sc];
    [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  }
  [enc endEncoding];

  // The resolved pixels go into the canvas with a copy of their own.
  id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
  [blit copyFromTexture:resolve sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0, 0, 0)
             sourceSize:MTLSizeMake((NSUInteger)width, (NSUInteger)height, 1)
              toTexture:d destinationSlice:0 destinationLevel:0
     destinationOrigin:MTLOriginMake(0, 0, 0)];
  [blit endEncoding];
}

static int mt_canvas_batch_ops_locked(CompBackend *b, int dst, int src, int clear,
                                      const MtSdfShape *shapes, const MtCanvasOp *ops, int nops,
                                      const float *tris, int ntris, const MtGradStop *stops,
                                      int width, int height) {
  MtBackend *m = impl_of(b);
  id<MTLTexture> d = mt_texture(m, dst);
  if (d == nil || width <= 0 || height <= 0) return 0;
  int anyShape = 0, anyPath = 0;
  for (int i = 0; i < nops; i++) {
    if (ops[i].count <= 0) continue;
    if (ops[i].kind == 0) anyShape = 1;
    else if (ops[i].count >= 3) anyPath = 1;
  }
  // No pipeline for what the batch holds: the caller draws it on the CPU instead.
  if (anyShape && m.sdfPipeline == nil) return 0;
  if (anyPath && (!mt_path_ready(m) || !mt_path_targets(m, width, height))) return 0;
  id<MTLTexture> s = src >= 0 ? mt_texture(m, src) : nil;
  id<MTLCommandBuffer> cb = [m.queue commandBuffer];
  if (!clear && s != nil && s != d) {
    id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
    [blit copyFromTexture:s sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0, 0, 0)
               sourceSize:MTLSizeMake((NSUInteger)width, (NSUInteger)height, 1)
                toTexture:d destinationSlice:0 destinationLevel:0
       destinationOrigin:MTLOriginMake(0, 0, 0)];
    [blit endEncoding];
  }
  // A clear is a pass of its own, so a path that follows starts from the cleared canvas.
  if (clear) {
    MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
    pass.colorAttachments[0].texture = d;
    pass.colorAttachments[0].loadAction = MTLLoadActionClear;
    pass.colorAttachments[0].storeAction = MTLStoreActionStore;
    pass.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
    id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
    [enc endEncoding];
  }
  // With nothing to copy from and no clear, the texture already holds the canvas's pixels: the
  // caller wrote them in.
  float view[2] = {(float)width, (float)height};
  // The buffers a batch draws from have to outlive the command buffer that reads them: Metal does
  // not hold a reference for the draw, so the batch keeps them until the buffer completes.
  NSMutableArray *keep = [NSMutableArray array];
  for (int i = 0; i < nops; i++) {
    const MtCanvasOp *op = &ops[i];
    if (op->count <= 0) continue;
    if (op->kind == 0) {
      MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
      pass.colorAttachments[0].texture = d;
      pass.colorAttachments[0].loadAction = MTLLoadActionLoad;
      pass.colorAttachments[0].storeAction = MTLStoreActionStore;
      id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
      id<MTLBuffer> buffer =
          [m.device newBufferWithBytes:&shapes[op->first]
                                length:(NSUInteger)op->count * sizeof(MtSdfShape)
                               options:MTLResourceStorageModeShared];
      [keep addObject:buffer];
      [enc setRenderPipelineState:m.sdfPipeline];
      [enc setVertexBuffer:buffer offset:0 atIndex:0];
      [enc setVertexBytes:view length:sizeof(view) atIndex:1];
      [enc setFragmentBuffer:buffer offset:0 atIndex:0];
      [enc drawPrimitives:MTLPrimitiveTypeTriangle
              vertexStart:0
              vertexCount:(NSUInteger)op->count * 6];
      [enc endEncoding];
    } else {
      mt_path_draw(m, cb, d, tris + (size_t)op->first * 2, op->count, op, stops, view, width,
                   height);
    }
  }
  (void)ntris;
  if (keep.count > 0) {
    [cb addCompletedHandler:^(id<MTLCommandBuffer> done) {
      (void)keep;
    }];
  }
  [cb commit];
  // A readback has to wait for this work; a later frame samples the texture after it, because a
  // queue runs committed command buffers in order.
  if (m.canvasWrites == nil) m.canvasWrites = [NSMutableDictionary dictionary];
  m.canvasWrites[@(dst)] = cb;
  return 1;
}

/** A canvas's GPU work is small and ordered; a lock keeps two canvases that flush from different
 *  threads from sharing a command buffer, a pipeline cache or the multisampled attachments at once. */
int mt_canvas_batch_ops(CompBackend *b, int dst, int src, int clear, const MtSdfShape *shapes,
                        const MtCanvasOp *ops, int nops, const float *tris, int ntris,
                        const MtGradStop *stops, int width, int height) {
  MtBackend *m = impl_of(b);
  [m.canvasLock lock];
  int ok = mt_canvas_batch_ops_locked(b, dst, src, clear, shapes, ops, nops, tris, ntris, stops,
                                      width, height);
  [m.canvasLock unlock];
  return ok;
}

int mt_canvas_batch(CompBackend *b, int dst, int src, int clear, const MtSdfShape *shapes, int count,
                    int width, int height) {
  MtCanvasOp op;
  memset(&op, 0, sizeof(op));
  op.kind = 0;
  op.first = 0;
  op.count = count;
  return mt_canvas_batch_ops(b, dst, src, clear, shapes, &op, count > 0 ? 1 : 0, NULL, 0, NULL,
                             width, height);
}
/** Waits for the batch that last wrote a canvas texture, then copies its pixels out: the bitmap
 *  the CPU path reads is exactly what the GPU drew. */
int mt_tex_readback(CompBackend *b, int tex, void *dst, size_t stride) {
  MtBackend *m = impl_of(b);
  id<MTLTexture> t = mt_texture(m, tex);
  if (t == nil || dst == NULL) return 0;
  id<MTLCommandBuffer> cb = m.canvasWrites[@(tex)];
  if (cb != nil) {
    if (cb.status < MTLCommandBufferStatusCompleted) [cb waitUntilCompleted];
    [m.canvasWrites removeObjectForKey:@(tex)];
  }
  [t getBytes:dst bytesPerRow:stride fromRegion:MTLRegionMake2D(0, 0, t.width, t.height)
   mipmapLevel:0];
  return 1;
}

static const CompBackendVTable MT_VT = {
    mt_tex_create, mt_tex_upload, mt_tex_destroy, mt_pass_begin,
    mt_draw_quad, mt_fill_rect, mt_readback, mt_present, mt_destroy,
};

static CompBackend *mt_backend_with_layer(void *layer) {
  id<MTLDevice> device = MTLCreateSystemDefaultDevice();
  if (device == nil) return NULL;
  MtBackend *m = [[MtBackend alloc] init];
  m.device = device;
  if (mt_debug()) fprintf(stderr, "native: metal device=%s\n", [[device name] UTF8String]);
  m.queue = [device newCommandQueue];
  if (m.queue == nil) return NULL;
  NSError *error = nil;
  id<MTLLibrary> library = nil;
  if (native_quad_metallib_len > 0) {
    // The build compiled the shaders, so the first launch opens them instead of running the
    // compiler: this is what makes a freshly built app's first frame quick.
    dispatch_data_t data = dispatch_data_create(native_quad_metallib, native_quad_metallib_len, NULL,
                                                DISPATCH_DATA_DESTRUCTOR_DEFAULT);
    library = [device newLibraryWithData:data error:&error];
    if (mt_debug()) {
      fprintf(stderr, "native: metal library=precompiled %s\n", library != nil ? "opened" : "failed");
    }
    if (library == nil) {
      fprintf(stderr, "native: the precompiled Metal shaders did not load (%s); compiling them from source instead\n",
              error == nil ? "unknown error" : [[error description] UTF8String]);
    }
  } else {
    fprintf(stderr, "native: this build has no precompiled Metal shaders (the Metal toolchain was missing when it was built); compiling them when the app starts\n");
  }
  if (library == nil) {
    if (mt_debug()) fprintf(stderr, "native: metal library=source compiled at launch\n");
    error = nil;
    library = [device newLibraryWithSource:[NSString stringWithUTF8String:native_quad_shader_source]
                                   options:nil
                                     error:&error];
    if (library == nil) {
      fprintf(stderr, "native: the compositor's Metal shaders did not compile: %s\n",
              error == nil ? "unknown error" : [[error description] UTF8String]);
      return NULL;
    }
  }
  // Every pipeline the manifest names, from the descriptors the build captured: a captured
  // library holds every function the shaders declare, so the mask pass's function is there too.
  // The textures hold premultiplied alpha, so a quad's source is taken as it is.
  m.canvasLock = [[NSLock alloc] init];
  m.pipelines = [NSMutableArray arrayWithCapacity:NATIVE_SHADER_PIPELINE_COUNT];
  for (size_t i = 0; i < NATIVE_SHADER_PIPELINE_COUNT; i++) {
    MTLRenderPipelineDescriptor *pd = native_shader_descriptor(library, &kNativeShaderPipelines[i]);
    id<MTLRenderPipelineState> state = [device newRenderPipelineStateWithDescriptor:pd error:&error];
    if (state == nil) {
      fprintf(stderr, "native: the compositor's %s Metal pipeline did not build: %s\n",
              kNativeShaderPipelines[i].name,
              error == nil ? "unknown error" : [[error description] UTF8String]);
      return NULL;
    }
    [m.pipelines addObject:state];
  }
  int quad = native_shader_pipeline_index("quad");
  if (quad < 0) {
    fprintf(stderr, "native: shader_manifest.h has no quad pipeline\n");
    return NULL;
  }
  m.quadPipeline = m.pipelines[(NSUInteger)quad];
  int mask = native_shader_pipeline_index("mask");
  if (mask < 0) {
    fprintf(stderr, "native: shader_manifest.h has no mask pipeline\n");
    return NULL;
  }
  m.maskPipeline = m.pipelines[(NSUInteger)mask];
  int sdf = native_shader_pipeline_index("canvas_sdf");
  if (sdf >= 0) m.sdfPipeline = m.pipelines[(NSUInteger)sdf];
  int msLoad = native_shader_pipeline_index("canvas_ms_load");
  if (msLoad >= 0) m.msLoadPipeline = m.pipelines[(NSUInteger)msLoad];
  int stencil = native_shader_pipeline_index("canvas_stencil");
  if (stencil >= 0) m.pathPipeline = m.pipelines[(NSUInteger)stencil];
  int cover = native_shader_pipeline_index("canvas_cover");
  if (cover >= 0) m.coverPipeline = m.pipelines[(NSUInteger)cover];
  int coverGrad = native_shader_pipeline_index("canvas_cover_grad");
  if (coverGrad >= 0) m.coverGradPipeline = m.pipelines[(NSUInteger)coverGrad];
  // Each state is built from fresh descriptors: Metal snapshots a depth-stencil descriptor when it
  // makes the state, and a state that shared the mutable objects with another could take whichever
  // settings were written last.
  m.stencilNonzero = mt_stencil_state(m.device, MTLStencilOperationIncrementWrap,
                                      MTLStencilOperationDecrementWrap, MTLCompareFunctionAlways,
                                      0xff, 0x7f);
  m.stencilEvenodd = mt_stencil_state(m.device, MTLStencilOperationInvert, MTLStencilOperationInvert,
                                      MTLCompareFunctionAlways, 0xff, 0x01);
  m.stencilCover = mt_stencil_state(m.device, MTLStencilOperationZero, MTLStencilOperationZero,
                                    MTLCompareFunctionNotEqual, 0xff, 0x7f);
  m.textures = [NSMutableArray array];
  m.freeSlots = [NSMutableIndexSet indexSet];
  id<MTLTexture> white = mt_make_texture(m, 1, 1, MTLTextureUsageShaderRead);
  if (white == nil) return NULL;
  const unsigned char opaque_white[4] = {255, 255, 255, 255};
  [white replaceRegion:MTLRegionMake2D(0, 0, 1, 1) mipmapLevel:0 withBytes:opaque_white bytesPerRow:4];
  m.white = white;
  [m.textures addObject:white]; // texture 0 is the fill colour's source
  if (layer != NULL) m.layer = (__bridge CAMetalLayer *)layer;
  m.stageLock = [[NSCondition alloc] init];
  m.stages = [NSMutableArray array];
  m.presenterOn = layer != NULL && mt_presenter_on();
  if (m.presenterOn) {
    for (int i = 0; i < MT_STAGE_SLOTS; i++) [m.stages addObject:[[MtStage alloc] init]];
    [NSThread detachNewThreadSelector:@selector(presentLoop) toTarget:m withObject:nil];
  }
  CompBackend *b = (CompBackend *)calloc(1, sizeof(CompBackend));
  if (b == NULL) return NULL;
  b->vt = &MT_VT;
  b->impl = (__bridge_retained void *)m;
  return b;
}

/** Whether the backend hands each drawn frame to the presenter thread, which is where the wait
 *  for a drawable and the display happens: the thread that runs the page has no present to block
 *  on, so a frame loop can start each frame on the display's refresh. */
int mt_presenter_active(CompBackend *b) {
  if (b == NULL) return 0;
  MtBackend *m = impl_of(b);
  return m != nil && m.presenterOn;
}

CompBackend *comp_metal_backend(void) { return mt_backend_with_layer(NULL); }

CompBackend *comp_metal_backend_for_layer(void *layer) { return mt_backend_with_layer(layer); }
