// The Windows GPU rasterizer's Direct3D 12 device, queue and swap chain. This is the device half
// of the D3D12 backend: it makes the device (hardware first, Microsoft WARP when there is no GPU
// or NATIVE_GPU_WARP=1), one direct queue with a fence and three frame slots, a flip-model
// IDXGISwapChain3 for a window's HWND, and an offscreen render target that can be read back. The
// rasterizer that encodes the scene into these commands is gpu_d3d12.cpp's second half, built on
// this one.
//
// d3d12.dll is loaded by name at run time: the app has no static import of it and no shader
// compiler DLL beside it.

#ifndef NATIVE_GPU_D3D12_H
#define NATIVE_GPU_D3D12_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Makes the device, queue, fence and frame slots on first use. Answers 1 when they exist. */
int gpu_d3d12_init(void);
/** Releases the device, the swap chain and every resource made from them. */
void gpu_d3d12_shutdown(void);

/** Whether a device has been made and not shut down. */
int gpu_d3d12_ready(void);
/** 1 when the chosen adapter is a hardware one, 0 for WARP. */
int gpu_d3d12_is_hardware(void);
/** The chosen adapter's description, borrowed; "" before init. */
const char *gpu_d3d12_adapter_name(void);

/** Whether the D3D12 debug layer was asked for: 1 enabled, 0 not asked for, -1 asked for but not
 *  present on this machine (NATIVE_D3D12_DEBUG=1). */
int gpu_d3d12_debug_layer(void);
/** How many ERROR or CORRUPTION messages the debug layer's info queue holds, 0 without it. */
int gpu_d3d12_debug_error_count(void);

/**
 * Creates the window's flip-model swap chain (`IDXGISwapChain3`, three BGRA8 buffers, flip
 * discard, frame-latency waitable object) for `hwnd` at w by h device pixels. A previously
 * attached chain is released first. Answers 1 on success.
 */
int gpu_d3d12_attach_hwnd(void *hwnd, int w, int h);
/** Releases the window's swap chain and its back-buffer views. */
void gpu_d3d12_detach_hwnd(void);
/** Resizes the attached swap chain's buffers to w by h device pixels. */
int gpu_d3d12_resize(int w, int h);
/** Recreates the swap chain when the window moved to another display. Answers 1 when it is
 *  present afterwards (whether or not a new chain was needed). */
int gpu_d3d12_retarget(void);

/** Whether the device has been removed or reset since it was made. */
int gpu_d3d12_device_lost(void);
/** After a loss, releases the device and its resources and makes them again for the window that
 *  was attached. Answers 1 when the rasterizer can draw again. */
int gpu_d3d12_recover(void);

/** Makes an offscreen BGRA8 render target of w by h device pixels and returns its id (>= 0), or
 *  -1 when one cannot be made or none of the eight slots is free. */
int gpu_d3d12_offscreen_create(int w, int h);
/** Releases an offscreen target made with gpu_d3d12_offscreen_create. */
void gpu_d3d12_offscreen_destroy(int id);

/**
 * Starts a frame drawing into `target`: -1 for the window's swap chain's current back buffer,
 * or an offscreen target id. `w` and `h` are the target's device pixels. Answers 1 when the
 * command list is recording and a target is bound.
 */
int gpu_d3d12_begin(int target, int w, int h);
/** Clears the frame's target to straight-alpha 0xRRGGBBAA, premultiplied as it is stored. */
void gpu_d3d12_clear(uint32_t rgba);
/** Ends the frame, submits it, and (for a window target) presents when `present` is 1. Answers 1
 *  when the work was submitted and the device is still usable. */
int gpu_d3d12_end(int present);

/** Reads the whole of an offscreen target back as straight RGBA8, rows top down, `stride` bytes
 *  apart. The device must not be inside a frame. Answers 1 on success. */
int gpu_d3d12_readback(int target, unsigned char *out, int stride);

/**
 * Makes the `ID3D11On12Device` and its immediate context on first use, for the rare fallback span
 * or legacy 2D canvas that needs Direct2D. A pure GPU app pays nothing for it. Answers 1 when it
 * exists.
 */
int gpu_d3d12_fallback_device(void);

/**
 * Serializes a root signature through the run-time-loaded D3D12SerializeRootSignature. `desc` is
 * a D3D12_ROOT_SIGNATURE_DESC, `version` a D3D_ROOT_SIGNATURE_VERSION; `blob` and `error` receive
 * ID3DBlob pointers the caller Releases. Answers 1 on success.
 */
int gpu_d3d12_serialize_root_signature(const void *desc, int version, void **blob, void **error);

#ifdef __cplusplus
}
#endif

#endif
