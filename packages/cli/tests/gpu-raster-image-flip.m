// A 180-degree media chunk draws its box with GPU_IMAGE_FLIP_X | GPU_IMAGE_FLIP_Y. The mirror is
// inside the source rectangle: a sliced chunk (a border image's part) must sample its own slice
// reversed, not the mirrored position in the whole texture, or it paints pixels from outside the
// slice. This draws the ui_image shader straight into a 16x16 texture with a known colour per
// texel and compares every pixel with the same arithmetic computed here.
//
// Usage: gpu-raster-image-flip <gpu_types.h> <gpu_media_flags.h> <shaders.metal>
//   npm test (tests/gpu-raster-image-flip.ts builds and runs it)

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "gpu_media_flags.h"
#include "gpu_types.h"
#include "shader_manifest_metal.h"

static const int TEX = 16;

static int read_source(const char *path, NSString **out) {
  FILE *f = fopen(path, "rb");
  if (f == NULL) return 0;
  fseek(f, 0, SEEK_END);
  long n = ftell(f);
  fseek(f, 0, SEEK_SET);
  char *buf = malloc((size_t)n + 1);
  if (buf == NULL) { fclose(f); return 0; }
  size_t got = fread(buf, 1, (size_t)n, f);
  fclose(f);
  buf[got] = 0;
  *out = [NSString stringWithUTF8String:buf];
  free(buf);
  return 1;
}

/** The colour of source texel (x, y): a distinct value per texel in every channel. */
static void texel(int x, int y, unsigned char out[4]) {
  out[0] = (unsigned char)((x * 13 + y * 7) & 255); // B
  out[1] = (unsigned char)(y * 16);                 // G
  out[2] = (unsigned char)(x * 16);                 // R
  out[3] = 255;                                     // A
}

typedef struct {
  id<MTLDevice> device;
  id<MTLCommandQueue> queue;
  id<MTLRenderPipelineState> pipeline;
  id<MTLTexture> source;
  id<MTLTexture> target;
} FlipGpu;

static FlipGpu *flip_create(const char *typesPath, const char *flagsPath, const char *shaderPath) {
  static FlipGpu g;
  memset((void *)&g, 0, sizeof(g));
  g.device = MTLCreateSystemDefaultDevice();
  if (g.device == nil) { fprintf(stderr, "no Metal device\n"); return NULL; }
  g.queue = [g.device newCommandQueue];

  NSString *types = nil, *flags = nil, *shader = nil;
  if (!read_source(typesPath, &types) || !read_source(flagsPath, &flags) ||
      !read_source(shaderPath, &shader)) {
    fprintf(stderr, "cannot read the shader sources\n");
    return NULL;
  }
  NSMutableString *source = [NSMutableString stringWithString:types];
  [source appendString:@"\n"];
  [source appendString:flags];
  [source appendString:@"\n"];
  for (NSString *line in [shader componentsSeparatedByString:@"\n"]) {
    if ([line containsString:@"#include \"gpu_types.h\""]) continue;
    if ([line containsString:@"#include \"gpu_media_flags.h\""]) continue;
    [source appendString:line];
    [source appendString:@"\n"];
  }
  NSError *err = nil;
  MTLCompileOptions *opt = [[MTLCompileOptions alloc] init];
  opt.languageVersion = MTLLanguageVersion3_0;
  id<MTLLibrary> lib = [g.device newLibraryWithSource:source options:opt error:&err];
  if (lib == nil) {
    fprintf(stderr, "the shader did not compile: %s\n", err.localizedDescription.UTF8String);
    return NULL;
  }
  int idx = native_shader_pipeline_index("ui_image");
  if (idx < 0) { fprintf(stderr, "no ui_image pipeline\n"); return NULL; }
  MTLRenderPipelineDescriptor *pd = native_shader_descriptor(lib, &kNativeShaderPipelines[idx]);
  g.pipeline = [g.device newRenderPipelineStateWithDescriptor:pd error:&err];
  if (g.pipeline == nil) {
    fprintf(stderr, "no pipeline state: %s\n", err.localizedDescription.UTF8String);
    return NULL;
  }

  MTLTextureDescriptor *sd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                width:TEX height:TEX mipmapped:NO];
  sd.usage = MTLTextureUsageShaderRead;
  sd.storageMode = MTLStorageModeShared;
  g.source = [g.device newTextureWithDescriptor:sd];
  unsigned char *px = malloc((size_t)TEX * TEX * 4);
  for (int y = 0; y < TEX; y++) {
    for (int x = 0; x < TEX; x++) texel(x, y, px + ((size_t)y * TEX + (size_t)x) * 4);
  }
  [g.source replaceRegion:MTLRegionMake2D(0, 0, TEX, TEX) mipmapLevel:0 withBytes:px bytesPerRow:TEX * 4];
  free(px);

  MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                width:TEX height:TEX mipmapped:NO];
  td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  td.storageMode = MTLStorageModeShared;
  g.target = [g.device newTextureWithDescriptor:td];
  return &g;
}

