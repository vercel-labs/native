// The Vulkan compositor backend's smoke test: create the device, upload a texture, draw a quad and
// a filled rect into the offscreen target, read the pixels back, and destroy everything. On a
// machine with no libvulkan.so.1, or with no device the backend may use, it skips successfully:
// that machine keeps the Cairo backend, which is the designed fallback.
//
// Run with NATIVE_GPU_RASTER=1 on a headless host with Mesa lavapipe; NATIVE_VK_VALIDATE=1 also
// turns on VK_LAYER_KHRONOS_validation, and the CI wrapper fails on any VUID the layer prints.
#include <stdio.h>
#include <string.h>

#include "compositor/vulkan.h"

static int failed = 0;
static void ok(const char *name, int cond, const char *detail) {
  if (!cond) failed++;
  if (detail != NULL && detail[0] != '\0') printf("%s %s (%s)\n", cond ? "ok  " : "FAIL", name, detail);
  else printf("%s %s\n", cond ? "ok  " : "FAIL", name);
}

static CompMatrix identity(void) {
  CompMatrix m;
  memset(&m, 0, sizeof(m));
  m.m[0] = m.m[5] = m.m[10] = m.m[15] = 1.0f;
  return m;
}

static CompMatrix at(float x, float y) {
  CompMatrix m = identity();
  m.m[12] = x;
  m.m[13] = y;
  return m;
}

int main(void) {
  if (!comp_vulkan_available()) {
    printf("skip: libvulkan.so.1 is not loadable\n");
    return 0;
  }
  char why[256] = "";
  CompBackend *b = comp_vulkan_backend(32, 32, why, sizeof(why));
  if (b == NULL) {
    printf("skip: %s\n", why);
    return 0;
  }
  printf("ok   backend created%s%s\n", why[0] != '\0' ? " (" : "", why[0] != '\0' ? why : "");
  ok("the vtable is the Vulkan one", b->vt != NULL && b->impl != NULL, "");

  int tex = b->vt->tex_create(b, 4, 4);
  ok("a texture is created", tex >= 0, "");
  unsigned char rgba[4 * 4 * 4];
  for (int i = 0; i < 4 * 4; i++) {
    rgba[i * 4 + 0] = 200;
    rgba[i * 4 + 1] = 100;
    rgba[i * 4 + 2] = 50;
    rgba[i * 4 + 3] = 255;
  }
  b->vt->tex_upload(b, tex, (CompRect){0, 0, 4, 4}, rgba, 4 * 4);

  CompMatrix m = at(10.0f, 10.0f);
  b->vt->pass_begin(b, -1, 32, 32, 0x00000000u);
  b->vt->draw_quad(b, tex, (CompRect){0, 0, 4, 4}, &m, 1.0f, NULL, 0.0f);
  b->vt->fill_rect(b, (CompRect){2, 2, 4, 4}, 0x336699ffu);
  b->vt->present(b);

  unsigned char out[32 * 32 * 4];
  ok("the frame reads back", b->vt->readback(b, -1, (CompRect){0, 0, 32, 32}, out, 32 * 4) == 1, "");
  const unsigned char *centre = out + (11 * 32 + 11) * 4;
  ok("the quad's pixel is the texture's", centre[0] == 200 && centre[1] == 100 && centre[2] == 50 && centre[3] == 255,
     "expected 200,100,50,255");
  const unsigned char *fill = out + (3 * 32 + 3) * 4;
  ok("the filled rect's pixel is its colour", fill[0] == 0x33 && fill[1] == 0x66 && fill[2] == 0x99 && fill[3] == 255,
     "expected 51,102,153,255");
  const unsigned char *empty = out + (30 * 32 + 30) * 4;
  ok("the untouched target is transparent black", empty[0] == 0 && empty[1] == 0 && empty[2] == 0 && empty[3] == 0, "");

  // The internal offscreen target resized: its new image starts in UNDEFINED, so the pass must
  // transition from there, not from the previous pass's SHADER_READ_ONLY layout.
  b->vt->pass_begin(b, -1, 48, 48, 0x00ffffffu);
  b->vt->fill_rect(b, (CompRect){4, 4, 8, 8}, 0x0000ffffu);
  b->vt->present(b);
  unsigned char resized[48 * 48 * 4];
  ok("the resized target reads back", b->vt->readback(b, -1, (CompRect){0, 0, 48, 48}, resized, 48 * 4) == 1, "");
  const unsigned char *resized_pixel = resized + (5 * 48 + 5) * 4;
  ok("the resized pass drew", resized_pixel[0] == 0 && resized_pixel[1] == 0 && resized_pixel[2] == 255 && resized_pixel[3] == 255,
     "expected 0,0,255,255");

  // A pass into a texture target, then a readback of that texture.
  int target = b->vt->tex_create(b, 16, 16);
  ok("a second texture is created", target >= 0, "");
  b->vt->pass_begin(b, target, 16, 16, 0x00ff00ffu);
  b->vt->fill_rect(b, (CompRect){4, 4, 8, 8}, 0xff0000ffu);
  b->vt->present(b);
  unsigned char pass_out[16 * 16 * 4];
  ok("the texture target reads back", b->vt->readback(b, target, (CompRect){0, 0, 16, 16}, pass_out, 16 * 4) == 1, "");
  const unsigned char *inside = pass_out + (8 * 16 + 8) * 4;
  ok("the texture pass drew its rect", inside[0] == 255 && inside[1] == 0 && inside[2] == 0 && inside[3] == 255,
     "expected 255,0,0,255");
  const unsigned char *outside = pass_out + (1 * 16 + 1) * 4;
  ok("the texture pass cleared to its background", outside[0] == 0 && outside[1] == 255 && outside[2] == 0 && outside[3] == 255,
     "expected 0,255,0,255");

  b->vt->tex_destroy(b, target);
  b->vt->tex_destroy(b, tex);
  b->vt->destroy(b);
  printf(failed == 0 ? "\nall passed\n" : "\n%d failed\n", failed);
  return failed == 0 ? 0 : 1;
}
