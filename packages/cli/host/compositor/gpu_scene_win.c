// The Windows host's build of the shared GPU scene builder.
//
// gpu_scene.c knows nothing about a host: it reads the display list through a GpuCmdSource and
// draws through a GpuRasterDevice (compositor/gpu_device.h). This translation unit gives it the
// Windows host's command struct (gpu_scene_win.h, shared with windows.cpp) and compiles the
// builder as plain C, the same way macos.m compiles it after its own Cmd.
//
// windows.cpp supplies the display list, the filter parser and the D3D12 device adapter
// (gpu_d3d12_raster_device in compositor/gpu_d3d12.cpp).

#include "gpu_scene_win.h"

// gpu_scene.c calls the host's parser under its macOS-side name.
#define effect_spec_parse scene_effect_parse

#include "gpu_scene.c"
