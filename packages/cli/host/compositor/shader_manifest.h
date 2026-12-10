// The compositor's GPU pipelines, written once for every backend.
//
// This is the neutral half: each pipeline's entry points, the surface format it draws into and how
// it blends, with no Metal (or Vulkan, or D3D12) type in it. A backend maps NativeSurfaceFormat to
// its own format and builds its pipeline from the same entry (shader_manifest_metal.h does that for
// Metal, shader_manifest_vk.h for Vulkan).
//
// Metal's two sides must ask for exactly the same descriptor. A binary archive entry is keyed on
// the whole render pipeline descriptor, so a captured pipeline that differs from the runtime one in
// sample count, pixel format, or stencil format writes an entry the app never opens, and the
// compiler may then leave that function out of the metallib the app carries. Keeping the table
// shared is what makes the capture and the runtime agree.
//
// A pipeline's functions are the ones the archive carries: capture-shaders archives an entry for
// every entry here, so adding a pipeline here is what makes its shader functions part of the
// build's metallib.
#ifndef NATIVE_SHADER_MANIFEST_H
#define NATIVE_SHADER_MANIFEST_H

#include <stdint.h>
#include <string.h>

/** How a pipeline blends its fragment colour into the render target. */
typedef enum {
  /** Replace the destination: the fragment writes the pixel. */
  NativeShaderBlendNone,
  /** The targets hold premultiplied colour: source + destination * (1 - source alpha). */
  NativeShaderBlendPremultiplied,
} NativeShaderBlend;

/** The render target formats the pipelines write into. A backend maps these to its own enums. */
typedef enum {
  /** Premultiplied BGRA8: the window picture, layers and the compositor's stage. */
  NativeSurfaceBGRA8,
  /** Premultiplied RGBA8: a canvas's own texture. */
  NativeSurfaceRGBA8,
  /** Single-channel coverage: the shadow mask pre-pass. */
  NativeSurfaceR8,
} NativeSurfaceFormat;

/** One render pipeline: a vertex and a fragment function, and the attachment they draw into. */
typedef struct {
  /** Short name the host asks for, as in native_shader_pipeline_index. */
  const char *name;
  const char *vertex;
  const char *fragment;
  /** The colour attachment's surface format, and the pipeline's sample count. */
  NativeSurfaceFormat surface;
  uint32_t sampleCount;
  NativeShaderBlend blend;
} NativeShaderPipeline;

static const NativeShaderPipeline kNativeShaderPipelines[] = {
  // Every layer, drawn from its texture into the window's picture.
  { "quad", "quad_vertex", "quad_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
  // A mask the walk split: the content's texels cut by the mask image's alpha, each already
  // premultiplied, blended as a quad is.
  { "mask", "quad_vertex", "quad_mask_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
  // The separable blur pass and the backdrop filter's draw: both replace the pixels they run on.
  { "blur", "quad_vertex", "blur_fragment", NativeSurfaceBGRA8, 1, NativeShaderBlendNone },
  { "backdrop", "quad_vertex", "backdrop_fragment", NativeSurfaceBGRA8, 1, NativeShaderBlendNone },
  // A 2D canvas's fills, drawn straight into the canvas texture.
  { "canvas_sdf", "sdf_vertex", "sdf_fragment", NativeSurfaceRGBA8, 1,
    NativeShaderBlendPremultiplied },
  // The GPU rasterizer's solid quads (Stage A: axis-aligned fills and decoration lines).
  { "ui_quad", "ui_quad_vertex", "ui_quad_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
  // The GPU rasterizer's images, including CoreGraphics fallback spans and offscreen targets.
  { "ui_mask", "ui_image_vertex", "ui_mask_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
  { "ui_image", "ui_image_vertex", "ui_image_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
  // The GPU rasterizer's convex polygons (Stage B: mitered border sides and path subpaths).
  { "ui_poly", "ui_poly_vertex", "ui_poly_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
  // The GPU rasterizer's outer and inset box shadows.
  { "ui_shadow", "ui_shadow_vertex", "ui_shadow_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
  // Stage E: linear, radial and conic gradients over a clipped tile.
  { "ui_gradient", "ui_gradient_vertex", "ui_gradient_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
  // The GPU rasterizer's text: one quad an atlas glyph, monochrome coverage or colour BGRA.
  { "ui_glyph_mono", "ui_glyph_vertex", "ui_glyph_mono_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
  { "ui_glyph_color", "ui_glyph_vertex", "ui_glyph_color_fragment", NativeSurfaceBGRA8, 1,
    NativeShaderBlendPremultiplied },
};

#define NATIVE_SHADER_PIPELINE_COUNT (sizeof(kNativeShaderPipelines) / sizeof(kNativeShaderPipelines[0]))

/** The source's compute kernels, or just NULL when it has none yet. */
static const char *const kNativeShaderKernels[] = { NULL };

/** Where a named pipeline is in kNativeShaderPipelines, or -1. */
static inline int native_shader_pipeline_index(const char *name) {
  for (size_t i = 0; i < NATIVE_SHADER_PIPELINE_COUNT; i++) {
    if (strcmp(kNativeShaderPipelines[i].name, name) == 0) return (int)i;
  }
  return -1;
}

#endif