/** Draws one image quad (a slice of the source, both axes mirrored) and answers the pixels. */
static void flip_draw(FlipGpu *g, const float src_uv[4], uint32_t flags, unsigned char *out) {
  GpuImage im;
  memset(&im, 0, sizeof(im));
  im.dst_box[0] = 0; im.dst_box[1] = 0; im.dst_box[2] = TEX; im.dst_box[3] = TEX;
  memcpy(im.src_uv, src_uv, sizeof(im.src_uv));
  im.uv_clamp[0] = 0; im.uv_clamp[1] = 0; im.uv_clamp[2] = 1; im.uv_clamp[3] = 1;
  im.tint[0] = im.tint[1] = im.tint[2] = im.tint[3] = 1.0f;
  im.texture_id = 0;
  im.xform_id = 0;
  im.clip_id = 0;
  im.flags = flags;

  GpuTransform xf;
  memset(&xf, 0, sizeof(xf));
  xf.m[0] = 1; xf.m[1] = 0; xf.m[2] = 0; xf.m[3] = 1;
  xf.inv[0] = 1; xf.inv[1] = 0; xf.inv[2] = 0; xf.inv[3] = 1;
  xf.scale = 1.0f;
  xf.flags = GPU_XFORM_AXIS_ALIGNED;

  GpuClip clip;
  memset(&clip, 0, sizeof(clip));
  clip.rect[0] = -1e6f; clip.rect[1] = -1e6f;
  clip.rect[2] = TEX + 1e6f; clip.rect[3] = TEX + 1e6f;
  clip.curve0_mode = GPU_CLIP_CURVE_NONE;
  clip.curve1_mode = GPU_CLIP_CURVE_NONE;

  id<MTLBuffer> imBuf = [g->device newBufferWithBytes:&im length:sizeof(im) options:MTLResourceStorageModeShared];
  id<MTLBuffer> xfBuf = [g->device newBufferWithBytes:&xf length:sizeof(xf) options:MTLResourceStorageModeShared];
  id<MTLBuffer> clBuf = [g->device newBufferWithBytes:&clip length:sizeof(clip) options:MTLResourceStorageModeShared];
  float view[2] = {(float)TEX, (float)TEX};

  MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
  rp.colorAttachments[0].texture = g->target;
  rp.colorAttachments[0].loadAction = MTLLoadActionClear;
  rp.colorAttachments[0].storeAction = MTLStoreActionStore;
  rp.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0);

  id<MTLCommandBuffer> cb = [g->queue commandBuffer];
  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
  [enc setRenderPipelineState:g->pipeline];
  [enc setVertexBuffer:imBuf offset:0 atIndex:0];
  [enc setVertexBuffer:xfBuf offset:0 atIndex:1];
  [enc setVertexBytes:view length:sizeof(view) atIndex:3];
  [enc setFragmentBuffer:clBuf offset:0 atIndex:2];
  [enc setFragmentTexture:g->source atIndex:0];
  [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:1];
  [enc endEncoding];
  [cb commit];
  [cb waitUntilCompleted];
  [g->target getBytes:out bytesPerRow:TEX * 4 fromRegion:MTLRegionMake2D(0, 0, TEX, TEX) mipmapLevel:0];
}

