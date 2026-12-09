// The compositor's GPU pipelines as Vulkan sees them: one neutral table shared by the Vulkan
// compositor backend and, later, the GPU rasterizer. It carries no Vulkan types, so a host that
// builds without Vulkan headers can still include it.
//
// The pipeline names match shader_manifest.h's Metal entries; the entry-point names are what the
// precompiled SPIR-V module (generated/shaders_spv.h) exports.

#ifndef NATIVE_SHADER_MANIFEST_VK_H
#define NATIVE_SHADER_MANIFEST_VK_H

/** The colour format a pipeline draws into. */
typedef enum {
  COMP_SHADER_SURFACE_BGRA8,  // B8G8R8A8_UNORM: the window stage, targets and layers
  COMP_SHADER_SURFACE_RGBA8,  // R8G8B8A8_UNORM: a 2D canvas's texture
  COMP_SHADER_SURFACE_R8,     // R8_UNORM: a coverage/mask page
} CompShaderSurface;

/** How a pipeline blends its fragment colour into the target. */
typedef enum {
  COMP_SHADER_BLEND_NONE,           // replace the destination
  COMP_SHADER_BLEND_PREMULTIPLIED,  // source + destination * (1 - source alpha)
} CompShaderBlend;

/** One render pipeline: the short name the host asks for, its vertex and fragment entry points,
 *  and the attachment it draws into. */
typedef struct {
  const char *name;
  const char *vertex;
  const char *fragment;
  CompShaderSurface surface;
  CompShaderBlend blend;
} CompShaderPipelineVk;

static const CompShaderPipelineVk kCompShaderPipelinesVk[] = {
  // Every layer, drawn from its texture into the window's picture.
  { "quad", "quad_vertex", "quad_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_PREMULTIPLIED },
  // The GPU rasterizer's solid quads and images (Milestone 1 onwards).
  { "ui_quad", "ui_quad_vertex", "ui_quad_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_PREMULTIPLIED },
  { "ui_image", "ui_image_vertex", "ui_image_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_PREMULTIPLIED },
  // The remaining pipelines join the generated module with their port; the table already names
  // their descriptors so the manifest changes once.
  { "mask", "quad_vertex", "quad_mask_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_PREMULTIPLIED },
  { "blur", "quad_vertex", "blur_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_NONE },
  { "backdrop", "quad_vertex", "backdrop_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_NONE },
  { "canvas_sdf", "sdf_vertex", "sdf_fragment", COMP_SHADER_SURFACE_RGBA8, COMP_SHADER_BLEND_PREMULTIPLIED },
  { "ui_poly", "ui_poly_vertex", "ui_poly_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_PREMULTIPLIED },
  { "ui_shadow", "ui_shadow_vertex", "ui_shadow_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_PREMULTIPLIED },
  { "ui_gradient", "ui_gradient_vertex", "ui_gradient_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_PREMULTIPLIED },
  { "ui_glyph_mono", "ui_glyph_vertex", "ui_glyph_mono_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_PREMULTIPLIED },
  { "ui_glyph_color", "ui_glyph_vertex", "ui_glyph_color_fragment", COMP_SHADER_SURFACE_BGRA8, COMP_SHADER_BLEND_PREMULTIPLIED },
};

#define COMP_SHADER_PIPELINE_VK_COUNT \
  (sizeof(kCompShaderPipelinesVk) / sizeof(kCompShaderPipelinesVk[0]))

/** Where a named pipeline is in kCompShaderPipelinesVk, or -1. */
static inline int comp_shader_pipeline_vk_index(const char *name) {
  for (size_t i = 0; i < COMP_SHADER_PIPELINE_VK_COUNT; i++) {
    const char *a = kCompShaderPipelinesVk[i].name;
    const char *b = name;
    while (*a != '\0' && *a == *b) { a++; b++; }
    if (*a == '\0' && *b == '\0') return (int)i;
  }
  return -1;
}

#endif
