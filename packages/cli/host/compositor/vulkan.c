// The Vulkan compositor backend: textures as VkImages, passes as a render pass into an offscreen
// B8G8R8A8_UNORM image (or a texture the compositor asks for), quads drawn with the shared
// generated SPIR-V module and read back through a staging buffer. Everything is resolved through
// dlopen("libvulkan.so.1") and vkGetInstanceProcAddr, exactly as linux.c already loads FFmpeg, so
// a build carries no Vulkan link dependency and a machine without the library never notices.
//
// The device selection is the design's: a hardware GPU (discrete > integrated > virtual) when one
// is present; a CPU device (Mesa lavapipe) only when NATIVE_GPU_RASTER=1 or NATIVE_GPU_SOFTWARE=1
// asks for the headless CI path. Otherwise the backend answers NULL and the host keeps Cairo.

#include "vulkan.h"

#if COMP_VULKAN_BUILD

#define VK_NO_PROTOTYPES
#include <vulkan/vulkan.h>

#include <dlfcn.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <pthread.h>
#include <time.h>

#include "backend.h"
#include "gpu_types.h"
#include "shader_manifest_vk.h"
#include "vulkan.h"
#include "../linux_window.h"

// The platform surface structs are declared by <vulkan/vulkan_wayland.h> and
// <vulkan/vulkan_xcb.h>, which include the servers' own client headers. The host carries neither
// header, so the two structs (and their sType values, fixed by the extensions) are repeated here;
// they are ABI definitions, not toolkit code.
#define NATIVE_VK_STRUCTURE_TYPE_XCB_SURFACE_CREATE_INFO_KHR 1000005000
#define NATIVE_VK_STRUCTURE_TYPE_WAYLAND_SURFACE_CREATE_INFO_KHR 1000006000

typedef struct {
  VkStructureType sType;
  const void *pNext;
  VkFlags flags;
  void *connection; // xcb_connection_t *
  uint32_t window;  // xcb_window_t
} NativeXcbSurfaceCreateInfoKHR;

typedef struct {
  VkStructureType sType;
  const void *pNext;
  VkFlags flags;
  void *display; // struct wl_display *
  void *surface; // struct wl_surface *
} NativeWaylandSurfaceCreateInfoKHR;

typedef VkResult (*PFN_native_create_xcb_surface)(VkInstance, const NativeXcbSurfaceCreateInfoKHR *,
                                                  const VkAllocationCallbacks *, VkSurfaceKHR *);
typedef VkResult (*PFN_native_create_wayland_surface)(VkInstance,
                                                      const NativeWaylandSurfaceCreateInfoKHR *,
                                                      const VkAllocationCallbacks *,
                                                      VkSurfaceKHR *);

// The precompiled module: one VkShaderModule shared by every pipeline.
#include "generated/shaders_spv.h"

#define VK_MAX_TEXTURES 2048
#define VK_MAX_SLABS 64
#define VK_SLAB_BYTES (16u * 1024u * 1024u)
#define VK_FRAME_BYTES (2u * 1024u * 1024u)
#define VK_FRAME_ALIGN 256u
#define VK_UPLOAD_BYTES (16u * 1024u * 1024u)

/** The uniform block the generated `quad` entry points read from `instances`. It must match
 *  MTUniforms in metal.m and QuadUniforms in shaders.slang byte for byte. */
typedef struct {
  float m[16];     // source pixels -> device pixels, column-major
  float params[4]; // opacity, source width, source height, corner radius
  float view[2];   // device width, height
  float flags[2];  // MT_SAMPLE_* bits, then unused
  float tint[4];   // colour multiplied into the sample, white for a plain quad
  float blur[4];   // the blur pass: 1 along y (0 along x), the tap count, then unused
  float w[129];    // the blur pass's kernel, centre first
} VkUniforms;

typedef struct {
  VkImage image;
  VkImageView view;
  int w, h;
  int used;
  VkImageLayout layout;
} VkTex;

typedef struct {
  VkDeviceMemory mem;
  size_t size;
  size_t used;
  uint32_t type;
  int image;  // image slabs stay apart from buffer slabs (bufferImageGranularity)
} VkSlab;

/** One slot of the presenter's stage ring: a device-local image the main thread renders this
 *  frame's picture into, and the host-visible buffer the picture is uploaded through. */
typedef struct {
  VkImage image;
  VkImageView view;
  VkDeviceMemory mem;
  VkBuffer buf;
  VkDeviceMemory buf_mem;
  void *buf_ptr;
  size_t buf_size;
  VkCommandBuffer cmd;
  VkFence fence;
  VkSemaphore ready;
  VkImageLayout layout;
  VkFormat format; // the swapchain format the stage was made for
  int w, h;
} VkStage;

#define VK_STAGES 3

struct VkBackend;
static void stage_destroy(struct VkBackend *b, VkStage *s);

typedef struct VkBackend {
  // Loader and instance.
  void *lib;
  PFN_vkGetInstanceProcAddr GetInstanceProcAddr;
  PFN_vkCreateInstance CreateInstance;
  PFN_vkDestroyInstance DestroyInstance;
  PFN_vkEnumerateInstanceExtensionProperties EnumerateInstanceExtensionProperties;
  PFN_vkEnumerateInstanceLayerProperties EnumerateInstanceLayerProperties;
  PFN_vkEnumeratePhysicalDevices EnumeratePhysicalDevices;
  PFN_vkEnumerateDeviceExtensionProperties EnumerateDeviceExtensionProperties;
  PFN_vkGetPhysicalDeviceProperties GetPhysicalDeviceProperties;
  PFN_vkGetPhysicalDeviceQueueFamilyProperties GetPhysicalDeviceQueueFamilyProperties;
  PFN_vkGetPhysicalDeviceMemoryProperties GetPhysicalDeviceMemoryProperties;
  PFN_vkGetPhysicalDeviceFeatures2 GetPhysicalDeviceFeatures2;
  PFN_vkCreateDevice CreateDevice;
  PFN_vkGetDeviceProcAddr GetDeviceProcAddr;

  VkInstance instance;
  VkPhysicalDevice phys;
  VkDevice dev;
  VkQueue queue;            // the main thread's uploads
  VkQueue pqueue;           // the presenter's blits and presents
  int queue_shared;         // one queue only: the main thread takes qlock around its submits
  uint32_t queue_family;
  uint32_t queue_family_count;

  // Presentation into a window: the surface, the swapchain and the stage ring the presenter
  // thread blits from. Zero/NULL when the backend is offscreen.
  int presenting;
  CompVkWindowSurface window;
  VkSurfaceKHR surface;
  VkSwapchainKHR swapchain;
  VkFormat swap_format;
  VkExtent2D swap_extent;
  uint32_t swap_count;
  VkImage swap_images[8];
  VkImageLayout swap_layout[8]; // each image's layout: UNDEFINED, then PRESENT_SRC_KHR
  VkSemaphore img_avail[8];
  VkSemaphore render_done[8];
  int swap_dirty;           // recreate before the next frame
  int want_w, want_h;       // the window's current size, in device pixels
  int swap_want_w, swap_want_h; // the size the live swapchain was built for
  VkFormat stage_format;    // the swapchain's colour format, so blits need no conversion
  VkStage stages[3];
  int stages_busy[3];       // the main thread is uploading, or the presenter still has the slot
  int stage_queued[3];      // the slot sits in the presenter's ring, waiting to be blitted
  int stage_ring[3];        // the slots handed to the presenter, in submission order
  int stage_head, stage_tail; // ring positions; the difference is the queued frame count
  VkCommandPool pcmd_pool;   // the presenter thread's blit command buffers, one per frame slot
  VkCommandBuffer pcmd[3];
  VkCommandPool scmd_pool;   // the main thread's upload command buffers, one per stage
  VkSemaphore pacquire[3];   // per frame in flight: the acquired image's ready signal
  VkFence pfence[3];         // per frame in flight: its submit has finished
  pthread_mutex_t plock;    // the stage ring and the window size
  pthread_cond_t pcv;       // a stage entered the ring, or the presenter must stop
  pthread_mutex_t qlock;    // the one graphics queue, shared with the main thread's uploads
  pthread_t pth;
  int pstarted;
  int pquit;
  unsigned long long presented, dropped; // frames shown, and frames the main thread dropped

  PFN_vkDestroyDevice DestroyDevice;
  PFN_vkDeviceWaitIdle DeviceWaitIdle;
  PFN_vkCreateBuffer CreateBuffer;
  PFN_vkDestroyBuffer DestroyBuffer;
  PFN_vkGetBufferMemoryRequirements GetBufferMemoryRequirements;
  PFN_vkCreateImage CreateImage;
  PFN_vkDestroyImage DestroyImage;
  PFN_vkGetImageMemoryRequirements GetImageMemoryRequirements;
  PFN_vkCreateImageView CreateImageView;
  PFN_vkDestroyImageView DestroyImageView;
  PFN_vkAllocateMemory AllocateMemory;
  PFN_vkFreeMemory FreeMemory;
  PFN_vkBindBufferMemory BindBufferMemory;
  PFN_vkBindImageMemory BindImageMemory;
  PFN_vkMapMemory MapMemory;
  PFN_vkUnmapMemory UnmapMemory;
  PFN_vkCreateCommandPool CreateCommandPool;
  PFN_vkDestroyCommandPool DestroyCommandPool;
  PFN_vkAllocateCommandBuffers AllocateCommandBuffers;
  PFN_vkFreeCommandBuffers FreeCommandBuffers;
  PFN_vkBeginCommandBuffer BeginCommandBuffer;
  PFN_vkEndCommandBuffer EndCommandBuffer;
  PFN_vkResetCommandBuffer ResetCommandBuffer;
  PFN_vkQueueSubmit QueueSubmit;
  PFN_vkQueueWaitIdle QueueWaitIdle;
  PFN_vkCreateFence CreateFence;
  PFN_vkDestroyFence DestroyFence;
  PFN_vkWaitForFences WaitForFences;
  PFN_vkResetFences ResetFences;
  PFN_vkCmdPipelineBarrier CmdPipelineBarrier;
  PFN_vkCmdCopyBufferToImage CmdCopyBufferToImage;
  PFN_vkCmdCopyImageToBuffer CmdCopyImageToBuffer;
  PFN_vkCreateShaderModule CreateShaderModule;
  PFN_vkDestroyShaderModule DestroyShaderModule;
  PFN_vkCreateDescriptorSetLayout CreateDescriptorSetLayout;
  PFN_vkDestroyDescriptorSetLayout DestroyDescriptorSetLayout;
  PFN_vkCreatePipelineLayout CreatePipelineLayout;
  PFN_vkDestroyPipelineLayout DestroyPipelineLayout;
  PFN_vkCreateDescriptorPool CreateDescriptorPool;
  PFN_vkDestroyDescriptorPool DestroyDescriptorPool;
  PFN_vkResetDescriptorPool ResetDescriptorPool;
  PFN_vkAllocateDescriptorSets AllocateDescriptorSets;
  PFN_vkUpdateDescriptorSets UpdateDescriptorSets;
  PFN_vkCreateSampler CreateSampler;
  PFN_vkDestroySampler DestroySampler;
  PFN_vkCreateRenderPass CreateRenderPass;
  PFN_vkDestroyRenderPass DestroyRenderPass;
  PFN_vkCreateFramebuffer CreateFramebuffer;
  PFN_vkDestroyFramebuffer DestroyFramebuffer;
  PFN_vkCreateGraphicsPipelines CreateGraphicsPipelines;
  PFN_vkDestroyPipeline DestroyPipeline;
  PFN_vkCreatePipelineCache CreatePipelineCache;
  PFN_vkDestroyPipelineCache DestroyPipelineCache;
  PFN_vkGetPipelineCacheData GetPipelineCacheData;
  PFN_vkCmdBeginRenderPass CmdBeginRenderPass;
  PFN_vkCmdEndRenderPass CmdEndRenderPass;
  PFN_vkCmdBindPipeline CmdBindPipeline;
  PFN_vkCmdBindDescriptorSets CmdBindDescriptorSets;
  PFN_vkCmdPushConstants CmdPushConstants;
  PFN_vkCmdSetViewport CmdSetViewport;
  PFN_vkCmdSetScissor CmdSetScissor;
  PFN_vkCmdDraw CmdDraw;
  PFN_vkCmdClearColorImage CmdClearColorImage;
  // Presentation (loaded only for a presentable backend).
  PFN_vkDestroySurfaceKHR DestroySurfaceKHR;
  PFN_vkGetPhysicalDeviceSurfaceSupportKHR GetPhysicalDeviceSurfaceSupportKHR;
  PFN_vkGetPhysicalDeviceSurfaceCapabilitiesKHR GetPhysicalDeviceSurfaceCapabilitiesKHR;
  PFN_vkGetPhysicalDeviceSurfaceFormatsKHR GetPhysicalDeviceSurfaceFormatsKHR;
  PFN_vkGetPhysicalDeviceSurfacePresentModesKHR GetPhysicalDeviceSurfacePresentModesKHR;
  PFN_vkCreateSwapchainKHR CreateSwapchainKHR;
  PFN_vkDestroySwapchainKHR DestroySwapchainKHR;
  PFN_vkGetSwapchainImagesKHR GetSwapchainImagesKHR;
  PFN_vkAcquireNextImageKHR AcquireNextImageKHR;
  PFN_vkQueuePresentKHR QueuePresentKHR;
  PFN_vkCreateSemaphore CreateSemaphore;
  PFN_vkDestroySemaphore DestroySemaphore;
  PFN_vkCmdBlitImage CmdBlitImage;
  PFN_native_create_wayland_surface CreateWaylandSurfaceKHR;
  PFN_native_create_xcb_surface CreateXcbSurfaceKHR;

  // Long-lived objects.
  VkCommandPool cmd_pool;
  VkCommandBuffer cmd;
  VkCommandBuffer upload_cmd;
  VkFence fence;
  VkBuffer frame_buf;
  VkDeviceMemory frame_mem;
  void *frame_ptr;
  size_t frame_used;
  VkBuffer upload_buf;
  VkDeviceMemory upload_mem;
  void *upload_ptr;
  size_t upload_size;
  VkDescriptorSetLayout set0_layout;
  VkDescriptorSetLayout set1_layout;
  VkPipelineLayout pipe_layout;
  // The GPU rasterizer's pipelines (compositor/gpu_vulkan.c): their set 0 carries the frame
  // ring's instance block, the transform and clip tables and the auxiliary block.
  VkDescriptorSetLayout ui_set0_layout;
  VkPipelineLayout ui_pipe_layout;
  VkPipeline ui_pipe[COMP_SHADER_PIPELINE_VK_COUNT];
  int erf_tex; // the shadow shader's erf table, made on first use
  // The transform and clip tables an open pass last uploaded, with the source they came from: a
  // scene draws many runs, and re-copying the tables for each one exhausts the frame ring.
  VkDeviceSize ui_xf_off, ui_clip_off;
  size_t ui_xf_bytes, ui_clip_bytes;
  const void *ui_xf_src, *ui_clip_src;
  int ui_tables_ready;
  VkDescriptorPool desc_pool;
  VkSampler nearest;
  VkSampler linear;
  VkRenderPass render_pass;
  VkPipeline pipeline;
  VkPipelineCache cache;
  char cache_path[1024];
  VkShaderModule vert;
  VkSlab slabs[VK_MAX_SLABS];
  int slab_count;
  VkTex tex[VK_MAX_TEXTURES];
  int tex_count;
  VkImage target_image;
  VkImageView target_view;
  VkDeviceMemory target_mem;
  size_t target_off;
  int target_w, target_h;
  VkImageLayout target_layout;
  VkFramebuffer fb;
  int pass_open;
  int pass_target;
  int pass_w, pass_h;
  int white_tex;
  unsigned long long draws;
  char why[256];
} VkBackend;

static int g_lib_state = 0; // 0 unknown, 1 loaded, -1 unavailable
static void *g_lib = NULL;
static PFN_vkGetInstanceProcAddr g_gipa = NULL;

static void vk_set_why(VkBackend *b, const char *text) {
  if (b == NULL) return;
  snprintf(b->why, sizeof(b->why), "%s", text);
}

int comp_vulkan_validate_enabled(void) {
  const char *v = getenv("NATIVE_VK_VALIDATE");
  return v != NULL && v[0] == '1';
}

static int software_allowed(void) {
  const char *a = getenv("NATIVE_GPU_RASTER");
  const char *b = getenv("NATIVE_GPU_SOFTWARE");
  return (a != NULL && a[0] == '1') || (b != NULL && b[0] == '1');
}

static int load_library(void) {
  if (g_lib_state != 0) return g_lib_state > 0;
  g_lib_state = -1;
  g_lib = dlopen("libvulkan.so.1", RTLD_NOW | RTLD_LOCAL);
  if (g_lib == NULL) return 0;
  g_gipa = (PFN_vkGetInstanceProcAddr)dlsym(g_lib, "vkGetInstanceProcAddr");
  if (g_gipa == NULL) {
    dlclose(g_lib);
    g_lib = NULL;
    return 0;
  }
  g_lib_state = 1;
  return 1;
}

