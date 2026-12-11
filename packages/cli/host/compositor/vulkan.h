// The Vulkan compositor backend, loaded at run time through dlopen("libvulkan.so.1") so a Linux
// binary has no hard Vulkan dependency and runs exactly as before on a machine without it. The
// device's driver is chosen the way the design requires: a hardware GPU when one is present, and
// Mesa's lavapipe (device type CPU) only when NATIVE_GPU_RASTER=1 or NATIVE_GPU_SOFTWARE=1 asks
// for the headless CI path. A machine with neither keeps the Cairo software backend.

#ifndef NATIVE_COMPOSITOR_VULKAN_H
#define NATIVE_COMPOSITOR_VULKAN_H

#include <stddef.h>

#include "backend.h"

#ifdef __cplusplus
extern "C" {
#endif

/** Whether libvulkan.so.1 can be loaded at all. This asks nothing of the machine's GPUs. */
int comp_vulkan_available(void);

/** Whether the loaded Vulkan can see a device this backend may use: a hardware GPU, or a CPU
 *  device when NATIVE_GPU_RASTER=1 / NATIVE_GPU_SOFTWARE=1 admits lavapipe. */
int comp_vulkan_supported(void);

/** Whether the validation layer is requested (NATIVE_VK_VALIDATE=1). */
int comp_vulkan_validate_enabled(void);

/**
 * Creates a Vulkan backend with an offscreen target of `width` by `height` device pixels.
 * Answers NULL with a reason in `why` (NUL terminated, up to `why_len` bytes) when the library,
 * a usable device, or the backend's objects cannot be made; the caller then keeps the software
 * backend. The caller owns the backend and destroys it through its vtable.
 */
CompBackend *comp_vulkan_backend(int width, int height, char *why, size_t why_len);

#ifdef __cplusplus
}
#endif

#endif
