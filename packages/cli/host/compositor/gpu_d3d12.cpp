// The Direct3D 12 device, queue, frame slots and swap chain for the Windows GPU rasterizer.
//
// d3d12.dll is loaded by name (LoadLibraryA/GetProcAddress), so the app has no static import of
// it: D3D12CreateDevice, D3D12GetDebugInterface and D3D12SerializeRootSignature are called
// through pointers. The COM interfaces themselves are ordinary vtables the device hands back.
//
// Every call that records GPU work goes through one direct queue. Three frame slots each own an
// allocator, a command list and the fence value that must have completed before the slot is
// reused, which is the ring gpu_types.h's GPU_RING_SLOTS sizes. A command list is only reset
// after the GPU has finished the list it recorded, so the CPU can encode the next frame while
// the previous one executes.
//
// Nothing here needs a shader compiler or a DXC/DXIL DLL: shaders arrive as bytecode headers in
// the rasterizer above this file.

#include <windows.h>
#include <d3d12.h>
#include <d3d12sdklayers.h>
#include <dxgi1_6.h>
#include <d3d11on12.h>

#include <cmath>
#include <float.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <wchar.h>

#include "gpu_types.h"
#include "gpu_d3d12.h"
#include "gpu_device.h"
#include "gpu_scene.h"
#include "shader_manifest_d3d12.h"

// MinGW-w64's d3d12.h describes the COM methods that return a struct by value (the descriptor
// handles) one way unless this is defined, while the device implements MSVC's hidden-pointer
// return. Every descriptor handle this file takes would be garbage without it.
#if !defined(_MSC_VER) && !defined(WIDL_EXPLICIT_AGGREGATE_RETURNS)
#error "compile gpu_d3d12.cpp with -DWIDL_EXPLICIT_AGGREGATE_RETURNS: MinGW's d3d12.h must match MSVC's aggregate-return ABI"
#endif

#define GPU_D3D12_OFFSCREENS 8
#define D3D12_FRAME_SLOTS GPU_RING_SLOTS
#define D3D12_SWAP_BUFFERS 3
/** How long a frame waits for the swap chain's latency object before it draws anyway. A remote
 *  session or a hidden window can leave the object unsignalled for a while; a stalled wait would
 *  freeze the app's frame loop. */
#define D3D12_LATENCY_WAIT_MS 1000

/** The exports this file takes from d3d12.dll by name. */
typedef HRESULT(WINAPI *PFN_D3D12_CREATE_DEVICE)(IUnknown *, D3D_FEATURE_LEVEL, REFIID, void **);
typedef HRESULT(WINAPI *PFN_D3D12_GET_DEBUG_INTERFACE)(REFIID, void **);
typedef HRESULT(WINAPI *PFN_D3D12_SERIALIZE_ROOT_SIGNATURE)(const D3D12_ROOT_SIGNATURE_DESC *,
                                                            D3D_ROOT_SIGNATURE_VERSION,
                                                            ID3DBlob **, ID3DBlob **);

typedef struct {
  HMODULE module;
  PFN_D3D12_CREATE_DEVICE create_device;
  PFN_D3D12_GET_DEBUG_INTERFACE get_debug_interface;
  PFN_D3D12_SERIALIZE_ROOT_SIGNATURE serialize_root_signature;
} D3D12Api;

/** One frame in flight: its own allocator, command list and the fence value its encoder signalled,
 *  plus the persistently mapped upload ring the frame's tables and primitives are packed into. */
typedef struct {
  ID3D12CommandAllocator *allocator;
  ID3D12GraphicsCommandList *list;
  uint64_t fence_value;
  ID3D12Resource *ring;
  unsigned char *ring_mapped;
  size_t ring_size;
  size_t ring_used;
  D3D12_GPU_VIRTUAL_ADDRESS ring_gpu;
  /** Whether a draw has packed an address into the ring; a grow after that would invalidate it. */
  int ring_frozen;
} GpuFrameSlot;

/** A BGRA8 sampled texture and the shader-visible descriptor that names it. */
typedef struct {
  ID3D12Resource *texture;
  /** The index of the two descriptors (the texture and the white texel) it owns. */
  int table_pair;
  int w, h;
  int used;
} GpuTexture;

#define GPU_D3D12_TEXTURES 256
/** Two descriptors per texture, plus pair 0 for the white texel. */
#define GPU_D3D12_TEXTURE_PAIRS (GPU_D3D12_TEXTURES + 1)

/** An offscreen colour target, and the readback staging buffer of the last size it needed. */
typedef struct {
  ID3D12Resource *texture;
  D3D12_CPU_DESCRIPTOR_HANDLE rtv;
  ID3D12Resource *readback;
  uint64_t readback_bytes;
  int w, h;
  int used;
} GpuOffscreen;

static D3D12Api g_api;
static ID3D12Device *g_device = NULL;
static ID3D12CommandQueue *g_queue = NULL;
static ID3D12Fence *g_fence = NULL;
static HANDLE g_fence_event = NULL;
static uint64_t g_fence_value = 0;
static GpuFrameSlot g_slots[D3D12_FRAME_SLOTS];
static int g_next_slot = 0;
static ID3D12CommandAllocator *g_copy_allocator = NULL;
static ID3D12GraphicsCommandList *g_copy_list = NULL;
static uint64_t g_copy_fence_value = 0;

static IDXGIFactory2 *g_factory2 = NULL;
static IDXGIFactory4 *g_factory4 = NULL;
static IDXGIFactory6 *g_factory6 = NULL;
static IDXGIAdapter1 *g_adapter = NULL;

static IDXGISwapChain3 *g_swap = NULL;
static IDXGISwapChain2 *g_swap2 = NULL;
static HANDLE g_latency_object = NULL;
static ID3D12Resource *g_swap_buffers[D3D12_SWAP_BUFFERS];
static ID3D12DescriptorHeap *g_swap_rtv_heap = NULL;
static D3D12_CPU_DESCRIPTOR_HANDLE g_swap_rtvs[D3D12_SWAP_BUFFERS];
static UINT g_swap_flags = 0;
static int g_swap_tearing = 0;
static HWND g_hwnd = NULL;
static int g_swap_w = 0;
static int g_swap_h = 0;
static HMONITOR g_swap_monitor = NULL;
static int g_frames_presented = 0;

static ID3D12DescriptorHeap *g_off_rtv_heap = NULL;
static D3D12_CPU_DESCRIPTOR_HANDLE g_off_rtv_start;
static UINT g_off_rtv_size = 0;
static GpuOffscreen g_offscreens[GPU_D3D12_OFFSCREENS];

// The render pipelines and the views they bind. Everything here is made on the first draw, so a
// device used only for its swap chain pays nothing for it.
static ID3D12RootSignature *g_root_signature = NULL;
// The shader-visible heap holds one two-descriptor table per texture: the texture at tex0 and
// the white texel at tex1. A draw points the root table straight at its texture's pair; nothing
// is copied, so no CopyDescriptorsSimple source-heap restriction applies.
static ID3D12DescriptorHeap *g_srv_heap = NULL;
static D3D12_CPU_DESCRIPTOR_HANDLE g_srv_start;
static D3D12_GPU_DESCRIPTOR_HANDLE g_srv_gpu_start;
static UINT g_srv_size = 0;
/** Pairs allocated; pair 0 is the white pair. A destroyed texture returns its pair here. */
static UINT g_pair_used = 0;
static UINT g_pair_free[GPU_D3D12_TEXTURE_PAIRS];
static UINT g_pair_free_count = 0;
static ID3D12PipelineState *g_pipelines[NATIVE_D3D12_PIPELINE_COUNT];
static GpuTexture g_textures[GPU_D3D12_TEXTURES];
static ID3D12Resource *g_white_texture = NULL;
static int g_pso_created = 0;
static int g_pso_cache_used = 0;
static int g_pipeline_state_failed = 0;

static ID3D11Device *g_d3d11_device = NULL;
static ID3D11DeviceContext *g_d3d11_context = NULL;
static ID3D11On12Device *g_d3d11on12 = NULL;

static int g_initialized = 0;
static int g_hardware = 0;
static int g_warp = 0;
static char g_adapter_name[256] = "";
static int g_lost = 0;
static int g_debug_asked = 0;
static int g_debug_available = 0;
static int g_debug_enabled = 0;
static ID3D12InfoQueue *g_info_queue = NULL;

static int g_in_frame = 0;
static int g_frame_slot = -1;
static int g_frame_target = -1;
static int g_frame_w = 0;
static int g_frame_h = 0;
static D3D12_CPU_DESCRIPTOR_HANDLE g_frame_rtv;
static int g_frame_swap_index = -1;

// ---------------------------------------------------------------------------
// Small helpers

static int env_is_set(const char *name) {
  const char *value = getenv(name);
  return value != NULL && value[0] != 0 && strcmp(value, "0") != 0;
}

static UINT swap_chain_present_flags(void) {
  return g_swap_tearing ? (UINT)DXGI_PRESENT_ALLOW_TEARING : 0;
}

static void mark_lost_if_removed(HRESULT hr) {
  if (hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET) g_lost = 1;
}

/** Waits until the GPU has finished everything the fence had signalled at `value`. */
static int wait_for_fence(uint64_t value) {
  if (g_fence == NULL || value == 0) return 1;
  if (g_fence->GetCompletedValue() >= value) return 1;
  if (g_fence_event == NULL) return 0;
  if (FAILED(g_fence->SetEventOnCompletion(value, g_fence_event))) return 0;
  DWORD waited = WaitForSingleObject(g_fence_event, INFINITE);
  return waited == WAIT_OBJECT_0;
}

/** Waits for every submitted frame and for the last readback's copy. A removed device's fences
 *  never complete: there is nothing left to wait for, and the caller is about to rebuild. */
static void wait_idle(void) {
  if (g_device != NULL && g_device->GetDeviceRemovedReason() != S_OK) return;
  for (int i = 0; i < D3D12_FRAME_SLOTS; i++) wait_for_fence(g_slots[i].fence_value);
  wait_for_fence(g_copy_fence_value);
}

// ---------------------------------------------------------------------------
// d3d12.dll, the factory and the adapter

static int load_api(void) {
  if (g_api.module != NULL) return 1;
  HMODULE module = LoadLibraryA("d3d12.dll");
  if (module == NULL) return 0;
  D3D12Api api;
  memset(&api, 0, sizeof(api));
  api.module = module;
  api.create_device = (PFN_D3D12_CREATE_DEVICE)(void *)GetProcAddress(module, "D3D12CreateDevice");
  api.get_debug_interface =
      (PFN_D3D12_GET_DEBUG_INTERFACE)(void *)GetProcAddress(module, "D3D12GetDebugInterface");
  api.serialize_root_signature = (PFN_D3D12_SERIALIZE_ROOT_SIGNATURE)(void *)GetProcAddress(
      module, "D3D12SerializeRootSignature");
  if (api.create_device == NULL) {
    FreeLibrary(module);
    return 0;
  }
  g_api = api;
  return 1;
}

static int make_factories(void) {
  IDXGIFactory1 *factory1 = NULL;
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory1)))) return 0;
  factory1->QueryInterface(IID_PPV_ARGS(&g_factory2));
  factory1->QueryInterface(IID_PPV_ARGS(&g_factory4));
  // Windows 10 1703's interface; an older system keeps the Factory4 fallback.
  factory1->QueryInterface(IID_PPV_ARGS(&g_factory6));
  factory1->Release();
  return g_factory2 != NULL && g_factory4 != NULL;
}