int comp_vulkan_available(void) { return load_library(); }

static int layer_present(const char *wanted) {
  VkLayerProperties layers[64];
  uint32_t count = 0;
  if (g_gipa == NULL) return 0;
  PFN_vkEnumerateInstanceLayerProperties enumerate =
      (PFN_vkEnumerateInstanceLayerProperties)g_gipa(VK_NULL_HANDLE, "vkEnumerateInstanceLayerProperties");
  if (enumerate == NULL) return 0;
  if (enumerate(&count, NULL) != VK_SUCCESS || count > 64) return 0;
  if (enumerate(&count, layers) != VK_SUCCESS) return 0;
  for (uint32_t i = 0; i < count; i++) {
    if (strcmp(layers[i].layerName, wanted) == 0) return 1;
  }
  return 0;
}

/** Whether the loader offers an instance extension. */
static int instance_ext_available(VkBackend *b, const char *name) {
  if (b->EnumerateInstanceExtensionProperties == NULL) return 0;
  uint32_t count = 0;
  if (b->EnumerateInstanceExtensionProperties(NULL, &count, NULL) != VK_SUCCESS || count > 256) return 0;
  VkExtensionProperties props[256];
  if (b->EnumerateInstanceExtensionProperties(NULL, &count, props) != VK_SUCCESS) return 0;
  for (uint32_t i = 0; i < count; i++) {
    if (strcmp(props[i].extensionName, name) == 0) return 1;
  }
  return 0;
}

/** The loader's surface extension for a window's server, or NULL. */
static const char *surface_extension(const CompVkWindowSurface *win) {
  if (win == NULL) return NULL;
  if (win->kind == LINUX_WINDOW_WAYLAND) return "VK_KHR_wayland_surface";
  if (win->kind == LINUX_WINDOW_X11) return "VK_KHR_xcb_surface";
  return NULL;
}

static int create_instance(VkBackend *b, const CompVkWindowSurface *win) {
  VkApplicationInfo app = {0};
  app.sType = VK_STRUCTURE_TYPE_APPLICATION_INFO;
  app.pApplicationName = "native";
  app.applicationVersion = 1;
  app.pEngineName = "native";
  app.engineVersion = 1;
  app.apiVersion = VK_API_VERSION_1_1;
  const char *layers[1];
  uint32_t layer_count = 0;
  if (comp_vulkan_validate_enabled() && layer_present("VK_LAYER_KHRONOS_validation")) {
    layers[layer_count++] = "VK_LAYER_KHRONOS_validation";
  }
  const char *exts[3];
  uint32_t ext_count = 0;
  const char *surface_ext = surface_extension(win);
  if (surface_ext != NULL) {
    if (!instance_ext_available(b, "VK_KHR_surface") || !instance_ext_available(b, surface_ext)) {
      vk_set_why(b, surface_ext);
      return 0;
    }
    exts[ext_count++] = "VK_KHR_surface";
    exts[ext_count++] = surface_ext;
  }
  VkInstanceCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO;
  ci.pApplicationInfo = &app;
  ci.enabledLayerCount = layer_count;
  ci.ppEnabledLayerNames = layers;
  ci.enabledExtensionCount = ext_count;
  ci.ppEnabledExtensionNames = exts;
  VkResult r = b->CreateInstance(&ci, NULL, &b->instance);
  if (r != VK_SUCCESS) {
    vk_set_why(b, "vkCreateInstance failed");
    return 0;
  }
  return 1;
}

