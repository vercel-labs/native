// The Direct3D 12 pipelines the GPU rasterizer draws with, and the DXIL bytecode each one runs.
// The bytecode is the shared Slang source compiled offline into generated/shaders_dxil.h, so this
// table names the entry points the same way the Metal and Vulkan manifests do; the format and
// blend fields are what the device builder needs and nothing more.
//
// Only gpu_d3d12.cpp includes this header, and only a Windows target compiles it, so macOS and
// Linux builds never see it.

#ifndef NATIVE_SHADER_MANIFEST_D3D12_H
#define NATIVE_SHADER_MANIFEST_D3D12_H

#include <stddef.h>

#include "generated/shaders_dxil.h"

/** The render target format a pipeline draws into. */
typedef enum {
  NATIVE_D3D12_BGRA8 = 0,
  NATIVE_D3D12_RGBA8,
  NATIVE_D3D12_R8,
} NativeD3D12Format;

/** How a pipeline blends its fragment colour into the render target. */
typedef enum {
  NATIVE_D3D12_BLEND_NONE = 0,
  NATIVE_D3D12_BLEND_PREMULTIPLIED,
} NativeD3D12Blend;

/** One render pipeline: its entry points and the state the PSO carries besides them. */
typedef struct {
  const char *name;
  /** The name the pipeline library keys its cached entry on. */
  const wchar_t *cache_name;
  const unsigned char *vertex;
  size_t vertex_len;
  const unsigned char *fragment;
  size_t fragment_len;
  NativeD3D12Format format;
  NativeD3D12Blend blend;
} NativeD3D12Pipeline;

static const NativeD3D12Pipeline kNativeD3D12Pipelines[] = {
  // The GPU rasterizer's solid fills, borders, rings and decoration lines.
  { "ui_quad", L"ui_quad", native_dxil_ui_quad_vertex, native_dxil_ui_quad_vertex_len,
    native_dxil_ui_quad_fragment, native_dxil_ui_quad_fragment_len, NATIVE_D3D12_BGRA8,
    NATIVE_D3D12_BLEND_PREMULTIPLIED },
  // The GPU rasterizer's images, fallback spans and offscreen targets.
  { "ui_image", L"ui_image", native_dxil_ui_image_vertex, native_dxil_ui_image_vertex_len,
    native_dxil_ui_image_fragment, native_dxil_ui_image_fragment_len, NATIVE_D3D12_BGRA8,
    NATIVE_D3D12_BLEND_PREMULTIPLIED },
};

#define NATIVE_D3D12_PIPELINE_COUNT \
  (sizeof(kNativeD3D12Pipelines) / sizeof(kNativeD3D12Pipelines[0]))

#endif
