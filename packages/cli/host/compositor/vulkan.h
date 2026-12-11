// The Vulkan compositor backend, loaded at run time through dlopen("libvulkan.so.1") so a Linux
// binary has no hard Vulkan dependency and runs exactly as before on a machine without it. The
// device's driver is chosen the way the design requires: a hardware GPU when one is present, and
// Mesa's lavapipe (device type CPU) only when NATIVE_GPU_RASTER=1 or NATIVE_GPU_SOFTWARE=1 asks
// for the headless CI path. A machine with neither keeps the Cairo software backend.

#ifndef NATIVE_COMPOSITOR_VULKAN_H
#define NATIVE_COMPOSITOR_VULKAN_H

#include <stddef.h>

// Whether this build has the Vulkan backend at all. The headers are a build-time dependency of
// the GPU paths only: a machine without them (or a build that asks for NATIVE_NO_VULKAN) compiles
// the host exactly as before, with the Cairo paths, and the compositor's Vulkan code is an empty
// translation unit. libvulkan.so.1 is a run-time dlopen either way.
#if !defined(NATIVE_NO_VULKAN) && defined(__has_include)
#if __has_include(<vulkan/vulkan.h>)
#define COMP_VULKAN_BUILD 1
#endif
#endif
#ifndef COMP_VULKAN_BUILD
#define COMP_VULKAN_BUILD 0
#endif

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

/** The native window a presentable backend draws into. `kind` is the window layer's
 *  LINUX_WINDOW_WAYLAND or LINUX_WINDOW_X11; for Wayland `display` is the wl_display and
 *  `surface` the wl_surface; for X11 `display` is the xcb_connection_t and `surface` the
 *  xcb_window_t cast to a pointer. */
typedef struct {
  int kind;
  void *display;
  void *surface;
} CompVkWindowSurface;

/**
 * Creates a Vulkan backend that presents into a real window: the same device and pipelines as
 * comp_vulkan_backend(), plus a surface, a swapchain and the presenter thread. Frames are handed
 * over with comp_vulkan_present(); the main thread never acquires a swapchain image. Answers NULL
 * with a reason in `why` when the library, a device with a presentation queue, the surface or the
 * swapchain cannot be made.
 */
CompBackend *comp_vulkan_presenter_backend(int width, int height, const CompVkWindowSurface *window,
                                           char *why, size_t why_len);

/** Uploads a BGRA8 picture and presents it, scaling to the swapchain. Answers 1 when the frame was
 *  handed to the presenter, 0 when the backend has no presenter or every stage is busy (the frame
 *  is dropped, as the design allows). Never blocks on a swapchain image. */
int comp_vulkan_present(CompBackend *backend, const void *pixels, int width, int height, int stride);

/** Resizes the swapchain to a new window size (recreated on the next frame with oldSwapchain). */
void comp_vulkan_present_resize(CompBackend *backend, int width, int height);

/** The presenter's frame counts: frames it has shown, and frames the main thread dropped because
 *  every stage was busy. Zeros for an offscreen backend. */
void comp_vulkan_present_stats(CompBackend *backend, unsigned long long *presented,
                               unsigned long long *dropped);

/** A texture's device-pixel size; answers 0 when the id is not a live texture. */
int comp_vulkan_texture_size(CompBackend *backend, int tex, int *w, int *h);

/**
 * Records one instanced draw of the GPU rasterizer's primitives inside the open pass: the
 * pipeline `name` from shader_manifest_vk.h, `instance_count` records of `instance_stride` bytes in
 * `instances`, and the scene's transform and clip tables. The blocks go into the backend's frame
 * ring. `tex0` is the pipeline's texture (`ui_image`'s source; -1 for the backend's white) and
 * `tex1` its second one (the shadow shader's erf table; -1 for the backend's own). Vertex count is
 * 4: every entry expands its quad from SV_VertexID.
 */
int comp_vulkan_ui_draw(CompBackend *backend, const char *pipeline, int vertex_count,
                        const void *instances, int instance_count, size_t instance_stride,
                        const void *xforms, int xform_count, const void *clips, int clip_count,
                        const void *aux, size_t aux_bytes, int tex0, int tex1);

#ifdef __cplusplus
}
#endif

#endif