static int adapter_is_software(IDXGIAdapter1 *adapter) {
  DXGI_ADAPTER_DESC1 desc;
  if (FAILED(adapter->GetDesc1(&desc))) return 1;
  if ((desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0) return 1;
  // A remote or headless session enumerates the Basic Render Driver before a real GPU; it is
  // Direct3D's software device and is skipped the same way WARP is reached below.
  return wcsstr(desc.Description, L"Microsoft Basic") != NULL;
}

/** Makes a device on `adapter` and keeps it when the adapter supports shader model 6.0. */
static int try_adapter(IDXGIAdapter1 *adapter) {
  ID3D12Device *device = NULL;
  if (FAILED(g_api.create_device(adapter, D3D_FEATURE_LEVEL_11_0, IID_PPV_ARGS(&device))) ||
      device == NULL) {
    return 0;
  }
  D3D12_FEATURE_DATA_SHADER_MODEL shader_model;
  memset(&shader_model, 0, sizeof(shader_model));
  shader_model.HighestShaderModel = D3D_SHADER_MODEL_6_0;
  if (FAILED(device->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &shader_model,
                                         sizeof(shader_model))) ||
      shader_model.HighestShaderModel < D3D_SHADER_MODEL_6_0) {
    device->Release();
    return 0;
  }
  g_device = device;
  return 1;
}

static HRESULT enum_adapter(UINT index, IDXGIAdapter1 **out) {
  if (g_factory6 != NULL) {
    return g_factory6->EnumAdapterByGpuPreference(index, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
                                                  IID_PPV_ARGS(out));
  }
  return g_factory4->EnumAdapters1(index, out);
}

static int make_device(void) {
  g_warp = env_is_set("NATIVE_GPU_WARP");
  if (!g_warp) {
    for (UINT i = 0;; i++) {
      IDXGIAdapter1 *adapter = NULL;
      HRESULT hr = enum_adapter(i, &adapter);
      if (hr == DXGI_ERROR_NOT_FOUND || FAILED(hr) || adapter == NULL) break;
      if (adapter_is_software(adapter)) {
        adapter->Release();
        continue;
      }
      int taken = try_adapter(adapter);
      if (taken) {
        g_adapter = adapter;
        g_hardware = 1;
        break;
      }
      adapter->Release();
    }
  }
  if (g_device == NULL) {
    // No usable hardware adapter (or NATIVE_GPU_WARP=1): WARP is Direct3D 12's own software
    // rasterizer and ships in-box, so a build runner or a GPU-less host still draws.
    IDXGIAdapter1 *warp = NULL;
    if (FAILED(g_factory4->EnumWarpAdapter(IID_PPV_ARGS(&warp))) || warp == NULL) return 0;
    int taken = try_adapter(warp);
    if (!taken) {
      warp->Release();
      return 0;
    }
    g_adapter = warp;
    g_hardware = 0;
    g_warp = 1;
  }
  DXGI_ADAPTER_DESC desc;
  if (SUCCEEDED(g_adapter->GetDesc(&desc))) {
    WideCharToMultiByte(CP_UTF8, 0, desc.Description, -1, g_adapter_name, sizeof(g_adapter_name),
                        NULL, NULL);
  }
  return 1;
}

static void enable_debug_layer(void) {
  const char *asked = getenv("NATIVE_D3D12_DEBUG");
  g_debug_asked = asked != NULL && asked[0] != 0 && strcmp(asked, "0") != 0;
  if (!g_debug_asked) return;
  if (g_api.get_debug_interface == NULL) return;
  ID3D12Debug *debug = NULL;
  if (FAILED(g_api.get_debug_interface(IID_PPV_ARGS(&debug))) || debug == NULL) return;
  debug->EnableDebugLayer();
  debug->Release();
  g_debug_available = 1;
  g_debug_enabled = 1;
}

static void attach_info_queue(void) {
  if (!g_debug_enabled || g_device == NULL) return;
  if (FAILED(g_device->QueryInterface(IID_PPV_ARGS(&g_info_queue))) || g_info_queue == NULL) return;
  // A debug-layer error stops a developer where it happens. The automated gate sets
  // NATIVE_D3D12_BREAK=0, which must turn off every break, and reads the stored messages after
  // its run instead; otherwise a break ends the process (exit 2173) and loses its buffered output
  // before the error can be reported.
  const char *break_env = getenv("NATIVE_D3D12_BREAK");
  int break_on_error = break_env == NULL || (break_env[0] != 0 && strcmp(break_env, "0") != 0);
  if (break_on_error) {
    g_info_queue->SetBreakOnSeverity(D3D12_MESSAGE_SEVERITY_CORRUPTION, TRUE);
    g_info_queue->SetBreakOnSeverity(D3D12_MESSAGE_SEVERITY_ERROR, TRUE);
  }
}

// ---------------------------------------------------------------------------
// Queue, fence, frame slots and the offscreen target heap

/** Makes a slot's persistently mapped upload ring. The memory stays mapped for the slot's whole
 *  life; a frame packs its tables and primitives into it at 256-byte-aligned offsets. */
static int create_ring(GpuFrameSlot *slot, size_t bytes) {
  D3D12_HEAP_PROPERTIES heap;
  memset(&heap, 0, sizeof(heap));
  heap.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC desc;
  memset(&desc, 0, sizeof(desc));
  desc.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  desc.Width = (UINT64)bytes;
  desc.Height = 1;
  desc.DepthOrArraySize = 1;
  desc.MipLevels = 1;
  desc.Format = DXGI_FORMAT_UNKNOWN;
  desc.SampleDesc.Count = 1;
  desc.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource *ring = NULL;
  if (FAILED(g_device->CreateCommittedResource(&heap, D3D12_HEAP_FLAG_NONE, &desc,
                                               D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                               IID_PPV_ARGS(&ring)))) {
    return 0;
  }
  unsigned char *mapped = NULL;
  D3D12_RANGE read_range;
  read_range.Begin = 0;
  read_range.End = 0;
  if (FAILED(ring->Map(0, &read_range, (void **)&mapped))) {
    ring->Release();
    return 0;
  }
  slot->ring = ring;
  slot->ring_mapped = mapped;
  slot->ring_size = bytes;
  slot->ring_used = 0;
  slot->ring_gpu = ring->GetGPUVirtualAddress();
  return 1;
}

static void destroy_ring(GpuFrameSlot *slot) {
  if (slot->ring_mapped != NULL) slot->ring->Unmap(0, NULL);
  if (slot->ring != NULL) slot->ring->Release();
  slot->ring = NULL;
  slot->ring_mapped = NULL;
  slot->ring_size = 0;
  slot->ring_used = 0;
  slot->ring_gpu = 0;
}

static int make_frame_state(void) {
  D3D12_COMMAND_QUEUE_DESC queue_desc;
  memset(&queue_desc, 0, sizeof(queue_desc));
  queue_desc.Type = D3D12_COMMAND_LIST_TYPE_DIRECT;
  queue_desc.Priority = D3D12_COMMAND_QUEUE_PRIORITY_NORMAL;
  if (FAILED(g_device->CreateCommandQueue(&queue_desc, IID_PPV_ARGS(&g_queue)))) return 0;

  if (FAILED(g_device->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID_PPV_ARGS(&g_fence)))) return 0;
  g_fence_event = CreateEventW(NULL, FALSE, FALSE, NULL);
  if (g_fence_event == NULL) return 0;

  for (int i = 0; i < D3D12_FRAME_SLOTS; i++) {
    GpuFrameSlot *slot = &g_slots[i];
    if (FAILED(g_device->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT,
                                                IID_PPV_ARGS(&slot->allocator)))) {
      return 0;
    }
    if (FAILED(g_device->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, slot->allocator,
                                           NULL, IID_PPV_ARGS(&slot->list)))) {
      return 0;
    }
    // A new list is recording; close it so the first Reset starts a frame cleanly.
    if (FAILED(slot->list->Close())) return 0;
    slot->fence_value = 0;
    if (!create_ring(slot, GPU_RING_INITIAL_BYTES)) return 0;
  }

  if (FAILED(g_device->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT,
                                              IID_PPV_ARGS(&g_copy_allocator)))) {
    return 0;
  }
  if (FAILED(g_device->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, g_copy_allocator, NULL,
                                         IID_PPV_ARGS(&g_copy_list)))) {
    return 0;
  }
  if (FAILED(g_copy_list->Close())) return 0;

  D3D12_DESCRIPTOR_HEAP_DESC heap_desc;
  memset(&heap_desc, 0, sizeof(heap_desc));
  heap_desc.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
  heap_desc.NumDescriptors = GPU_D3D12_OFFSCREENS;
  if (FAILED(g_device->CreateDescriptorHeap(&heap_desc, IID_PPV_ARGS(&g_off_rtv_heap)))) return 0;
  g_off_rtv_start = g_off_rtv_heap->GetCPUDescriptorHandleForHeapStart();
  g_off_rtv_size = g_device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_RTV);
  return 1;
}

static void free_frame_state(void) {
  for (int i = 0; i < D3D12_FRAME_SLOTS; i++) {
    destroy_ring(&g_slots[i]);
    if (g_slots[i].list != NULL) g_slots[i].list->Release();
    if (g_slots[i].allocator != NULL) g_slots[i].allocator->Release();
    g_slots[i].list = NULL;
    g_slots[i].allocator = NULL;
    g_slots[i].fence_value = 0;
  }
  if (g_copy_list != NULL) g_copy_list->Release();
  if (g_copy_allocator != NULL) g_copy_allocator->Release();
  g_copy_list = NULL;
  g_copy_allocator = NULL;
  g_copy_fence_value = 0;
  if (g_off_rtv_heap != NULL) g_off_rtv_heap->Release();
  g_off_rtv_heap = NULL;
  if (g_fence_event != NULL) CloseHandle(g_fence_event);
  g_fence_event = NULL;
  if (g_fence != NULL) g_fence->Release();
  g_fence = NULL;
  if (g_queue != NULL) g_queue->Release();
  g_queue = NULL;
  g_fence_value = 0;
  g_next_slot = 0;
}

// ---------------------------------------------------------------------------
// The window's swap chain

static void release_swap(void) {
  for (int i = 0; i < D3D12_SWAP_BUFFERS; i++) {
    if (g_swap_buffers[i] != NULL) g_swap_buffers[i]->Release();
    g_swap_buffers[i] = NULL;
  }
  if (g_swap_rtv_heap != NULL) g_swap_rtv_heap->Release();
  g_swap_rtv_heap = NULL;
  if (g_swap2 != NULL) g_swap2->Release();
  g_swap2 = NULL;
  if (g_swap != NULL) g_swap->Release();
  g_swap = NULL;
  g_latency_object = NULL;
  g_frames_presented = 0;
}

/** Makes an RTV heap and view for each back buffer of the current chain. */
static int make_swap_rtvs(void) {
  D3D12_DESCRIPTOR_HEAP_DESC heap_desc;
  memset(&heap_desc, 0, sizeof(heap_desc));
  heap_desc.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
  heap_desc.NumDescriptors = D3D12_SWAP_BUFFERS;
  if (FAILED(g_device->CreateDescriptorHeap(&heap_desc, IID_PPV_ARGS(&g_swap_rtv_heap)))) return 0;
  UINT size = g_device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_RTV);
  D3D12_CPU_DESCRIPTOR_HANDLE start = g_swap_rtv_heap->GetCPUDescriptorHandleForHeapStart();
  for (int i = 0; i < D3D12_SWAP_BUFFERS; i++) {
    if (FAILED(g_swap->GetBuffer((UINT)i, IID_PPV_ARGS(&g_swap_buffers[i])))) return 0;
    g_swap_rtvs[i] = start;
    g_swap_rtvs[i].ptr += (SIZE_T)i * (SIZE_T)size;
    g_device->CreateRenderTargetView(g_swap_buffers[i], NULL, g_swap_rtvs[i]);
  }
  return 1;
}

