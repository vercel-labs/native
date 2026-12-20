// The Vulkan side of the GPU rasterizer: the GpuRasterDevice the shared scene builder draws
// through (compositor/gpu_device.h), implemented over the compositor's Vulkan backend.
//
// This is the first-pixels device: it encodes solid axis-aligned quads and image quads with the
// backend's own quad pipeline, owns the fallback texture cache for chunks the host rasters, and
// reports the kinds it cannot draw so the host takes its whole-frame replay. Later stages add the
// shadow, gradient, glyph, mask and group encoders here without changing the seam.
//
// The backend owns the device, queue, pipelines and frame ring; the device borrows it.

#ifndef NATIVE_GPU_VULKAN_H
#define NATIVE_GPU_VULKAN_H

#include <stddef.h>

#include "gpu_device.h"

#ifdef __cplusplus
extern "C" {
#endif

/** Creates the rasterizer over `backend` (an offscreen Vulkan backend). Answers NULL when the
 *  backend cannot provide what the rasterizer needs. The caller owns the result. */
GpuRasterDevice *gpu_vulkan_create(CompBackend *backend);
void gpu_vulkan_destroy(GpuRasterDevice *dev);

/** The fallback cache's entry count and byte size, for the stats line and its tests. */
void gpu_vulkan_fallback_stats(GpuRasterDevice *dev, int *entries, size_t *bytes);

#ifdef __cplusplus
}
#endif

#endif
