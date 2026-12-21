// The GPU rasterizer through the Linux host's own entry points: the harness records a display list
// (solid fills, a translucent fill and a text line) and snapshots it. Run twice by the wrapper, the
// pictures must agree: once with NATIVE_GPU_RASTER=1 through the Vulkan rasterizer (text falling
// back to the host's raster and served from the fallback cache) and once with the Cairo replay.
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void host_open(double width, double height, const uint8_t *title, size_t title_len);
void host_begin(uint32_t background);
void host_fill_rect(double x, double y, double w, double h, double radius, uint32_t color);
void host_text(const uint8_t *s, size_t n, double x, double y, double line_height, double size,
               double weight, uint32_t color, double letter, double word, uint32_t emphasis,
               uint32_t emphasis_color);
int32_t host_snapshot_composited(const uint8_t *path, size_t path_len, double width, double height,
                                 double scale);

void host_clip_push(int32_t serial, int32_t pkind, double x, double y, double w, double h,
                    double radius);
void host_clip_pop(void);

int main(int argc, char **argv) {
  if (argc < 4) return 2;
  const uint8_t title[] = "vk raster";
  host_open(32, 24, title, sizeof(title) - 1);

  // "--repeat N OUT": the same fills frame N times instead of the three pictures. The backend keeps
  // a texture slot and its device memory for every texture it makes, so a snapshot has to reuse its
  // target: past the table's slots every snapshot still reaches the rasterizer, never Cairo.
  if (strcmp(argv[1], "--repeat") == 0) {
    int n = atoi(argv[2]);
    for (int i = 0; i < n; i++) {
      host_begin(0x203040ffu);
      host_fill_rect(2, 2, 12, 10, 0, 0xff0000ffu);
      host_fill_rect(6, 6, 12, 10, 0, 0x00ff00ffu);
      if (!host_snapshot_composited((const uint8_t *)argv[3], strlen(argv[3]), 32, 24, 1.0)) {
        fprintf(stderr, "repeat snapshot %d failed\n", i);
        return 1;
      }
    }
    return 0;
  }

  // Frame one: fills only, so the rasterizer must lower every one to a quad.
  host_begin(0x203040ffu);
  host_fill_rect(2, 2, 12, 10, 0, 0xff0000ffu);
  host_fill_rect(6, 6, 12, 10, 0, 0x00ff00ffu);
  host_fill_rect(18, 4, 8, 6, 0, 0x0000ffffu);
  host_fill_rect(24, 14, 6, 6, 0, 0xffffff80u);
  if (!host_snapshot_composited((const uint8_t *)argv[1], strlen(argv[1]), 32, 24, 1.0)) {
    fprintf(stderr, "fills snapshot failed\n");
    return 1;
  }

  // Frame two: a text line, which this rasterizer keeps on the host's raster for now, so the frame
  // must still draw from the fallback cache.
  host_begin(0x203040ffu);
  const uint8_t hi[] = "Hi";
  host_text(hi, sizeof(hi) - 1, 4, 4, 12, 10, 400, 0xffffffffu, 0, 0, 0, 0);
  if (!host_snapshot_composited((const uint8_t *)argv[2], strlen(argv[2]), 32, 24, 1.0)) {
    fprintf(stderr, "text snapshot failed\n");
    return 1;
  }

  // Frame three: text inside an inherited overflow clip. The text is a fallback raster, and that
  // raster must be cut by the clip: the line starts at x=4 but the clip begins at x=12. (The
  // intersection of several inherited clips is covered by linux-host-open's raster probe, since a
  // multi-clip chunk takes a layer shape the scene walk declines.)
  host_begin(0x203040ffu);
  host_clip_push(1, 0, 12, 2, 14, 12, 0);
  const uint8_t clipped[] = "Cl";
  host_text(clipped, sizeof(clipped) - 1, 4, 2, 12, 10, 400, 0xffffffffu, 0, 0, 0, 0);
  host_clip_pop();
  if (!host_snapshot_composited((const uint8_t *)argv[3], strlen(argv[3]), 32, 24, 1.0)) {
    fprintf(stderr, "clip snapshot failed\n");
    return 1;
  }
  return 0;
}