static int swap_tearing_supported(void) {
  IDXGIFactory5 *factory5 = NULL;
  if (g_factory2 == NULL || FAILED(g_factory2->QueryInterface(IID_PPV_ARGS(&factory5))) ||
      factory5 == NULL) {
    return 0;
  }
  BOOL supported = FALSE;
  HRESULT hr = factory5->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING, &supported,
                                             sizeof(supported));
  factory5->Release();
  return SUCCEEDED(hr) && supported;
}

static int create_swap(HWND hwnd, int w, int h) {
  DXGI_SWAP_CHAIN_DESC1 desc;
  memset(&desc, 0, sizeof(desc));
  desc.Width = (UINT)w;
  desc.Height = (UINT)h;
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
  desc.BufferCount = D3D12_SWAP_BUFFERS;
  desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
  desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
  UINT flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
  g_swap_tearing = 0;
  if (swap_tearing_supported()) {
    flags |= DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING;
    g_swap_tearing = 1;
  }
  desc.Flags = (DXGI_SWAP_CHAIN_FLAG)flags;

  IDXGISwapChain1 *swap1 = NULL;
  HRESULT hr = g_factory2->CreateSwapChainForHwnd((IUnknown *)g_queue, hwnd, &desc, NULL, NULL,
                                                  &swap1);
  if (FAILED(hr)) {
    // A driver or an older system may refuse one of the flags: drop tearing first, then the
    // waitable object, rather than falling back to a blit chain (D3D12 has none).
    g_swap_tearing = 0;
    desc.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
    hr = g_factory2->CreateSwapChainForHwnd((IUnknown *)g_queue, hwnd, &desc, NULL, NULL, &swap1);
  }
  if (FAILED(hr)) {
    desc.Flags = (DXGI_SWAP_CHAIN_FLAG)0;
    hr = g_factory2->CreateSwapChainForHwnd((IUnknown *)g_queue, hwnd, &desc, NULL, NULL, &swap1);
  }
  if (FAILED(hr) || swap1 == NULL) return 0;
  g_swap_flags = desc.Flags;

  if (FAILED(swap1->QueryInterface(IID_PPV_ARGS(&g_swap)))) {
    swap1->Release();
    return 0;
  }
  swap1->Release();

  if (SUCCEEDED(g_swap->QueryInterface(IID_PPV_ARGS(&g_swap2))) && g_swap2 != NULL) {
    g_swap2->SetMaximumFrameLatency(2);
    g_latency_object = g_swap2->GetFrameLatencyWaitableObject();
  }
  // Alt+Enter would switch the output's mode; a page's own fullscreen path is the app's.
  g_factory2->MakeWindowAssociation(hwnd, DXGI_MWA_NO_ALT_ENTER);
  if (!make_swap_rtvs()) {
    release_swap();
    return 0;
  }
  g_swap_w = w;
  g_swap_h = h;
  g_swap_monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
  g_frames_presented = 0;
  return 1;
}

int gpu_d3d12_attach_hwnd(void *hwnd, int w, int h) {
  if (hwnd == NULL || w <= 0 || h <= 0) return 0;
  if (!gpu_d3d12_init()) return 0;
  wait_idle();
  release_swap();
  g_hwnd = (HWND)hwnd;
  if (!create_swap(g_hwnd, w, h)) {
    g_hwnd = NULL;
    g_swap_w = 0;
    g_swap_h = 0;
    return 0;
  }
  return 1;
}

void gpu_d3d12_detach_hwnd(void) {
  wait_idle();
  release_swap();
  g_hwnd = NULL;
  g_swap_w = 0;
  g_swap_h = 0;
  g_swap_monitor = NULL;
}

int gpu_d3d12_resize(int w, int h) {
  if (w <= 0 || h <= 0) return 0;
  if (g_swap == NULL || g_device == NULL) return 0;
  if (w == g_swap_w && h == g_swap_h) return 1;
  wait_idle();
  // ResizeBuffers refuses while this process holds a reference to a back buffer.
  for (int i = 0; i < D3D12_SWAP_BUFFERS; i++) {
    if (g_swap_buffers[i] != NULL) g_swap_buffers[i]->Release();
    g_swap_buffers[i] = NULL;
  }
  if (g_swap_rtv_heap != NULL) g_swap_rtv_heap->Release();
  g_swap_rtv_heap = NULL;
  HRESULT hr = g_swap->ResizeBuffers(0, (UINT)w, (UINT)h, DXGI_FORMAT_UNKNOWN, g_swap_flags);
  if (FAILED(hr)) {
    // The chain has lost its back buffers and views: the next frame begins a recovery rather
    // than drawing into handles that no longer name anything.
    mark_lost_if_removed(hr);
    g_lost = 1;
    return 0;
  }
  if (!make_swap_rtvs()) {
    g_lost = 1;
    return 0;
  }
  g_swap_w = w;
  g_swap_h = h;
  g_frames_presented = 0;
  return 1;
}

int gpu_d3d12_retarget(void) {
  if (g_swap == NULL || g_hwnd == NULL) return 0;
  HMONITOR monitor = MonitorFromWindow(g_hwnd, MONITOR_DEFAULTTONEAREST);
  if (monitor == NULL || monitor == g_swap_monitor) return 1;
  wait_idle();
  release_swap();
  if (!create_swap(g_hwnd, g_swap_w, g_swap_h)) return 0;
  return 1;
}

int gpu_d3d12_device_lost(void) {
  if (g_device == NULL) return g_initialized ? 1 : 0;
  if (!g_lost && g_device->GetDeviceRemovedReason() != S_OK) g_lost = 1;
  return g_lost;
}

// ---------------------------------------------------------------------------
// Offscreen targets

static GpuOffscreen *offscreen_get(int id) {
  if (id < 0 || id >= GPU_D3D12_OFFSCREENS) return NULL;
  return g_offscreens[id].used ? &g_offscreens[id] : NULL;
}

int gpu_d3d12_offscreen_create(int w, int h) {
  if (w <= 0 || h <= 0) return -1;
  if (!gpu_d3d12_init()) return -1;
  int id = -1;
  for (int i = 0; i < GPU_D3D12_OFFSCREENS; i++) {
    if (!g_offscreens[i].used) {
      id = i;
      break;
    }
  }
  if (id < 0) return -1;
  GpuOffscreen *target = &g_offscreens[id];
  memset(target, 0, sizeof(*target));
  D3D12_HEAP_PROPERTIES heap;
  memset(&heap, 0, sizeof(heap));
  heap.Type = D3D12_HEAP_TYPE_DEFAULT;
  heap.CPUPageProperty = D3D12_CPU_PAGE_PROPERTY_UNKNOWN;
  heap.MemoryPoolPreference = D3D12_MEMORY_POOL_UNKNOWN;
  heap.CreationNodeMask = 1;
  heap.VisibleNodeMask = 1;
  D3D12_RESOURCE_DESC desc;
  memset(&desc, 0, sizeof(desc));
  desc.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  desc.Width = (UINT64)w;
  desc.Height = (UINT)h;
  desc.DepthOrArraySize = 1;
  desc.MipLevels = 1;
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
  desc.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
  if (FAILED(g_device->CreateCommittedResource(&heap, D3D12_HEAP_FLAG_NONE, &desc,
                                               D3D12_RESOURCE_STATE_RENDER_TARGET, NULL,
                                               IID_PPV_ARGS(&target->texture)))) {
    return -1;
  }
  target->rtv = g_off_rtv_start;
  target->rtv.ptr += (SIZE_T)id * (SIZE_T)g_off_rtv_size;
  g_device->CreateRenderTargetView(target->texture, NULL, target->rtv);
  target->w = w;
  target->h = h;
  target->used = 1;
  return id;
}

void gpu_d3d12_offscreen_destroy(int id) {
  GpuOffscreen *target = offscreen_get(id);
  if (target == NULL) return;
  wait_idle();
  if (target->readback != NULL) target->readback->Release();
  if (target->texture != NULL) target->texture->Release();
  memset(target, 0, sizeof(*target));
}

// ---------------------------------------------------------------------------
// Frames

/** One back-buffer state transition. A swap chain hands its buffers back in PRESENT after every
 *  Present, so a frame has to move the one it draws into to RENDER_TARGET and back before the next
 *  Present; D3D12 rejects rendering into a buffer left in the wrong state. */
static void swap_barrier(ID3D12GraphicsCommandList *list, int index, D3D12_RESOURCE_STATES before,
                         D3D12_RESOURCE_STATES after) {
  if (list == NULL || index < 0 || index >= D3D12_SWAP_BUFFERS || g_swap_buffers[index] == NULL) {
    return;
  }
  D3D12_RESOURCE_BARRIER barrier;
  memset(&barrier, 0, sizeof(barrier));
  barrier.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
  barrier.Transition.pResource = g_swap_buffers[index];
  barrier.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
  barrier.Transition.StateBefore = before;
  barrier.Transition.StateAfter = after;
  list->ResourceBarrier(1, &barrier);
}

static int frame_target_rtv(int target, D3D12_CPU_DESCRIPTOR_HANDLE *rtv, int *swap_index) {
  *swap_index = -1;
  if (target < 0) {
    if (g_swap == NULL) return 0;
    UINT index = g_swap->GetCurrentBackBufferIndex();
    if (index >= D3D12_SWAP_BUFFERS) return 0;
    *rtv = g_swap_rtvs[index];
    *swap_index = (int)index;
    return 1;
  }
  GpuOffscreen *offscreen = offscreen_get(target);
  if (offscreen == NULL || offscreen->texture == NULL) return 0;
  *rtv = offscreen->rtv;
  return 1;
}

int gpu_d3d12_begin(int target, int w, int h) {
  if (!gpu_d3d12_init() || w <= 0 || h <= 0) return 0;
  if (g_in_frame) return 0;
  if (gpu_d3d12_device_lost()) return 0;

  D3D12_CPU_DESCRIPTOR_HANDLE rtv;
  int swap_index = -1;
  if (!frame_target_rtv(target, &rtv, &swap_index)) return 0;

  // The window's chain has two frames of latency; waiting for it keeps the CPU from running a
  // frame the display is not ready for. A hidden window or a remote session can leave it
  // unsignalled: the timeout draws anyway rather than freezing the frame loop.
  if (target < 0 && g_latency_object != NULL && g_frames_presented > 0) {
    WaitForSingleObject(g_latency_object, D3D12_LATENCY_WAIT_MS);
  }

  int index = g_next_slot;
  GpuFrameSlot *slot = &g_slots[index];
  if (!wait_for_fence(slot->fence_value)) return 0;
  HRESULT hr = slot->allocator->Reset();
  if (FAILED(hr)) {
    mark_lost_if_removed(hr);
    return 0;
  }
  hr = slot->list->Reset(slot->allocator, NULL);
  if (FAILED(hr)) {
    mark_lost_if_removed(hr);
    return 0;
  }

  D3D12_VIEWPORT viewport;
  viewport.TopLeftX = 0.0f;
  viewport.TopLeftY = 0.0f;
  viewport.Width = (FLOAT)w;
  viewport.Height = (FLOAT)h;
  viewport.MinDepth = 0.0f;
  viewport.MaxDepth = 1.0f;
  D3D12_RECT scissor = {0, 0, w, h};
  slot->list->RSSetViewports(1, &viewport);
  slot->list->RSSetScissorRects(1, &scissor);
  // The back buffer comes back from Present in PRESENT; it may only be bound and cleared as a
  // render target once it has been transitioned, and end() moves it back before Present.
  swap_barrier(slot->list, swap_index, D3D12_RESOURCE_STATE_PRESENT,
               D3D12_RESOURCE_STATE_RENDER_TARGET);
  slot->list->OMSetRenderTargets(1, &rtv, FALSE, NULL);

  slot->ring_used = 0;
  slot->ring_frozen = 0;
  g_frame_slot = index;
  g_frame_target = target;
  g_frame_w = w;
  g_frame_h = h;
  g_frame_rtv = rtv;
  g_frame_swap_index = swap_index;
  g_in_frame = 1;
  return 1;
}

