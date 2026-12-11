// The Metal backend: textures as MTLTextures, every layer as one textured quad drawn with one
// pipeline, into a CAMetalLayer's drawable or an offscreen texture. It implements the same table
// software.c does, with the same pixels at an integer offset, so the Linux oracle and the Mac
// window path run the compositor's own code.

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <IOSurface/IOSurface.h>
#import <CoreVideo/CoreVideo.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "backend.h"
#include "metal.h"
#include "shader_manifest_metal.h"

// A quad's uniform block. It must match the shader's `Uniforms` byte for byte.
typedef struct {
  float m[16];     // source pixels -> device pixels, column-major
  float params[4]; // opacity, source width, source height, corner radius
  float view[2];   // device width, height
  float flags[2];  // MT_SAMPLE_* bits, then unused
  float tint[4];   // colour multiplied into the sample, white for a plain quad
  float blur[4];   // the blur pass: 1 along y (0 along x), the tap count, then unused
  float w[129];    // the blur pass's kernel, centre first (see shaders.metal)
  // The shader's Uniforms opens with a float4x4, so its size rounds up from 644 to 656 bytes;
  // a buffer that stops at the kernel's last weight fails Metal's validation and lets the
  // shader read past what the host declared.
  float tail[3];
} MTUniforms;
_Static_assert(sizeof(MTUniforms) == 656, "MTUniforms must match the shader's Uniforms");

// The colour matrix a backdrop filter's draw takes, matching BackdropColor in shaders.metal.
typedef struct {
  float row0[4], row1[4], row2[4], row3[4];
  float off[4];
  // The rounded clips the chunk sits inside, in the blurred texture's texels: x, y, w, h, then the
  // radius along each axis. A box of no width or height is unused.
  float clipBox[COMP_ROUND_CLIPS][4];
  float clipRadii[COMP_ROUND_CLIPS][4];
} MTBackdropColor;

// How a quad samples its texture: by default the nearest texel, which is the texel itself when
// the quad lands on whole device pixels at scale 1.
#define MT_SAMPLE_PREMULTIPLY 1 // the texels are straight alpha (a WebGL buffer): multiply it in
#define MT_SAMPLE_OPAQUE 2      // the texels' alpha is not the page's: every texel is opaque
#define MT_SAMPLE_LINEAR 4 // the quad scales or turns its texels: filter between them
#define MT_SAMPLE_TRACKED 8 // the host writes the texture itself: remember the frames reading it

#define MT_MAX_TEX 4096

// The textures one in-place blur size runs through. Kept on the backend keyed by the padded size,
// the downsample factor and the region, so the same filter reuses them frame after frame.
@interface MtBlurSet : NSObject
@property(nonatomic, strong) id<MTLTexture> fullA;
@property(nonatomic, strong) id<MTLTexture> fullB;
@property(nonatomic, strong) id<MTLTexture> smallA;
@property(nonatomic, strong) id<MTLTexture> smallB;
@property(nonatomic) int fullW, fullH, smallW, smallH, factorX, factorY, regionW, regionH, reach;
@end

@implementation MtBlurSet
@end

@interface MtBackend : NSObject
@property(nonatomic, strong) id<MTLDevice> device;
@property(nonatomic, strong) id<MTLCommandQueue> queue;
// Every pipeline shader_manifest.h names, in the manifest's order. A slot holds its pipeline
// once something has asked for it and NSNull until then: the quad pipeline every frame draws with
// is built at startup, and the rest when the first frame that uses them asks. Untyped: a slot
// that holds NSNull would not go in a typed array.
@property(nonatomic, strong) NSMutableArray *pipelines;
// The library the pipelines are built from, kept so one can be made on demand.
@property(nonatomic, strong) id<MTLLibrary> library;
// The manifest's "quad" pipeline, the one every layer draws with.
@property(nonatomic, strong) id<MTLRenderPipelineState> quadPipeline;
// The command buffer each canvas texture's last batch was drawn with, so a readback waits for it.
@property(nonatomic, strong) NSMutableDictionary *canvasWrites;
// The texture sets an in-place bitmap blur runs through (mt_blur_rgba), a few of them: a page that
// filters regions of more than one size every frame must not re-make them every call.
@property(nonatomic, strong) NSMutableArray *blurSets;
@property(nonatomic, strong) id<MTLTexture> white;
// A 1 by 1 transparent texture: the blur pipeline replaces the pixels it draws, so a quad of this
// over a viewport clears just that region of a larger pool texture (mt_tex_clear_region_cb).
@property(nonatomic, strong) id<MTLTexture> clearTex;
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
@property(nonatomic, strong) id<MTLCommandBuffer> commandBuffer;
@property(nonatomic, strong) id<MTLCommandBuffer> lastCommandBuffer;
@property(nonatomic, strong) id<MTLRenderCommandEncoder> encoder;
@property(nonatomic) int width;
@property(nonatomic) int height;
@property(nonatomic) int ownsTarget;
// The frame the window is drawing is the layer's drawable, unless `retained` asks for the picture
// below: that one is kept so a damaged frame can patch the frame the window shows. It is made on
// the first frame that needs it, and let go when damaged frames stop.
@property(nonatomic, strong) id<MTLTexture> picture;
@property(nonatomic) int pictureWidth;
@property(nonatomic) int pictureHeight;
// Whether `picture` holds the last frame presented, at that size, so a damaged frame can patch it.
@property(nonatomic) BOOL pictureValid;
// Whether the frame being drawn goes into the picture, and its end copies the picture to the
// layer's drawable.
@property(nonatomic) BOOL drawingPicture;
// Whether frames are drawn into the picture (see mt_layer_set_retained).
@property(nonatomic) BOOL retained;
// The window's frames, counting from one, so a present line names the frame it carried.
@property(nonatomic) int frameSeq;
@property(nonatomic) int framesPresented;
@property(nonatomic) int framesDropped;
@property(nonatomic) double drawableWaitMs;
@property(nonatomic) double drawableWaitMax;
// The last command buffer that sampled each MT_SAMPLE_TRACKED texture, by slot.
@property(nonatomic, strong) NSMutableDictionary *readers;
// The CVMetalTexture behind each slot filled from a CVPixelBuffer, kept alive while the texture
// table holds the MTLTexture.
@property(nonatomic, strong) NSMutableDictionary *cvTex;
// The cache the video frames are wrapped through, made on first use.
@property(nonatomic) CVMetalTextureCacheRef videoCache;
@end

/** The backend's state is all properties: the class carries no methods of its own. */
@implementation MtBackend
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

static int mt_present_picture(MtBackend *m);

static MtBackend *impl_of(CompBackend *b) {
  return (__bridge MtBackend *)b->impl;
}

/** One of the manifest's pipelines, built the first time a pass asks for it (defined below). */
static id<MTLRenderPipelineState> mt_pipeline_at(MtBackend *m, int at);
static id<MTLRenderPipelineState> mt_pipeline_named(MtBackend *m, const char *name);
static id<MTLTexture> mt_make_texture_mode(MtBackend *m, int w, int h, MTLTextureUsage usage,
                                           MTLStorageMode storage);
static int mt_present_stats(void);
static int mt_texture_colours(id<MTLTexture> tex);

static void mt_end_frame(MtBackend *m) {
  if (m.encoder != nil) {
    [m.encoder endEncoding];
    m.encoder = nil;
  }
  if (m.commandBuffer == nil) {
    m.drawingPicture = NO;
    m.drawable = nil;
    return;
  }
  id<MTLCommandBuffer> cb = m.commandBuffer;
  BOOL picture = m.drawingPicture;
  m.commandBuffer = nil;
  m.drawingPicture = NO;
  if (!picture && m.drawable != nil) [cb presentDrawable:m.drawable];
  if (picture) {
    // The picture is not a texture of the table: nothing may draw into it as `m.target` again.
    m.target = nil;
    m.ownsTarget = 0;
  }
  [cb commit];
  m.lastCommandBuffer = cb;
  m.drawable = nil;
  if (picture) {
    // The frame just drawn is the picture a damaged frame patches next, and the present copies it
    // to a drawable: the one full-screen pass a frame drawn into the picture pays.
    m.pictureValid = m.picture != nil;
    mt_present_picture(m);
  }
}

/** The picture the next frame that needs one draws into, at this size: made on first use, and
 *  remade when the window's size changes. Private memory keeps the device's framebuffer
 *  compression; NATIVE_PRESENT_STATS reads the pixels back, which only a shared texture allows. */
