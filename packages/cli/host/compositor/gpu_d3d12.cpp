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
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <wchar.h>

#include "gpu_types.h"
#include "gpu_d3d12.h"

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

/** One frame in flight: its own allocator, command list and the fence value its encoder signalled. */
typedef struct {
  ID3D12CommandAllocator *allocator;
  ID3D12GraphicsCommandList *list;
  uint64_t fence_value;
} GpuFrameSlot;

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
