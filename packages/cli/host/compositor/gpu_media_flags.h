// Flags the macOS GPU rasterizer sets in GpuImage.flags beyond the shared set in gpu_types.h.
// They are not part of the Slang shader layout (gpu_types.h is hashed into the generated shader
// headers), so they live here and only the macOS shader source and scene builder see them.

#ifndef NATIVE_GPU_MEDIA_FLAGS_H
#define NATIVE_GPU_MEDIA_FLAGS_H

/** Sample the source mirrored left-to-right. A media chunk under a 180-degree turn draws the
 *  same device box with both axes reversed (FLIP_X | GPU_IMAGE_FLIP_Y), which is exact. */
#define GPU_IMAGE_FLIP_X (1u << 7)

#endif