static id<MTLTexture> mt_picture_ensure(MtBackend *m, int w, int h) {
  if (w <= 0 || h <= 0) return nil;
  if (m.picture != nil && m.pictureWidth == w && m.pictureHeight == h) return m.picture;
  id<MTLTexture> t = mt_make_texture_mode(m, w, h,
                                          MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead,
                                          mt_present_stats() ? MTLStorageModeShared
                                                             : MTLStorageModePrivate);
  if (t == nil) return nil;
  m.picture = t;
  m.pictureWidth = w;
  m.pictureHeight = h;
  m.pictureValid = NO;
  return t;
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

/** Whether NATIVE_FRAME_TIMES asks for the present times too: how long a present waited for a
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

/** Whether the window's presents print their frame and wait counters. */
static int mt_presenter_debug(void) {
  const char *env = getenv("NATIVE_PRESENTER_DEBUG");
  return env != NULL && env[0] != 0 && env[0] != '0';
}

/** Whether NATIVE_PRESENT_STATS prints a line per presented frame: its size and how many colours
 *  it holds. A frame that painted nothing but the page's background is one colour, so a test that
 *  resizes a window past the display reads these lines to check the page keeps reaching it. Every
 *  frame is drawn into the retained picture while it is set, since a drawable's pixels can't be
 *  read back. */
static int mt_present_stats(void) {
  const char *env = getenv("NATIVE_PRESENT_STATS");
  return env != NULL && env[0] != 0 && env[0] != '0';
}

/** The distinct colours a presented frame holds, on a grid of samples: one for a frame that drew
 *  only its background. Answers -1 when the frame's pixels can't be read. */
static int mt_texture_colours(id<MTLTexture> tex) {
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

/** Whether a pass is open: a window pass into the drawable or the picture fails when the frame's
 *  target was refused, and no draw this frame did anything. */
int mt_pass_open(CompBackend *b) {
  if (b == NULL) return 0;
  MtBackend *m = impl_of(b);
  return m != nil && m.encoder != nil;
}

/** Whether the retained picture holds the last frame presented, at this size, for a damaged frame
 *  to patch. */
int mt_layer_picture_ready(CompBackend *b, int w, int h) {
  if (b == NULL) return 0;
  MtBackend *m = impl_of(b);
  if (m == nil) return 0;
  return m.pictureValid && m.pictureWidth == w && m.pictureHeight == h;
}

/** Marks the retained picture as no longer holding the frame the window shows: a frame drawn
 *  straight into a drawable leaves it behind, and no damaged frame may patch it afterwards. */
void mt_layer_picture_invalidate(CompBackend *b) {
  if (b == NULL) return;
  MtBackend *m = impl_of(b);
  if (m == nil) return;
  m.pictureValid = NO;
}

void mt_layer_set_retained(CompBackend *b, int on) {
  if (b == NULL) return;
  MtBackend *m = impl_of(b);
  if (m == nil) return;
  m.retained = on != 0;
}

int mt_layer_retained(CompBackend *b) {
  if (b == NULL) return 0;
  MtBackend *m = impl_of(b);
  return m != nil && (m.retained || mt_present_stats());
}

int mt_present_stats_on(void) { return mt_present_stats(); }

/** The picture the next whole frame draws into, at this size, for a renderer that draws the frame
 *  itself (the GPU scene): it marks the picture as being redrawn, so the present that follows is
 *  the one that makes it the frame a damaged frame patches. nil when the frame has no layer. */
id<MTLTexture> mt_layer_picture_begin(CompBackend *b, int w, int h) {
  MtBackend *m = impl_of(b);
  if (m == nil || m.layer == nil || w <= 0 || h <= 0) return nil;
  mt_end_frame(m);
  m.width = w;
  m.height = h;
  m.retained = YES;
  id<MTLTexture> t = mt_picture_ensure(m, w, h);
  if (t == nil) return nil;
  m.pictureValid = NO;
  return t;
}

/** The retained picture's texture, with no pass of ours opened, for another renderer to patch:
 *  the picture keeps its pixels and the present that follows copies it to a drawable. */
id<MTLTexture> mt_layer_picture_patch_texture(CompBackend *b, int w, int h) {
  if (b == NULL) return nil;
  MtBackend *m = impl_of(b);
  if (m == nil || m.layer == nil || w <= 0 || h <= 0) return nil;
  mt_end_frame(m);
  id<MTLTexture> t = mt_picture_ensure(m, w, h);
  if (t == nil) return nil;
  m.width = w;
  m.height = h;
  m.retained = YES;
  m.target = t;
  m.ownsTarget = 0;
  m.drawingPicture = YES;
  return t;
}

/** Copies the retained picture into a fresh drawable and presents it: what a frame drawn into the
 *  picture by another renderer needs before the page's next frame. */
int mt_layer_picture_present(CompBackend *b) {
  if (b == NULL) return 0;
  MtBackend *m = impl_of(b);
  if (m == nil) return 0;
  mt_end_frame(m);
  m.pictureValid = m.picture != nil;
  return mt_present_picture(m);
}

/** Opens a pass over the retained picture, keeping its pixels, for a damaged frame to draw its
 *  patch into: the backend's draws go into it, and its present copies the picture to a drawable. */
int mt_layer_picture_patch_begin(CompBackend *b, int w, int h) {
  if (b == NULL) return 0;
  MtBackend *m = impl_of(b);
  if (m == nil || m.layer == nil || w <= 0 || h <= 0) return 0;
  mt_end_frame(m);
  id<MTLTexture> t = mt_picture_ensure(m, w, h);
  if (t == nil) return 0;
  m.width = w;
  m.height = h;
  m.retained = YES;
  m.target = t;
  m.ownsTarget = 0;
  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = t;
  pass.colorAttachments[0].loadAction = MTLLoadActionLoad;
  pass.colorAttachments[0].storeAction = MTLStoreActionStore;
  m.commandBuffer = [m.queue commandBuffer];
  m.encoder = [m.commandBuffer renderCommandEncoderWithDescriptor:pass];
  m.drawingPicture = YES;
  if (m.encoder == nil) {
    m.commandBuffer = nil;
    m.drawingPicture = NO;
    return 0;
  }
  return 1;
}

/** Lets the retained picture go: the window changed size or closed, or damaged frames stopped, so
 *  the next frame that needs one makes it again. */
void mt_layer_picture_drop(CompBackend *b) {
  if (b == NULL) return;
  MtBackend *m = impl_of(b);
  if (m == nil) return;
  if (m.drawingPicture) mt_end_frame(m);
  m.picture = nil;
  m.pictureValid = NO;
  m.pictureWidth = 0;
  m.pictureHeight = 0;
}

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
  if (m == nil || m.surfaceEncoder == nil) return 0;
  id<MTLRenderPipelineState> pipeline = mt_pipeline_named(m, "mask");
  if (pipeline == nil) return 0;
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
  [m.surfaceEncoder setRenderPipelineState:pipeline];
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
  // A capability answer, not a build: the mask pipeline is compiled by the first mask that
  // actually draws (mt_draw_quad_masked), so a page without masks does not pay for it on its
  // first frame. Every frame asks this question on the full-compositor path.
  return native_shader_pipeline_index("mask") >= 0;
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
  if (m.encoder == nil) return 0;
  id<MTLRenderPipelineState> pipeline = mt_pipeline_named(m, "mask");
  id<MTLTexture> ct = mt_texture(m, content);
  id<MTLTexture> mt = mt_texture(m, mask);
  if (pipeline == nil || ct == nil || mt == nil || opacity <= 0.0f ||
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
  [m.encoder setRenderPipelineState:pipeline];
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

/** How far a Gaussian blur of `sigma` texels reaches on each side: three deviations, which is
 *  where the kernel's tail is under a thousandth of its peak. */
static int mt_blur_reach(double sigma) {
  if (!isfinite(sigma) || sigma <= 0.0) return 0;
  double reach = ceil(3.0 * sigma);
  return reach > 128.0 ? 128 : (int)reach;
}

/** Fills a blur pass's kernel: `taps` weights, the centre first, for `sigma` texels. The shader
 *  divides by their sum, so the scale here only has to be consistent. */
static void mt_blur_kernel(MTUniforms *u, double sigma, int taps) {
  if (taps < 0) taps = 0;
  if (taps > 128) taps = 128;
  double s = sigma > 0.0 ? sigma : 0.5;
  for (int i = 0; i <= taps; i++) {
    u->w[i] = (float)exp(-(double)(i * i) / (2.0 * s * s));
  }
}

/**
 * Blurs `src` into `dst` with a separable Gaussian: the horizontal pass writes `tmp`, the vertical
 * one `dst`. `sigma` is in texels; `taps` is how far each side of a texel the kernel reaches.
 * Answers 0 when the blur pipeline or one of the textures is missing.
 */
int mt_tex_blur(CompBackend *backend, id<MTLTexture> src, id<MTLTexture> tmp, id<MTLTexture> dst,
                double sigma, int taps) {
  if (backend == NULL) return 0;
  MtBackend *m = (__bridge MtBackend *)backend->impl;
  if (m == nil || src == nil || tmp == nil || dst == nil) return 0;
  id<MTLRenderPipelineState> pipeline = mt_pipeline_named(m, "blur");
  if (pipeline == nil) return 0;
  id<MTLCommandBuffer> cb = [m.queue commandBuffer];
  if (cb == nil) return 0;
  for (int pass = 0; pass < 2; pass++) {
    id<MTLTexture> from = pass == 0 ? src : tmp;
    id<MTLTexture> to = pass == 0 ? tmp : dst;
    MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
    rp.colorAttachments[0].texture = to;
    rp.colorAttachments[0].loadAction = MTLLoadActionClear;
    rp.colorAttachments[0].storeAction = MTLStoreActionStore;
    rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
    id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
    if (enc == nil) return 0;
    MTUniforms u;
    memset(&u, 0, sizeof(u));
    u.m[0] = 1.0f;
    u.m[5] = 1.0f;
    u.m[10] = 1.0f;
    u.m[15] = 1.0f;
    u.params[0] = 1.0f;
    u.params[1] = (float)from.width;
    u.params[2] = (float)from.height;
    u.view[0] = (float)to.width;
    u.view[1] = (float)to.height;
    u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
    u.blur[0] = pass == 0 ? 0.0f : 1.0f;
    u.blur[1] = (float)taps;
    u.blur[2] = (float)from.width;
    u.blur[3] = (float)from.height;
    mt_blur_kernel(&u, sigma, taps);
    [enc setRenderPipelineState:pipeline];
    [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
    [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
    [enc setFragmentTexture:from atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
    [enc endEncoding];
  }
  [cb commit];
  return 1;
}

/**
 * The same two passes on the caller's command buffer, so a filter group's layer is blurred inside
 * the frame that renders it (mt_tex_blur commits its own buffer, which would let the composite
 * draw run before the blur). The kernel is the blur pipeline's own, built on first use.
 */
int mt_tex_blur_cb(CompBackend *backend, id<MTLCommandBuffer> cb, id<MTLTexture> src,
                   id<MTLTexture> tmp, id<MTLTexture> dst, double sigma, int taps, int w,
                   int h) {
  if (backend == NULL || cb == nil) return 0;
  MtBackend *m = (__bridge MtBackend *)backend->impl;
  if (m == nil || src == nil || tmp == nil || dst == nil) return 0;
  id<MTLRenderPipelineState> pipeline = mt_pipeline_named(m, "blur");
  if (pipeline == nil) return 0;
  if (mt_blur_reach(sigma) > 128) return 0;
  if (taps < 0) taps = 0;
  if (taps > 128) taps = 128;
  // A pooled texture may be larger than the group: the passes cover only its top-left w by h
  // texels, so the work is the group's own extent, never the allocation's.
  int vw = w > 0 ? w : (int)src.width, vh = h > 0 ? h : (int)src.height;
  // The region must fit every texture the two passes touch.
  int maxW = (int)src.width, maxH = (int)src.height;
  if ((int)tmp.width < maxW) maxW = (int)tmp.width;
  if ((int)tmp.height < maxH) maxH = (int)tmp.height;
  if ((int)dst.width < maxW) maxW = (int)dst.width;
  if ((int)dst.height < maxH) maxH = (int)dst.height;
  if (vw > maxW) vw = maxW;
  if (vh > maxH) vh = maxH;
  if (vw <= 0 || vh <= 0) return 0;
  for (int pass = 0; pass < 2; pass++) {
    id<MTLTexture> from = pass == 0 ? src : tmp;
    id<MTLTexture> to = pass == 0 ? tmp : dst;
    MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
    rp.colorAttachments[0].texture = to;
    // The quad covers the whole region, so the pass replaces it without a clear of the rest.
    rp.colorAttachments[0].loadAction = MTLLoadActionLoad;
    rp.colorAttachments[0].storeAction = MTLStoreActionStore;
    id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
    if (enc == nil) return 0;
    [enc setViewport:(MTLViewport){0.0, 0.0, (double)vw, (double)vh, 0.0, 1.0}];
    MTUniforms u;
    memset(&u, 0, sizeof(u));
    u.m[0] = 1.0f;
    u.m[5] = 1.0f;
    u.m[10] = 1.0f;
    u.m[15] = 1.0f;
    u.params[0] = 1.0f;
    u.params[1] = (float)vw;
    u.params[2] = (float)vh;
    u.params[3] = (float)sigma;
    u.view[0] = (float)vw;
    u.view[1] = (float)vh;
    u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
    u.blur[0] = pass == 0 ? 0.0f : 1.0f;
    u.blur[1] = (float)taps;
    u.blur[2] = (float)from.width;
    u.blur[3] = (float)from.height;
    mt_blur_kernel(&u, sigma, taps);
    [enc setRenderPipelineState:pipeline];
    [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
    [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
    [enc setFragmentTexture:from atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
    [enc endEncoding];
  }
  return 1;
}

int mt_tex_clear_region_cb(CompBackend *backend, id<MTLCommandBuffer> cb, id<MTLTexture> tex,
                           int w, int h) {
  if (backend == NULL || cb == nil || tex == nil) return 0;
  MtBackend *m = (__bridge MtBackend *)backend->impl;
  if (m == nil) return 0;
  id<MTLRenderPipelineState> pipeline = mt_pipeline_named(m, "blur");
  if (pipeline == nil) return 0;
  if (w <= 0 || h <= 0) return 0;
  if (w > (int)tex.width) w = (int)tex.width;
  if (h > (int)tex.height) h = (int)tex.height;
  if (m.clearTex == nil) {
    MTLTextureDescriptor *td =
        [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                           width:1
                                                          height:1
                                                       mipmapped:NO];
    td.usage = MTLTextureUsageShaderRead;
    td.storageMode = MTLStorageModeShared;
    m.clearTex = [m.device newTextureWithDescriptor:td];
    if (m.clearTex == nil) return 0;
    const uint32_t zero = 0;
    [m.clearTex replaceRegion:MTLRegionMake2D(0, 0, 1, 1)
                  mipmapLevel:0
                    withBytes:&zero
                  bytesPerRow:4];
  }
  MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
  rp.colorAttachments[0].texture = tex;
  rp.colorAttachments[0].loadAction = MTLLoadActionLoad;
  rp.colorAttachments[0].storeAction = MTLStoreActionStore;
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
  if (enc == nil) return 0;
  [enc setViewport:(MTLViewport){0.0, 0.0, (double)w, (double)h, 0.0, 1.0}];
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  u.m[0] = 1.0f;
  u.m[5] = 1.0f;
  u.m[10] = 1.0f;
  u.m[15] = 1.0f;
  u.params[0] = 1.0f;
  u.params[1] = (float)w;
  u.params[2] = (float)h;
  u.view[0] = (float)w;
  u.view[1] = (float)h;
  u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
  u.blur[0] = 0.0f;
  u.blur[1] = 0.0f; // no taps: the pass returns its sample, and the source is transparent
  u.blur[2] = (float)w;
  u.blur[3] = (float)h;
  [enc setRenderPipelineState:pipeline];
  [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
  [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [enc setFragmentTexture:m.clearTex atIndex:0];
  [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  [enc endEncoding];
  return 1;
}

/** The texture set an in-place blur of `w` by `h` padded texels, downsampled by `f`, runs
 *  through: reused when the backend already holds one for this size and region, else made and
 *  zeroed here. Answers nil when a texture could not be made. */
static MtBlurSet *mt_blur_set(MtBackend *m, int w, int h, int fx, int fy, int sw, int sh,
                              int regionW, int regionH, int reach) {
  for (NSUInteger i = 0; i < m.blurSets.count; i++) {
    MtBlurSet *s = m.blurSets[i];
    if (s.fullW == w && s.fullH == h && s.factorX == fx && s.factorY == fy && s.smallW == sw &&
        s.smallH == sh && s.regionW == regionW && s.regionH == regionH && s.reach == reach) {
      if (i + 1 < m.blurSets.count) {
        [m.blurSets removeObjectAtIndex:i];
        [m.blurSets addObject:s]; // most recently used last
      }
      return s;
    }
  }
  uint32_t usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  MtBlurSet *s = [[MtBlurSet alloc] init];
  s.fullA = mt_make_texture(m, w, h, usage);
  s.fullB = mt_make_texture(m, w, h, usage);
  int resample = fx > 1 || fy > 1;
  s.smallA = resample ? mt_make_texture(m, sw, sh, usage) : nil;
  s.smallB = resample ? mt_make_texture(m, sw, sh, usage) : nil;
  s.fullW = w;
  s.fullH = h;
  s.smallW = sw;
  s.smallH = sh;
  s.factorX = fx;
  s.factorY = fy;
  s.regionW = regionW;
  s.regionH = regionH;
  s.reach = reach;
  if (s.fullA == nil || s.fullB == nil || (resample && (s.smallA == nil || s.smallB == nil))) {
    return nil;
  }
  // The ring around the region is transparent and stays that way: each blur uploads only the
  // region into the middle of fullA, so the texture is zeroed here, once, before anything on the
  // queue can run. (A queued clear would race the first CPU upload and could wipe the region.)
  unsigned char *zeros = (unsigned char *)calloc((size_t)w * (size_t)h, 4);
  if (zeros != NULL) {
    [s.fullA replaceRegion:MTLRegionMake2D(0, 0, (NSUInteger)w, (NSUInteger)h)
               mipmapLevel:0
                 withBytes:zeros
               bytesPerRow:(NSUInteger)w * 4];
    free(zeros);
  }
  if (m.blurSets == nil) m.blurSets = [NSMutableArray array];
  while (m.blurSets.count >= 4) [m.blurSets removeObjectAtIndex:0];
  [m.blurSets addObject:s];
  return s;
}

/** Draws `from` over all of `to` with the quad pipeline, filtered linearly: the resample a wide
 *  blur runs before and after its small pass. Answers 0 when the pass could not be encoded. */
static int mt_encode_resample(id<MTLCommandBuffer> cb, id<MTLTexture> from, id<MTLTexture> to,
                              id<MTLRenderPipelineState> pipeline) {
  if (cb == nil || from == nil || to == nil || pipeline == nil) return 0;
  MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
  rp.colorAttachments[0].texture = to;
  rp.colorAttachments[0].loadAction = MTLLoadActionClear;
  rp.colorAttachments[0].storeAction = MTLStoreActionStore;
  rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
  if (enc == nil) return 0;
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  // The quad is the source's own rectangle, so it has to be scaled to fill the target's.
  u.m[0] = (float)to.width / (float)from.width;
  u.m[5] = (float)to.height / (float)from.height;
  u.m[10] = 1.0f;
  u.m[15] = 1.0f;
  u.params[0] = 1.0f;
  u.params[1] = (float)from.width;
  u.params[2] = (float)from.height;
  u.view[0] = (float)to.width;
  u.view[1] = (float)to.height;
  u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
  u.flags[0] = (float)MT_SAMPLE_LINEAR;
  [enc setRenderPipelineState:pipeline];
  [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
  [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [enc setFragmentTexture:from atIndex:0];
  [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  [enc endEncoding];
  return 1;
}

/** One axis of the separable blur: `from` into `to`, with the backend's blur pipeline. */
static int mt_encode_blur(id<MTLCommandBuffer> cb, id<MTLTexture> from, id<MTLTexture> to,
                          id<MTLRenderPipelineState> pipeline, int vertical, double sigma,
                          int taps) {
  if (cb == nil || from == nil || to == nil || pipeline == nil) return 0;
  MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
  rp.colorAttachments[0].texture = to;
  rp.colorAttachments[0].loadAction = MTLLoadActionClear;
  rp.colorAttachments[0].storeAction = MTLStoreActionStore;
  rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
  if (enc == nil) return 0;
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  u.m[0] = 1.0f;
  u.m[5] = 1.0f;
  u.m[10] = 1.0f;
  u.m[15] = 1.0f;
  u.params[0] = 1.0f;
  u.params[1] = (float)from.width;
  u.params[2] = (float)from.height;
  u.view[0] = (float)to.width;
  u.view[1] = (float)to.height;
  u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
  u.blur[0] = vertical ? 1.0f : 0.0f;
  u.blur[1] = (float)taps; // zero for an axis with no blur: the pass copies its input
  u.blur[2] = (float)from.width; // the whole staged texture is the pass's region
  u.blur[3] = (float)from.height;
  mt_blur_kernel(&u, sigma, taps);
  [enc setRenderPipelineState:pipeline];
  [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
  [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [enc setFragmentTexture:from atIndex:0];
  [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  [enc endEncoding];
  return 1;
}

/**
 * Blurs a bitmap in place for a filter (see metal.h). The region is padded with the transparent
 * texels the portable kernel counts outside the buffer — a tap past the edge is a zero sample,
 * not a repeated edge texel — so the edge falloff matches it, and both axes run on the same
 * quad-and-blur pipelines the backdrop filter uses. A blur wide enough to have no detail left
 * below a texel runs on a resampled copy, made by successive halvings so every source texel
 * contributes (a single bilinear step by more than two would skip texels).
 */
int mt_blur_rgba(CompBackend *b, uint8_t *pixels, int w, int h, int stride, double sigmaX,
                 double sigmaY) {
  if (b == NULL || pixels == NULL || w <= 0 || h <= 0 || stride < w * 4) return 0;
  MtBackend *m = (__bridge MtBackend *)b->impl;
  if (m == nil) return 0;
  // The blur and quad pipelines are built on first use (README: lazy Metal pipelines).
  id<MTLRenderPipelineState> blur = mt_pipeline_named(m, "blur");
  if (blur == nil || m.quadPipeline == nil) return 0;
  if (!isfinite(sigmaX) || !isfinite(sigmaY)) return 0;
  if (sigmaX < 0.0) sigmaX = 0.0;
  if (sigmaY < 0.0) sigmaY = 0.0;
  // The portable kernel returns the pixels untouched for either: nothing to do here.
  if (sigmaX <= 0.3 && sigmaY <= 0.3) return 1;
  // The pass reaches three deviations each side, and the shader's tap loop stops at 128 texels:
  // a blur that wide runs on a copy the factor below makes small enough to fit.
  int fx = sigmaX >= 6.0 ? 2 : 1;
  int fy = sigmaY >= 6.0 ? 2 : 1;
  while (fx < 8 && ceil(3.0 * sigmaX / (double)fx) > 126.0) fx <<= 1;
  while (fy < 8 && ceil(3.0 * sigmaY / (double)fy) > 126.0) fy <<= 1;
  if (ceil(3.0 * sigmaX / (double)fx) > 128.0 || ceil(3.0 * sigmaY / (double)fy) > 128.0) return 0;
  if (fx > 1 && w < 16) return 0;
  if (fy > 1 && h < 16) return 0;
  // NATIVE_SVG_BLUR_FACTOR overrides the downsample, the A/B for the pixel cost of a wider one.
  // The same value is the factor the sigma is divided by and the shrink the halvings make, so it
  // is rounded to a power of two: 3..7 mean 4, 8 means 8.
  const char *factor = getenv("NATIVE_SVG_BLUR_FACTOR");
  if (factor != NULL && factor[0] >= '1' && factor[0] <= '8' && factor[1] == 0) {
    int want = factor[0] - '0', eff = 1;
    while (eff * 2 <= want) eff *= 2;
    if (ceil(3.0 * sigmaX / (double)eff) <= 128.0 && ceil(3.0 * sigmaY / (double)eff) <= 128.0) {
      fx = fy = eff;
    }
  }
  int sx = (int)ceil(3.0 * sigmaX / (double)fx);
  int sy = (int)ceil(3.0 * sigmaY / (double)fy);
  // The padding is the small pass's reach in full texels: the ring each blur counts as zero is
  // the same width at either scale.
  int pad = (sx > sy ? sx : sy) * (fx > fy ? fx : fy);
  // Each dimension is rounded up to a multiple of its factor, so every halving is an exact 2 by 2
  // average: a last step of less than two would alias the fine content the blur is hiding.
  long long pw0 = (long long)w + 2LL * (long long)pad;
  long long ph0 = (long long)h + 2LL * (long long)pad;
  int pw = (int)(((pw0 + fx - 1) / fx) * fx);
  int ph = (int)(((ph0 + fy - 1) / fy) * fy);
  if (pw <= 0 || ph <= 0 || (long long)pw * ph > 16LL * 1024LL * 1024LL) return 0;
  uint32_t usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  id<MTLTexture> fullA = mt_make_texture(m, (int)pw, (int)ph, usage);
  id<MTLTexture> fullB = mt_make_texture(m, (int)pw, (int)ph, usage);
  if (fullA == nil || fullB == nil) return 0;
  int stats = getenv("NATIVE_SVG_FILTER_STATS") != NULL;
  struct timespec t0, t1, t2, t3;
  if (stats) clock_gettime(CLOCK_MONOTONIC, &t0);
  // The whole texture is zeroed first, then the region goes in: everything outside the region is
  // the transparent padding the portable kernel counts outside the buffer, including the strip
  // the rounding to a multiple of the factor added at the right and bottom.
  unsigned char *zeros = (unsigned char *)calloc((size_t)pw * (size_t)ph, 4);
  if (zeros == NULL) return 0;
  [fullA replaceRegion:MTLRegionMake2D(0, 0, (NSUInteger)pw, (NSUInteger)ph)
           mipmapLevel:0
             withBytes:zeros
           bytesPerRow:(NSUInteger)pw * 4];
  free(zeros);
  [fullA replaceRegion:MTLRegionMake2D((NSUInteger)pad, (NSUInteger)pad, (NSUInteger)w,
                                       (NSUInteger)h)
           mipmapLevel:0
             withBytes:pixels
           bytesPerRow:(NSUInteger)stride];
  if (stats) clock_gettime(CLOCK_MONOTONIC, &t1);
  id<MTLCommandBuffer> cb = [m.queue commandBuffer];
  if (cb == nil) return 0;
  // Halve each axis until it reaches its factor: every step averages a 2 by 2 block, so no
  // source texel is skipped however wide the blur is.
  int stepsX = 0, stepsY = 0;
  for (int f = fx; f > 1; f >>= 1) stepsX++;
  for (int f = fy; f > 1; f >>= 1) stepsY++;
  int steps = stepsX > stepsY ? stepsX : stepsY;
  id<MTLTexture> chain[4];
  chain[0] = fullA;
  int cw = (int)pw, ch = (int)ph;
  int ok = 1;
  for (int s = 1; s <= steps && ok; s++) {
    cw = s <= stepsX ? (cw + 1) / 2 : cw;
    ch = s <= stepsY ? (ch + 1) / 2 : ch;
    chain[s] = mt_make_texture(m, cw, ch, usage);
    if (chain[s] == nil) { ok = 0; break; }
    if (!mt_encode_resample(cb, chain[s - 1], chain[s], m.quadPipeline)) ok = 0;
  }
  id<MTLTexture> result = nil;
  id<MTLTexture> small = steps > 0 ? chain[steps] : fullA;
  if (ok && steps > 0) {
    id<MTLTexture> tmp = mt_make_texture(m, cw, ch, usage);
    if (tmp == nil) ok = 0;
    else if (!mt_encode_blur(cb, small, tmp, blur, 0, sigmaX / (double)fx,
                             mt_blur_reach(sigmaX / (double)fx)) ||
             !mt_encode_blur(cb, tmp, small, blur, 1, sigmaY / (double)fy,
                             mt_blur_reach(sigmaY / (double)fy)) ||
             !mt_encode_resample(cb, small, fullB, m.quadPipeline))
      ok = 0;
    result = fullB;
  } else if (ok) {
    if (!mt_encode_blur(cb, fullA, fullB, blur, 0, sigmaX, mt_blur_reach(sigmaX)) ||
        !mt_encode_blur(cb, fullB, fullA, blur, 1, sigmaY, mt_blur_reach(sigmaY)))
      ok = 0;
    result = fullA;
  }
  if (!ok) return 0;
  [cb commit];
  [cb waitUntilCompleted];
  if (stats) clock_gettime(CLOCK_MONOTONIC, &t2);
  if (cb.status != MTLCommandBufferStatusCompleted) return 0;
  [result getBytes:pixels
       bytesPerRow:(NSUInteger)stride
        fromRegion:MTLRegionMake2D((NSUInteger)pad, (NSUInteger)pad, (NSUInteger)w,
                                   (NSUInteger)h)
       mipmapLevel:0];
  if (stats) {
    clock_gettime(CLOCK_MONOTONIC, &t3);
    double stage_ms = (double)(t1.tv_sec - t0.tv_sec) * 1e3 + (double)(t1.tv_nsec - t0.tv_nsec) / 1e6;
    double gpu_ms = (double)(t2.tv_sec - t1.tv_sec) * 1e3 + (double)(t2.tv_nsec - t1.tv_nsec) / 1e6;
    double read_ms = (double)(t3.tv_sec - t2.tv_sec) * 1e3 + (double)(t3.tv_nsec - t2.tv_nsec) / 1e6;
    fprintf(stderr, "native: blur stages %dx%d factor %dx%d pad %d stage %.2f gpu %.2f read %.2f ms\n",
            w, h, fx, fy, pad, stage_ms, gpu_ms, read_ms);
  }
  return 1;
}

/** Ends the pass a frame is drawing into and commits what it has drawn, leaving the target's
 *  pixels in place for the next thing that reads them. Assumes `target` is the pass's texture. */
static id<MTLCommandBuffer> mt_pass_cut(MtBackend *m) {
  if (m.encoder != nil) {
    [m.encoder endEncoding];
    m.encoder = nil;
  }
  id<MTLCommandBuffer> cb = m.commandBuffer;
  if (cb != nil) [cb commit];
  m.commandBuffer = nil;
  return cb;
}

/** Starts a new pass over the target the last one drew into, keeping its pixels: what a backdrop
 *  filter needs, since it reads the frame under the box it is about to cover. */
static void mt_pass_resume(MtBackend *m) {
  id<MTLTexture> target = m.target;
  if (target == nil) return;
  m.commandBuffer = [m.queue commandBuffer];
  MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
  rp.colorAttachments[0].texture = target;
  rp.colorAttachments[0].loadAction = MTLLoadActionLoad;
  rp.colorAttachments[0].storeAction = MTLStoreActionStore;
  m.encoder = [m.commandBuffer renderCommandEncoderWithDescriptor:rp];
}

/** Fills the colour change a backdrop pass applies from a 4x5 matrix on straight colour; NULL is
 *  the identity. */
static void mt_backdrop_color(MTBackdropColor *cm, const double *color) {
  memset(cm, 0, sizeof(*cm));
  if (color == NULL) {
    cm->row0[0] = cm->row1[1] = cm->row2[2] = cm->row3[3] = 1.0f;
    return;
  }
  for (int row = 0; row < 4; row++) {
    float *dstrow = row == 0 ? cm->row0 : row == 1 ? cm->row1 : row == 2 ? cm->row2 : cm->row3;
    for (int k = 0; k < 4; k++) dstrow[k] = (float)color[row * 5 + k];
    // filter_matrix's offsets are already fractions of full scale (color_matrix multiplies its
    // m[4] by 255), so they go to the shader as they are; dividing again made invert(1) and
    // contrast(0) render nearly black.
    cm->off[row] = (float)color[row * 5 + 4];
  }
}

/** Blurs `rect` of the pass's target in place and draws the result back over `rect`, for a
 *  backdrop filter: the caller has drawn what is behind the element and will draw the element
 *  over it afterwards. `sigma` is in device pixels, `taps` how far each side the kernel reaches,
 *  `radius` rounds the drawn result's corners. Answers 0 when it could not, so the caller can
 *  present the frame the flat way instead. */
int mt_backdrop_blur(CompBackend *b, CompRect rect, const CompRect *clip,
                     const CompRoundClip *rounds, int nrounds, const double *pre_color,
                     float sigma, int taps, float radius, const double *color) {
  if (b == NULL || rect.w <= 0 || rect.h <= 0) return 0;
  MtBackend *m = impl_of(b);
  if (m.encoder == nil || m.target == nil) return 0;
  id<MTLTexture> target = m.target;
  int tw = m.width, th = m.height;
  // A chain with no blur op has nothing for the kernel to do: a colour-only backdrop draws the
  // pixels behind the box as they are, and running a Gaussian over them anyway softened the box's
  // edge with a blur the page never asked for.
  int do_blur = sigma > 0.0f;
  // A big blur has no detail left to keep, so it runs on a smaller texture: the region is drawn
  // down by `f`, blurred there with a proportionally small sigma, and drawn back up when composited.
  int f = (int)ceil((double)sigma / 2.0);
  if (f < 1) f = 1;
  if (f > 8) f = 8;
  if (f > rect.w) f = rect.w;
  if (f > rect.h) f = rect.h;
  int sw = rect.w / f > 0 ? rect.w / f : 1;
  int sh = rect.h / f > 0 ? rect.h / f : 1;
  uint32_t usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  id<MTLTexture> src = mt_make_texture(m, rect.w, rect.h, usage);
  id<MTLTexture> small = f > 1 ? mt_make_texture(m, sw, sh, usage) : nil;
  id<MTLTexture> tmp = mt_make_texture(m, sw, sh, usage);
  id<MTLTexture> dst = mt_make_texture(m, sw, sh, usage);
  if (src == nil || tmp == nil || dst == nil || (f > 1 && small == nil)) return 0;
  // The frame so far goes to the queue first, so the copy below reads it rather than a blank.
  mt_pass_cut(m);
  id<MTLCommandBuffer> copy = [m.queue commandBuffer];
  if (copy == nil) {
    mt_pass_resume(m);
    return 0;
  }
  id<MTLBlitCommandEncoder> blit = [copy blitCommandEncoder];
  if (blit == nil) {
    mt_pass_resume(m);
    return 0;
  }
  [blit copyFromTexture:target sourceSlice:0 sourceLevel:0
           sourceOrigin:MTLOriginMake((NSUInteger)rect.x, (NSUInteger)rect.y, 0)
             sourceSize:MTLSizeMake((NSUInteger)rect.w, (NSUInteger)rect.h, 1)
              toTexture:src destinationSlice:0 destinationLevel:0
     destinationOrigin:MTLOriginMake(0, 0, 0)];
  [blit endEncoding];
  [copy commit];
  id<MTLTexture> from = src;
  if (pre_color != NULL) {
    // The chain names this colour step before its blur, and CSS applies filter functions in order:
    // colour the region the blur is about to spread rather than the blurred result, which is a
    // different picture wherever the backdrop has a gradient or an edge.
    id<MTLRenderPipelineState> backdrop = mt_pipeline_named(m, "backdrop");
    if (backdrop == nil) {
      mt_pass_resume(m);
      return 0;
    }
    id<MTLTexture> pre = mt_make_texture(m, rect.w, rect.h, usage);
    id<MTLCommandBuffer> cb = pre != nil ? [m.queue commandBuffer] : nil;
    if (cb == nil) {
      mt_pass_resume(m);
      return 0;
    }
    MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
    rp.colorAttachments[0].texture = pre;
    rp.colorAttachments[0].loadAction = MTLLoadActionClear;
    rp.colorAttachments[0].storeAction = MTLStoreActionStore;
    rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
    id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
    if (enc == nil) {
      mt_pass_resume(m);
      return 0;
    }
    MTUniforms pu;
    memset(&pu, 0, sizeof(pu));
    pu.m[0] = 1.0f;
    pu.m[5] = 1.0f;
    pu.m[10] = 1.0f;
    pu.m[15] = 1.0f;
    pu.params[0] = 1.0f;
    pu.params[1] = (float)rect.w;
    pu.params[2] = (float)rect.h;
    pu.view[0] = (float)rect.w;
    pu.view[1] = (float)rect.h;
    pu.tint[0] = pu.tint[1] = pu.tint[2] = pu.tint[3] = 1.0f;
    MTBackdropColor pcm;
    mt_backdrop_color(&pcm, pre_color);
    [enc setRenderPipelineState:backdrop];
    [enc setVertexBytes:&pu length:sizeof(pu) atIndex:0];
    [enc setFragmentBytes:&pu length:sizeof(pu) atIndex:0];
    [enc setFragmentBytes:&pcm length:sizeof(pcm) atIndex:1];
    [enc setFragmentTexture:src atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
    [enc endEncoding];
    [cb commit];
    from = pre;
  }
  if (f > 1) {
    // One quad draws the region into the smaller texture with linear sampling.
    id<MTLCommandBuffer> cb = [m.queue commandBuffer];
    if (cb == nil) {
      mt_pass_resume(m);
      return 0;
    }
    MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
    rp.colorAttachments[0].texture = small;
    rp.colorAttachments[0].loadAction = MTLLoadActionClear;
    rp.colorAttachments[0].storeAction = MTLStoreActionStore;
    rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
    id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
    if (enc == nil) {
      mt_pass_resume(m);
      return 0;
    }
    MTUniforms du;
    memset(&du, 0, sizeof(du));
    du.m[0] = (float)sw / (float)rect.w;
    du.m[5] = (float)sh / (float)rect.h;
    du.m[10] = 1.0f;
    du.m[15] = 1.0f;
    du.params[0] = 1.0f;
    du.params[1] = (float)rect.w;
    du.params[2] = (float)rect.h;
    du.view[0] = (float)sw;
    du.view[1] = (float)sh;
    du.tint[0] = du.tint[1] = du.tint[2] = du.tint[3] = 1.0f;
    du.flags[0] = (float)MT_SAMPLE_LINEAR;
    [enc setRenderPipelineState:m.quadPipeline];
    [enc setVertexBytes:&du length:sizeof(du) atIndex:0];
    [enc setFragmentBytes:&du length:sizeof(du) atIndex:0];
    // Whatever the pass so far has produced: the copied region, or the colour pass over it.
    [enc setFragmentTexture:from atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
    [enc endEncoding];
    [cb commit];
    from = small;
  }
  // The kernel runs in the small texture's texels, so its reach is a fraction of the caller's.
  if (do_blur) {
    int smallTaps = (int)ceil(3.0 * (double)sigma / (double)f);
    if (taps > smallTaps) taps = smallTaps;
    if (taps < 1) taps = 1;
    if (!mt_tex_blur(b, from, tmp, dst, (double)sigma / (double)f, taps)) {
      mt_pass_resume(m);
      return 0;
    }
  }
  // A pass of its own over the same target, loading the pixels the cut left.
  mt_pass_resume(m);
  if (m.encoder == nil) return 0;
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  u.m[0] = (float)rect.w / (float)sw;
  u.m[5] = (float)rect.h / (float)sh;
  u.m[10] = 1.0f;
  u.m[12] = (float)rect.x;
  u.m[13] = (float)rect.y;
  u.m[15] = 1.0f;
  u.params[0] = 1.0f;
  u.params[1] = (float)sw;
  u.params[2] = (float)sh;
  // The corner radius is a device-pixel length; the source here is the small texture, whose x and y
  // scales differ when the box is not square, so each axis has its own radius.
  u.params[3] = radius > 0.0f ? radius * (float)sw / (float)rect.w : 0.0f;
  u.flags[0] = radius > 0.0f ? radius * (float)sh / (float)rect.h : 0.0f;
  u.view[0] = (float)tw;
  u.view[1] = (float)th;
  u.tint[0] = u.tint[1] = u.tint[2] = u.tint[3] = 1.0f;
  MTBackdropColor cm;
  mt_backdrop_color(&cm, color);
  // An ancestor's rounded clip cuts the result with its corners, as it cuts the element drawn over
  // it: the clip is in device pixels, the drawn quad covers `rect`, so each length scales by the
  // small texture's rate on its own axis.
  for (int i = 0; i < COMP_ROUND_CLIPS; i++) {
    cm.clipBox[i][2] = cm.clipBox[i][3] = 0.0f;
  }
  for (int i = 0; rounds != NULL && i < nrounds && i < COMP_ROUND_CLIPS; i++) {
    const CompRoundClip *rc = &rounds[i];
    cm.clipBox[i][0] = (rc->x - (float)rect.x) * (float)sw / (float)rect.w;
    cm.clipBox[i][1] = (rc->y - (float)rect.y) * (float)sh / (float)rect.h;
    cm.clipBox[i][2] = rc->w * (float)sw / (float)rect.w;
    cm.clipBox[i][3] = rc->h * (float)sh / (float)rect.h;
    cm.clipRadii[i][0] = rc->r * (float)sw / (float)rect.w;
    cm.clipRadii[i][1] = rc->r * (float)sh / (float)rect.h;
  }
  id<MTLRenderPipelineState> backdrop = mt_pipeline_named(m, "backdrop");
  [m.encoder setRenderPipelineState:backdrop != nil ? backdrop : m.quadPipeline];
  [m.encoder setVertexBytes:&u length:sizeof(u) atIndex:0];
  [m.encoder setFragmentBytes:&u length:sizeof(u) atIndex:0];
  [m.encoder setFragmentBytes:&cm length:sizeof(cm) atIndex:1];
  [m.encoder setFragmentTexture:(do_blur ? dst : from) atIndex:0];
  MTLScissorRect scissor = {(NSUInteger)rect.x, (NSUInteger)rect.y, (NSUInteger)rect.w,
                            (NSUInteger)rect.h};
  if (clip != NULL) {
    // A clip the chunk sits inside (an ancestor's overflow, beyond the element's own shape) cuts
    // the result: the filtered pixels never show outside it.
    int cx0 = clip->x > rect.x ? clip->x : rect.x;
    int cy0 = clip->y > rect.y ? clip->y : rect.y;
    int cx1 = clip->x + clip->w < rect.x + rect.w ? clip->x + clip->w : rect.x + rect.w;
    int cy1 = clip->y + clip->h < rect.y + rect.h ? clip->y + clip->h : rect.y + rect.h;
    if (cx1 <= cx0 || cy1 <= cy0) return 1;
    scissor = (MTLScissorRect){(NSUInteger)cx0, (NSUInteger)cy0, (NSUInteger)(cx1 - cx0),
                               (NSUInteger)(cy1 - cy0)};
  }
  [m.encoder setScissorRect:scissor];
  [m.encoder drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  return 1;
}

/** Copies the retained picture into a fresh drawable and presents it: the one full-screen pass a
 *  frame drawn into the picture pays, and the place the window waits for the display. Answers 1
 *  when the frame reached a drawable. */
static int mt_present_picture(MtBackend *m) {
  id<MTLTexture> tex = m.picture;
  if (m.layer == nil || tex == nil) return 0;
  double started = CACurrentMediaTime() * 1000.0;
  id<CAMetalDrawable> d = [m.layer nextDrawable];
  double waited = CACurrentMediaTime() * 1000.0 - started;
  if (d == nil) {
    if (mt_present_stats()) fprintf(stderr, "native: present drop %dx%d drawable=none\n",
                                    (int)tex.width, (int)tex.height);
    m.framesDropped++;
    return 0;
  }
  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = d.texture;
  pass.colorAttachments[0].loadAction = MTLLoadActionClear;
  pass.colorAttachments[0].storeAction = MTLStoreActionStore;
  pass.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 1.0);
  id<MTLCommandBuffer> cb = [m.queue commandBuffer];
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
  if (enc == nil) return 0;
  MTUniforms u;
  memset(&u, 0, sizeof(u));
  double sw = (double)tex.width, sh = (double)tex.height;
  // The picture is the whole frame at the device scale, so the quad covers the drawable one to one.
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
  [enc setFragmentTexture:tex atIndex:0];
  [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
  [enc endEncoding];
  if (mt_frame_times()) {
    fprintf(stderr, "native: frame %d draw ca=%.3f\n", m.frameSeq, CACurrentMediaTime() * 1000.0);
  }
  if (mt_present_stats()) {
    // The handler runs on the CPU while the next frame may already be drawing into the picture, so
    // it must not read the picture: this command buffer copies the frame into a texture of its own,
    // the handler keeps that texture alive, and the count is this frame's pixels alone.
    id<MTLTexture> frame = mt_make_texture_mode(m, (int)tex.width, (int)tex.height,
                                                MTLTextureUsageShaderRead, MTLStorageModeShared);
    id<MTLBlitCommandEncoder> blit = frame != nil ? [cb blitCommandEncoder] : nil;
    if (blit != nil) {
      [blit copyFromTexture:tex sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0, 0, 0)
                sourceSize:MTLSizeMake(tex.width, tex.height, 1)
                 toTexture:frame destinationSlice:0 destinationLevel:0
          destinationOrigin:MTLOriginMake(0, 0, 0)];
      [blit endEncoding];
      [cb addCompletedHandler:^(id<MTLCommandBuffer> done) {
        if (done.status == MTLCommandBufferStatusCompleted) {
          fprintf(stderr, "native: present %dx%d colours=%d\n", (int)frame.width,
                  (int)frame.height, mt_texture_colours(frame));
        }
      }];
    }
  }
  [cb presentDrawable:d];
  [cb commit];
  m.lastCommandBuffer = cb;
  if (mt_frame_times()) {
    fprintf(stderr, "native: frame %d present wait=%.3f acquire=%.3f commit=%.3f\n", m.frameSeq,
            waited, started + waited, CACurrentMediaTime() * 1000.0);
  }
  m.framesPresented++;
  m.drawableWaitMs += waited;
  if (waited > m.drawableWaitMax) m.drawableWaitMax = waited;
  if (mt_presenter_debug() && m.framesPresented % 30 == 0) {
    fprintf(stderr, "native: presenter frames=%d dropped=%d drawable-wait=%.1f ms/frame max=%.1f\n",
            m.framesPresented, m.framesDropped, m.drawableWaitMs / (double)m.framesPresented,
            m.drawableWaitMax);
  }
  return 1;
}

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
  [m.cvTex removeObjectForKey:@(tex)];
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
  m.frameSeq++;
  if (target >= 0) {
    tex = mt_texture(m, target);
    m.ownsTarget = 0;
  } else if (m.layer != nil && (m.retained || mt_present_stats())) {
    // The frame is drawn into the retained picture instead: a damaged frame patches it, and the
    // present copies it to the drawable. NATIVE_PRESENT_STATS reads it back, so it takes this
    // path too: a drawable's pixels can't be read.
    tex = mt_picture_ensure(m, w, h);
    if (tex == nil) return;
    m.drawingPicture = YES;
    m.pictureValid = NO;
    m.ownsTarget = 0;
  } else if (m.layer != nil) {
    // The frame is drawn straight into the drawable: no full-screen copy and no picture of ours.
    // The wait for a drawable is this thread's to pay.
    double started = CACurrentMediaTime() * 1000.0;
    m.drawable = [m.layer nextDrawable];
    double waited = CACurrentMediaTime() * 1000.0 - started;
    if (m.drawable == nil) {
      m.framesDropped++;
      return;
    }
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
    tex = m.drawable.texture;
    m.ownsTarget = 0;
    // This frame is not in the picture: a damaged frame after it has nothing to patch.
    m.pictureValid = NO;
  } else {
    tex = mt_make_texture(m, w, h, MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead);
    m.ownsTarget = 1;
  }
  if (tex == nil) return;
  m.target = tex;
  if (mt_debug()) {
    fprintf(stderr, "native: metal pass target=%p %dx%d storage=%d draws=%s\n",
            (__bridge void *)tex, w, h, (int)tex.storageMode,
            m.drawingPicture ? "picture" : (m.layer != nil ? "drawable" : "offscreen"));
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
  m.picture = nil; // the window is going away, and with it the picture
  if (m.videoCache != NULL) {
    CVMetalTextureCacheFlush(m.videoCache, 0);
    CFRelease(m.videoCache);
    m.videoCache = NULL;
  }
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

/** A texture over a CVPixelBuffer's BGRA frame, through a CVMetalTextureCache: the video path's
 *  zero-copy wrap. The CVMetalTexture is kept until the slot is destroyed, so the buffer stays
 *  alive while a frame samples it. */
int mt_tex_wrap_cv_pixelbuffer(CompBackend *b, void *pixelBuffer, int *w, int *h) {
  MtBackend *m = impl_of(b);
  if (m == nil || pixelBuffer == NULL) return -1;
  CVPixelBufferRef pb = (CVPixelBufferRef)pixelBuffer;
  if (m.videoCache == NULL) {
    CVMetalTextureCacheRef made = NULL;
    if (CVMetalTextureCacheCreate(kCFAllocatorDefault, NULL, m.device, NULL, &made) !=
            kCVReturnSuccess || made == NULL) {
      return -1;
    }
    m.videoCache = made;
  }
  size_t tw = CVPixelBufferGetWidth(pb), th = CVPixelBufferGetHeight(pb);
  CVMetalTextureRef cv = NULL;
  if (CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, m.videoCache, pb, NULL,
                                                MTLPixelFormatBGRA8Unorm, tw, th, 0, &cv) !=
          kCVReturnSuccess || cv == NULL) {
    return -1;
  }
  id<MTLTexture> t = CVMetalTextureGetTexture(cv);
  if (t == nil) { CFRelease(cv); return -1; }
  int slot = mt_tex_slot(m, t);
  if (slot < 0) { CFRelease(cv); return -1; }
  if (m.cvTex == nil) m.cvTex = [NSMutableDictionary dictionary];
  m.cvTex[@(slot)] = (__bridge id)cv;
  CFRelease(cv);
  if (w != NULL) *w = (int)tw;
  if (h != NULL) *h = (int)th;
  return slot;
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
int mt_canvas_batch(CompBackend *b, int dst, int src, int clear, const MtSdfShape *shapes, int count,
                    int width, int height) {
  MtBackend *m = impl_of(b);
  id<MTLTexture> d = mt_texture(m, dst);
  if (d == nil || width <= 0 || height <= 0) return 0;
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
  // With nothing to copy from and no clear, the texture already holds the canvas's pixels: the
  // caller wrote them in.
  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = d;
  pass.colorAttachments[0].loadAction = clear ? MTLLoadActionClear : MTLLoadActionLoad;
  pass.colorAttachments[0].storeAction = MTLStoreActionStore;
  pass.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
  id<MTLRenderPipelineState> sdf = count > 0 ? mt_pipeline_named(m, "canvas_sdf") : nil;
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:pass];
  if (count > 0 && sdf == nil) {
    // No pipeline for the shapes: the caller draws them on the CPU instead.
    [enc endEncoding];
    return 0;
  }
  if (count > 0) {
    id<MTLBuffer> buffer = [m.device newBufferWithBytes:shapes
                                                 length:(NSUInteger)count * sizeof(MtSdfShape)
                                                options:MTLResourceStorageModeShared];
    float view[2] = {(float)width, (float)height};
    [enc setRenderPipelineState:sdf];
    [enc setVertexBuffer:buffer offset:0 atIndex:0];
    [enc setVertexBytes:view length:sizeof(view) atIndex:1];
    [enc setFragmentBuffer:buffer offset:0 atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:(NSUInteger)count * 6];
  }
  [enc endEncoding];
  [cb commit];
  // A readback has to wait for this work; a later frame samples the texture after it, because a
  // queue runs committed command buffers in order.
  if (m.canvasWrites == nil) m.canvasWrites = [NSMutableDictionary dictionary];
  m.canvasWrites[@(dst)] = cb;
  return 1;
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
    mt_draw_quad, mt_backdrop_blur, mt_fill_rect, mt_readback, mt_present, mt_destroy,
};

/** One of the manifest's pipelines, built the first time a frame asks for it. A nil answer means
 *  the manifest has no such pipeline or the GPU refused it, and the caller falls back to the CPU
 *  path that pass has. */
static id<MTLRenderPipelineState> mt_pipeline_at(MtBackend *m, int at) {
  @synchronized (m) {
    if (at < 0 || (NSUInteger)at >= m.pipelines.count) return nil;
    id slot = m.pipelines[(NSUInteger)at];
    if (slot != [NSNull null]) return slot;
    if (m.library == nil) return nil;
    NSError *error = nil;
    MTLRenderPipelineDescriptor *pd = native_shader_descriptor(m.library, &kNativeShaderPipelines[at]);
    id<MTLRenderPipelineState> state = [m.device newRenderPipelineStateWithDescriptor:pd error:&error];
    if (state == nil) {
      fprintf(stderr, "native: the compositor's %s Metal pipeline did not build (%s)\n",
              kNativeShaderPipelines[at].name,
              error == nil ? "unknown error" : [[error description] UTF8String]);
    }
    m.pipelines[(NSUInteger)at] = state != nil ? state : [NSNull null];
    if (state != nil && mt_debug()) {
      fprintf(stderr, "native: metal pipeline %s built\n", kNativeShaderPipelines[at].name);
    }
    return state;
  }
}

/** The manifest's pipeline named `name`, built now if this is the first frame to ask for it. */
static id<MTLRenderPipelineState> mt_pipeline_named(MtBackend *m, const char *name) {
  if (m == nil) return nil;
  return mt_pipeline_at(m, native_shader_pipeline_index(name));
}

/** Builds every pipeline the manifest names from `library`. A library can open on an OS whose GPU
 *  compiler cannot load its AIR (one captured on a newer Mac records that Mac's AIR version), and
 *  the pipeline is where that shows; the app then compiles the shaders from source instead.
 *  Answers NO with `error` set. Only the quad pipeline, which every frame draws with, is built
 *  here: a page's blur, mask, canvas or GPU-raster pipelines are made by the frame that first
 *  uses them, so a page that never asks for them never pays for them at startup. */
static BOOL mt_build_startup_pipelines(MtBackend *m, id<MTLLibrary> library, NSError **error) {
  int quad = native_shader_pipeline_index("quad");
  if (quad < 0) {
    fprintf(stderr, "native: shader_manifest.h has no quad pipeline\n");
    return NO;
  }
  // Every slot starts unbuilt; the lazy builder fills one the first time a pass asks for it.
  NSMutableArray *pipelines = [NSMutableArray arrayWithCapacity:NATIVE_SHADER_PIPELINE_COUNT];
  for (size_t i = 0; i < NATIVE_SHADER_PIPELINE_COUNT; i++) [pipelines addObject:[NSNull null]];
  m.pipelines = pipelines;
  m.library = library;
  MTLRenderPipelineDescriptor *pd = native_shader_descriptor(library, &kNativeShaderPipelines[quad]);
  id<MTLRenderPipelineState> state = [m.device newRenderPipelineStateWithDescriptor:pd error:error];
  if (state == nil) {
    fprintf(stderr, "native: the compositor's quad Metal pipeline did not build\n");
    return NO;
  }
  m.pipelines[(NSUInteger)quad] = state;
  m.quadPipeline = state;
  return YES;
}

static CompBackend *mt_backend_with_layer(void *layer) {
  // A window's layer already made the device when the window opened: the same one draws its
  // frames, so a second MTLCreateSystemDefaultDevice only costs its setup.
  id<MTLDevice> device = layer != NULL ? ((__bridge CAMetalLayer *)layer).device : nil;
  if (device == nil) device = MTLCreateSystemDefaultDevice();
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
    fprintf(stderr, "native: this build has no precompiled Metal shaders; compiling them when the app starts\n");
  }
  if (library != nil && !mt_build_startup_pipelines(m, library, &error)) {
    // A library that opens can still be unusable here: the runtime compiler records the Mac that
    // built it, and an older macOS cannot load that AIR when the pipeline is built. Compile the
    // source instead, which is the same fallback a library that did not open takes.
    fprintf(stderr, "native: the precompiled Metal shaders opened but their pipelines did not build (%s); compiling them from source instead\n",
            error == nil ? "unknown error" : [[error description] UTF8String]);
    library = nil;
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
    if (!mt_build_startup_pipelines(m, library, &error)) {
      fprintf(stderr, "native: the compositor's Metal pipelines did not build: %s\n",
              error == nil ? "unknown error" : [[error description] UTF8String]);
      return NULL;
    }
  }
  m.textures = [NSMutableArray array];
  m.freeSlots = [NSMutableIndexSet indexSet];
  id<MTLTexture> white = mt_make_texture(m, 1, 1, MTLTextureUsageShaderRead);
  if (white == nil) return NULL;
  const unsigned char opaque_white[4] = {255, 255, 255, 255};
  [white replaceRegion:MTLRegionMake2D(0, 0, 1, 1) mipmapLevel:0 withBytes:opaque_white bytesPerRow:4];
  m.white = white;
  [m.textures addObject:white]; // texture 0 is the fill colour's source
  if (layer != NULL) m.layer = (__bridge CAMetalLayer *)layer;
  CompBackend *b = (CompBackend *)calloc(1, sizeof(CompBackend));
  if (b == NULL) return NULL;
  b->vt = &MT_VT;
  b->impl = (__bridge_retained void *)m;
  return b;
}

CompBackend *comp_metal_backend(void) { return mt_backend_with_layer(NULL); }

CompBackend *comp_metal_backend_for_layer(void *layer) { return mt_backend_with_layer(layer); }

id<MTLDevice> mt_backend_device(CompBackend *b) {
  MtBackend *m = b != NULL ? impl_of(b) : nil;
  return m.device;
}

id<MTLCommandQueue> mt_backend_queue(CompBackend *b) {
  MtBackend *m = b != NULL ? impl_of(b) : nil;
  return m.queue;
}

id<MTLTexture> mt_backend_texture(CompBackend *b, int tex) {
  MtBackend *m = b != NULL ? impl_of(b) : nil;
  return m != nil ? mt_texture(m, tex) : nil;
}

id<MTLRenderPipelineState> mt_backend_pipeline(CompBackend *b, const char *name) {
  MtBackend *m = b != NULL ? impl_of(b) : nil;
  // The GPU raster path asks for its pipelines as it sets itself up, so one that is still unbuilt
  // is made here, on the frame that first draws through it.
  return mt_pipeline_named(m, name);
}