void gpu_d3d12_clear(uint32_t rgba) {
  if (!g_in_frame || g_frame_slot < 0) return;
  GpuFrameSlot *slot = &g_slots[g_frame_slot];
  // The target stores premultiplied alpha, as every compositor surface here does.
  float alpha = (float)(rgba & 255u) / 255.0f;
  float colour[4];
  colour[0] = (float)((rgba >> 24) & 255u) / 255.0f * alpha;
  colour[1] = (float)((rgba >> 16) & 255u) / 255.0f * alpha;
  colour[2] = (float)((rgba >> 8) & 255u) / 255.0f * alpha;
  colour[3] = alpha;
  slot->list->ClearRenderTargetView(g_frame_rtv, colour, 0, NULL);
}

static int present_swap(void) {
  if (g_swap == NULL) return 0;
  HRESULT hr = g_swap->Present(0, (UINT)swap_chain_present_flags());
  mark_lost_if_removed(hr);
  g_frames_presented++;
  // DXGI_STATUS_OCCLUDED (a hidden or covered window) is a successful present; only a device
  // loss is an error here.
  return SUCCEEDED(hr);
}

int gpu_d3d12_end(int present) {
  if (!g_in_frame || g_frame_slot < 0) return 0;
  int index = g_frame_slot;
  GpuFrameSlot *slot = &g_slots[index];
  int target = g_frame_target;
  // The drawable goes back to PRESENT before the command list closes, which is the only state
  // Present accepts.
  if (target < 0) {
    swap_barrier(slot->list, g_frame_swap_index, D3D12_RESOURCE_STATE_RENDER_TARGET,
                 D3D12_RESOURCE_STATE_PRESENT);
  }
  HRESULT hr = slot->list->Close();
  if (FAILED(hr)) {
    // A list that cannot be closed leaves the slot's work in an unknown state; stop drawing
    // until the device is rebuilt rather than reset an allocator the GPU may still be reading.
    mark_lost_if_removed(hr);
    g_lost = 1;
    g_in_frame = 0;
    g_frame_slot = -1;
    return 0;
  }
  ID3D12CommandList *lists[1] = {(ID3D12CommandList *)slot->list};
  g_queue->ExecuteCommandLists(1, lists);
  g_fence_value++;
  hr = g_queue->Signal(g_fence, g_fence_value);
  if (FAILED(hr)) {
    mark_lost_if_removed(hr);
    g_lost = 1;
    g_in_frame = 0;
    g_frame_slot = -1;
    return 0;
  }
  slot->fence_value = g_fence_value;
  g_next_slot = (index + 1) % D3D12_FRAME_SLOTS;
  g_in_frame = 0;
  g_frame_slot = -1;
  g_frame_swap_index = -1;
  if (present && target < 0) present_swap();
  return gpu_d3d12_device_lost() ? 0 : 1;
}

int gpu_d3d12_readback(int target, unsigned char *out, int stride) {
  GpuOffscreen *offscreen = offscreen_get(target);
  if (offscreen == NULL || offscreen->texture == NULL || out == NULL || stride <= 0) return 0;
  if (g_in_frame || g_device == NULL) return 0;
  if (!wait_for_fence(g_copy_fence_value)) return 0;

  D3D12_RESOURCE_DESC desc = offscreen->texture->GetDesc();
  D3D12_PLACED_SUBRESOURCE_FOOTPRINT footprint;
  memset(&footprint, 0, sizeof(footprint));
  UINT rows = 0;
  UINT64 row_bytes = 0;
  UINT64 total_bytes = 0;
  g_device->GetCopyableFootprints(&desc, 0, 1, 0, &footprint, &rows, &row_bytes, &total_bytes);
  if (total_bytes == 0) return 0;
  if (offscreen->readback == NULL || offscreen->readback_bytes < total_bytes) {
    if (offscreen->readback != NULL) offscreen->readback->Release();
    offscreen->readback = NULL;
    offscreen->readback_bytes = 0;
    D3D12_HEAP_PROPERTIES heap;
    memset(&heap, 0, sizeof(heap));
    heap.Type = D3D12_HEAP_TYPE_READBACK;
    D3D12_RESOURCE_DESC buffer_desc;
    memset(&buffer_desc, 0, sizeof(buffer_desc));
    buffer_desc.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    buffer_desc.Width = total_bytes;
    buffer_desc.Height = 1;
    buffer_desc.DepthOrArraySize = 1;
    buffer_desc.MipLevels = 1;
    buffer_desc.Format = DXGI_FORMAT_UNKNOWN;
    buffer_desc.SampleDesc.Count = 1;
    buffer_desc.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    if (FAILED(g_device->CreateCommittedResource(&heap, D3D12_HEAP_FLAG_NONE, &buffer_desc,
                                                 D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                 IID_PPV_ARGS(&offscreen->readback)))) {
      return 0;
    }
    offscreen->readback_bytes = total_bytes;
  }

  HRESULT hr = g_copy_allocator->Reset();
  if (FAILED(hr)) return 0;
  hr = g_copy_list->Reset(g_copy_allocator, NULL);
  if (FAILED(hr)) return 0;
  D3D12_RESOURCE_BARRIER barrier;
  memset(&barrier, 0, sizeof(barrier));
  barrier.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
  barrier.Transition.pResource = offscreen->texture;
  barrier.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
  barrier.Transition.StateBefore = D3D12_RESOURCE_STATE_RENDER_TARGET;
  barrier.Transition.StateAfter = D3D12_RESOURCE_STATE_COPY_SOURCE;
  g_copy_list->ResourceBarrier(1, &barrier);
  D3D12_TEXTURE_COPY_LOCATION dst;
  memset(&dst, 0, sizeof(dst));
  dst.pResource = offscreen->readback;
  dst.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
  dst.PlacedFootprint = footprint;
  D3D12_TEXTURE_COPY_LOCATION src;
  memset(&src, 0, sizeof(src));
  src.pResource = offscreen->texture;
  src.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
  src.SubresourceIndex = 0;
  g_copy_list->CopyTextureRegion(&dst, 0, 0, 0, &src, NULL);
  barrier.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_SOURCE;
  barrier.Transition.StateAfter = D3D12_RESOURCE_STATE_RENDER_TARGET;
  g_copy_list->ResourceBarrier(1, &barrier);
  hr = g_copy_list->Close();
  if (FAILED(hr)) {
    g_lost = 1;
    return 0;
  }
  ID3D12CommandList *lists[1] = {(ID3D12CommandList *)g_copy_list};
  g_queue->ExecuteCommandLists(1, lists);
  g_fence_value++;
  hr = g_queue->Signal(g_fence, g_fence_value);
  if (FAILED(hr)) {
    mark_lost_if_removed(hr);
    g_lost = 1;
    return 0;
  }
  g_copy_fence_value = g_fence_value;
  if (!wait_for_fence(g_copy_fence_value)) return 0;

  D3D12_RANGE read_range;
  read_range.Begin = 0;
  read_range.End = (SIZE_T)total_bytes;
  void *mapped = NULL;
  if (FAILED(offscreen->readback->Map(0, &read_range, &mapped)) || mapped == NULL) return 0;
  const unsigned char *rows_base = (const unsigned char *)mapped + footprint.Offset;
  for (int y = 0; y < offscreen->h; y++) {
    const unsigned char *source = rows_base + (SIZE_T)y * (SIZE_T)footprint.Footprint.RowPitch;
    unsigned char *destination = out + (SIZE_T)y * (SIZE_T)stride;
    for (int x = 0; x < offscreen->w; x++) {
      const unsigned char *px = source + (SIZE_T)x * 4u;
      unsigned alpha = px[3];
      if (alpha == 0) {
        destination[x * 4 + 0] = destination[x * 4 + 1] = 0;
        destination[x * 4 + 2] = destination[x * 4 + 3] = 0;
      } else {
        // BGRA premultiplied to straight RGBA, rounded the way the D3D11 path reads its pixels.
        destination[x * 4 + 0] = (unsigned char)((px[2] * 255u + alpha / 2u) / alpha);
        destination[x * 4 + 1] = (unsigned char)((px[1] * 255u + alpha / 2u) / alpha);
        destination[x * 4 + 2] = (unsigned char)((px[0] * 255u + alpha / 2u) / alpha);
        destination[x * 4 + 3] = (unsigned char)alpha;
      }
    }
  }
  D3D12_RANGE written;
  written.Begin = 0;
  written.End = 0;
  offscreen->readback->Unmap(0, &written);
  return 1;
}

// ---------------------------------------------------------------------------
// The render pipelines: root signature, upload ring, lazy PSOs and the pipeline library

/** Releases every object the draw path holds. The device is idle when this runs. */
static void pipeline_state_release(void) {
  for (size_t i = 0; i < NATIVE_D3D12_PIPELINE_COUNT; i++) {
    if (g_pipelines[i] != NULL) g_pipelines[i]->Release();
    g_pipelines[i] = NULL;
  }
  for (int i = 0; i < GPU_D3D12_TEXTURES; i++) {
    if (g_textures[i].texture != NULL) g_textures[i].texture->Release();
    memset(&g_textures[i], 0, sizeof(g_textures[i]));
  }
  if (g_white_texture != NULL) g_white_texture->Release();
  g_white_texture = NULL;
  if (g_root_signature != NULL) g_root_signature->Release();
  g_root_signature = NULL;
  if (g_srv_heap != NULL) g_srv_heap->Release();
  g_srv_heap = NULL;
  g_pair_used = 0;
  g_pair_free_count = 0;
  g_pipeline_state_failed = 0;
}

/** The 13-DWORD root signature every pipeline shares: the view constants, the four buffer views
 *  and one two-descriptor table for the textures, with two static clamp samplers. */
