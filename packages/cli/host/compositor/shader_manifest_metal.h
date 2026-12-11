// The Metal half of the shader manifest: the format mapping and the descriptor builder that
// metal.m and capture-shaders.m share.
//
// The neutral table lives in shader_manifest.h; this header adds the Metal types it leaves out, so
// a build that has no Metal (the Vulkan or D3D12 host) includes only the neutral one.
#ifndef NATIVE_SHADER_MANIFEST_METAL_H
#define NATIVE_SHADER_MANIFEST_METAL_H

#import <Metal/Metal.h>

#include "shader_manifest.h"

/** The Metal pixel format a manifest surface maps to. */
static inline MTLPixelFormat native_shader_metal_format(NativeSurfaceFormat surface) {
  switch (surface) {
    case NativeSurfaceRGBA8: return MTLPixelFormatRGBA8Unorm;
    case NativeSurfaceR8: return MTLPixelFormatR8Unorm;
    case NativeSurfaceBGRA8:
    default: return MTLPixelFormatBGRA8Unorm;
  }
}

/** The descriptor the runtime builds and the build captures: one definition, so the two agree.
 *  The caller owns the returned descriptor. A function the library does not have is left nil,
 *  and building the descriptor raises that. */
static inline MTLRenderPipelineDescriptor *native_shader_descriptor(id<MTLLibrary> library,
                                                                   const NativeShaderPipeline *pipeline) {
  MTLRenderPipelineDescriptor *pd = [[MTLRenderPipelineDescriptor alloc] init];
  pd.label = [NSString stringWithUTF8String:pipeline->name];
  pd.vertexFunction = [library newFunctionWithName:[NSString stringWithUTF8String:pipeline->vertex]];
  pd.fragmentFunction = [library newFunctionWithName:[NSString stringWithUTF8String:pipeline->fragment]];
  pd.rasterSampleCount = pipeline->sampleCount;
  MTLRenderPipelineColorAttachmentDescriptor *att = pd.colorAttachments[0];
  att.pixelFormat = native_shader_metal_format(pipeline->surface);
  if (pipeline->blend == NativeShaderBlendPremultiplied) {
    att.blendingEnabled = YES;
    att.rgbBlendOperation = MTLBlendOperationAdd;
    att.alphaBlendOperation = MTLBlendOperationAdd;
    att.sourceRGBBlendFactor = MTLBlendFactorOne;
    att.destinationRGBBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    att.sourceAlphaBlendFactor = MTLBlendFactorOne;
    att.destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
  }
  return pd;
}

#endif