#define LOAD_INSTANCE(name)                                                          \
  do {                                                                               \
    b->name = (PFN_vk##name)b->GetInstanceProcAddr(b->instance, "vk" #name);               \
    if (b->name == NULL) { vk_set_why(b, "vkGetInstanceProcAddr missed " #name); goto fail; } \
  } while (0)

#define LOAD_DEVICE(name)                                                            \
  do {                                                                               \
    b->name = (PFN_vk##name)b->GetDeviceProcAddr(b->dev, "vk" #name);                      \
    if (b->name == NULL) { vk_set_why(b, "vkGetDeviceProcAddr missed " #name); goto fail; }   \
  } while (0)

static int device_ext_available(VkBackend *b, VkPhysicalDevice phys, const char *name);

static int device_score(VkPhysicalDeviceProperties *p) {
  switch (p->deviceType) {
    case VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU: return 4;
    case VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU: return 3;
    case VK_PHYSICAL_DEVICE_TYPE_VIRTUAL_GPU: return 2;
    case VK_PHYSICAL_DEVICE_TYPE_CPU: return software_allowed() ? 1 : -1;
    default: return -1;
  }
}

/** Picks a physical device and its graphics queue family. */
static int pick_device(VkBackend *b) {
  uint32_t count = 0;
  if (b->EnumeratePhysicalDevices(b->instance, &count, NULL) != VK_SUCCESS || count == 0) {
    vk_set_why(b, "no Vulkan physical devices");
    return 0;
  }
  VkPhysicalDevice devices[16];
  if (count > 16) count = 16;
  if (b->EnumeratePhysicalDevices(b->instance, &count, devices) != VK_SUCCESS) {
    vk_set_why(b, "vkEnumeratePhysicalDevices failed");
    return 0;
  }
  int best = -1, best_score = -1;
  uint32_t best_family = 0;
  uint32_t best_family_queues = 1;
  for (uint32_t i = 0; i < count; i++) {
    VkPhysicalDeviceProperties p;
    b->GetPhysicalDeviceProperties(devices[i], &p);
    int score = device_score(&p);
    if (score < 0) continue;
    uint32_t qcount = 0;
    b->GetPhysicalDeviceQueueFamilyProperties(devices[i], &qcount, NULL);
    if (qcount == 0 || qcount > 32) continue;
    VkQueueFamilyProperties queues[32];
    b->GetPhysicalDeviceQueueFamilyProperties(devices[i], &qcount, queues);
    uint32_t family = 0xffffffffu;
    for (uint32_t q = 0; q < qcount; q++) {
      if ((queues[q].queueFlags & VK_QUEUE_GRAPHICS_BIT) == 0) continue;
      if (b->surface != VK_NULL_HANDLE) {
        // A presentable backend needs presentation on the graphics family: the blit and the
        // present run on a queue of this family, so no cross-family image sharing is needed.
        VkBool32 present = VK_FALSE;
        if (b->GetPhysicalDeviceSurfaceSupportKHR == NULL ||
            b->GetPhysicalDeviceSurfaceSupportKHR(devices[i], q, b->surface, &present) != VK_SUCCESS ||
            present == VK_FALSE) {
          continue;
        }
      }
      family = q;
      break;
    }
    if (family == 0xffffffffu) continue;
    if (b->surface != VK_NULL_HANDLE && !device_ext_available(b, devices[i], "VK_KHR_swapchain")) continue;
    if (score > best_score) {
      best = (int)i;
      best_score = score;
      best_family = family;
      best_family_queues = queues[family].queueCount;
    }
  }
  if (best < 0) {
    vk_set_why(b, software_allowed() ? "no usable Vulkan device" : "no hardware Vulkan device (set NATIVE_GPU_RASTER=1 for a software device)");
    return 0;
  }
  // Answer the documented selection order even when two devices score the same: an earlier
  // discrete GPU wins, then integrated, then virtual, then CPU.
  b->phys = devices[best];
  b->queue_family = best_family;
  b->queue_family_count = best_family_queues;
  return 1;
}

static int create_device(VkBackend *b) {
  float priority[2] = {1.0f, 1.0f};
  // The presenter gets its own queue when the family has one for it: vkQueuePresentKHR can block
  // inside the WSI (a Wayland frame callback), and the main thread's uploads must never wait on
  // that. A family with a single queue shares it, and qlock then serialises both threads.
  int queues = b->surface != VK_NULL_HANDLE && b->queue_family_count >= 2 ? 2 : 1;
  VkDeviceQueueCreateInfo qi = {0};
  qi.sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO;
  qi.queueFamilyIndex = b->queue_family;
  qi.queueCount = (uint32_t)queues;
  qi.pQueuePriorities = priority;
  b->queue_shared = queues == 1 && b->surface != VK_NULL_HANDLE;
  // The shared SPIR-V module declares OpCapability DrawParameters (the rasterizer's vertex
  // stages index instances), so the device must enable the Vulkan 1.1 shaderDrawParameters
  // feature or the module is invalid. Refuse a device that does not offer it.
  VkPhysicalDeviceShaderDrawParametersFeatures draw = {0};
  draw.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SHADER_DRAW_PARAMETERS_FEATURES;
  draw.shaderDrawParameters = VK_TRUE;
  if (b->GetPhysicalDeviceFeatures2 != NULL) {
    VkPhysicalDeviceFeatures2 queried = {0};
    queried.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2;
    queried.pNext = &draw;
    b->GetPhysicalDeviceFeatures2(b->phys, &queried);
    if (draw.shaderDrawParameters == VK_FALSE) {
      vk_set_why(b, "the device does not support shaderDrawParameters");
      return 0;
    }
  }
  VkPhysicalDeviceFeatures features = {0};
  VkDeviceCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO;
  ci.pNext = &draw;
  ci.queueCreateInfoCount = 1;
  ci.pQueueCreateInfos = &qi;
  ci.pEnabledFeatures = &features;
  const char *swap_ext = "VK_KHR_swapchain";
  if (b->surface != VK_NULL_HANDLE) {
    ci.enabledExtensionCount = 1;
    ci.ppEnabledExtensionNames = &swap_ext;
  }
  VkResult r = b->CreateDevice(b->phys, &ci, NULL, &b->dev);
  if (r != VK_SUCCESS) {
    vk_set_why(b, "vkCreateDevice failed");
    return 0;
  }
  b->GetDeviceProcAddr = (PFN_vkGetDeviceProcAddr)b->GetInstanceProcAddr(b->instance, "vkGetDeviceProcAddr");
  if (b->GetDeviceProcAddr == NULL) {
    vk_set_why(b, "no vkGetDeviceProcAddr");
    return 0;
  }
  PFN_vkGetDeviceQueue get_queue =
      (PFN_vkGetDeviceQueue)b->GetInstanceProcAddr(b->instance, "vkGetDeviceQueue");
  if (get_queue == NULL) {
    vk_set_why(b, "no vkGetDeviceQueue");
    return 0;
  }
  get_queue(b->dev, b->queue_family, 0, &b->queue);
  b->pqueue = b->queue;
  if (queues == 2) get_queue(b->dev, b->queue_family, 1, &b->pqueue);
  return 1;
}

static int find_memory_type(VkBackend *b, uint32_t bits, VkMemoryPropertyFlags want) {
  VkPhysicalDeviceMemoryProperties mp;
  b->GetPhysicalDeviceMemoryProperties(b->phys, &mp);
  for (uint32_t i = 0; i < mp.memoryTypeCount && i < 32; i++) {
    if ((bits & (1u << i)) != 0 && (mp.memoryTypes[i].propertyFlags & want) == want) return (int)i;
  }
  return -1;
}

/** Allocates a device-local suballocation from a 16 MB slab of the memory type the resource
 *  needs. Image and buffer slabs are kept apart, so bufferImageGranularity never sees the two
 *  kinds in one VkDeviceMemory. */
static int slab_alloc(VkBackend *b, VkMemoryRequirements req, int image,
                      VkDeviceMemory *out_mem, size_t *out_off) {
  int type = find_memory_type(b, req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
  if (type < 0) type = find_memory_type(b, req.memoryTypeBits, 0);
  if (type < 0) return 0;
  for (int i = 0; i < b->slab_count; i++) {
    VkSlab *s = &b->slabs[i];
    if (s->type != (uint32_t)type || s->image != image) continue;
    size_t at = (s->used + req.alignment - 1) & ~(size_t)(req.alignment - 1);
    if (at + req.size <= s->size) {
      s->used = at + req.size;
      *out_mem = s->mem;
      *out_off = at;
      return 1;
    }
  }
  if (b->slab_count >= VK_MAX_SLABS) return 0;
  size_t size = VK_SLAB_BYTES;
  if (req.size > size) size = (size_t)req.size;
  VkMemoryAllocateInfo ai = {0};
  ai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
  ai.allocationSize = size;
  ai.memoryTypeIndex = (uint32_t)type;
  VkDeviceMemory mem = VK_NULL_HANDLE;
  if (b->AllocateMemory(b->dev, &ai, NULL, &mem) != VK_SUCCESS) return 0;
  VkSlab *s = &b->slabs[b->slab_count++];
  memset(s, 0, sizeof(*s));
  s->mem = mem;
  s->size = size;
  s->used = req.size;
  s->type = (uint32_t)type;
  s->image = image;
  *out_mem = mem;
  *out_off = 0;
  return 1;
}

static int create_buffer(VkBackend *b, VkDeviceSize size, VkBufferUsageFlags usage,
                         void **map, VkBuffer *out_buf, VkDeviceMemory *out_mem, size_t *out_off) {
  VkBufferCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO;
  ci.size = size;
  ci.usage = usage;
  ci.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
  VkBuffer buf = VK_NULL_HANDLE;
  if (b->CreateBuffer(b->dev, &ci, NULL, &buf) != VK_SUCCESS) return 0;
  VkMemoryRequirements req;
  b->GetBufferMemoryRequirements(b->dev, buf, &req);
  VkDeviceMemory mem = VK_NULL_HANDLE;
  size_t off = 0;
  int host_owned = 0;
  VkMemoryPropertyFlags host = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT;
  if (find_memory_type(b, req.memoryTypeBits, host) >= 0 && map != NULL) {
    int type = find_memory_type(b, req.memoryTypeBits, host);
    VkMemoryAllocateInfo ai = {0};
    ai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
    ai.allocationSize = req.size;
    ai.memoryTypeIndex = (uint32_t)type;
    if (b->AllocateMemory(b->dev, &ai, NULL, &mem) != VK_SUCCESS) {
      b->DestroyBuffer(b->dev, buf, NULL);
      return 0;
    }
    void *ptr = NULL;
    if (b->MapMemory(b->dev, mem, 0, VK_WHOLE_SIZE, 0, &ptr) != VK_SUCCESS) {
      b->FreeMemory(b->dev, mem, NULL);
      b->DestroyBuffer(b->dev, buf, NULL);
      return 0;
    }
    *map = ptr;
    host_owned = 1;
  } else if (!slab_alloc(b, req, 0, &mem, &off)) {
    b->DestroyBuffer(b->dev, buf, NULL);
    return 0;
  }
  if (b->BindBufferMemory(b->dev, buf, mem, off) != VK_SUCCESS) {
    if (host_owned && mem != VK_NULL_HANDLE) b->FreeMemory(b->dev, mem, NULL);
    b->DestroyBuffer(b->dev, buf, NULL);
    return 0;
  }
  *out_buf = buf;
  *out_mem = mem;
  *out_off = off;
  return 1;
}

static int image_barrier(VkBackend *b, VkCommandBuffer cmd, VkImage image,
                         VkImageLayout from, VkImageLayout to) {
  VkImageMemoryBarrier barrier = {0};
  barrier.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
  barrier.srcAccessMask = from == VK_IMAGE_LAYOUT_UNDEFINED ? 0 : VK_ACCESS_MEMORY_WRITE_BIT;
  barrier.dstAccessMask = VK_ACCESS_MEMORY_READ_BIT | VK_ACCESS_MEMORY_WRITE_BIT;
  barrier.oldLayout = from;
  barrier.newLayout = to;
  barrier.srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
  barrier.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
  barrier.image = image;
  barrier.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  barrier.subresourceRange.baseMipLevel = 0;
  barrier.subresourceRange.levelCount = 1;
  barrier.subresourceRange.baseArrayLayer = 0;
  barrier.subresourceRange.layerCount = 1;
  b->CmdPipelineBarrier(cmd, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT,
                        0, 0, NULL, 0, NULL, 1, &barrier);
  return 1;
}

static int create_image_fmt(VkBackend *b, int w, int h, VkFormat fmt, VkImage *out_image,
                             VkImageView *out_view, VkDeviceMemory *out_mem, size_t *out_off,
                             VkImageLayout *layout) {
  VkImageCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO;
  ci.imageType = VK_IMAGE_TYPE_2D;
  ci.format = fmt;
  ci.extent.width = (uint32_t)w;
  ci.extent.height = (uint32_t)h;
  ci.extent.depth = 1;
  ci.mipLevels = 1;
  ci.arrayLayers = 1;
  ci.samples = VK_SAMPLE_COUNT_1_BIT;
  ci.tiling = VK_IMAGE_TILING_OPTIMAL;
  ci.usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT |
             VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT;
  ci.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
  ci.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
  VkImage image = VK_NULL_HANDLE;
  if (b->CreateImage(b->dev, &ci, NULL, &image) != VK_SUCCESS) return 0;
  VkMemoryRequirements req;
  b->GetImageMemoryRequirements(b->dev, image, &req);
  VkDeviceMemory mem = VK_NULL_HANDLE;
  size_t off = 0;
  if (!slab_alloc(b, req, 1, &mem, &off)) {
    b->DestroyImage(b->dev, image, NULL);
    return 0;
  }
  if (b->BindImageMemory(b->dev, image, mem, off) != VK_SUCCESS) {
    b->DestroyImage(b->dev, image, NULL);
    return 0;
  }
  VkImageViewCreateInfo vi = {0};
  vi.sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO;
  vi.image = image;
  vi.viewType = VK_IMAGE_VIEW_TYPE_2D;
  vi.format = fmt;
  vi.components.r = VK_COMPONENT_SWIZZLE_IDENTITY;
  vi.components.g = VK_COMPONENT_SWIZZLE_IDENTITY;
  vi.components.b = VK_COMPONENT_SWIZZLE_IDENTITY;
  vi.components.a = VK_COMPONENT_SWIZZLE_IDENTITY;
  vi.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  vi.subresourceRange.levelCount = 1;
  vi.subresourceRange.layerCount = 1;
  VkImageView view = VK_NULL_HANDLE;
  if (b->CreateImageView(b->dev, &vi, NULL, &view) != VK_SUCCESS) {
    b->DestroyImage(b->dev, image, NULL);
    return 0;
  }
  *out_image = image;
  *out_view = view;
  *out_mem = mem;
  *out_off = off;
  *layout = VK_IMAGE_LAYOUT_UNDEFINED;
  return 1;
}

static int create_image(VkBackend *b, int w, int h, VkImage *out_image, VkImageView *out_view,
                        VkDeviceMemory *out_mem, size_t *out_off, VkImageLayout *layout) {
  return create_image_fmt(b, w, h, VK_FORMAT_B8G8R8A8_UNORM, out_image, out_view, out_mem,
                          out_off, layout);
}

static void begin_once(VkBackend *b, VkCommandBuffer cmd) {
  VkCommandBufferBeginInfo bi = {0};
  bi.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO;
  bi.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
  b->BeginCommandBuffer(cmd, &bi);
}

static void submit_and_wait(VkBackend *b, VkCommandBuffer cmd) {
  VkSubmitInfo si = {0};
  si.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO;
  si.commandBufferCount = 1;
  si.pCommandBuffers = &cmd;
  b->QueueSubmit(b->queue, 1, &si, VK_NULL_HANDLE);
  b->QueueWaitIdle(b->queue);
}

static int tex_index(VkBackend *b, int tex) {
  return tex >= 0 && tex < b->tex_count && b->tex[tex].used ? tex : -1;
}

static void tex_set_layout(VkBackend *b, int tex, VkImageLayout layout) {
  int i = tex_index(b, tex);
  if (i >= 0) b->tex[i].layout = layout;
}

// ---------------------------------------------------------------------------
// CompBackendVTable

/** Clears a freshly made texture to transparent black, so a sampler never reads uninitialized
 *  device memory where nothing was uploaded. */
static void clear_texture(VkBackend *b, VkImage image, VkImageLayout *layout) {
  begin_once(b, b->upload_cmd);
  image_barrier(b, b->upload_cmd, image, *layout, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
  VkClearColorValue zero;
  memset(&zero, 0, sizeof(zero));
  VkImageSubresourceRange range = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1};
  b->CmdClearColorImage(b->upload_cmd, image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, &zero, 1,
                        &range);
  image_barrier(b, b->upload_cmd, image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
  b->EndCommandBuffer(b->upload_cmd);
  submit_and_wait(b, b->upload_cmd);
  *layout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
}

static int vk_tex_create(CompBackend *backend, int w, int h) {
  VkBackend *b = (VkBackend *)backend->impl;
  if (w <= 0 || h <= 0 || b->tex_count >= VK_MAX_TEXTURES) return -1;
  VkImage image;
  VkImageView view;
  VkDeviceMemory mem;
  size_t off;
  VkImageLayout layout;
  if (!create_image(b, w, h, &image, &view, &mem, &off, &layout)) return -1;
  clear_texture(b, image, &layout);
  int id = b->tex_count++;
  VkTex *t = &b->tex[id];
  memset(t, 0, sizeof(*t));
  t->image = image;
  t->view = view;
  t->w = w;
  t->h = h;
  t->used = 1;
  t->layout = layout;
  return id;
}

static void vk_tex_upload(CompBackend *backend, int tex, CompRect dst,
                          const unsigned char *pixels, int stride) {
  VkBackend *b = (VkBackend *)backend->impl;
  int i = tex_index(b, tex);
  if (i < 0 || pixels == NULL || dst.w <= 0 || dst.h <= 0) return;
  // The source rows are addressed from the destination rect's origin; a negative origin or a
  // stride narrower than a row would read outside the caller's buffer and copy whatever is there
  // into the texture (and so into a snapshot). Bound the upload to the pixels it names.
  if (dst.x < 0 || dst.y < 0 || stride < dst.w * 4) return;
  VkTex *t = &b->tex[i];
  int x0 = dst.x < 0 ? 0 : dst.x;
  int y0 = dst.y < 0 ? 0 : dst.y;
  int x1 = dst.x + dst.w > t->w ? t->w : dst.x + dst.w;
  int y1 = dst.y + dst.h > t->h ? t->h : dst.y + dst.h;
  if (x1 <= x0 || y1 <= y0) return;
  size_t bytes = (size_t)(x1 - x0) * (size_t)(y1 - y0) * 4u;
  // An upload that outgrows the shared staging ring gets a buffer of its own: returning early
  // would leave the texture cleared (or, before it was cleared, uninitialized) while the caller
  // believed its pixels had landed.
  VkBuffer stage_buf = b->upload_buf;
  VkDeviceMemory stage_mem = VK_NULL_HANDLE;
  size_t stage_off = 0;
  int dedicated = bytes > b->upload_size;
  unsigned char *out = (unsigned char *)b->upload_ptr;
  if (dedicated) {
    void *map = NULL;
    if (!create_buffer(b, bytes, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, &map, &stage_buf, &stage_mem,
                       &stage_off)) {
      return;
    }
    stage_off = 0;
    out = (unsigned char *)map;
  }
  for (int y = y0; y < y1; y++) {
    const unsigned char *src = pixels + (size_t)(y - dst.y) * (size_t)stride + (size_t)(x0 - dst.x) * 4u;
    unsigned char *row = out + (size_t)(y - y0) * (size_t)(x1 - x0) * 4u;
    for (int x = x0; x < x1; x++) {
      // Premultiplied RGBA in, B8G8R8A8_UNORM memory out (BGRA on a little-endian machine).
      row[0] = src[2];
      row[1] = src[1];
      row[2] = src[0];
      row[3] = src[3];
      src += 4;
      row += 4;
    }
  }
  begin_once(b, b->upload_cmd);
  VkImageLayout from = t->layout;
  image_barrier(b, b->upload_cmd, t->image, from, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
  VkBufferImageCopy region = {0};
  region.bufferOffset = 0;
  region.bufferRowLength = 0;
  region.bufferImageHeight = 0;
  region.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  region.imageSubresource.mipLevel = 0;
  region.imageSubresource.baseArrayLayer = 0;
  region.imageSubresource.layerCount = 1;
  region.imageOffset.x = x0;
  region.imageOffset.y = y0;
  region.imageExtent.width = (uint32_t)(x1 - x0);
  region.imageExtent.height = (uint32_t)(y1 - y0);
  region.imageExtent.depth = 1;
  b->CmdCopyBufferToImage(b->upload_cmd, stage_buf, t->image,
                          VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &region);
  image_barrier(b, b->upload_cmd, t->image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
  b->EndCommandBuffer(b->upload_cmd);
  submit_and_wait(b, b->upload_cmd);
  if (dedicated) {
    b->UnmapMemory(b->dev, stage_mem);
    b->FreeMemory(b->dev, stage_mem, NULL);
    b->DestroyBuffer(b->dev, stage_buf, NULL);
  }
  t->layout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
}

static void vk_tex_destroy(CompBackend *backend, int tex) {
  VkBackend *b = (VkBackend *)backend->impl;
  int i = tex_index(b, tex);
  if (i < 0) return;
  b->DeviceWaitIdle(b->dev);
  if (b->tex[i].view != VK_NULL_HANDLE) b->DestroyImageView(b->dev, b->tex[i].view, NULL);
  if (b->tex[i].image != VK_NULL_HANDLE) b->DestroyImage(b->dev, b->tex[i].image, NULL);
  b->tex[i].used = 0;
}

static void destroy_framebuffer(VkBackend *b) {
  if (b->fb != VK_NULL_HANDLE) {
    b->DestroyFramebuffer(b->dev, b->fb, NULL);
    b->fb = VK_NULL_HANDLE;
  }
}

static int ensure_render_pass(VkBackend *b) {
  if (b->render_pass != VK_NULL_HANDLE) return 1;
  VkAttachmentDescription color = {0};
  color.format = VK_FORMAT_B8G8R8A8_UNORM;
  color.samples = VK_SAMPLE_COUNT_1_BIT;
  color.loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR;
  color.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
  color.stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
  color.stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE;
  color.initialLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
  color.finalLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
  VkAttachmentReference ref = {0, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL};
  VkSubpassDescription sub = {0};
  sub.pipelineBindPoint = VK_PIPELINE_BIND_POINT_GRAPHICS;
  sub.colorAttachmentCount = 1;
  sub.pColorAttachments = &ref;
  VkSubpassDependency dep = {0};
  dep.srcSubpass = VK_SUBPASS_EXTERNAL;
  dep.dstSubpass = 0;
  dep.srcStageMask = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT;
  dep.dstStageMask = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT;
  dep.dstAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT;
  VkRenderPassCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO;
  ci.attachmentCount = 1;
  ci.pAttachments = &color;
  ci.subpassCount = 1;
  ci.pSubpasses = &sub;
  ci.dependencyCount = 1;
  ci.pDependencies = &dep;
  if (b->CreateRenderPass(b->dev, &ci, NULL, &b->render_pass) != VK_SUCCESS) {
    vk_set_why(b, "vkCreateRenderPass failed");
    return 0;
  }
  return 1;
}

/** Builds one graphics pipeline from the shared SPIR-V module's entry points. */
static int build_pipeline(VkBackend *b, VkPipelineLayout layout, const char *vs, const char *fs,
                          int blend_enable, VkPipeline *out) {
  if (!ensure_render_pass(b)) return 0;
  VkPipelineShaderStageCreateInfo stages[2] = {{0}, {0}};
  stages[0].sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
  stages[0].stage = VK_SHADER_STAGE_VERTEX_BIT;
  stages[0].module = b->vert;
  stages[0].pName = vs;
  stages[1].sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
  stages[1].stage = VK_SHADER_STAGE_FRAGMENT_BIT;
  stages[1].module = b->vert;
  stages[1].pName = fs;
  VkPipelineVertexInputStateCreateInfo vertex = {0};
  vertex.sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO;
  VkPipelineInputAssemblyStateCreateInfo ia = {0};
  ia.sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO;
  ia.topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_STRIP;
  VkPipelineViewportStateCreateInfo vp = {0};
  vp.sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO;
  vp.viewportCount = 1;
  vp.scissorCount = 1;
  VkPipelineRasterizationStateCreateInfo rast = {0};
  rast.sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO;
  rast.polygonMode = VK_POLYGON_MODE_FILL;
  rast.cullMode = VK_CULL_MODE_NONE;
  rast.frontFace = VK_FRONT_FACE_COUNTER_CLOCKWISE;
  rast.lineWidth = 1.0f;
  VkPipelineMultisampleStateCreateInfo ms = {0};
  ms.sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO;
  ms.rasterizationSamples = VK_SAMPLE_COUNT_1_BIT;
  VkPipelineColorBlendAttachmentState att = {0};
  att.blendEnable = blend_enable ? VK_TRUE : VK_FALSE;
  att.srcColorBlendFactor = VK_BLEND_FACTOR_ONE;
  att.dstColorBlendFactor = VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA;
  att.colorBlendOp = VK_BLEND_OP_ADD;
  att.srcAlphaBlendFactor = VK_BLEND_FACTOR_ONE;
  att.dstAlphaBlendFactor = VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA;
  att.alphaBlendOp = VK_BLEND_OP_ADD;
  att.colorWriteMask = 0xf;
  VkPipelineColorBlendStateCreateInfo blend = {0};
  blend.sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO;
  blend.attachmentCount = 1;
  blend.pAttachments = &att;
  VkDynamicState dynamic[2] = {VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR};
  VkPipelineDynamicStateCreateInfo ds = {0};
  ds.sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO;
  ds.dynamicStateCount = 2;
  ds.pDynamicStates = dynamic;
  VkGraphicsPipelineCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO;
  ci.stageCount = 2;
  ci.pStages = stages;
  ci.pVertexInputState = &vertex;
  ci.pInputAssemblyState = &ia;
  ci.pViewportState = &vp;
  ci.pRasterizationState = &rast;
  ci.pMultisampleState = &ms;
  ci.pColorBlendState = &blend;
  ci.pDynamicState = &ds;
  ci.layout = layout;
  ci.renderPass = b->render_pass;
  ci.subpass = 0;
  if (b->CreateGraphicsPipelines(b->dev, b->cache, 1, &ci, NULL, out) != VK_SUCCESS) {
    vk_set_why(b, "vkCreateGraphicsPipelines failed");
    return 0;
  }
  return 1;
}

static int ensure_pipeline(VkBackend *b) {
  if (b->pipeline != VK_NULL_HANDLE) return 1;
  return build_pipeline(b, b->pipe_layout, "quad_vertex", "quad_fragment", 1, &b->pipeline);
}

/** The GPU rasterizer's pipeline named in the shared manifest, built on first use. */
static int ensure_ui_pipeline(VkBackend *b, const char *name) {
  int index = comp_shader_pipeline_vk_index(name);
  if (index < 0) return 0;
  if (b->ui_pipe[index] != VK_NULL_HANDLE) return 1;
  const CompShaderPipelineVk *p = &kCompShaderPipelinesVk[index];
  if (p->surface != COMP_SHADER_SURFACE_BGRA8) return 0; // the offscreen target is BGRA8
  return build_pipeline(b, b->ui_pipe_layout, p->vertex, p->fragment,
                        p->blend == COMP_SHADER_BLEND_PREMULTIPLIED, &b->ui_pipe[index]);
}

static int ensure_target(VkBackend *b, int w, int h) {
  if (b->target_image != VK_NULL_HANDLE && b->target_w == w && b->target_h == h) return 1;
  if (b->target_image != VK_NULL_HANDLE) {
    b->DeviceWaitIdle(b->dev);
    b->DestroyImageView(b->dev, b->target_view, NULL);
    b->DestroyImage(b->dev, b->target_image, NULL);
    b->target_image = VK_NULL_HANDLE;
    b->target_view = VK_NULL_HANDLE;
    b->target_layout = VK_IMAGE_LAYOUT_UNDEFINED;
  }
  VkImageLayout layout;
  int ok = create_image(b, w, h, &b->target_image, &b->target_view, &b->target_mem, &b->target_off, &layout);
  if (!ok) {
    vk_set_why(b, "could not create the offscreen target");
    return 0;
  }
  b->target_w = w;
  b->target_h = h;
  b->target_layout = layout;
  return 1;
}

static void vk_pass_begin(CompBackend *backend, int target, int w, int h, uint32_t background) {
  VkBackend *b = (VkBackend *)backend->impl;
  if (b->pass_open) return;
  if (w <= 0 || h <= 0) return;
  if (target < 0 && !ensure_target(b, w, h)) return;
  int i = target >= 0 ? tex_index(b, target) : -1;
  if (target >= 0 && i < 0) return;
  VkImage image = target >= 0 ? b->tex[i].image : b->target_image;
  VkImageView view = target >= 0 ? b->tex[i].view : b->target_view;
  VkImageLayout from = target >= 0 ? b->tex[i].layout : b->target_layout;
  if (!ensure_pipeline(b)) return;
  b->ResetDescriptorPool(b->dev, b->desc_pool, 0);
  b->frame_used = 0;
  // A one-shot command buffer of the backend's own is reused: a pass is submitted and waited for
  // before the next one begins, so the recording never overlaps a submission.
  b->ResetCommandBuffer(b->cmd, 0);
  begin_once(b, b->cmd);
  image_barrier(b, b->cmd, image, from, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL);
  VkFramebufferCreateInfo fi = {0};
  fi.sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO;
  fi.renderPass = b->render_pass;
  fi.attachmentCount = 1;
  fi.pAttachments = &view;
  fi.width = (uint32_t)w;
  fi.height = (uint32_t)h;
  fi.layers = 1;
  destroy_framebuffer(b);
  if (b->CreateFramebuffer(b->dev, &fi, NULL, &b->fb) != VK_SUCCESS) {
    b->EndCommandBuffer(b->cmd);
    return;
  }
  VkClearValue clear;
  memset(&clear, 0, sizeof(clear));
  clear.color.float32[0] = (float)((background >> 24) & 255u) / 255.0f;
  clear.color.float32[1] = (float)((background >> 16) & 255u) / 255.0f;
  clear.color.float32[2] = (float)((background >> 8) & 255u) / 255.0f;
  clear.color.float32[3] = (float)(background & 255u) / 255.0f;
  VkRenderPassBeginInfo bi = {0};
  bi.sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO;
  bi.renderPass = b->render_pass;
  bi.framebuffer = b->fb;
  bi.renderArea.extent.width = (uint32_t)w;
  bi.renderArea.extent.height = (uint32_t)h;
  bi.clearValueCount = 1;
  bi.pClearValues = &clear;
  b->CmdBeginRenderPass(b->cmd, &bi, VK_SUBPASS_CONTENTS_INLINE);
  VkViewport vport = {0.0f, 0.0f, (float)w, (float)h, 0.0f, 1.0f};
  VkRect2D scissor = {{0, 0}, {(uint32_t)w, (uint32_t)h}};
  b->CmdSetViewport(b->cmd, 0, 1, &vport);
  b->CmdSetScissor(b->cmd, 0, 1, &scissor);
  b->pass_open = 1;
  b->ui_tables_ready = 0;
  b->pass_target = target;
  b->pass_w = w;
  b->pass_h = h;
  if (target >= 0) b->tex[i].layout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
}

static int frame_slot(VkBackend *b, size_t bytes, VkDeviceSize *offset) {
  size_t at = (b->frame_used + VK_FRAME_ALIGN - 1) & ~(size_t)(VK_FRAME_ALIGN - 1);
  if (at + bytes > VK_FRAME_BYTES) return 0;
  b->frame_used = at + bytes;
  *offset = (VkDeviceSize)at;
  return 1;
}

static void vk_draw_impl(CompBackend *backend, int tex, CompRect src, const CompMatrix *matrix,
                         float opacity, const CompRect *clip, float radius,
                         const float tint[4], int flags) {
  VkBackend *b = (VkBackend *)backend->impl;
  if (!b->pass_open || opacity <= 0.0f || src.w <= 0 || src.h <= 0) return;
  int i = tex_index(b, tex);
  if (i < 0) return;
  VkUniforms u;
  memset(&u, 0, sizeof(u));
  if (matrix != NULL) memcpy(u.m, matrix->m, sizeof(u.m));
  else for (int k = 0; k < 4; k++) u.m[k * 5] = 1.0f;
  u.params[0] = opacity;
  u.params[1] = (float)src.w;
  u.params[2] = (float)src.h;
  u.params[3] = radius > 0.0f ? radius : 0.0f;
  u.view[0] = (float)b->pass_w;
  u.view[1] = (float)b->pass_h;
  u.flags[0] = (float)flags;
  memcpy(u.tint, tint, sizeof(u.tint));
  VkDeviceSize offset = 0;
  if (!frame_slot(b, sizeof(u), &offset)) return;
  memcpy((unsigned char *)b->frame_ptr + offset, &u, sizeof(u));
  VkDescriptorSet sets[2] = {VK_NULL_HANDLE, VK_NULL_HANDLE};
  VkDescriptorSetLayout layouts[2] = {b->set0_layout, b->set1_layout};
  VkDescriptorSetAllocateInfo ai = {0};
  ai.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO;
  ai.descriptorPool = b->desc_pool;
  ai.descriptorSetCount = 2;
  ai.pSetLayouts = layouts;
  if (b->AllocateDescriptorSets(b->dev, &ai, sets) != VK_SUCCESS) return;
  VkDescriptorBufferInfo buf = {b->frame_buf, offset, sizeof(u)};
  VkWriteDescriptorSet w0 = {0};
  w0.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
  w0.dstSet = sets[0];
  w0.dstBinding = 0;
  w0.descriptorCount = 1;
  w0.descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
  w0.pBufferInfo = &buf;
  VkDescriptorImageInfo img = {VK_NULL_HANDLE, b->tex[i].view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL};
  VkWriteDescriptorSet w1 = {0};
  w1.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
  w1.dstSet = sets[1];
  w1.dstBinding = 0;
  w1.descriptorCount = 1;
  w1.descriptorType = VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE;
  w1.pImageInfo = &img;
  VkWriteDescriptorSet writes[2] = {w0, w1};
  b->UpdateDescriptorSets(b->dev, 2, writes, 0, NULL);
  b->CmdBindPipeline(b->cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, b->pipeline);
  b->CmdBindDescriptorSets(b->cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, b->pipe_layout, 0, 2, sets, 0, NULL);
  float view[2] = {(float)b->pass_w, (float)b->pass_h};
  b->CmdPushConstants(b->cmd, b->pipe_layout, VK_SHADER_STAGE_VERTEX_BIT, 0, sizeof(view), view);
  VkRect2D scissor = {{0, 0}, {(uint32_t)b->pass_w, (uint32_t)b->pass_h}};
  if (clip != NULL && clip->w > 0 && clip->h > 0) {
    int x0 = clip->x > 0 ? clip->x : 0;
    int y0 = clip->y > 0 ? clip->y : 0;
    int x1 = clip->x + clip->w < b->pass_w ? clip->x + clip->w : b->pass_w;
    int y1 = clip->y + clip->h < b->pass_h ? clip->y + clip->h : b->pass_h;
    if (x1 <= x0 || y1 <= y0) return;
    scissor.offset.x = x0;
    scissor.offset.y = y0;
    scissor.extent.width = (uint32_t)(x1 - x0);
    scissor.extent.height = (uint32_t)(y1 - y0);
  }
  b->CmdSetScissor(b->cmd, 0, 1, &scissor);
  b->CmdDraw(b->cmd, 4, 1, 0, 0);
  b->draws++;
}

static void vk_draw_quad(CompBackend *backend, int tex, CompRect src, const CompMatrix *matrix,
                         float opacity, const CompRect *clip, float radius) {
  static const float white[4] = {1.0f, 1.0f, 1.0f, 1.0f};
  vk_draw_impl(backend, tex, src, matrix, opacity, clip, radius, white, 0);
}

static int vk_backdrop_blur(CompBackend *b, CompRect rect, const CompRect *clip,
                            const CompRoundClip *rounds, int nrounds, const double *pre_color,
                            float sigma, int taps, float radius, const double *color) {
  (void)b; (void)rect; (void)clip; (void)rounds; (void)nrounds; (void)pre_color; (void)sigma;
  (void)taps; (void)radius; (void)color;
  return 0;
}

int comp_vulkan_texture_size(CompBackend *backend, int tex, int *w, int *h) {
  if (backend == NULL || backend->impl == NULL) return 0;
  VkBackend *b = (VkBackend *)backend->impl;
  int i = tex_index(b, tex);
  if (i < 0) return 0;
  if (w != NULL) *w = b->tex[i].w;
  if (h != NULL) *h = b->tex[i].h;
  return 1;
}

static void vk_fill_rect(CompBackend *backend, CompRect rect, uint32_t color) {
  VkBackend *b = (VkBackend *)backend->impl;
  if (b->white_tex < 0 || rect.w <= 0 || rect.h <= 0) return;
  CompMatrix m = comp_matrix_mul(comp_matrix_translate((float)rect.x, (float)rect.y),
                                 comp_matrix_scale((float)rect.w, (float)rect.h));
  float tint[4] = {(float)((color >> 24) & 255u) / 255.0f, (float)((color >> 16) & 255u) / 255.0f,
                   (float)((color >> 8) & 255u) / 255.0f, 1.0f};
  vk_draw_impl(backend, b->white_tex, (CompRect){0, 0, 1, 1}, &m, (float)(color & 255u) / 255.0f,
               NULL, 0.0f, tint, 0);
}

/** The shadow shader's erf table: erf over [-4, 4] in one R32_SFLOAT row, sampled with linear
 *  filtering, exactly as the Metal rasterizer's table. Made on the shadow pipeline's first use. */
static int ensure_erf_lut(VkBackend *b) {
  if (b->erf_tex >= 0) return 1;
  enum { N = 2048 };
  VkImage image = VK_NULL_HANDLE;
  VkImageView view = VK_NULL_HANDLE;
  VkDeviceMemory mem = VK_NULL_HANDLE;
  size_t off = 0;
  VkImageLayout layout = VK_IMAGE_LAYOUT_UNDEFINED;
  if (!create_image_fmt(b, N, 1, VK_FORMAT_R32_SFLOAT, &image, &view, &mem, &off, &layout)) return 0;
  float vals[N];
  for (int i = 0; i < N; i++) vals[i] = (float)erf(-4.0 + 8.0 * (double)i / (double)(N - 1));
  void *map = NULL;
  VkBuffer buf = VK_NULL_HANDLE;
  VkDeviceMemory buf_mem = VK_NULL_HANDLE;
  size_t buf_off = 0;
  if (!create_buffer(b, sizeof(vals), VK_BUFFER_USAGE_TRANSFER_SRC_BIT, &map, &buf, &buf_mem,
                     &buf_off)) {
    b->DestroyImageView(b->dev, view, NULL);
    b->DestroyImage(b->dev, image, NULL);
    return 0;
  }
  memcpy(map, vals, sizeof(vals));
  b->UnmapMemory(b->dev, buf_mem);
  begin_once(b, b->upload_cmd);
  image_barrier(b, b->upload_cmd, image, VK_IMAGE_LAYOUT_UNDEFINED,
                VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
  VkBufferImageCopy region = {0};
  region.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  region.imageSubresource.layerCount = 1;
  region.imageExtent.width = N;
  region.imageExtent.height = 1;
  region.imageExtent.depth = 1;
  b->CmdCopyBufferToImage(b->upload_cmd, buf, image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1,
                          &region);
  image_barrier(b, b->upload_cmd, image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
  b->EndCommandBuffer(b->upload_cmd);
  submit_and_wait(b, b->upload_cmd);
  b->FreeMemory(b->dev, buf_mem, NULL);
  b->DestroyBuffer(b->dev, buf, NULL);
  if (b->tex_count >= VK_MAX_TEXTURES) {
    b->DestroyImageView(b->dev, view, NULL);
    b->DestroyImage(b->dev, image, NULL);
    return 0;
  }
  int id = b->tex_count++;
  VkTex *t = &b->tex[id];
  memset(t, 0, sizeof(*t));
  t->image = image;
  t->view = view;
  t->w = N;
  t->h = 1;
  t->used = 1;
  t->layout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
  b->erf_tex = id;
  return 1;
}

/**
 * Draws a run of the GPU rasterizer's instances with the pipeline `name` from the shared manifest:
 * `instances` holds `instance_count` records of `instance_stride` bytes, and the transform and clip
 * tables are the scene's. The blocks are copied into the frame ring, one descriptor set binds
 * them, and one instanced draw expands the quad the shader's SV_VertexID names. Answers 1 when the
 * draw was recorded.
 */
int comp_vulkan_ui_draw(CompBackend *backend, const char *pipeline, int vertex_count,
                        const void *instances, int instance_count, size_t instance_stride,
                        const void *xforms, int xform_count, const void *clips, int clip_count,
                        const void *aux, size_t aux_bytes, int tex0, int tex1) {
  if (backend == NULL || backend->impl == NULL) return 0;
  VkBackend *b = (VkBackend *)backend->impl;
  if (!b->pass_open || pipeline == NULL || instances == NULL || instance_count <= 0) return 0;
  if (instance_stride == 0 || xform_count <= 0 || clip_count <= 0) return 0;
  if (!ensure_ui_pipeline(b, pipeline)) return 0;
  int index = comp_shader_pipeline_vk_index(pipeline);
  if (index < 0) return 0;
  if (strcmp(pipeline, "ui_shadow") == 0 && tex1 < 0) {
    if (!ensure_erf_lut(b)) return 0;
    tex1 = b->erf_tex;
  }
  VkDeviceSize inst_off = 0, xf_off = 0, clip_off = 0, aux_off = 0;
  size_t inst_bytes = (size_t)instance_count * instance_stride;
  size_t xf_bytes = (size_t)xform_count * sizeof(GpuTransform);
  size_t clip_bytes = (size_t)clip_count * sizeof(GpuClip);
  if (!frame_slot(b, inst_bytes, &inst_off)) return 0;
  memcpy((unsigned char *)b->frame_ptr + inst_off, instances, inst_bytes);
  // The tables are one scene's for the whole pass: upload them once and share the offsets across
  // its runs (a hundred clips under alternating runs would otherwise copy the tables for every
  // run and overrun the ring).
  if (!b->ui_tables_ready || b->ui_xf_src != xforms || b->ui_xf_bytes != xf_bytes ||
      b->ui_clip_src != clips || b->ui_clip_bytes != clip_bytes) {
    if (!frame_slot(b, xf_bytes, &xf_off)) return 0;
    memcpy((unsigned char *)b->frame_ptr + xf_off, xforms, xf_bytes);
    if (!frame_slot(b, clip_bytes, &clip_off)) return 0;
    memcpy((unsigned char *)b->frame_ptr + clip_off, clips, clip_bytes);
    b->ui_xf_off = xf_off;
    b->ui_xf_bytes = xf_bytes;
    b->ui_xf_src = xforms;
    b->ui_clip_off = clip_off;
    b->ui_clip_bytes = clip_bytes;
    b->ui_clip_src = clips;
    b->ui_tables_ready = 1;
  } else {
    xf_off = b->ui_xf_off;
    clip_off = b->ui_clip_off;
  }
  if (aux != NULL && aux_bytes > 0) {
    if (!frame_slot(b, aux_bytes, &aux_off)) return 0;
    memcpy((unsigned char *)b->frame_ptr + aux_off, aux, aux_bytes);
  }
  if (tex0 < 0) tex0 = b->white_tex >= 0 ? b->white_tex : 0;
  if (tex1 < 0) tex1 = tex0;
  int i0 = tex_index(b, tex0);
  int i1 = tex_index(b, tex1);
  if (i0 < 0 || i1 < 0) return 0;

  VkDescriptorSet sets[2] = {VK_NULL_HANDLE, VK_NULL_HANDLE};
  VkDescriptorSetLayout layouts[2] = {b->ui_set0_layout, b->set1_layout};
  VkDescriptorSetAllocateInfo ai = {0};
  ai.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO;
  ai.descriptorPool = b->desc_pool;
  ai.descriptorSetCount = 2;
  ai.pSetLayouts = layouts;
  if (b->AllocateDescriptorSets(b->dev, &ai, sets) != VK_SUCCESS) return 0;

  VkDescriptorBufferInfo blocks[4] = {
      {b->frame_buf, inst_off, inst_bytes},
      {b->frame_buf, xf_off, xf_bytes},
      {b->frame_buf, clip_off, clip_bytes},
      {b->frame_buf, aux_bytes > 0 ? aux_off : xf_off, aux_bytes > 0 ? aux_bytes : xf_bytes},
  };
  VkWriteDescriptorSet writes[6];
  memset(writes, 0, sizeof(writes));
  for (int i = 0; i < 4; i++) {
    writes[i].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
    writes[i].dstSet = sets[0];
    writes[i].dstBinding = (uint32_t)(i == 3 ? 4 : i);
    writes[i].descriptorCount = 1;
    writes[i].descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
    writes[i].pBufferInfo = &blocks[i];
  }
  VkDescriptorImageInfo img0 = {VK_NULL_HANDLE, b->tex[i0].view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL};
  VkDescriptorImageInfo img1 = {VK_NULL_HANDLE, b->tex[i1].view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL};
  writes[4].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
  writes[4].dstSet = sets[1];
  writes[4].dstBinding = 0;
  writes[4].descriptorCount = 1;
  writes[4].descriptorType = VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE;
  writes[4].pImageInfo = &img0;
  writes[5].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
  writes[5].dstSet = sets[1];
  writes[5].dstBinding = 1;
  writes[5].descriptorCount = 1;
  writes[5].descriptorType = VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE;
  writes[5].pImageInfo = &img1;
  b->UpdateDescriptorSets(b->dev, 6, writes, 0, NULL);

  float view[2] = {(float)b->pass_w, (float)b->pass_h};
  b->CmdBindPipeline(b->cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, b->ui_pipe[index]);
  b->CmdBindDescriptorSets(b->cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, b->ui_pipe_layout, 0, 2, sets, 0,
                           NULL);
  b->CmdPushConstants(b->cmd, b->ui_pipe_layout,
                      VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(view),
                      view);
  b->CmdDraw(b->cmd, (uint32_t)vertex_count, (uint32_t)instance_count, 0, 0);
  b->draws++;
  return 1;
}

static void vk_present(CompBackend *backend) {
  VkBackend *b = (VkBackend *)backend->impl;
  if (!b->pass_open) return;
  b->CmdEndRenderPass(b->cmd);
  b->EndCommandBuffer(b->cmd);
  b->pass_open = 0;
  VkSubmitInfo si = {0};
  si.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO;
  si.commandBufferCount = 1;
  si.pCommandBuffers = &b->cmd;
  if (b->QueueSubmit(b->queue, 1, &si, b->fence) != VK_SUCCESS) return;
  b->WaitForFences(b->dev, 1, &b->fence, VK_TRUE, UINT64_MAX);
  b->ResetFences(b->dev, 1, &b->fence);
  if (b->pass_target >= 0) tex_set_layout(b, b->pass_target, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
  else b->target_layout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
  b->pass_target = -2;
}

static int vk_readback(CompBackend *backend, int target, CompRect rect, unsigned char *out, int stride) {
  VkBackend *b = (VkBackend *)backend->impl;
  if (out == NULL) return 0;
  // The pixels are the pass's own: finish and submit it before the copy.
  if (b->pass_open) vk_present(backend);
  VkImage image;
  VkImageLayout layout;
  int w = 0, h = 0;
  if (target < 0) {
    image = b->target_image;
    layout = b->target_layout;
    w = b->target_w;
    h = b->target_h;
  } else {
    int i = tex_index(b, target);
    if (i < 0) return 0;
    image = b->tex[i].image;
    layout = b->tex[i].layout;
    w = b->tex[i].w;
    h = b->tex[i].h;
  }
  if (image == VK_NULL_HANDLE) return 0;
  for (int y = 0; y < rect.h; y++) {
    unsigned char *row = out + (size_t)y * (size_t)stride;
    for (int x = 0; x < rect.w; x++) {
      int px = rect.x + x, py = rect.y + y;
      if (px < 0 || py < 0 || px >= w || py >= h) {
        row[x * 4 + 0] = row[x * 4 + 1] = row[x * 4 + 2] = row[x * 4 + 3] = 0;
      }
    }
  }
  int rx = rect.x < 0 ? 0 : rect.x;
  int ry = rect.y < 0 ? 0 : rect.y;
  int rw = rect.w - (rx - rect.x);
  int rh = rect.h - (ry - rect.y);
  if (rx + rw > w) rw = w - rx;
  if (ry + rh > h) rh = h - ry;
  if (rw <= 0 || rh <= 0) return 1;
  VkBuffer buf = VK_NULL_HANDLE;
  VkDeviceMemory mem = VK_NULL_HANDLE;
  size_t off = 0;
  void *map = NULL;
  if (!create_buffer(b, (VkDeviceSize)rw * (VkDeviceSize)rh * 4u,
                     VK_BUFFER_USAGE_TRANSFER_DST_BIT, &map, &buf, &mem, &off)) return 0;
  begin_once(b, b->upload_cmd);
  image_barrier(b, b->upload_cmd, image, layout, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
  VkBufferImageCopy region = {0};
  region.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  region.imageSubresource.layerCount = 1;
  region.imageOffset.x = rx;
  region.imageOffset.y = ry;
  region.imageExtent.width = (uint32_t)rw;
  region.imageExtent.height = (uint32_t)rh;
  region.imageExtent.depth = 1;
  b->CmdCopyImageToBuffer(b->upload_cmd, image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, buf, 1, &region);
  image_barrier(b, b->upload_cmd, image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
                VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
  b->EndCommandBuffer(b->upload_cmd);
  submit_and_wait(b, b->upload_cmd);
  const unsigned char *src = (const unsigned char *)map;
  for (int y = 0; y < rh; y++) {
    for (int x = 0; x < rw; x++) {
      const unsigned char *p = src + ((size_t)y * (size_t)rw + (size_t)x) * 4u;
      unsigned char *o = out + (size_t)(y + (ry - rect.y)) * (size_t)stride +
                         (size_t)(x + (rx - rect.x)) * 4u;
      unsigned a = p[3];
      if (a == 0) {
        o[0] = o[1] = o[2] = o[3] = 0;
      } else {
        o[0] = (unsigned char)((p[2] * 255u + a / 2u) / a);
        o[1] = (unsigned char)((p[1] * 255u + a / 2u) / a);
        o[2] = (unsigned char)((p[0] * 255u + a / 2u) / a);
        o[3] = (unsigned char)a;
      }
    }
  }
  if (target >= 0) tex_set_layout(b, target, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
  else b->target_layout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
  b->UnmapMemory(b->dev, mem);
  b->FreeMemory(b->dev, mem, NULL);
  b->DestroyBuffer(b->dev, buf, NULL);
  return 1;
}

static void vk_destroy(CompBackend *backend) {
  VkBackend *b = (VkBackend *)backend->impl;
  if (b == NULL) {
    free(backend);
    return;
  }
  if (b->dev != VK_NULL_HANDLE && b->DestroyDevice != NULL) {
    // The presenter thread must be gone before anything it uses is destroyed. Its acquire waits
    // are bounded, so the join always ends.
    if (b->pstarted) {
      pthread_mutex_lock(&b->plock);
      b->pquit = 1;
      pthread_cond_broadcast(&b->pcv);
      pthread_mutex_unlock(&b->plock);
      pthread_join(b->pth, NULL);
      b->pstarted = 0;
    }
    b->DeviceWaitIdle(b->dev);
    for (int i = 0; i < VK_STAGES; i++) stage_destroy(b, &b->stages[i]);
    for (uint32_t i = 0; i < b->swap_count; i++) {
      if (b->render_done[i] != VK_NULL_HANDLE) b->DestroySemaphore(b->dev, b->render_done[i], NULL);
    }
    if (b->swapchain != VK_NULL_HANDLE) b->DestroySwapchainKHR(b->dev, b->swapchain, NULL);
    for (int i = 0; i < VK_STAGES; i++) {
      if (b->pacquire[i] != VK_NULL_HANDLE) b->DestroySemaphore(b->dev, b->pacquire[i], NULL);
      if (b->pfence[i] != VK_NULL_HANDLE) b->DestroyFence(b->dev, b->pfence[i], NULL);
    }
    if (b->pcmd_pool != VK_NULL_HANDLE) b->DestroyCommandPool(b->dev, b->pcmd_pool, NULL);
    if (b->scmd_pool != VK_NULL_HANDLE) b->DestroyCommandPool(b->dev, b->scmd_pool, NULL);
    if (b->cache != VK_NULL_HANDLE && b->cache_path[0] != '\0') {
      size_t size = 0;
      b->GetPipelineCacheData(b->dev, b->cache, &size, NULL);
      if (size > 0) {
        unsigned char *data = (unsigned char *)malloc(size);
        if (data != NULL) {
          if (b->GetPipelineCacheData(b->dev, b->cache, &size, data) == VK_SUCCESS) {
            char tmp[1100];
            snprintf(tmp, sizeof(tmp), "%s.tmp", b->cache_path);
            FILE *f = fopen(tmp, "wb");
            if (f != NULL) {
              fwrite(data, 1, size, f);
              fclose(f);
              rename(tmp, b->cache_path);
            }
          }
          free(data);
        }
      }
    }
    if (b->cache != VK_NULL_HANDLE) b->DestroyPipelineCache(b->dev, b->cache, NULL);
    destroy_framebuffer(b);
    if (b->pipeline != VK_NULL_HANDLE) b->DestroyPipeline(b->dev, b->pipeline, NULL);
    if (b->render_pass != VK_NULL_HANDLE) b->DestroyRenderPass(b->dev, b->render_pass, NULL);
    if (b->vert != VK_NULL_HANDLE) b->DestroyShaderModule(b->dev, b->vert, NULL);
    if (b->nearest != VK_NULL_HANDLE) b->DestroySampler(b->dev, b->nearest, NULL);
    if (b->linear != VK_NULL_HANDLE) b->DestroySampler(b->dev, b->linear, NULL);
    if (b->desc_pool != VK_NULL_HANDLE) b->DestroyDescriptorPool(b->dev, b->desc_pool, NULL);
    for (size_t i = 0; i < COMP_SHADER_PIPELINE_VK_COUNT; i++) {
      if (b->ui_pipe[i] != VK_NULL_HANDLE) b->DestroyPipeline(b->dev, b->ui_pipe[i], NULL);
    }
    if (b->ui_pipe_layout != VK_NULL_HANDLE) b->DestroyPipelineLayout(b->dev, b->ui_pipe_layout, NULL);
    if (b->ui_set0_layout != VK_NULL_HANDLE) b->DestroyDescriptorSetLayout(b->dev, b->ui_set0_layout, NULL);
    if (b->pipe_layout != VK_NULL_HANDLE) b->DestroyPipelineLayout(b->dev, b->pipe_layout, NULL);
    if (b->set0_layout != VK_NULL_HANDLE) b->DestroyDescriptorSetLayout(b->dev, b->set0_layout, NULL);
    if (b->set1_layout != VK_NULL_HANDLE) b->DestroyDescriptorSetLayout(b->dev, b->set1_layout, NULL);
    if (b->frame_ptr != NULL) b->UnmapMemory(b->dev, b->frame_mem);
    if (b->frame_buf != VK_NULL_HANDLE) b->DestroyBuffer(b->dev, b->frame_buf, NULL);
    if (b->frame_mem != VK_NULL_HANDLE) b->FreeMemory(b->dev, b->frame_mem, NULL);
    if (b->upload_ptr != NULL) b->UnmapMemory(b->dev, b->upload_mem);
    if (b->upload_buf != VK_NULL_HANDLE) b->DestroyBuffer(b->dev, b->upload_buf, NULL);
    if (b->upload_mem != VK_NULL_HANDLE) b->FreeMemory(b->dev, b->upload_mem, NULL);
    if (b->cmd_pool != VK_NULL_HANDLE) b->DestroyCommandPool(b->dev, b->cmd_pool, NULL);
    if (b->fence != VK_NULL_HANDLE) b->DestroyFence(b->dev, b->fence, NULL);
    for (int i = 0; i < b->tex_count; i++) {
      if (!b->tex[i].used) continue;
      if (b->tex[i].view != VK_NULL_HANDLE) b->DestroyImageView(b->dev, b->tex[i].view, NULL);
      if (b->tex[i].image != VK_NULL_HANDLE) b->DestroyImage(b->dev, b->tex[i].image, NULL);
    }
    if (b->target_view != VK_NULL_HANDLE) b->DestroyImageView(b->dev, b->target_view, NULL);
    if (b->target_image != VK_NULL_HANDLE) b->DestroyImage(b->dev, b->target_image, NULL);
    for (int i = 0; i < b->slab_count; i++) b->FreeMemory(b->dev, b->slabs[i].mem, NULL);
    b->DestroyDevice(b->dev, NULL);
  }
  if (b->surface != VK_NULL_HANDLE && b->DestroySurfaceKHR != NULL && b->instance != VK_NULL_HANDLE) {
    b->DestroySurfaceKHR(b->instance, b->surface, NULL);
  }
  if (b->instance != VK_NULL_HANDLE && b->DestroyInstance != NULL) b->DestroyInstance(b->instance, NULL);
  pthread_mutex_destroy(&b->plock);
  pthread_cond_destroy(&b->pcv);
  pthread_mutex_destroy(&b->qlock);
  free(b);
  free(backend);
}

static int create_layouts(VkBackend *b) {
  VkDescriptorSetLayoutBinding b0 = {0};
  b0.binding = 0;
  b0.descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
  b0.descriptorCount = 1;
  b0.stageFlags = VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT;
  VkDescriptorSetLayoutCreateInfo l0 = {0};
  l0.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO;
  l0.bindingCount = 1;
  l0.pBindings = &b0;
  if (b->CreateDescriptorSetLayout(b->dev, &l0, NULL, &b->set0_layout) != VK_SUCCESS) return 0;
  VkDescriptorSetLayoutBinding b1[4] = {{0}, {0}, {0}, {0}};
  b1[0].binding = 0;
  b1[0].descriptorType = VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE;
  b1[0].descriptorCount = 1;
  b1[0].stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT;
  b1[1].binding = 1;
  b1[1].descriptorType = VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE;
  b1[1].descriptorCount = 1;
  b1[1].stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT;
  b1[2].binding = 2;
  b1[2].descriptorType = VK_DESCRIPTOR_TYPE_SAMPLER;
  b1[2].descriptorCount = 1;
  b1[2].stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT;
  b1[2].pImmutableSamplers = &b->nearest;
  b1[3].binding = 3;
  b1[3].descriptorType = VK_DESCRIPTOR_TYPE_SAMPLER;
  b1[3].descriptorCount = 1;
  b1[3].stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT;
  b1[3].pImmutableSamplers = &b->linear;
  VkDescriptorSetLayoutCreateInfo l1 = {0};
  l1.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO;
  l1.bindingCount = 4;
  l1.pBindings = b1;
  if (b->CreateDescriptorSetLayout(b->dev, &l1, NULL, &b->set1_layout) != VK_SUCCESS) return 0;
  VkPushConstantRange push = {VK_SHADER_STAGE_VERTEX_BIT, 0, sizeof(float) * 2};
  VkPipelineLayoutCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO;
  ci.setLayoutCount = 2;
  VkDescriptorSetLayout sets[2] = {b->set0_layout, b->set1_layout};
  ci.pSetLayouts = sets;
  ci.pushConstantRangeCount = 1;
  ci.pPushConstantRanges = &push;
  if (b->CreatePipelineLayout(b->dev, &ci, NULL, &b->pipe_layout) != VK_SUCCESS) return 0;
  VkDescriptorPoolSize sizes[3];
  memset(sizes, 0, sizeof(sizes));
  sizes[0].type = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
  sizes[0].descriptorCount = 4096;
  sizes[1].type = VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE;
  sizes[1].descriptorCount = 4096;
  sizes[2].type = VK_DESCRIPTOR_TYPE_SAMPLER;
  sizes[2].descriptorCount = 4096;
  // The GPU rasterizer's set 0: the frame ring's instance block (0), transform table (1), clip
  // table (2) and auxiliary block (4), exactly the Slang source's binding table.
  VkDescriptorSetLayoutBinding ub[4];
  memset(ub, 0, sizeof(ub));
  const uint32_t ubinding[4] = {0, 1, 2, 4};
  for (int i = 0; i < 4; i++) {
    ub[i].binding = ubinding[i];
    ub[i].descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
    ub[i].descriptorCount = 1;
    ub[i].stageFlags = VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT;
  }
  VkDescriptorSetLayoutCreateInfo ul = {0};
  ul.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO;
  ul.bindingCount = 4;
  ul.pBindings = ub;
  if (b->CreateDescriptorSetLayout(b->dev, &ul, NULL, &b->ui_set0_layout) != VK_SUCCESS) return 0;
  VkPushConstantRange upush = {VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0,
                               sizeof(float) * 2};
  VkPipelineLayoutCreateInfo upipe = {0};
  upipe.sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO;
  upipe.setLayoutCount = 2;
  VkDescriptorSetLayout usets[2] = {b->ui_set0_layout, b->set1_layout};
  upipe.pSetLayouts = usets;
  upipe.pushConstantRangeCount = 1;
  upipe.pPushConstantRanges = &upush;
  if (b->CreatePipelineLayout(b->dev, &upipe, NULL, &b->ui_pipe_layout) != VK_SUCCESS) return 0;

  VkDescriptorPoolCreateInfo pi = {0};
  pi.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO;
  pi.maxSets = 8192;
  pi.poolSizeCount = 3;
  pi.pPoolSizes = sizes;
  if (b->CreateDescriptorPool(b->dev, &pi, NULL, &b->desc_pool) != VK_SUCCESS) return 0;
  return 1;
}

static int create_samplers(VkBackend *b) {
  VkSamplerCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO;
  ci.magFilter = VK_FILTER_NEAREST;
  ci.minFilter = VK_FILTER_NEAREST;
  ci.mipmapMode = VK_SAMPLER_MIPMAP_MODE_NEAREST;
  ci.addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
  ci.addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
  ci.addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
  ci.maxLod = 0.0f;
  if (b->CreateSampler(b->dev, &ci, NULL, &b->nearest) != VK_SUCCESS) return 0;
  ci.magFilter = VK_FILTER_LINEAR;
  ci.minFilter = VK_FILTER_LINEAR;
  ci.mipmapMode = VK_SAMPLER_MIPMAP_MODE_LINEAR;
  if (b->CreateSampler(b->dev, &ci, NULL, &b->linear) != VK_SUCCESS) return 0;
  return 1;
}

static int load_shader_module(VkBackend *b) {
  // The generated bytes are a byte array with no alignment promise; Vulkan wants a 4-byte aligned
  // word stream. The module copies its code, so a temporary aligned copy is enough.
  void *code = NULL;
  int rc = posix_memalign(&code, 16, native_shaders_spv_len);
  if (rc != 0 || code == NULL) {
    (void)rc;
    return 0;
  }
  memcpy(code, native_shaders_spv, native_shaders_spv_len);
  VkShaderModuleCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO;
  ci.codeSize = native_shaders_spv_len;
  ci.pCode = (const uint32_t *)code;
  VkResult r = b->CreateShaderModule(b->dev, &ci, NULL, &b->vert);
  free(code);
  if (r != VK_SUCCESS) {
    char text[64];
    snprintf(text, sizeof(text), "vkCreateShaderModule failed (%d, %zu bytes)", (int)r, native_shaders_spv_len);
    vk_set_why(b, text);
  }
  return r == VK_SUCCESS;
}

static void pipeline_cache_path(VkBackend *b, VkPhysicalDeviceProperties *p) {
  const char *base = getenv("XDG_CACHE_HOME");
  char root[768];
  if (base != NULL && base[0] != '\0') snprintf(root, sizeof(root), "%s/native", base);
  else {
    const char *home = getenv("HOME");
    if (home == NULL) return;
    snprintf(root, sizeof(root), "%s/.cache/native", home);
  }
  mkdir(root, 0777);
  char vendor[64], device[64];
  size_t at = 0;
  for (size_t i = 0; p->deviceName[i] != '\0' && at + 1 < sizeof(vendor); i++) {
    char c = p->deviceName[i];
    vendor[at++] = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' ? c : '_';
  }
  vendor[at] = '\0';
  snprintf(device, sizeof(device), "%04x-%04x", p->vendorID, p->deviceID);
  snprintf(b->cache_path, sizeof(b->cache_path), "%s/vk-pipelines-%s-%s-", root, vendor, device);
  size_t used = strlen(b->cache_path);
  for (unsigned i = 0; i < VK_UUID_SIZE && used + 2 < sizeof(b->cache_path); i++) {
    snprintf(b->cache_path + used, sizeof(b->cache_path) - used, "%02x", p->pipelineCacheUUID[i]);
    used += 2;
  }
  snprintf(b->cache_path + used, sizeof(b->cache_path) - used, ".bin");
}

static int create_pipeline_cache(VkBackend *b) {
  VkPhysicalDeviceProperties props;
  b->GetPhysicalDeviceProperties(b->phys, &props);
  pipeline_cache_path(b, &props);
  unsigned char *data = NULL;
  size_t size = 0;
  if (b->cache_path[0] != '\0') {
    FILE *f = fopen(b->cache_path, "rb");
    if (f != NULL) {
      fseek(f, 0, SEEK_END);
      long n = ftell(f);
      fseek(f, 0, SEEK_SET);
      if (n > 0 && n < (long)(64u * 1024u * 1024u)) {
        data = (unsigned char *)malloc((size_t)n);
        if (data != NULL && fread(data, 1, (size_t)n, f) == (size_t)n) size = (size_t)n;
        else { free(data); data = NULL; }
      }
      fclose(f);
    }
  }
  VkPipelineCacheCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_PIPELINE_CACHE_CREATE_INFO;
  ci.initialDataSize = size;
  ci.pInitialData = data;
  VkResult r = b->CreatePipelineCache(b->dev, &ci, NULL, &b->cache);
  free(data);
  if (r != VK_SUCCESS) {
    vk_set_why(b, "vkCreatePipelineCache failed");
    return 0;
  }
  return 1;
}

static int create_frame_resources(VkBackend *b) {
  size_t off = 0;
  if (!create_buffer(b, VK_FRAME_BYTES, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, &b->frame_ptr,
                     &b->frame_buf, &b->frame_mem, &off)) return 0;
  size_t upload_bytes = VK_UPLOAD_BYTES;
  const char *small = getenv("NATIVE_VK_TEST_UPLOAD_BYTES");
  if (small != NULL) {
    long v = strtol(small, NULL, 10);
    if (v >= 1024 && v < (long)upload_bytes) upload_bytes = (size_t)v;
  }
  if (!create_buffer(b, upload_bytes, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, &b->upload_ptr,
                     &b->upload_buf, &b->upload_mem, &off)) return 0;
  b->upload_size = upload_bytes;
  VkCommandPoolCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO;
  ci.flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT;
  ci.queueFamilyIndex = b->queue_family;
  if (b->CreateCommandPool(b->dev, &ci, NULL, &b->cmd_pool) != VK_SUCCESS) return 0;
  VkCommandBufferAllocateInfo ai = {0};
  ai.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO;
  ai.commandPool = b->cmd_pool;
  ai.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY;
  ai.commandBufferCount = 1;
  if (b->AllocateCommandBuffers(b->dev, &ai, &b->cmd) != VK_SUCCESS) return 0;
  if (b->AllocateCommandBuffers(b->dev, &ai, &b->upload_cmd) != VK_SUCCESS) return 0;
  VkFenceCreateInfo fi = {0};
  fi.sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO;
  if (b->CreateFence(b->dev, &fi, NULL, &b->fence) != VK_SUCCESS) return 0;
  return 1;
}

// ---------------------------------------------------------------------------
// Presentation into a real window
//
// A frame is handed over by the main thread: the picture goes into a host-visible staging buffer,
// is copied into one of three device-local stage images, and the slot joins the presenter ring.
// The presenter thread owns the swapchain: it acquires an image, blits the stage into it and
// presents. The main thread never waits on vkAcquireNextImageKHR or on a frame of the composer; a
// frame that finds every stage busy is dropped, which is what the design allows.

static int device_ext_available(VkBackend *b, VkPhysicalDevice phys, const char *name) {
  if (b->EnumerateDeviceExtensionProperties == NULL) return 0;
  uint32_t count = 0;
  if (b->EnumerateDeviceExtensionProperties(phys, NULL, &count, NULL) != VK_SUCCESS || count > 256) return 0;
  VkExtensionProperties props[256];
  if (b->EnumerateDeviceExtensionProperties(phys, NULL, &count, props) != VK_SUCCESS) return 0;
  for (uint32_t i = 0; i < count; i++) {
    if (strcmp(props[i].extensionName, name) == 0) return 1;
  }
  return 0;
}

/** Creates the VkSurfaceKHR for the window the backend presents into. */
static int create_surface(VkBackend *b) {
  if (b->window.kind == LINUX_WINDOW_WAYLAND) {
    b->CreateWaylandSurfaceKHR = (PFN_native_create_wayland_surface)
        b->GetInstanceProcAddr(b->instance, "vkCreateWaylandSurfaceKHR");
    if (b->CreateWaylandSurfaceKHR == NULL) {
      vk_set_why(b, "vkCreateWaylandSurfaceKHR is missing");
      return 0;
    }
    NativeWaylandSurfaceCreateInfoKHR ci = {0};
    ci.sType = NATIVE_VK_STRUCTURE_TYPE_WAYLAND_SURFACE_CREATE_INFO_KHR;
    ci.display = b->window.display;
    ci.surface = b->window.surface;
    if (b->CreateWaylandSurfaceKHR(b->instance, &ci, NULL, &b->surface) != VK_SUCCESS) {
      vk_set_why(b, "vkCreateWaylandSurfaceKHR failed");
      return 0;
    }
    return 1;
  }
  if (b->window.kind == LINUX_WINDOW_X11) {
    b->CreateXcbSurfaceKHR = (PFN_native_create_xcb_surface)
        b->GetInstanceProcAddr(b->instance, "vkCreateXcbSurfaceKHR");
    if (b->CreateXcbSurfaceKHR == NULL) {
      vk_set_why(b, "vkCreateXcbSurfaceKHR is missing");
      return 0;
    }
    NativeXcbSurfaceCreateInfoKHR ci = {0};
    ci.sType = NATIVE_VK_STRUCTURE_TYPE_XCB_SURFACE_CREATE_INFO_KHR;
    ci.connection = b->window.display;
    ci.window = (uint32_t)(uintptr_t)b->window.surface;
    if (b->CreateXcbSurfaceKHR(b->instance, &ci, NULL, &b->surface) != VK_SUCCESS) {
      vk_set_why(b, "vkCreateXcbSurfaceKHR failed");
      return 0;
    }
    return 1;
  }
  vk_set_why(b, "unknown window server");
  return 0;
}

static int dev_alloc_dedicated(VkBackend *b, VkMemoryRequirements req, VkDeviceMemory *out) {
  int type = find_memory_type(b, req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
  if (type < 0) type = find_memory_type(b, req.memoryTypeBits, 0);
  if (type < 0) return 0;
  VkMemoryAllocateInfo ai = {0};
  ai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
  ai.allocationSize = req.size;
  ai.memoryTypeIndex = (uint32_t)type;
  return b->AllocateMemory(b->dev, &ai, NULL, out) == VK_SUCCESS;
}

static void stage_destroy(VkBackend *b, VkStage *s) {
  if (s->cmd != VK_NULL_HANDLE && b->scmd_pool != VK_NULL_HANDLE) {
    b->FreeCommandBuffers(b->dev, b->scmd_pool, 1, &s->cmd);
  }
  if (s->ready != VK_NULL_HANDLE) b->DestroySemaphore(b->dev, s->ready, NULL);
  if (s->view != VK_NULL_HANDLE) b->DestroyImageView(b->dev, s->view, NULL);
  if (s->image != VK_NULL_HANDLE) b->DestroyImage(b->dev, s->image, NULL);
  if (s->mem != VK_NULL_HANDLE) b->FreeMemory(b->dev, s->mem, NULL);
  if (s->buf_ptr != NULL) b->UnmapMemory(b->dev, s->buf_mem);
  if (s->buf != VK_NULL_HANDLE) b->DestroyBuffer(b->dev, s->buf, NULL);
  if (s->buf_mem != VK_NULL_HANDLE) b->FreeMemory(b->dev, s->buf_mem, NULL);
  memset(s, 0, sizeof(*s));
}

/** Creates a stage's image, its staging buffer and its command buffer, sized for `w` by `h`. */
static int stage_create(VkBackend *b, VkStage *s, int w, int h) {
  memset(s, 0, sizeof(*s));
  VkImageCreateInfo ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO;
  ci.imageType = VK_IMAGE_TYPE_2D;
  ci.format = b->stage_format;
  ci.extent.width = (uint32_t)w;
  ci.extent.height = (uint32_t)h;
  ci.extent.depth = 1;
  ci.mipLevels = 1;
  ci.arrayLayers = 1;
  ci.samples = VK_SAMPLE_COUNT_1_BIT;
  ci.tiling = VK_IMAGE_TILING_OPTIMAL;
  ci.usage = VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT |
             VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT;
  ci.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
  ci.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
  if (b->CreateImage(b->dev, &ci, NULL, &s->image) != VK_SUCCESS) return 0;
  VkMemoryRequirements req;
  b->GetImageMemoryRequirements(b->dev, s->image, &req);
  if (!dev_alloc_dedicated(b, req, &s->mem) || b->BindImageMemory(b->dev, s->image, s->mem, 0) != VK_SUCCESS) {
    stage_destroy(b, s);
    return 0;
  }
  VkImageViewCreateInfo vi = {0};
  vi.sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO;
  vi.image = s->image;
  vi.viewType = VK_IMAGE_VIEW_TYPE_2D;
  vi.format = b->stage_format;
  vi.components.r = VK_COMPONENT_SWIZZLE_IDENTITY;
  vi.components.g = VK_COMPONENT_SWIZZLE_IDENTITY;
  vi.components.b = VK_COMPONENT_SWIZZLE_IDENTITY;
  vi.components.a = VK_COMPONENT_SWIZZLE_IDENTITY;
  vi.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  vi.subresourceRange.levelCount = 1;
  vi.subresourceRange.layerCount = 1;
  if (b->CreateImageView(b->dev, &vi, NULL, &s->view) != VK_SUCCESS) {
    stage_destroy(b, s);
    return 0;
  }
  VkBufferCreateInfo bci = {0};
  bci.sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO;
  bci.size = (VkDeviceSize)w * (VkDeviceSize)h * 4u;
  bci.usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT;
  bci.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
  if (b->CreateBuffer(b->dev, &bci, NULL, &s->buf) != VK_SUCCESS) {
    stage_destroy(b, s);
    return 0;
  }
  b->GetBufferMemoryRequirements(b->dev, s->buf, &req);
  VkMemoryPropertyFlags host = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT;
  int type = find_memory_type(b, req.memoryTypeBits, host);
  if (type < 0) type = find_memory_type(b, req.memoryTypeBits, 0);
  if (type < 0) {
    stage_destroy(b, s);
    return 0;
  }
  VkMemoryAllocateInfo ai = {0};
  ai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
  ai.allocationSize = req.size;
  ai.memoryTypeIndex = (uint32_t)type;
  if (b->AllocateMemory(b->dev, &ai, NULL, &s->buf_mem) != VK_SUCCESS ||
      b->BindBufferMemory(b->dev, s->buf, s->buf_mem, 0) != VK_SUCCESS ||
      b->MapMemory(b->dev, s->buf_mem, 0, VK_WHOLE_SIZE, 0, &s->buf_ptr) != VK_SUCCESS) {
    stage_destroy(b, s);
    return 0;
  }
  s->buf_size = (size_t)w * (size_t)h * 4u;
  VkCommandBufferAllocateInfo cai = {0};
  cai.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO;
  cai.commandPool = b->scmd_pool;
  cai.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY;
  cai.commandBufferCount = 1;
  if (b->AllocateCommandBuffers(b->dev, &cai, &s->cmd) != VK_SUCCESS) {
    stage_destroy(b, s);
    return 0;
  }
  VkSemaphoreCreateInfo si = {0};
  si.sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO;
  if (b->CreateSemaphore(b->dev, &si, NULL, &s->ready) != VK_SUCCESS) {
    stage_destroy(b, s);
    return 0;
  }
  s->layout = VK_IMAGE_LAYOUT_UNDEFINED;
  s->format = b->stage_format;
  s->w = w;
  s->h = h;
  return 1;
}

/** Copies premultiplied BGRA rows into the stage's staging buffer in the swapchain's byte order. */
static void stage_fill(VkStage *s, VkFormat format, const unsigned char *pixels, int w, int h,
                       int stride) {
  unsigned char *out = (unsigned char *)s->buf_ptr;
  int swap_rb = format == VK_FORMAT_R8G8B8A8_UNORM || format == VK_FORMAT_R8G8B8A8_SRGB;
  for (int y = 0; y < h; y++) {
    const unsigned char *src = pixels + (size_t)y * (size_t)stride;
    unsigned char *row = out + (size_t)y * (size_t)w * 4u;
    if (!swap_rb) {
      memcpy(row, src, (size_t)w * 4u);
    } else {
      for (int x = 0; x < w; x++) {
        row[x * 4 + 0] = src[x * 4 + 2];
        row[x * 4 + 1] = src[x * 4 + 1];
        row[x * 4 + 2] = src[x * 4 + 0];
        row[x * 4 + 3] = src[x * 4 + 3];
      }
    }
  }
}

/** Picks the swapchain format the design asks for: B8G8R8A8, then RGBA8, in linear encoding. */
static int choose_swap_format(VkBackend *b, const VkSurfaceFormatKHR *formats, uint32_t count,
                              VkSurfaceFormatKHR *out) {
  static const VkFormat wanted[] = {
      VK_FORMAT_B8G8R8A8_UNORM, VK_FORMAT_B8G8R8A8_SRGB,
      VK_FORMAT_R8G8B8A8_UNORM, VK_FORMAT_R8G8B8A8_SRGB,
  };
  for (uint32_t w = 0; w < sizeof(wanted) / sizeof(wanted[0]); w++) {
    for (uint32_t i = 0; i < count; i++) {
      if (formats[i].format == wanted[w]) {
        *out = formats[i];
        return 1;
      }
    }
  }
  if (count == 1 && formats[0].format == VK_FORMAT_UNDEFINED) {
    // A surface with no preferred format accepts anything; take the design's first choice.
    out->format = VK_FORMAT_B8G8R8A8_UNORM;
    out->colorSpace = VK_COLOR_SPACE_SRGB_NONLINEAR_KHR;
    return 1;
  }
  vk_set_why(b, "no supported swapchain format");
  return 0;
}

/** Builds a swapchain (and its per-image semaphores) for the current surface and window size.
 *  Only the presenter thread calls this. `old` is retired after the new one exists. */
static int swapchain_build(VkBackend *b, VkSwapchainKHR old) {
  VkSurfaceCapabilitiesKHR caps;
  if (b->GetPhysicalDeviceSurfaceCapabilitiesKHR(b->phys, b->surface, &caps) != VK_SUCCESS) {
    vk_set_why(b, "vkGetPhysicalDeviceSurfaceCapabilitiesKHR failed");
    return 0;
  }
  uint32_t nformats = 0;
  if (b->GetPhysicalDeviceSurfaceFormatsKHR(b->phys, b->surface, &nformats, NULL) != VK_SUCCESS ||
      nformats == 0) {
    vk_set_why(b, "the surface has no formats");
    return 0;
  }
  if (nformats > 64) nformats = 64;
  VkSurfaceFormatKHR formats[64];
  if (b->GetPhysicalDeviceSurfaceFormatsKHR(b->phys, b->surface, &nformats, formats) != VK_SUCCESS) {
    vk_set_why(b, "vkGetPhysicalDeviceSurfaceFormatsKHR failed");
    return 0;
  }
  VkSurfaceFormatKHR chosen;
  if (!choose_swap_format(b, formats, nformats, &chosen)) return 0;

  VkPresentModeKHR mode = VK_PRESENT_MODE_FIFO_KHR;
  const char *asked = getenv("NATIVE_VK_PRESENT");
  if (asked != NULL && strcmp(asked, "mailbox") == 0) {
    uint32_t nmodes = 0;
    if (b->GetPhysicalDeviceSurfacePresentModesKHR(b->phys, b->surface, &nmodes, NULL) == VK_SUCCESS &&
        nmodes <= 32) {
      VkPresentModeKHR modes[32];
      if (b->GetPhysicalDeviceSurfacePresentModesKHR(b->phys, b->surface, &nmodes, modes) == VK_SUCCESS) {
        for (uint32_t i = 0; i < nmodes; i++) {
          if (modes[i] == VK_PRESENT_MODE_MAILBOX_KHR) mode = VK_PRESENT_MODE_MAILBOX_KHR;
        }
      }
    }
  }

  VkExtent2D extent;
  if (caps.currentExtent.width != 0xffffffffu) {
    extent = caps.currentExtent;
  } else {
    int w = b->want_w > 0 ? b->want_w : 640;
    int h = b->want_h > 0 ? b->want_h : 480;
    if (w < (int)caps.minImageExtent.width) w = (int)caps.minImageExtent.width;
    if (h < (int)caps.minImageExtent.height) h = (int)caps.minImageExtent.height;
    if (caps.maxImageExtent.width != 0 && w > (int)caps.maxImageExtent.width) w = (int)caps.maxImageExtent.width;
    if (caps.maxImageExtent.height != 0 && h > (int)caps.maxImageExtent.height) h = (int)caps.maxImageExtent.height;
    extent.width = (uint32_t)w;
    extent.height = (uint32_t)h;
  }
  if (extent.width == 0 || extent.height == 0) {
    vk_set_why(b, "the window has no size");
    return 0;
  }

  VkCompositeAlphaFlagBitsKHR alpha = VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR;
  const VkCompositeAlphaFlagBitsKHR alphas[] = {
      VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR, VK_COMPOSITE_ALPHA_PRE_MULTIPLIED_BIT_KHR,
      VK_COMPOSITE_ALPHA_POST_MULTIPLIED_BIT_KHR, VK_COMPOSITE_ALPHA_INHERIT_BIT_KHR,
  };
  int alpha_ok = 0;
  for (size_t i = 0; i < sizeof(alphas) / sizeof(alphas[0]); i++) {
    if ((caps.supportedCompositeAlpha & alphas[i]) != 0) {
      alpha = alphas[i];
      alpha_ok = 1;
      break;
    }
  }
  if (!alpha_ok) {
    vk_set_why(b, "the surface has no composite alpha");
    return 0;
  }

  uint32_t count = caps.minImageCount + 1;
  if (caps.maxImageCount != 0 && count > caps.maxImageCount) count = caps.maxImageCount;
  if (count > 8) count = 8;

  VkSwapchainCreateInfoKHR ci = {0};
  ci.sType = VK_STRUCTURE_TYPE_SWAPCHAIN_CREATE_INFO_KHR;
  ci.surface = b->surface;
  ci.minImageCount = count;
  ci.imageFormat = chosen.format;
  ci.imageColorSpace = chosen.colorSpace;
  ci.imageExtent = extent;
  ci.imageArrayLayers = 1;
  ci.imageUsage = VK_IMAGE_USAGE_TRANSFER_DST_BIT;
  ci.imageSharingMode = VK_SHARING_MODE_EXCLUSIVE;
  ci.preTransform = caps.currentTransform;
  ci.compositeAlpha = alpha;
  ci.presentMode = mode;
  ci.clipped = VK_TRUE;
  ci.oldSwapchain = old;
  if (b->CreateSwapchainKHR(b->dev, &ci, NULL, &b->swapchain) != VK_SUCCESS) {
    vk_set_why(b, "vkCreateSwapchainKHR failed");
    b->swapchain = VK_NULL_HANDLE;
    return 0;
  }
  uint32_t images = 0;
  if (b->GetSwapchainImagesKHR(b->dev, b->swapchain, &images, NULL) != VK_SUCCESS || images == 0) {
    vk_set_why(b, "vkGetSwapchainImagesKHR failed");
    b->DestroySwapchainKHR(b->dev, b->swapchain, NULL);
    b->swapchain = VK_NULL_HANDLE;
    return 0;
  }
  if (images > 8) images = 8;
  if (b->GetSwapchainImagesKHR(b->dev, b->swapchain, &images, b->swap_images) != VK_SUCCESS) {
    vk_set_why(b, "vkGetSwapchainImagesKHR failed");
    b->DestroySwapchainKHR(b->dev, b->swapchain, NULL);
    b->swapchain = VK_NULL_HANDLE;
    return 0;
  }
  VkSemaphoreCreateInfo si = {0};
  si.sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO;
  for (uint32_t i = 0; i < images; i++) {
    b->swap_layout[i] = VK_IMAGE_LAYOUT_UNDEFINED;
    if (b->CreateSemaphore(b->dev, &si, NULL, &b->render_done[i]) != VK_SUCCESS) {
      vk_set_why(b, "vkCreateSemaphore failed");
      for (uint32_t j = 0; j < i; j++) b->DestroySemaphore(b->dev, b->render_done[j], NULL);
      b->DestroySwapchainKHR(b->dev, b->swapchain, NULL);
      b->swapchain = VK_NULL_HANDLE;
      return 0;
    }
  }
  b->swap_count = images;
  b->swap_format = chosen.format;
  b->swap_extent = extent;
  b->swap_want_w = b->want_w;
  b->swap_want_h = b->want_h;
  // The stage images follow the swapchain's format; the main thread reads it under plock.
  pthread_mutex_lock(&b->plock);
  b->stage_format = chosen.format;
  pthread_mutex_unlock(&b->plock);
  return 1;
}

/** Recreates the swapchain: the queue is drained first, so the old images and semaphores are free
 *  to drop, and the new chain replaces the old in one step. Presenter thread only. */
static int swapchain_recreate(VkBackend *b) {
  // A test hook: the first recreation after the flag is set fails, so the presenter's path for a
  // frame it cannot present is exercised on a real compositor.
  const char *fail_once = getenv("NATIVE_VK_RECREATE_FAIL");
  if (fail_once != NULL && fail_once[0] == '1') {
    unsetenv("NATIVE_VK_RECREATE_FAIL");
    return 0;
  }
  pthread_mutex_lock(&b->qlock);
  b->QueueWaitIdle(b->pqueue);
  pthread_mutex_unlock(&b->qlock);
  VkSwapchainKHR old = b->swapchain;
  for (uint32_t i = 0; i < b->swap_count; i++) {
    if (b->render_done[i] != VK_NULL_HANDLE) {
      b->DestroySemaphore(b->dev, b->render_done[i], NULL);
      b->render_done[i] = VK_NULL_HANDLE;
    }
  }
  b->swapchain = VK_NULL_HANDLE;
  b->swap_count = 0;
  int ok = swapchain_build(b, old);
  if (old != VK_NULL_HANDLE) b->DestroySwapchainKHR(b->dev, old, NULL);
  return ok;
}

/**
 * Releases a frame the presenter could not show. The stage's upload submit signalled its ready
 * semaphore; a binary semaphore must be consumed before it can be signalled again, so an empty
 * submit waits it out (and the acquire semaphore when the acquire did signal one). The frame
 * slot's fence closes when that wait has executed, readying the slot for its next submit.
 */
static void presenter_drop(VkBackend *b, uint32_t f, VkStage *s, int acquired) {
  VkCommandBuffer cmd = b->pcmd[f];
  begin_once(b, cmd);
  b->EndCommandBuffer(cmd);
  VkSemaphore waits[2];
  VkPipelineStageFlags stages[2] = {VK_PIPELINE_STAGE_ALL_COMMANDS_BIT,
                                    VK_PIPELINE_STAGE_ALL_COMMANDS_BIT};
  uint32_t n = 0;
  waits[n++] = s->ready;
  if (acquired) waits[n++] = b->pacquire[f];
  VkSubmitInfo si = {0};
  si.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO;
  si.waitSemaphoreCount = n;
  si.pWaitSemaphores = waits;
  si.pWaitDstStageMask = stages;
  si.commandBufferCount = 1;
  si.pCommandBuffers = &cmd;
  b->ResetFences(b->dev, 1, &b->pfence[f]);
  pthread_mutex_lock(&b->qlock);
  VkResult r = b->QueueSubmit(b->pqueue, 1, &si, b->pfence[f]);
  pthread_mutex_unlock(&b->qlock);
  if (r == VK_SUCCESS) b->WaitForFences(b->dev, 1, &b->pfence[f], VK_TRUE, UINT64_MAX);
}

/** One presenter frame: acquire, blit the stage, present. Presenter thread only. */
static int presenter_frame(VkBackend *b, int slot) {
  VkStage *s = &b->stages[slot];
  if (s->image == VK_NULL_HANDLE) return 0;
  // The window size and the recreate flag are the main thread's; take one look at both so a
  // resize that lands beside a recreate is never lost.
  pthread_mutex_lock(&b->plock);
  int build_w = b->want_w, build_h = b->want_h;
  int dirty = b->swap_dirty;
  b->swap_dirty = 0;
  pthread_mutex_unlock(&b->plock);
  uint32_t f = (uint32_t)(b->presented % VK_STAGES);
  if (b->swapchain == VK_NULL_HANDLE || dirty || build_w != b->swap_want_w ||
      build_h != b->swap_want_h) {
    if (!swapchain_recreate(b)) {
      // No swapchain means no place for this stage's picture; release it like any other drop.
      presenter_drop(b, f, s, 0);
      return 0;
    }
  }
  // The frame slot's previous submit must be complete before its acquire semaphore is reused.
  // The fence is NOT reset here: an early return below leaves it signalled, so the next use of
  // this slot still passes this wait instead of blocking forever. It is reset just before the
  // submit that will signal it again.
  b->WaitForFences(b->dev, 1, &b->pfence[f], VK_TRUE, UINT64_MAX);
  uint32_t idx = 0;
  // A bounded wait keeps the thread wakeable: a hidden window can leave the compositor holding
  // every image, and teardown must still join.
  VkResult acquired = b->AcquireNextImageKHR(b->dev, b->swapchain, 100000000ull,
                                             b->pacquire[f], NULL, &idx);
  if (acquired == VK_ERROR_OUT_OF_DATE_KHR) {
    b->swap_dirty = 0;
    if (!swapchain_recreate(b)) {
      presenter_drop(b, f, s, 0);
      return 0;
    }
    presenter_drop(b, f, s, 0);
    return 0; // retry on the next frame
  }
  if (acquired == VK_TIMEOUT || acquired == VK_NOT_READY) {
    presenter_drop(b, f, s, 0);
    return 0;
  }
  if (acquired != VK_SUCCESS && acquired != VK_SUBOPTIMAL_KHR) {
    presenter_drop(b, f, s, 0);
    return 0;
  }
  if (idx >= b->swap_count) {
    presenter_drop(b, f, s, 1);
    return 0;
  }

  VkImageMemoryBarrier to_dst = {0};
  to_dst.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
  to_dst.srcAccessMask = 0;
  to_dst.dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
  to_dst.oldLayout = b->swap_layout[idx];
  to_dst.newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
  to_dst.srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
  to_dst.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
  to_dst.image = b->swap_images[idx];
  to_dst.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  to_dst.subresourceRange.levelCount = 1;
  to_dst.subresourceRange.layerCount = 1;

  VkCommandBuffer cmd = b->pcmd[f];
  begin_once(b, cmd);
  b->CmdPipelineBarrier(cmd, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT,
                        VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 1, &to_dst);
  VkImageBlit blit = {0};
  blit.srcSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  blit.srcSubresource.layerCount = 1;
  blit.srcOffsets[1].x = s->w;
  blit.srcOffsets[1].y = s->h;
  blit.srcOffsets[1].z = 1;
  blit.dstSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  blit.dstSubresource.layerCount = 1;
  blit.dstOffsets[1].x = (int32_t)b->swap_extent.width;
  blit.dstOffsets[1].y = (int32_t)b->swap_extent.height;
  blit.dstOffsets[1].z = 1;
  b->CmdBlitImage(cmd, s->image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, b->swap_images[idx],
                  VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &blit, VK_FILTER_LINEAR);
  VkImageMemoryBarrier to_present = to_dst;
  to_present.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
  to_present.dstAccessMask = 0;
  to_present.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
  to_present.newLayout = VK_IMAGE_LAYOUT_PRESENT_SRC_KHR;
  b->CmdPipelineBarrier(cmd, VK_PIPELINE_STAGE_TRANSFER_BIT,
                        VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT, 0, 0, NULL, 0, NULL, 1, &to_present);
  b->EndCommandBuffer(cmd);

  VkPipelineStageFlags wait_stages[2] = {VK_PIPELINE_STAGE_TRANSFER_BIT,
                                         VK_PIPELINE_STAGE_TRANSFER_BIT};
  VkSemaphore waits[2] = {b->pacquire[f], s->ready};
  VkSubmitInfo submit = {0};
  submit.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO;
  submit.waitSemaphoreCount = 2;
  submit.pWaitSemaphores = waits;
  submit.pWaitDstStageMask = wait_stages;
  submit.commandBufferCount = 1;
  submit.pCommandBuffers = &cmd;
  VkSemaphore done = b->render_done[idx];
  submit.signalSemaphoreCount = 1;
  submit.pSignalSemaphores = &done;
  b->ResetFences(b->dev, 1, &b->pfence[f]);
  pthread_mutex_lock(&b->qlock);
  VkResult r = b->QueueSubmit(b->pqueue, 1, &submit, b->pfence[f]);
  pthread_mutex_unlock(&b->qlock);
  if (r != VK_SUCCESS) return 0;

  VkPresentInfoKHR pi = {0};
  pi.sType = VK_STRUCTURE_TYPE_PRESENT_INFO_KHR;
  pi.waitSemaphoreCount = 1;
  pi.pWaitSemaphores = &done;
  pi.swapchainCount = 1;
  pi.pSwapchains = &b->swapchain;
  pi.pImageIndices = &idx;
  pthread_mutex_lock(&b->qlock);
  VkResult shown = b->QueuePresentKHR(b->pqueue, &pi);
  pthread_mutex_unlock(&b->qlock);
  b->swap_layout[idx] = VK_IMAGE_LAYOUT_PRESENT_SRC_KHR;
  if (shown == VK_ERROR_OUT_OF_DATE_KHR || shown == VK_SUBOPTIMAL_KHR ||
      acquired == VK_SUBOPTIMAL_KHR) {
    b->swap_dirty = 1;
  }
  // The submit's fence closes when the blit has executed, so the stage and this frame slot's
  // command buffer are free once it signals. The main thread may then rewrite the stage.
  b->WaitForFences(b->dev, 1, &b->pfence[f], VK_TRUE, UINT64_MAX);
  b->presented++;
  return shown == VK_SUCCESS || shown == VK_SUBOPTIMAL_KHR || shown == VK_ERROR_OUT_OF_DATE_KHR;
}

static void *presenter_main(void *arg) {
  VkBackend *b = (VkBackend *)arg;
  for (;;) {
    pthread_mutex_lock(&b->plock);
    while (!b->pquit && b->stage_head == b->stage_tail) pthread_cond_wait(&b->pcv, &b->plock);
    if (b->pquit && b->stage_head == b->stage_tail) {
      pthread_mutex_unlock(&b->plock);
      break;
    }
    int slot = b->stage_ring[b->stage_head % VK_STAGES];
    b->stage_head++;
    pthread_mutex_unlock(&b->plock);

    presenter_frame(b, slot);

    pthread_mutex_lock(&b->plock);
    b->stage_queued[slot] = 0;
    b->stages_busy[slot] = 0;
    pthread_mutex_unlock(&b->plock);
  }
  return NULL;
}

int comp_vulkan_present(CompBackend *backend, const void *pixels, int width, int height, int stride) {
  if (backend == NULL || backend->impl == NULL || pixels == NULL) return 0;
  VkBackend *b = (VkBackend *)backend->impl;
  if (!b->presenting || width <= 0 || height <= 0 || stride < width * 4) return 0;
  pthread_mutex_lock(&b->plock);
  int slot = -1;
  for (int i = 0; i < VK_STAGES; i++) {
    if (!b->stages_busy[i] && !b->stage_queued[i]) {
      slot = i;
      break;
    }
  }
  VkFormat format = b->stage_format;
  if (slot < 0 || format == VK_FORMAT_UNDEFINED) {
    b->dropped++;
    pthread_mutex_unlock(&b->plock);
    return 0;
  }
  b->stages_busy[slot] = 1;
  pthread_mutex_unlock(&b->plock);

  VkStage *s = &b->stages[slot];
  if (s->image == VK_NULL_HANDLE || s->w != width || s->h != height || s->format != format) {
    stage_destroy(b, s);
    if (!stage_create(b, s, width, height)) {
      pthread_mutex_lock(&b->plock);
      b->stages_busy[slot] = 0;
      pthread_mutex_unlock(&b->plock);
      return 0;
    }
  }
  stage_fill(s, b->stage_format, (const unsigned char *)pixels, width, height, stride);

  begin_once(b, s->cmd);
  image_barrier(b, s->cmd, s->image, s->layout, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
  VkBufferImageCopy region = {0};
  region.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  region.imageSubresource.layerCount = 1;
  region.imageExtent.width = (uint32_t)width;
  region.imageExtent.height = (uint32_t)height;
  region.imageExtent.depth = 1;
  b->CmdCopyBufferToImage(s->cmd, s->buf, s->image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &region);
  image_barrier(b, s->cmd, s->image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
  b->EndCommandBuffer(s->cmd);

  VkSubmitInfo submit = {0};
  submit.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO;
  submit.commandBufferCount = 1;
  submit.pCommandBuffers = &s->cmd;
  submit.signalSemaphoreCount = 1;
  submit.pSignalSemaphores = &s->ready;
  if (b->queue_shared) pthread_mutex_lock(&b->qlock);
  VkResult r = b->QueueSubmit(b->queue, 1, &submit, VK_NULL_HANDLE);
  if (b->queue_shared) pthread_mutex_unlock(&b->qlock);
  s->layout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL;
  if (r != VK_SUCCESS) {
    pthread_mutex_lock(&b->plock);
    b->stages_busy[slot] = 0;
    pthread_mutex_unlock(&b->plock);
    return 0;
  }
  pthread_mutex_lock(&b->plock);
  b->stage_ring[b->stage_tail % VK_STAGES] = slot;
  b->stage_tail++;
  b->stage_queued[slot] = 1;
  pthread_cond_signal(&b->pcv);
  pthread_mutex_unlock(&b->plock);
  return 1;
}

void comp_vulkan_present_stats(CompBackend *backend, unsigned long long *presented,
                               unsigned long long *dropped) {
  if (backend == NULL || backend->impl == NULL) {
    if (presented != NULL) *presented = 0;
    if (dropped != NULL) *dropped = 0;
    return;
  }
  VkBackend *b = (VkBackend *)backend->impl;
  if (presented != NULL) *presented = b->presented;
  if (dropped != NULL) *dropped = b->dropped;
}

void comp_vulkan_present_resize(CompBackend *backend, int width, int height) {
  if (backend == NULL || backend->impl == NULL) return;
  VkBackend *b = (VkBackend *)backend->impl;
  if (!b->presenting || width <= 0 || height <= 0) return;
  pthread_mutex_lock(&b->plock);
  if (b->want_w != width || b->want_h != height) {
    b->want_w = width;
    b->want_h = height;
    b->swap_dirty = 1;
  }
  pthread_mutex_unlock(&b->plock);
}

static const CompBackendVTable VK_PROC = {
  vk_tex_create, vk_tex_upload, vk_tex_destroy, vk_pass_begin,
  vk_draw_quad, vk_backdrop_blur, vk_fill_rect, vk_readback, vk_present, vk_destroy,
};

/** Builds a throwaway instance and enumerates devices, for comp_vulkan_supported(). */
static int probe_device(void) {
  if (!load_library()) return 0;
  VkBackend b;
  memset(&b, 0, sizeof(b));
  b.GetInstanceProcAddr = g_gipa;
  b.CreateInstance = (PFN_vkCreateInstance)g_gipa(VK_NULL_HANDLE, "vkCreateInstance");
  if (b.CreateInstance == NULL) return 0;
  if (!create_instance(&b, NULL)) return 0;
  b.DestroyInstance = (PFN_vkDestroyInstance)g_gipa(b.instance, "vkDestroyInstance");
  if (b.DestroyInstance == NULL) return 0;
  b.EnumeratePhysicalDevices = (PFN_vkEnumeratePhysicalDevices)g_gipa(b.instance, "vkEnumeratePhysicalDevices");
  b.GetPhysicalDeviceProperties = (PFN_vkGetPhysicalDeviceProperties)g_gipa(b.instance, "vkGetPhysicalDeviceProperties");
  b.GetPhysicalDeviceQueueFamilyProperties =
      (PFN_vkGetPhysicalDeviceQueueFamilyProperties)g_gipa(b.instance, "vkGetPhysicalDeviceQueueFamilyProperties");
  int supported = 0;
  if (b.EnumeratePhysicalDevices != NULL && b.GetPhysicalDeviceProperties != NULL &&
      b.GetPhysicalDeviceQueueFamilyProperties != NULL) {
    supported = pick_device(&b);
  }
  b.DestroyInstance(b.instance, NULL);
  return supported;
}

int comp_vulkan_supported(void) { return probe_device(); }

/** Creates the presenter's command pool, semaphores, fences, swapchain, stages and thread. */
static int presenter_start(VkBackend *b, int width, int height) {
  VkCommandPoolCreateInfo pci = {0};
  pci.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO;
  pci.flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT;
  pci.queueFamilyIndex = b->queue_family;
  if (b->CreateCommandPool(b->dev, &pci, NULL, &b->pcmd_pool) != VK_SUCCESS) {
    vk_set_why(b, "could not create the presenter's command pool");
    return 0;
  }
  if (b->CreateCommandPool(b->dev, &pci, NULL, &b->scmd_pool) != VK_SUCCESS) {
    vk_set_why(b, "could not create the stage upload pool");
    return 0;
  }
  VkCommandBufferAllocateInfo cai = {0};
  cai.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO;
  cai.commandPool = b->pcmd_pool;
  cai.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY;
  cai.commandBufferCount = VK_STAGES;
  if (b->AllocateCommandBuffers(b->dev, &cai, b->pcmd) != VK_SUCCESS) {
    vk_set_why(b, "could not allocate the presenter's command buffers");
    return 0;
  }
  VkSemaphoreCreateInfo si = {0};
  si.sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO;
  // Signalled at creation: the first frame's wait must not block before any submit exists.
  VkFenceCreateInfo fi = {0};
  fi.sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO;
  fi.flags = VK_FENCE_CREATE_SIGNALED_BIT;
  for (int i = 0; i < VK_STAGES; i++) {
    if (b->CreateSemaphore(b->dev, &si, NULL, &b->pacquire[i]) != VK_SUCCESS ||
        b->CreateFence(b->dev, &fi, NULL, &b->pfence[i]) != VK_SUCCESS) {
      vk_set_why(b, "could not create the presenter's frame objects");
      return 0;
    }
  }
  b->want_w = width;
  b->want_h = height;
  if (!swapchain_build(b, VK_NULL_HANDLE)) return 0;
  for (int i = 0; i < VK_STAGES; i++) {
    if (!stage_create(b, &b->stages[i], width, height)) {
      vk_set_why(b, "could not create the presenter stages");
      return 0;
    }
  }
  b->presenting = 1;
  if (pthread_create(&b->pth, NULL, presenter_main, b) != 0) {
    vk_set_why(b, "could not start the presenter thread");
    b->presenting = 0;
    return 0;
  }
  b->pstarted = 1;
  return 1;
}

/** Builds a backend: an offscreen one when `window` is NULL, otherwise one that presents. */
static CompBackend *vk_backend_build(int width, int height, const CompVkWindowSurface *window,
                                     char *why, size_t why_len) {
  if (why != NULL && why_len > 0) why[0] = '\0';
  if (!load_library()) {
    if (why != NULL) snprintf(why, why_len, "libvulkan.so.1 is not loadable");
    return NULL;
  }
  VkBackend *b = (VkBackend *)calloc(1, sizeof(VkBackend));
  if (b == NULL) return NULL;
  CompBackend *backend = (CompBackend *)calloc(1, sizeof(CompBackend));
  if (backend == NULL) {
    free(b);
    return NULL;
  }
  pthread_mutex_init(&b->plock, NULL);
  pthread_cond_init(&b->pcv, NULL);
  pthread_mutex_init(&b->qlock, NULL);
  backend->vt = &VK_PROC;
  backend->impl = b;
  b->white_tex = -1;
  b->erf_tex = -1;
  b->pass_target = -2;
  if (window != NULL) b->window = *window;
  b->GetInstanceProcAddr = g_gipa;
  b->CreateInstance = (PFN_vkCreateInstance)g_gipa(VK_NULL_HANDLE, "vkCreateInstance");
  b->EnumerateInstanceExtensionProperties =
      (PFN_vkEnumerateInstanceExtensionProperties)g_gipa(VK_NULL_HANDLE, "vkEnumerateInstanceExtensionProperties");
  b->EnumerateInstanceLayerProperties =
      (PFN_vkEnumerateInstanceLayerProperties)g_gipa(VK_NULL_HANDLE, "vkEnumerateInstanceLayerProperties");
  if (getenv("NATIVE_VK_DEBUG") != NULL) {
    fprintf(stderr, "native: vk loader gipa=%d create=%d destroy=%d\n", g_gipa != NULL,
            b->CreateInstance != NULL, b->DestroyInstance != NULL);
  }
  if (b->CreateInstance == NULL) {
    vk_set_why(b, "the Vulkan loader has no vkCreateInstance");
    goto fail;
  }
  if (!create_instance(b, window)) goto fail;
  LOAD_INSTANCE(DestroyInstance);
  LOAD_INSTANCE(EnumeratePhysicalDevices);
  LOAD_INSTANCE(GetPhysicalDeviceProperties);
  LOAD_INSTANCE(GetPhysicalDeviceQueueFamilyProperties);
  LOAD_INSTANCE(GetPhysicalDeviceMemoryProperties);
  // Optional: Vulkan 1.1 has it, but a loader that omits it still lets the device be created.
  b->GetPhysicalDeviceFeatures2 =
      (PFN_vkGetPhysicalDeviceFeatures2)b->GetInstanceProcAddr(b->instance, "vkGetPhysicalDeviceFeatures2");
  b->EnumerateDeviceExtensionProperties = (PFN_vkEnumerateDeviceExtensionProperties)
      b->GetInstanceProcAddr(b->instance, "vkEnumerateDeviceExtensionProperties");
  LOAD_INSTANCE(CreateDevice);
  if (window != NULL) {
    LOAD_INSTANCE(DestroySurfaceKHR);
    LOAD_INSTANCE(GetPhysicalDeviceSurfaceSupportKHR);
    LOAD_INSTANCE(GetPhysicalDeviceSurfaceCapabilitiesKHR);
    LOAD_INSTANCE(GetPhysicalDeviceSurfaceFormatsKHR);
    LOAD_INSTANCE(GetPhysicalDeviceSurfacePresentModesKHR);
    if (!create_surface(b)) goto fail;
  }
  if (!pick_device(b)) goto fail;
  if (!create_device(b)) goto fail;
  LOAD_DEVICE(DeviceWaitIdle);
  LOAD_DEVICE(CreateBuffer);
  LOAD_DEVICE(DestroyBuffer);
  LOAD_DEVICE(GetBufferMemoryRequirements);
  LOAD_DEVICE(CreateImage);
  LOAD_DEVICE(DestroyImage);
  LOAD_DEVICE(GetImageMemoryRequirements);
  LOAD_DEVICE(CreateImageView);
  LOAD_DEVICE(DestroyImageView);
  LOAD_DEVICE(AllocateMemory);
  LOAD_DEVICE(FreeMemory);
  LOAD_DEVICE(BindBufferMemory);
  LOAD_DEVICE(BindImageMemory);
  LOAD_DEVICE(MapMemory);
  LOAD_DEVICE(UnmapMemory);
  LOAD_DEVICE(CreateCommandPool);
  LOAD_DEVICE(DestroyCommandPool);
  LOAD_DEVICE(AllocateCommandBuffers);
  LOAD_DEVICE(FreeCommandBuffers);
  LOAD_DEVICE(BeginCommandBuffer);
  LOAD_DEVICE(EndCommandBuffer);
  LOAD_DEVICE(ResetCommandBuffer);
  LOAD_DEVICE(QueueSubmit);
  LOAD_DEVICE(QueueWaitIdle);
  LOAD_DEVICE(CreateFence);
  LOAD_DEVICE(DestroyFence);
  LOAD_DEVICE(WaitForFences);
  LOAD_DEVICE(ResetFences);
  LOAD_DEVICE(CmdPipelineBarrier);
  LOAD_DEVICE(CmdCopyBufferToImage);
  LOAD_DEVICE(CmdCopyImageToBuffer);
  LOAD_DEVICE(CreateShaderModule);
  LOAD_DEVICE(DestroyShaderModule);
  LOAD_DEVICE(CreateDescriptorSetLayout);
  LOAD_DEVICE(DestroyDescriptorSetLayout);
  LOAD_DEVICE(CreatePipelineLayout);
  LOAD_DEVICE(DestroyPipelineLayout);
  LOAD_DEVICE(CreateDescriptorPool);
  LOAD_DEVICE(DestroyDescriptorPool);
  LOAD_DEVICE(ResetDescriptorPool);
  LOAD_DEVICE(AllocateDescriptorSets);
  LOAD_DEVICE(UpdateDescriptorSets);
  LOAD_DEVICE(CreateSampler);
  LOAD_DEVICE(DestroySampler);
  LOAD_DEVICE(CreateRenderPass);
  LOAD_DEVICE(DestroyRenderPass);
  LOAD_DEVICE(CreateFramebuffer);
  LOAD_DEVICE(DestroyFramebuffer);
  LOAD_DEVICE(CreateGraphicsPipelines);
  LOAD_DEVICE(DestroyPipeline);
  LOAD_DEVICE(CreatePipelineCache);
  LOAD_DEVICE(DestroyPipelineCache);
  LOAD_DEVICE(GetPipelineCacheData);
  LOAD_DEVICE(CmdBeginRenderPass);
  LOAD_DEVICE(CmdEndRenderPass);
  LOAD_DEVICE(CmdBindPipeline);
  LOAD_DEVICE(CmdBindDescriptorSets);
  LOAD_DEVICE(CmdPushConstants);
  LOAD_DEVICE(CmdSetViewport);
  LOAD_DEVICE(CmdSetScissor);
  LOAD_DEVICE(CmdDraw);
  LOAD_DEVICE(CmdClearColorImage);
  LOAD_DEVICE(DestroyDevice);
  if (window != NULL) {
    LOAD_DEVICE(CreateSwapchainKHR);
    LOAD_DEVICE(DestroySwapchainKHR);
    LOAD_DEVICE(GetSwapchainImagesKHR);
    LOAD_DEVICE(AcquireNextImageKHR);
    LOAD_DEVICE(QueuePresentKHR);
    LOAD_DEVICE(CreateSemaphore);
    LOAD_DEVICE(DestroySemaphore);
    LOAD_DEVICE(CmdBlitImage);
  }
  if (!create_samplers(b)) { vk_set_why(b, "could not create the samplers"); goto fail; }
  if (!create_layouts(b)) { vk_set_why(b, "could not create the descriptor layouts"); goto fail; }
  if (!create_pipeline_cache(b)) goto fail;
  if (!load_shader_module(b)) { if (b->why[0] == '\0') vk_set_why(b, "could not create the SPIR-V module"); goto fail; }
  if (!create_frame_resources(b)) { vk_set_why(b, "could not create the frame ring"); goto fail; }
  if (!ensure_target(b, width > 0 ? width : 1, height > 0 ? height : 1)) goto fail;
  if (!ensure_pipeline(b)) goto fail;
  // A 1x1 white texture is what fill_rect tints; creating it before any pass needs the backend's
  // own vtable call path.
  b->white_tex = vk_tex_create(backend, 1, 1);
  if (b->white_tex >= 0) {
    const unsigned char white[4] = {255, 255, 255, 255};
    vk_tex_upload(backend, b->white_tex, (CompRect){0, 0, 1, 1}, white, 4);
  }
  if (window != NULL && !presenter_start(b, width > 0 ? width : 1, height > 0 ? height : 1)) goto fail;
  if (getenv("NATIVE_VK_DEBUG") != NULL) {
    fprintf(stderr, "native: vk backend created%s\n", window != NULL ? " (presenting)" : "");
  }
  return backend;

fail:
  if (getenv("NATIVE_VK_DEBUG") != NULL) fprintf(stderr, "native: vk backend failed: %s\n", b->why);
  if (why != NULL && why_len > 0) snprintf(why, why_len, "%s", b->why[0] != '\0' ? b->why : "Vulkan backend creation failed");
  vk_destroy(backend);
  return NULL;
}

CompBackend *comp_vulkan_backend(int width, int height, char *why, size_t why_len) {
  return vk_backend_build(width, height, NULL, why, why_len);
}

CompBackend *comp_vulkan_presenter_backend(int width, int height, const CompVkWindowSurface *window,
                                           char *why, size_t why_len) {
  if (window == NULL) {
    if (why != NULL && why_len > 0) snprintf(why, why_len, "no window to present into");
    return NULL;
  }
  return vk_backend_build(width, height, window, why, why_len);
}

#endif // COMP_VULKAN_BUILD