static int make_root_signature(void) {
  D3D12_ROOT_PARAMETER params[6];
  memset(params, 0, sizeof(params));
  params[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_32BIT_CONSTANTS;
  params[0].Constants.ShaderRegister = 3;
  params[0].Constants.RegisterSpace = 0;
  params[0].Constants.Num32BitValues = 4;  // ViewPush: view width, height, pad, pad
  params[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;
  static const UINT kBufferRegisters[4] = {0, 1, 2, 4};
  for (int i = 0; i < 4; i++) {
    params[1 + i].ParameterType = D3D12_ROOT_PARAMETER_TYPE_SRV;
    params[1 + i].Descriptor.ShaderRegister = kBufferRegisters[i];
    params[1 + i].Descriptor.RegisterSpace = 0;
    params[1 + i].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;
  }
  D3D12_DESCRIPTOR_RANGE texture_range;
  memset(&texture_range, 0, sizeof(texture_range));
  texture_range.RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
  texture_range.NumDescriptors = 2;
  texture_range.BaseShaderRegister = 0;
  texture_range.RegisterSpace = 1;
  texture_range.OffsetInDescriptorsFromTableStart = 0;
  params[5].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
  params[5].DescriptorTable.NumDescriptorRanges = 1;
  params[5].DescriptorTable.pDescriptorRanges = &texture_range;
  params[5].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

  D3D12_STATIC_SAMPLER_DESC samplers[2];
  memset(samplers, 0, sizeof(samplers));
  samplers[0].Filter = D3D12_FILTER_MIN_MAG_MIP_POINT;
  samplers[0].AddressU = samplers[0].AddressV = samplers[0].AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
  samplers[0].MaxAnisotropy = 1;
  samplers[0].ComparisonFunc = D3D12_COMPARISON_FUNC_NEVER;
  samplers[0].MaxLOD = FLT_MAX;
  samplers[0].ShaderRegister = 0;
  samplers[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
  samplers[1] = samplers[0];
  samplers[1].Filter = D3D12_FILTER_MIN_MAG_MIP_LINEAR;
  samplers[1].ShaderRegister = 1;

  D3D12_ROOT_SIGNATURE_DESC desc;
  memset(&desc, 0, sizeof(desc));
  desc.NumParameters = 6;
  desc.pParameters = params;
  desc.NumStaticSamplers = 2;
  desc.pStaticSamplers = samplers;
  desc.Flags = D3D12_ROOT_SIGNATURE_FLAG_NONE;
  void *blob = NULL;
  void *errors = NULL;
  if (!gpu_d3d12_serialize_root_signature(&desc, D3D_ROOT_SIGNATURE_VERSION_1, &blob, &errors)) {
    if (errors != NULL) ((ID3DBlob *)errors)->Release();
    return 0;
  }
  if (errors != NULL) ((ID3DBlob *)errors)->Release();
  ID3DBlob *signature = (ID3DBlob *)blob;
  HRESULT hr = g_device->CreateRootSignature(0, signature->GetBufferPointer(),
                                             signature->GetBufferSize(),
                                             IID_PPV_ARGS(&g_root_signature));
  signature->Release();
  return SUCCEEDED(hr) && g_root_signature != NULL;
}

/** Uploads premultiplied RGBA8 rows into a new BGRA8 texture and leaves it sampled. Runs on the
 *  copy list, which the caller has serialized against the frame queue. */
static ID3D12Resource *upload_texture_resource(int w, int h, const unsigned char *pixels,
                                               int stride, int rgba) {
  D3D12_HEAP_PROPERTIES heap;
  memset(&heap, 0, sizeof(heap));
  heap.Type = D3D12_HEAP_TYPE_DEFAULT;
  D3D12_RESOURCE_DESC desc;
  memset(&desc, 0, sizeof(desc));
  desc.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  desc.Width = (UINT64)w;
  desc.Height = (UINT)h;
  desc.DepthOrArraySize = 1;
  desc.MipLevels = 1;
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
  ID3D12Resource *texture = NULL;
  if (FAILED(g_device->CreateCommittedResource(&heap, D3D12_HEAP_FLAG_NONE, &desc,
                                               D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                               IID_PPV_ARGS(&texture)))) {
    return NULL;
  }
  size_t row_pitch = ((size_t)w * 4u + 255u) & ~(size_t)255u;
  size_t upload_bytes = row_pitch * (size_t)h;
  D3D12_HEAP_PROPERTIES upload_heap;
  memset(&upload_heap, 0, sizeof(upload_heap));
  upload_heap.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC upload_desc;
  memset(&upload_desc, 0, sizeof(upload_desc));
  upload_desc.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  upload_desc.Width = (UINT64)upload_bytes;
  upload_desc.Height = 1;
  upload_desc.DepthOrArraySize = 1;
  upload_desc.MipLevels = 1;
  upload_desc.Format = DXGI_FORMAT_UNKNOWN;
  upload_desc.SampleDesc.Count = 1;
  upload_desc.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource *upload = NULL;
  if (FAILED(g_device->CreateCommittedResource(&upload_heap, D3D12_HEAP_FLAG_NONE, &upload_desc,
                                               D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                               IID_PPV_ARGS(&upload)))) {
    texture->Release();
    return NULL;
  }
  unsigned char *mapped = NULL;
  D3D12_RANGE read_range;
  read_range.Begin = 0;
  read_range.End = 0;
  if (FAILED(upload->Map(0, &read_range, (void **)&mapped)) || mapped == NULL) {
    upload->Release();
    texture->Release();
    return NULL;
  }
  for (int y = 0; y < h; y++) {
    const unsigned char *source = pixels + (size_t)y * (size_t)stride;
    unsigned char *destination = mapped + (size_t)y * row_pitch;
    for (int x = 0; x < w; x++) {
      // Premultiplied RGBA to the BGRA the texture holds (or BGRA straight through).
      destination[x * 4 + 0] = source[x * 4 + (rgba ? 2 : 0)];
      destination[x * 4 + 1] = source[x * 4 + 1];
      destination[x * 4 + 2] = source[x * 4 + (rgba ? 0 : 2)];
      destination[x * 4 + 3] = source[x * 4 + 3];
    }
    memset(destination + (size_t)w * 4u, 0, row_pitch - (size_t)w * 4u);
  }
  D3D12_RANGE written;
  written.Begin = 0;
  written.End = 0;
  upload->Unmap(0, &written);

  if (!wait_for_fence(g_copy_fence_value)) {
    upload->Release();
    texture->Release();
    return NULL;
  }
  HRESULT hr = g_copy_allocator->Reset();
  if (SUCCEEDED(hr)) hr = g_copy_list->Reset(g_copy_allocator, NULL);
  if (SUCCEEDED(hr)) {
    D3D12_TEXTURE_COPY_LOCATION src;
    memset(&src, 0, sizeof(src));
    src.pResource = upload;
    src.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    src.PlacedFootprint.Offset = 0;
    src.PlacedFootprint.Footprint.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    src.PlacedFootprint.Footprint.Width = (UINT)w;
    src.PlacedFootprint.Footprint.Height = (UINT)h;
    src.PlacedFootprint.Footprint.Depth = 1;
    src.PlacedFootprint.Footprint.RowPitch = (UINT)row_pitch;
    D3D12_TEXTURE_COPY_LOCATION dst;
    memset(&dst, 0, sizeof(dst));
    dst.pResource = texture;
    dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    dst.SubresourceIndex = 0;
    g_copy_list->CopyTextureRegion(&dst, 0, 0, 0, &src, NULL);
    D3D12_RESOURCE_BARRIER barrier;
    memset(&barrier, 0, sizeof(barrier));
    barrier.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    barrier.Transition.pResource = texture;
    barrier.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    barrier.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
    barrier.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    g_copy_list->ResourceBarrier(1, &barrier);
    hr = g_copy_list->Close();
  }
  if (SUCCEEDED(hr)) {
    ID3D12CommandList *lists[1] = {(ID3D12CommandList *)g_copy_list};
    g_queue->ExecuteCommandLists(1, lists);
    g_fence_value++;
    hr = g_queue->Signal(g_fence, g_fence_value);
    if (SUCCEEDED(hr)) {
      g_copy_fence_value = g_fence_value;
      wait_for_fence(g_copy_fence_value);
    }
  }
  upload->Release();
  if (FAILED(hr)) {
    texture->Release();
    return NULL;
  }
  return texture;
}

static D3D12_CPU_DESCRIPTOR_HANDLE descriptor_cpu(UINT index) {
  D3D12_CPU_DESCRIPTOR_HANDLE handle = g_srv_start;
  handle.ptr += (SIZE_T)index * (SIZE_T)g_srv_size;
  return handle;
}

static D3D12_GPU_DESCRIPTOR_HANDLE descriptor_gpu(UINT index) {
  D3D12_GPU_DESCRIPTOR_HANDLE handle = g_srv_gpu_start;
  handle.ptr += (UINT64)index * (UINT64)g_srv_size;
  return handle;
}

static int make_white_texture(void) {
  static const unsigned char white[4] = {255, 255, 255, 255};
  g_white_texture = upload_texture_resource(1, 1, white, 4, 1);
  if (g_white_texture == NULL) return 0;
  D3D12_SHADER_RESOURCE_VIEW_DESC srv;
  memset(&srv, 0, sizeof(srv));
  srv.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  srv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
  srv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  srv.Texture2D.MipLevels = 1;
  // Pair 0 is white in both slots, for quads and for a texture that has no valid id.
  g_device->CreateShaderResourceView(g_white_texture, &srv, descriptor_cpu(0));
  g_device->CreateShaderResourceView(g_white_texture, &srv, descriptor_cpu(1));
  g_pair_used = 1;
  return 1;
}

/** The file a pipeline's cached driver blob is saved to: one per adapter, shader set and
 *  pipeline. */
static void pipeline_cache_path(const char *name, char *out, size_t capacity) {
  out[0] = 0;
  const char *local = getenv("LOCALAPPDATA");
  if (local == NULL || local[0] == 0) return;
  uint64_t hash = 14695981039346656037ull;
  const unsigned char *bytes;
  size_t len;
#define FNV_BYTES(data, size)                                       \
  do {                                                              \
    bytes = (const unsigned char *)(data);                          \
    len = (size);                                                   \
    while (len-- > 0) {                                             \
      hash ^= *bytes++;                                             \
      hash *= 1099511628211ull;                                     \
    }                                                               \
  } while (0)
  DXGI_ADAPTER_DESC adapter;
  if (g_adapter != NULL && SUCCEEDED(g_adapter->GetDesc(&adapter))) {
    FNV_BYTES(&adapter.AdapterLuid, sizeof(adapter.AdapterLuid));
    FNV_BYTES(&adapter.VendorId, sizeof(adapter.VendorId));
    FNV_BYTES(&adapter.DeviceId, sizeof(adapter.DeviceId));
    FNV_BYTES(&adapter.SubSysId, sizeof(adapter.SubSysId));
    FNV_BYTES(&adapter.Revision, sizeof(adapter.Revision));
  }
  for (size_t i = 0; i < NATIVE_D3D12_PIPELINE_COUNT; i++) {
    FNV_BYTES(kNativeD3D12Pipelines[i].vertex, kNativeD3D12Pipelines[i].vertex_len);
    FNV_BYTES(kNativeD3D12Pipelines[i].fragment, kNativeD3D12Pipelines[i].fragment_len);
  }
  FNV_BYTES(name, strlen(name));
#undef FNV_BYTES
  snprintf(out, capacity, "%s\\native\\pso-%s-%016llx.bin", local, name,
           (unsigned long long)hash);
}

/** Fills the state a manifest pipeline draws with. */
static void fill_pipeline_desc(int index, D3D12_GRAPHICS_PIPELINE_STATE_DESC *desc) {
  const NativeD3D12Pipeline *pipeline = &kNativeD3D12Pipelines[index];
  memset(desc, 0, sizeof(*desc));
  desc->pRootSignature = g_root_signature;
  desc->VS.pShaderBytecode = pipeline->vertex;
  desc->VS.BytecodeLength = pipeline->vertex_len;
  desc->PS.pShaderBytecode = pipeline->fragment;
  desc->PS.BytecodeLength = pipeline->fragment_len;
  desc->BlendState.RenderTarget[0].BlendEnable = pipeline->blend == NATIVE_D3D12_BLEND_PREMULTIPLIED;
  desc->BlendState.RenderTarget[0].SrcBlend = D3D12_BLEND_ONE;
  desc->BlendState.RenderTarget[0].DestBlend = D3D12_BLEND_INV_SRC_ALPHA;
  desc->BlendState.RenderTarget[0].BlendOp = D3D12_BLEND_OP_ADD;
  desc->BlendState.RenderTarget[0].SrcBlendAlpha = D3D12_BLEND_ONE;
  desc->BlendState.RenderTarget[0].DestBlendAlpha = D3D12_BLEND_INV_SRC_ALPHA;
  desc->BlendState.RenderTarget[0].BlendOpAlpha = D3D12_BLEND_OP_ADD;
  desc->BlendState.RenderTarget[0].RenderTargetWriteMask = D3D12_COLOR_WRITE_ENABLE_ALL;
  desc->RasterizerState.FillMode = D3D12_FILL_MODE_SOLID;
  desc->RasterizerState.CullMode = D3D12_CULL_MODE_NONE;
  desc->RasterizerState.FrontCounterClockwise = FALSE;
  desc->RasterizerState.DepthBias = D3D12_DEFAULT_DEPTH_BIAS;
  desc->RasterizerState.DepthBiasClamp = D3D12_DEFAULT_DEPTH_BIAS_CLAMP;
  desc->RasterizerState.SlopeScaledDepthBias = D3D12_DEFAULT_SLOPE_SCALED_DEPTH_BIAS;
  desc->RasterizerState.DepthClipEnable = TRUE;
  desc->RasterizerState.MultisampleEnable = FALSE;
  desc->RasterizerState.AntialiasedLineEnable = FALSE;
  desc->RasterizerState.ForcedSampleCount = 0;
  desc->RasterizerState.ConservativeRaster = D3D12_CONSERVATIVE_RASTERIZATION_MODE_OFF;
  desc->DepthStencilState.DepthEnable = FALSE;
  desc->DepthStencilState.DepthWriteMask = D3D12_DEPTH_WRITE_MASK_ZERO;
  desc->DepthStencilState.DepthFunc = D3D12_COMPARISON_FUNC_LESS;
  desc->DepthStencilState.StencilEnable = FALSE;
  desc->InputLayout.pInputElementDescs = NULL;
  desc->InputLayout.NumElements = 0;
  desc->PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
  desc->NumRenderTargets = 1;
  switch (pipeline->format) {
    case NATIVE_D3D12_RGBA8: desc->RTVFormats[0] = DXGI_FORMAT_R8G8B8A8_UNORM; break;
    case NATIVE_D3D12_R8: desc->RTVFormats[0] = DXGI_FORMAT_R8_UNORM; break;
    case NATIVE_D3D12_BGRA8:
    default: desc->RTVFormats[0] = DXGI_FORMAT_B8G8R8A8_UNORM; break;
  }
  desc->SampleDesc.Count = 1;
  desc->SampleMask = UINT_MAX;
}

/** Creates a pipeline on first use, handing the driver the cached blob from the previous process
 *  when there is one. The driver's cached PSO blob is what a warm launch skips recompiling with;
 *  ID3D12PipelineLibrary was tried first but its serialized library crashes the device on the
 *  NVIDIA L4 driver when a second pipeline is loaded, so the per-pipeline blob is the cache. */
static int create_pipeline_state(int index, D3D12_GRAPHICS_PIPELINE_STATE_DESC *desc) {
  char path[MAX_PATH];
  pipeline_cache_path(kNativeD3D12Pipelines[index].name, path, sizeof(path));
  unsigned char *cached = NULL;
  size_t cached_size = 0;
  if (path[0] != 0) {
    FILE *file = fopen(path, "rb");
    if (file != NULL) {
      fseek(file, 0, SEEK_END);
      long size = ftell(file);
      rewind(file);
      if (size > 0) {
        cached = (unsigned char *)malloc((size_t)size);
        if (cached != NULL && fread(cached, 1, (size_t)size, file) != (size_t)size) {
          free(cached);
          cached = NULL;
        }
        cached_size = (size_t)size;
      }
      fclose(file);
    }
  }
  D3D12_GRAPHICS_PIPELINE_STATE_DESC local = *desc;
  if (cached != NULL) {
    local.CachedPSO.pCachedBlob = cached;
    local.CachedPSO.CachedBlobSizeInBytes = cached_size;
  }
  ID3D12PipelineState *pso = NULL;
  HRESULT hr = g_device->CreateGraphicsPipelineState(&local, IID_PPV_ARGS(&pso));
  if (SUCCEEDED(hr) && cached != NULL) g_pso_cache_used++;
  if (FAILED(hr) && cached != NULL) {
    // A blob from another driver or shader set cannot be used; make the pipeline without it.
    local.CachedPSO.pCachedBlob = NULL;
    local.CachedPSO.CachedBlobSizeInBytes = 0;
    hr = g_device->CreateGraphicsPipelineState(&local, IID_PPV_ARGS(&pso));
  }
  free(cached);
  if (FAILED(hr) || pso == NULL) return 0;
  g_pso_created++;
  g_pipelines[index] = pso;
  if (path[0] != 0) {
    ID3DBlob *blob = NULL;
    if (SUCCEEDED(pso->GetCachedBlob(&blob)) && blob != NULL) {
      SIZE_T size = blob->GetBufferSize();
      if (size > 0) {
        char directory[MAX_PATH];
        snprintf(directory, sizeof(directory), "%s\\native", getenv("LOCALAPPDATA"));
        CreateDirectoryA(directory, NULL);
        FILE *file = fopen(path, "wb");
        if (file != NULL) {
          fwrite(blob->GetBufferPointer(), 1, size, file);
          fclose(file);
        }
      }
      blob->Release();
    }
  }
  return 1;
}

static int ensure_pipeline_state(void) {
  if (g_root_signature != NULL) return 1;
  if (g_pipeline_state_failed || g_device == NULL) return 0;
  D3D12_DESCRIPTOR_HEAP_DESC heap;
  memset(&heap, 0, sizeof(heap));
  heap.Type = D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV;
  // Two descriptors per texture, and the heap is shader-visible: the views are created into it
  // directly, so it is never the source of a descriptor copy.
  heap.NumDescriptors = GPU_D3D12_TEXTURE_PAIRS * 2;
  heap.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_SHADER_VISIBLE;
  if (FAILED(g_device->CreateDescriptorHeap(&heap, IID_PPV_ARGS(&g_srv_heap)))) {
    g_pipeline_state_failed = 1;
    return 0;
  }
  g_srv_start = g_srv_heap->GetCPUDescriptorHandleForHeapStart();
  g_srv_gpu_start = g_srv_heap->GetGPUDescriptorHandleForHeapStart();
  g_srv_size = g_device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
  if (!make_root_signature()) {
    g_pipeline_state_failed = 1;
    return 0;
  }
  if (!make_white_texture()) {
    g_pipeline_state_failed = 1;
    return 0;
  }
  return 1;
}

/** Retires a fallback span this frame does not name, so a texture the host must make now has a
 *  slot. Defined with the span cache below; forward declared because the texture table is what
 *  both of them take from. */
static int d3d12_texture_reclaim(void);

static int texture_create(int w, int h, const unsigned char *pixels, int stride, int rgba) {
  if (w <= 0 || h <= 0 || pixels == NULL || stride < w * 4) return -1;
  if (!gpu_d3d12_init() || g_in_frame) return -1;
  if (!ensure_pipeline_state()) return -1;
  int id = -1;
  for (int i = 0; i < GPU_D3D12_TEXTURES; i++) {
    if (!g_textures[i].used) {
      id = i;
      break;
    }
  }
  if (id < 0 && d3d12_texture_reclaim()) {
    // The table is shared with the fallback span cache, which can hold every slot with spans no
    // draw of this frame names. One of them goes rather than refuse the texture: the host reads a
    // refused image texture as a reason to leave the GPU path for good.
    for (int i = 0; i < GPU_D3D12_TEXTURES; i++) {
      if (!g_textures[i].used) {
        id = i;
        break;
      }
    }
  }
  if (id < 0) return -1;
  // A destroyed texture's descriptor pair is reused before the heap grows; pair 0 is white.
  int pair = -1;
  if (g_pair_free_count > 0) {
    pair = (int)g_pair_free[--g_pair_free_count];
  } else if (g_pair_used < GPU_D3D12_TEXTURE_PAIRS) {
    pair = (int)g_pair_used++;
  }
  if (pair < 0) return -1;
  ID3D12Resource *texture = upload_texture_resource(w, h, pixels, stride, rgba);
  if (texture == NULL) {
    if (g_pair_free_count < GPU_D3D12_TEXTURE_PAIRS) g_pair_free[g_pair_free_count++] = (UINT)pair;
    return -1;
  }
  D3D12_SHADER_RESOURCE_VIEW_DESC srv;
  memset(&srv, 0, sizeof(srv));
  srv.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  srv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
  srv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  srv.Texture2D.MipLevels = 1;
  g_device->CreateShaderResourceView(texture, &srv, descriptor_cpu((UINT)pair * 2));
  g_device->CreateShaderResourceView(g_white_texture, &srv, descriptor_cpu((UINT)pair * 2 + 1));
  GpuTexture *slot = &g_textures[id];
  slot->texture = texture;
  slot->table_pair = pair;
  slot->w = w;
  slot->h = h;
  slot->used = 1;
  return id;
}

int gpu_d3d12_texture_create(int w, int h, const unsigned char *pixels, int stride) {
  return texture_create(w, h, pixels, stride, 1);
}

int gpu_d3d12_texture_create_pbgra(int w, int h, const unsigned char *pixels, int stride) {
  return texture_create(w, h, pixels, stride, 0);
}

void gpu_d3d12_texture_destroy(int id) {
  if (id < 0 || id >= GPU_D3D12_TEXTURES) return;
  GpuTexture *slot = &g_textures[id];
  if (!slot->used) return;
  wait_idle();
  slot->texture->Release();
  if (slot->table_pair > 0 && g_pair_free_count < GPU_D3D12_TEXTURE_PAIRS) {
    g_pair_free[g_pair_free_count++] = (UINT)slot->table_pair;
  }
  memset(slot, 0, sizeof(*slot));
}

/** Grows a slot's ring when the frame's whole scene needs more than it holds. Called before the
 *  frame has recorded any address, so replacing the buffer cannot invalidate a recorded one. */
static int ring_reserve(GpuFrameSlot *slot, size_t need) {
  if (slot->ring == NULL || slot->ring_frozen) return 0;
  if (need <= slot->ring_size) return 1;
  size_t size = GPU_RING_INITIAL_BYTES;
  while (size < need && size < GPU_RING_MAX_BYTES) size *= 2;
  if (size < need || size > GPU_RING_MAX_BYTES) return 0;
  destroy_ring(slot);
  return create_ring(slot, size);
}

static int ring_alloc(GpuFrameSlot *slot, size_t size, unsigned char **cpu,
                      D3D12_GPU_VIRTUAL_ADDRESS *gpu) {
  const size_t alignment = 256;  // root descriptors require a 256-byte-aligned address
  size_t at = (slot->ring_used + alignment - 1) & ~(alignment - 1);
  if (at + size > slot->ring_size) return 0;
  *cpu = slot->ring_mapped + at;
  *gpu = slot->ring_gpu + at;
  slot->ring_used = at + size;
  slot->ring_frozen = 1;
  return 1;
}

static unsigned char *ring_take(GpuFrameSlot *slot, size_t size,
                                D3D12_GPU_VIRTUAL_ADDRESS *gpu) {
  unsigned char *cpu = NULL;
  if (!ring_alloc(slot, size, &cpu, gpu)) return NULL;
  return cpu;
}

int gpu_d3d12_draw_scene(const GpuD3D12Scene *scene) {
  if (!g_in_frame || g_frame_slot < 0 || scene == NULL) return 0;
  if (!ensure_pipeline_state()) {
    if (env_is_set("NATIVE_D3D12_DEBUG")) fprintf(stderr, "native: draw_scene state failed\n");
    return 0;
  }
  GpuFrameSlot *slot = &g_slots[g_frame_slot];

  // Size the whole scene first so one grow covers every table and run this frame packs.
  size_t need = 4 * 256;
  need += (size_t)scene->xform_count * sizeof(GpuTransform) + 255;
  need += (size_t)scene->clip_count * sizeof(GpuClip) + 255;
  for (int at = 0; at < scene->draw_count;) {
    uint32_t kind = scene->draws[at].kind;
    int end = at + 1;
    while (end < scene->draw_count && scene->draws[end].kind == kind) end++;
    if (kind == GPU_BATCH_IMAGE) {
      need += (size_t)(end - at) * (256 + sizeof(GpuImage));
    } else if (kind == GPU_BATCH_QUAD) {
      need += 256 + (size_t)(end - at) * sizeof(GpuQuad);
    } else {
      return 0;  // a primitive kind these pipelines do not draw
    }
    at = end;
  }
  if (!ring_reserve(slot, need)) {
    if (env_is_set("NATIVE_D3D12_DEBUG")) fprintf(stderr, "native: draw_scene ring needs %zu\n", need);
    return 0;
  }

  D3D12_GPU_VIRTUAL_ADDRESS xforms_gpu = 0;
  if (scene->xform_count > 0) {
    unsigned char *cpu = ring_take(slot, (size_t)scene->xform_count * sizeof(GpuTransform),
                                   &xforms_gpu);
    if (cpu == NULL) return 0;
    memcpy(cpu, scene->xforms, (size_t)scene->xform_count * sizeof(GpuTransform));
  } else {
    if (ring_take(slot, 256, &xforms_gpu) == NULL) return 0;
  }
  D3D12_GPU_VIRTUAL_ADDRESS clips_gpu = 0;
  if (scene->clip_count > 0) {
    unsigned char *cpu = ring_take(slot, (size_t)scene->clip_count * sizeof(GpuClip), &clips_gpu);
    if (cpu == NULL) return 0;
    memcpy(cpu, scene->clips, (size_t)scene->clip_count * sizeof(GpuClip));
  } else {
    if (ring_take(slot, 256, &clips_gpu) == NULL) return 0;
  }
  D3D12_GPU_VIRTUAL_ADDRESS aux_gpu = 0;
  if (ring_take(slot, 256, &aux_gpu) == NULL) return 0;

  float push[4] = {(float)g_frame_w, (float)g_frame_h, 0.0f, 0.0f};
  ID3D12GraphicsCommandList *list = slot->list;
  list->SetGraphicsRootSignature(g_root_signature);
  ID3D12DescriptorHeap *heaps[1] = {g_srv_heap};
  list->SetDescriptorHeaps(1, heaps);
  list->SetGraphicsRoot32BitConstants(0, 4, push, 0);
  list->SetGraphicsRootShaderResourceView(2, xforms_gpu);
  list->SetGraphicsRootShaderResourceView(3, clips_gpu);
  list->SetGraphicsRootShaderResourceView(4, aux_gpu);
  list->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
  list->IASetVertexBuffers(0, 0, NULL);

  for (int at = 0; at < scene->draw_count;) {
    uint32_t kind = scene->draws[at].kind;
    int end = at + 1;
    while (end < scene->draw_count && scene->draws[end].kind == kind) end++;
    int count = end - at;
    int pipeline_index;
    size_t element;
    if (kind == GPU_BATCH_QUAD) {
      pipeline_index = 0;
      element = sizeof(GpuQuad);
    } else {
      pipeline_index = 1;
      element = sizeof(GpuImage);
    }
    if (g_pipelines[pipeline_index] == NULL) {
      D3D12_GRAPHICS_PIPELINE_STATE_DESC desc;
      fill_pipeline_desc(pipeline_index, &desc);
      if (!create_pipeline_state(pipeline_index, &desc)) return 0;
    }

    // Quads share the white view and batch; an image carries its own texture, so each is a draw.
    int batch = kind == GPU_BATCH_IMAGE ? 1 : count;
    for (int done = 0; done < count; done += batch) {
      int this_batch = batch < count - done ? batch : count - done;
      D3D12_GPU_VIRTUAL_ADDRESS instances_gpu = 0;
      unsigned char *instances =
          ring_take(slot, (size_t)this_batch * element, &instances_gpu);
      if (instances == NULL) {
        if (env_is_set("NATIVE_D3D12_DEBUG")) fprintf(stderr, "native: draw_scene ring run\n");
        return 0;
      }
      UINT table_pair = 0;
      if (kind == GPU_BATCH_QUAD) {
        GpuQuad *out = (GpuQuad *)instances;
        for (int i = 0; i < this_batch; i++) {
          uint32_t index = scene->draws[at + done + i].index;
          if (index >= (uint32_t)scene->quad_count) {
            if (env_is_set("NATIVE_D3D12_DEBUG")) fprintf(stderr, "native: quad index %u\n", index);
            return 0;
          }
          out[i] = scene->quads[index];
        }
      } else {
        GpuImage *out = (GpuImage *)instances;
        for (int i = 0; i < this_batch; i++) {
          uint32_t index = scene->draws[at + done + i].index;
          if (index >= (uint32_t)scene->image_count) {
            if (env_is_set("NATIVE_D3D12_DEBUG")) fprintf(stderr, "native: image index %u\n", index);
            return 0;
          }
          out[i] = scene->images[index];
        }
        int texture = out[0].texture_id;
        if (texture >= 0 && texture < GPU_D3D12_TEXTURES && g_textures[texture].used) {
          table_pair = (UINT)g_textures[texture].table_pair;
        }
      }

      list->SetPipelineState(g_pipelines[pipeline_index]);
      list->SetGraphicsRootShaderResourceView(1, instances_gpu);
      list->SetGraphicsRootDescriptorTable(5, descriptor_gpu(table_pair * 2));
      list->DrawInstanced(4, (UINT)this_batch, 0, 0);
    }
    at = end;
  }
  return 1;
}

void gpu_d3d12_pso_counters(int *created, int *loaded) {
  if (created != NULL) *created = g_pso_created;
  if (loaded != NULL) *loaded = g_pso_cache_used;
}

// ---------------------------------------------------------------------------
// The lazy D3D11-on-12 device, for fallback spans and legacy canvases

int gpu_d3d12_fallback_device(void) {
  if (g_d3d11_device != NULL) return g_d3d11on12 != NULL;
  if (!gpu_d3d12_init() || g_device == NULL || g_queue == NULL) return 0;
  D3D_FEATURE_LEVEL levels[1] = {D3D_FEATURE_LEVEL_11_0};
  IUnknown *queues[1] = {(IUnknown *)g_queue};
  HRESULT hr = D3D11On12CreateDevice(g_device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, 1, queues,
                                     1, 0, &g_d3d11_device, &g_d3d11_context, NULL);
  if (FAILED(hr) || g_d3d11_device == NULL) return 0;
  if (FAILED(g_d3d11_device->QueryInterface(IID_PPV_ARGS(&g_d3d11on12))) || g_d3d11on12 == NULL) {
    if (g_d3d11_context != NULL) g_d3d11_context->Release();
    g_d3d11_context = NULL;
    g_d3d11_device->Release();
    g_d3d11_device = NULL;
    return 0;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Root signature serialization (the rasterizer's 11-DWORD signature comes through here)

int gpu_d3d12_serialize_root_signature(const void *desc, int version, void **blob, void **error) {
  if (!gpu_d3d12_init() || g_api.serialize_root_signature == NULL || desc == NULL || blob == NULL) {
    return 0;
  }
  *blob = NULL;
  if (error != NULL) *error = NULL;
  ID3DBlob *serialized = NULL;
  ID3DBlob *errors = NULL;
  HRESULT hr = g_api.serialize_root_signature((const D3D12_ROOT_SIGNATURE_DESC *)desc,
                                              (D3D_ROOT_SIGNATURE_VERSION)version, &serialized,
                                              &errors);
  if (errors != NULL) {
    if (error != NULL) {
      *error = errors;
    } else {
      errors->Release();
    }
  }
  if (FAILED(hr) || serialized == NULL) {
    if (serialized != NULL) serialized->Release();
    return 0;
  }
  *blob = serialized;
  return 1;
}

// ---------------------------------------------------------------------------
// Lifecycle

static void release_everything(void) {
  // Work submitted by the last frame may still be reading the swap chain's buffers or a frame
  // slot's allocator. A shutdown right after a present must wait for the whole ring first.
  wait_idle();
  pipeline_state_release();
  release_swap();
  for (int i = 0; i < GPU_D3D12_OFFSCREENS; i++) {
    if (g_offscreens[i].used) gpu_d3d12_offscreen_destroy(i);
  }
  if (g_d3d11on12 != NULL) g_d3d11on12->Release();
  if (g_d3d11_context != NULL) g_d3d11_context->Release();
  if (g_d3d11_device != NULL) g_d3d11_device->Release();
  g_d3d11on12 = NULL;
  g_d3d11_context = NULL;
  g_d3d11_device = NULL;
  free_frame_state();
  if (g_info_queue != NULL) g_info_queue->Release();
  g_info_queue = NULL;
  if (g_device != NULL) g_device->Release();
  g_device = NULL;
  if (g_adapter != NULL) g_adapter->Release();
  g_adapter = NULL;
  if (g_factory6 != NULL) g_factory6->Release();
  if (g_factory4 != NULL) g_factory4->Release();
  if (g_factory2 != NULL) g_factory2->Release();
  g_factory6 = NULL;
  g_factory4 = NULL;
  g_factory2 = NULL;
  g_initialized = 0;
  g_hardware = 0;
  g_warp = 0;
  g_swap_w = 0;
  g_swap_h = 0;
  g_swap_monitor = NULL;
  g_frame_slot = -1;
  g_in_frame = 0;
  g_debug_enabled = 0;
  g_debug_available = 0;
  g_debug_asked = 0;
}

int gpu_d3d12_init(void) {
  if (g_device != NULL && g_initialized) return 1;
  if (g_initialized) return 0;
  if (!load_api()) return 0;
  enable_debug_layer();
  if (!make_factories()) return 0;
  if (!make_device()) return 0;
  attach_info_queue();
  if (!make_frame_state()) {
    release_everything();
    return 0;
  }
  g_initialized = 1;
  g_lost = 0;
  return 1;
}

void gpu_d3d12_shutdown(void) {
  release_everything();
  g_hwnd = NULL;
  if (g_api.module != NULL) FreeLibrary(g_api.module);
  memset(&g_api, 0, sizeof(g_api));
  g_adapter_name[0] = 0;
}

int gpu_d3d12_ready(void) { return g_device != NULL && g_initialized; }

int gpu_d3d12_is_hardware(void) { return g_hardware; }

const char *gpu_d3d12_adapter_name(void) { return g_adapter_name; }

int gpu_d3d12_debug_layer(void) {
  if (!g_debug_asked) return 0;
  return g_debug_available ? 1 : -1;
}

int gpu_d3d12_debug_error_count(void) {
  if (g_info_queue == NULL) return 0;
  UINT64 count = g_info_queue->GetNumStoredMessages();
  int errors = 0;
  for (UINT64 i = 0; i < count; i++) {
    SIZE_T length = 0;
    if (g_info_queue->GetMessage(i, NULL, &length) != S_OK || length == 0) continue;
    D3D12_MESSAGE *message = (D3D12_MESSAGE *)malloc(length);
    if (message == NULL) continue;
    if (g_info_queue->GetMessage(i, message, &length) == S_OK) {
      if (message->Severity == D3D12_MESSAGE_SEVERITY_ERROR ||
          message->Severity == D3D12_MESSAGE_SEVERITY_CORRUPTION) {
        errors++;
      }
    }
    free(message);
  }
  return errors;
}

void gpu_d3d12_debug_print_messages(void) {
  if (g_info_queue == NULL) return;
  UINT64 count = g_info_queue->GetNumStoredMessages();
  for (UINT64 i = 0; i < count; i++) {
    SIZE_T length = 0;
    if (g_info_queue->GetMessage(i, NULL, &length) != S_OK || length == 0) continue;
    D3D12_MESSAGE *message = (D3D12_MESSAGE *)malloc(length);
    if (message == NULL) continue;
    if (g_info_queue->GetMessage(i, message, &length) == S_OK) {
      fprintf(stderr, "native: d3d12 debug severity=%d id=%d %s\n", (int)message->Severity,
              (int)message->ID, message->pDescription != NULL ? message->pDescription : "");
    }
    free(message);
  }
}

int gpu_d3d12_recover(void) {
  if (!gpu_d3d12_device_lost()) return 1;
  HWND hwnd = g_hwnd;
  int w = g_swap_w;
  int h = g_swap_h;
  release_everything();
  g_hwnd = hwnd;
  g_lost = 0;
  if (!gpu_d3d12_init()) return 0;
  if (hwnd != NULL && w > 0 && h > 0) return gpu_d3d12_attach_hwnd(hwnd, w, h);
  return 1;
}

// --- The backend-neutral raster device ---------------------------------------------------------
//
// gpu_scene.c draws through compositor/gpu_device.h; this adapter is the Direct3D 12 side of it,
// the same way gpu_metal_device() adapts the Metal rasterizer. The device borrows the process's
// one D3D12 device and frame ring.

static uint64_t g_dev_frame_seq;
static int g_dev_target = -1;
static int g_dev_in_frame;
/** The frame stamp the fallback cache's LRU compares against; bumped by begin_frame. */
static uint64_t g_fb_frame;

static int d3d12_dev_begin_frame(void *impl) {
  (void)impl;
  if (!gpu_d3d12_ready() && !gpu_d3d12_init()) return 0;
  g_dev_frame_seq++;
  g_fb_frame++;
  return 1;
}

static int d3d12_dev_draw_scene(void *impl, const GpuScene *scene, int target, int pw, int ph) {
  (void)impl;
  if (scene == NULL || !gpu_d3d12_begin(target, pw, ph)) return 0;
  gpu_d3d12_clear(scene->background);
  g_dev_target = target;
  g_dev_in_frame = 1;
  GpuD3D12Scene view;
  memset(&view, 0, sizeof(view));
  view.quads = scene->quads;
  view.quad_count = scene->quad_count;
  view.images = scene->images;
  view.image_count = scene->image_count;
  view.xforms = scene->transforms;
  view.xform_count = scene->transform_count;
  view.clips = scene->clips;
  view.clip_count = scene->clip_count;
  view.draws = (const GpuD3D12Draw *)scene->draws;
  view.draw_count = scene->draw_count;
  if (!gpu_d3d12_draw_scene(&view)) {
    g_dev_in_frame = 0;
    gpu_d3d12_end(0);
    return 0;
  }
  return 1;
}

static int d3d12_dev_end_frame(void *impl) {
  (void)impl;
  if (!g_dev_in_frame) return 0;
  g_dev_in_frame = 0;
  return gpu_d3d12_end(g_dev_target < 0);
}

static void d3d12_dev_cancel_frame(void *impl) {
  (void)impl;
  if (!g_dev_in_frame) return;
  g_dev_in_frame = 0;
  gpu_d3d12_end(0);
}

static int d3d12_dev_readback(void *impl, int target, unsigned char *out, int stride) {
  (void)impl;
  return gpu_d3d12_readback(target, out, stride);
}

static uint64_t d3d12_dev_frame_seq(void *impl) {
  (void)impl;
  return g_dev_frame_seq;
}

static int d3d12_dev_glyphs_available(void *impl) {
  (void)impl;
  return 0;  // the D3D12 glyph pipelines arrive with the text stage; until then text falls back
}

static int d3d12_dev_atlas_upload(void *impl, int color, int page, int pageW, int pageH, int x,
                                  int y, int w, int h, const void *pixels, int stride) {
  (void)impl; (void)color; (void)page; (void)pageW; (void)pageH; (void)x; (void)y; (void)w;
  (void)h; (void)pixels; (void)stride;
  return 0;
}

static int d3d12_dev_atlas_pages(void *impl) {
  (void)impl;
  return 0;
}

/** The host rasters a chunk the GPU cannot lower and asks this cache to keep it. One entry per
 *  span key; the LRU drops the least recently drawn span past the budget or when the device's
 *  texture table has no slot left, and spans no frame has touched for `D3D12_FALLBACK_IDLE_FRAMES`
 *  go first. */
#define D3D12_FALLBACK_ENTRIES 512
#define D3D12_FALLBACK_BUDGET_BYTES (64u * 1024u * 1024u)
#define D3D12_FALLBACK_IDLE_FRAMES 60

typedef struct {
  uint64_t key;
  int tex;
  int x, y, w, h;
  uint64_t touched;
  size_t bytes;
} GpuFallbackEntry;

static GpuFallbackEntry g_fb_entries[D3D12_FALLBACK_ENTRIES];
static size_t g_fb_bytes;
/** Spans uploaded since start, for the frame stats (NATIVE_GPU_RASTER_STATS). */
static unsigned long g_fb_uploads;

/** The cache's byte budget. NATIVE_GPU_FALLBACK_BUDGET lowers it for tests; the default is the
 *  design's 64 MB. */
static size_t d3d12_fb_budget(void) {
  static size_t budget;
  if (budget == 0) {
    const char *env = getenv("NATIVE_GPU_FALLBACK_BUDGET");
    long long value = env != NULL ? atoll(env) : 0;
    budget = value > 0 ? (size_t)value : D3D12_FALLBACK_BUDGET_BYTES;
  }
  return budget;
}

static void d3d12_fb_drop(GpuFallbackEntry *entry) {
  if (entry->tex >= 0) gpu_d3d12_texture_destroy(entry->tex);
  g_fb_bytes -= entry->bytes;
  memset(entry, 0, sizeof(*entry));
  entry->tex = -1;
}

static void d3d12_dev_fallback_begin_frame(void *impl) {
  (void)impl;
  for (int i = 0; i < D3D12_FALLBACK_ENTRIES; i++) {
    GpuFallbackEntry *entry = &g_fb_entries[i];
    if (entry->tex >= 0 && g_fb_frame > entry->touched + D3D12_FALLBACK_IDLE_FRAMES) {
      d3d12_fb_drop(entry);
    }
  }
}

static int d3d12_dev_fallback_lookup(void *impl, uint64_t key, int *x, int *y, int *w, int *h) {
  (void)impl;
  for (int i = 0; i < D3D12_FALLBACK_ENTRIES; i++) {
    GpuFallbackEntry *entry = &g_fb_entries[i];
    if (entry->tex < 0 || entry->key != key) continue;
    entry->touched = g_fb_frame;
    if (x != NULL) *x = entry->x;
    if (y != NULL) *y = entry->y;
    if (w != NULL) *w = entry->w;
    if (h != NULL) *h = entry->h;
    return entry->tex;
  }
  return -1;
}

/** The least recently drawn entry no draw of this frame names, or NULL when every entry is one
 *  this frame looked up. Evicting one of those would reuse a texture id the scene's earlier draws
 *  still name, painting the new span into them. */
static GpuFallbackEntry *d3d12_fb_oldest_evictable(void) {
  GpuFallbackEntry *oldest = NULL;
  for (int i = 0; i < D3D12_FALLBACK_ENTRIES; i++) {
    GpuFallbackEntry *entry = &g_fb_entries[i];
    if (entry->tex < 0 || entry->touched == g_fb_frame) continue;
    if (oldest == NULL || entry->touched < oldest->touched) oldest = entry;
  }
  return oldest;
}

/** A free entry for a span of `bytes`: immediately when one is free and the bytes fit, and
 *  otherwise after the least recently drawn spans this frame does not use go. NULL when nothing
 *  can make room. */
static GpuFallbackEntry *d3d12_fb_make_room(size_t bytes, size_t budget) {
  for (;;) {
    GpuFallbackEntry *free_entry = NULL;
    if (g_fb_bytes + bytes <= budget) {
      for (int i = 0; i < D3D12_FALLBACK_ENTRIES; i++) {
        if (g_fb_entries[i].tex < 0) { free_entry = &g_fb_entries[i]; break; }
      }
    }
    if (free_entry != NULL) return free_entry;
    GpuFallbackEntry *oldest = d3d12_fb_oldest_evictable();
    if (oldest == NULL) return NULL;
    d3d12_fb_drop(oldest);
  }
}

/** Retires the least recently drawn fallback span no draw of this frame names, giving its texture
 *  slot back to the table. Answers 1 when a span went. */
static int d3d12_texture_reclaim(void) {
  GpuFallbackEntry *oldest = d3d12_fb_oldest_evictable();
  if (oldest == NULL) return 0;
  d3d12_fb_drop(oldest);
  return 1;
}

static int d3d12_dev_fallback_texture(void *impl, uint64_t key, const unsigned char *rgba,
                                      int w, int h, int x, int y) {
  (void)impl;
  if (rgba == NULL || w <= 0 || h <= 0) return -1;
  size_t bytes = (size_t)w * (size_t)h * 4u;
  size_t budget = d3d12_fb_budget();
  if (bytes > budget) return -1;
  // A free entry if there is one, and when the span would take the cache past its budget, the
  // least recently drawn spans this frame does not use go first. A span this frame already looked
  // up is never retired: the scene's earlier draws still name its texture, and reusing the id
  // would paint the new span into them. If nothing else can go, the span is refused and the frame
  // replays instead. The texture itself comes from the table texture_create shares with the page's
  // images, so a table with no slot left is that function's to reclaim from.
  GpuFallbackEntry *slot = d3d12_fb_make_room(bytes, budget);
  if (slot == NULL) return -1;
  int tex = gpu_d3d12_texture_create(w, h, rgba, w * 4);
  if (tex < 0) return -1;
  slot->key = key;
  slot->tex = tex;
  slot->x = x;
  slot->y = y;
  slot->w = w;
  slot->h = h;
  slot->bytes = bytes;
  slot->touched = g_fb_frame;
  g_fb_bytes += bytes;
  g_fb_uploads++;
  return tex;
}

static void d3d12_dev_fallback_end_frame(void *impl) {
  (void)impl;
}

static void d3d12_dev_wait_texture(void *impl, int tex) {
  (void)impl; (void)tex;
  // The whole ring drains: a texture can be named by any in-flight frame, and the ring is three
  // frames deep, so this costs one frame's latency and never lets the host rewrite a live one.
  if (!gpu_d3d12_ready()) return;
  for (int i = 0; i < D3D12_FRAME_SLOTS; i++) wait_for_fence(g_slots[i].fence_value);
}

static const GpuRasterDeviceOps kD3D12RasterDeviceOps = {
  d3d12_dev_begin_frame,
  d3d12_dev_draw_scene,
  NULL, // set_stage_texture: the window presents the swap chain's back buffer directly
  d3d12_dev_end_frame,
  d3d12_dev_cancel_frame,
  d3d12_dev_readback,
  d3d12_dev_frame_seq,
  d3d12_dev_glyphs_available,
  d3d12_dev_atlas_upload,
  d3d12_dev_atlas_pages,
  d3d12_dev_fallback_begin_frame,
  d3d12_dev_fallback_lookup,
  d3d12_dev_fallback_texture,
  d3d12_dev_fallback_end_frame,
  d3d12_dev_wait_texture,
};

unsigned long gpu_d3d12_fallback_uploads(void) { return g_fb_uploads; }

GpuRasterDevice *gpu_d3d12_raster_device(void) {
  static GpuRasterDevice device;
  static int started;
  if (!started) {
    device.ops = &kD3D12RasterDeviceOps;
    device.impl = NULL;
    for (int i = 0; i < D3D12_FALLBACK_ENTRIES; i++) g_fb_entries[i].tex = -1;
    started = 1;
  }
  return &device;
}