/** What the shader must paint: the source rectangle reversed in place, sampled at each pixel
 *  centre. `nearest_path` uses the fragment's texel-centre arithmetic instead of the uv one. */
static void expect(const float uv[4], int nearest_path, int mirror, unsigned char *out) {
  for (int y = 0; y < TEX; y++) {
    for (int x = 0; x < TEX; x++) {
      double u = ((double)x + 0.5) / (double)TEX;
      double v = ((double)y + 0.5) / (double)TEX;
      double su = (double)uv[0] + u * ((double)uv[2] - (double)uv[0]);
      double sv = (double)uv[1] + v * ((double)uv[3] - (double)uv[1]);
      if (mirror) {
        // Mirrored inside the source rect, never around the texture.
        su = (double)uv[0] + (double)uv[2] - su;
        sv = (double)uv[1] + (double)uv[3] - sv;
      }
      int tx = (int)floor(su * (double)TEX);
      int ty = (int)floor(sv * (double)TEX);
      if (nearest_path) {
        // coord = rel * (uv1 - uv0) * TEX + uv0 * TEX, mirrored as (uv0 + uv1) * TEX - coord.
        double cx = u * ((double)uv[2] - (double)uv[0]) * TEX + (double)uv[0] * TEX;
        double cy = v * ((double)uv[3] - (double)uv[1]) * TEX + (double)uv[1] * TEX;
        if (mirror) {
          cx = ((double)uv[0] + (double)uv[2]) * TEX - cx;
          cy = ((double)uv[1] + (double)uv[3]) * TEX - cy;
        }
        tx = (int)floor(cx);
        ty = (int)floor(cy);
      }
      if (tx < 0) tx = 0;
      if (ty < 0) ty = 0;
      if (tx > TEX - 1) tx = TEX - 1;
      if (ty > TEX - 1) ty = TEX - 1;
      texel(tx, ty, out + ((size_t)y * TEX + (size_t)x) * 4);
    }
  }
}

static int check(const char *name, FlipGpu *g, const float uv[4], uint32_t flags, int nearest,
                 int mirror) {
  unsigned char got[TEX * TEX * 4];
  unsigned char want[TEX * TEX * 4];
  flip_draw(g, uv, flags, got);
  expect(uv, nearest, mirror, want);
  int bad = 0, max = 0;
  for (int i = 0; i < TEX * TEX * 4; i++) {
    int d = abs((int)got[i] - (int)want[i]);
    if (d > 0) bad++;
    if (d > max) max = d;
  }
  if (bad != 0) {
    fprintf(stderr, "FAIL %s: %d of %d channels differ (max %d)\n", name, bad, TEX * TEX * 4, max);
    return 0;
  }
  printf("ok   %s\n", name);
  return 1;
}

int main(int argc, char **argv) {
  if (argc < 4) {
    fprintf(stderr, "usage: gpu-raster-image-flip <gpu_types.h> <gpu_media_flags.h> <shaders.metal>\n");
    return 2;
  }
  FlipGpu *g = flip_create(argv[1], argv[2], argv[3]);
  if (g == NULL) return 2;

  int failed = 0;
  const uint32_t flip = GPU_IMAGE_FLIP_X | GPU_IMAGE_FLIP_Y;
  // A slice that is not centred in the texture: mirroring around the texture instead of the slice
  // samples the opposite corner, which the colour-per-texel source makes visible.
  const float sliced[4] = {0.125f, 0.1875f, 0.625f, 0.6875f};
  const float whole[4] = {0.0f, 0.0f, 1.0f, 1.0f};
  if (!check("a sliced quad mirrored in place samples its own slice (linear path)", g, sliced, flip,
             0, 1)) failed++;
  if (!check("a sliced quad mirrored in place samples its own slice (nearest path)", g, sliced,
             flip | GPU_IMAGE_NEAREST, 1, 1)) failed++;
  if (!check("a whole-texture quad mirrors as before", g, whole, flip, 0, 1)) failed++;
  if (!check("an upright sliced quad samples its slice", g, sliced, 0, 0, 0)) failed++;

  if (failed != 0) return 1;
  printf("all image flip checks passed\n");
  return 0;
}
