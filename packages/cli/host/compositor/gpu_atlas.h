// The glyph atlases: a monochrome R8 page set for ordinary text and a BGRA8 page set for colour
// glyphs (emoji, COLR). Both are packed on the CPU with a skyline packer and cached by a glyph key
// that names everything the pixels depend on: the face, the quantized variation axes, the glyph,
// the device size, the horizontal subpixel phase, and the synthesis flags. A page remembers the
// frame that last used it, so a page whose last frame has completed on the GPU can be reset rather
// than waited on; that is what keeps a continuous variable-font animation at a fixed page count.
//
// Nothing here knows about Metal, CoreText or CoreGraphics: the host hands in a rasterizer and
// uploads the dirty rectangles the atlas reports.

#ifndef NATIVE_GPU_ATLAS_H
#define NATIVE_GPU_ATLAS_H

#include <stddef.h>
#include <stdint.h>

/** A page starts small and later pages of a kind double, up to this: a page of a few dozen
 *  glyphs should not cost four megabytes before it is half full. Every page keeps its own size,
 *  and a glyph's UVs are computed against the page it sits on. */
#define GPU_ATLAS_MONO_PAGE_W 1024
#define GPU_ATLAS_MONO_PAGE_H 1024
#define GPU_ATLAS_MONO_PAGE_MAX 2048
#define GPU_ATLAS_MONO_MAX_PAGES 4
#define GPU_ATLAS_COLOR_PAGE_W 1024
#define GPU_ATLAS_COLOR_PAGE_H 1024
#define GPU_ATLAS_COLOR_MAX_PAGES 2

/** A glyph larger than this in either direction is not packed: one oversized glyph would evict
 *  much of a page. The host draws it from a transient texture or a CoreGraphics span instead. */
#define GPU_ATLAS_MAX_GLYPH 256

/** The transparent border every packed glyph carries, so bilinear filtering under a transform
 *  never samples a neighbour. The rasterizer's bitmap already includes it: the atlas packs the
 *  bitmap's full width and height. */
#define GPU_ATLAS_GUTTER 1

/** The most glyphs the hash table holds; a surge past it clears the table and repacks. */
#define GPU_ATLAS_MAX_ENTRIES 16384
#define GPU_ATLAS_MAX_SKYLINE 512

/** The pixel format a page holds. */
enum { GPU_ATLAS_MONO = 0, GPU_ATLAS_COLOR = 1 };

/** Everything a cached glyph's pixels depend on. Zero the struct before filling it: the table
 *  compares keys byte for byte, padding included. */
typedef struct {
  uint32_t face_id;   // stable id the host gives a resolved face, including its palette
  uint32_t axes_hash; // quantized variation axes, 0 for a static face
  uint16_t glyph_id;  // CGGlyph
  uint16_t size_q;    // round(device font size * 4), quarter device pixels
  uint8_t sub_x;      // horizontal subpixel phase, 0..3 (0, 1/4, 1/2, 3/4 px)
  uint8_t flags;      // bit 0 fake bold, bit 1 fake italic, bit 2 colour glyph
  uint16_t _pad;
  uint32_t colr_fg;   // currentColor for a COLR glyph that reads it, else 0
} GpuGlyphKey;

enum { GPU_GLYPH_FAKE_BOLD = 1u, GPU_GLYPH_FAKE_ITALIC = 2u, GPU_GLYPH_COLOR = 4u };

/** A glyph's ink box in the device pixels around its pen origin. `x0` is the first whole pixel
 *  the ink touches to the right of the pen, and `y_top` the first whole pixel above the baseline
 *  (so both are at or left/above the outline and therefore non-positive in device y-down terms).
 *  `w` and `h` count whole pixels; the rasterizer's bitmap is `w + 2*gutter` by `h + 2*gutter`. */
typedef struct {
  int x0;
  int y_top;
  int w;
  int h;
} GpuGlyphBox;

/** How the host turns a key into coverage. Implemented with CoreText on macOS and with FreeType on
 *  Linux later; the atlas never calls the platform directly. */
typedef struct {
  void *ctx;
  /** Answers 0 when the glyph draws nothing (a space, a zero-width mark). */
  int (*measure)(void *ctx, const GpuGlyphKey *key, GpuGlyphBox *box);
  /** Fills a `box->w + 2*gutter` by `box->h + 2*gutter` bitmap at `dst`, `stride` bytes a row:
   *  one coverage byte a pixel for a monochrome glyph, premultiplied BGRA for a colour one. The
   *  glyph's pen sits at x = gutter - box->x0 + sub_x/4 and its baseline at a row the
   *  implementation chooses so the ink lands inside the gutter; see gpu_text_mac.m. */
  void (*rasterize)(void *ctx, const GpuGlyphKey *key, const GpuGlyphBox *box,
                    uint8_t *dst, size_t stride);
} GpuGlyphRasterizer;

/** The packer's skyline: one horizontal segment a node, in pixels. */
typedef struct {
  int x, y, width;
} GpuSkylineNode;

typedef struct {
  GpuSkylineNode nodes[GPU_ATLAS_MAX_SKYLINE];
  int count;
  int width, height;
} GpuSkyline;

typedef struct {
  int x, y, w, h;
} GpuAtlasRect;

typedef struct {
  int width, height;
  uint8_t *pixels;          // mono: 1 byte a pixel; colour: premultiplied BGRA, 4 bytes a pixel
  GpuSkyline skyline;
  uint64_t last_used_frame;
  GpuAtlasRect dirty;       // region changed since the host last uploaded it; w <= 0 for none
  int32_t entries;          // glyphs packed on this page, for the eviction scan
  uint8_t kind;             // GPU_ATLAS_MONO or GPU_ATLAS_COLOR
} GpuAtlasPage;

typedef struct {
  GpuGlyphKey key;
  uint16_t page;            // index into the atlas's page array for this key's kind
  uint16_t x, y;            // atlas position of the bitmap's top-left, gutter included
  uint16_t w, h;            // bitmap size, gutter included
  int16_t x0, y_top;        // the pen-relative box the bitmap was made from
  uint8_t used;
  uint8_t is_color;
  uint32_t stamp;           // serial for an eventual LRU within the table
} GpuAtlasEntry;

typedef struct {
  GpuAtlasPage mono[GPU_ATLAS_MONO_MAX_PAGES];
  GpuAtlasPage color[GPU_ATLAS_COLOR_MAX_PAGES];
  int mono_count;
  int color_count;
  GpuAtlasEntry entries[GPU_ATLAS_MAX_ENTRIES];
  int entry_count;          // occupied slots
  uint32_t stamp;
  uint64_t frame;           // the frame being encoded
  uint64_t completed;       // the newest frame the GPU has finished
  uint64_t evictions;
  uint64_t misses;
} GpuAtlas;

/** Status of a glyph lookup. */
enum {
  GPU_ATLAS_OK = 0,
  /** The glyph draws nothing; emit no instance. */
  GPU_ATLAS_EMPTY = 1,
  /** Too large for the atlas; the host must draw it another way. */
  GPU_ATLAS_TOO_LARGE = 2,
  /** Every page of the kind is held by a frame the GPU has not finished. The host waits until
   *  `wait_frame` completes (or flushes and restarts the frame), then looks the glyph up again. */
  GPU_ATLAS_WAIT = 3,
  /** The hash table had no free slot after the entries were cleared; the caller should skip. */
  GPU_ATLAS_FULL = 4,
};

typedef struct {
  int status;
  uint8_t kind;             // GPU_ATLAS_MONO or GPU_ATLAS_COLOR
  uint8_t page;             // page index within the kind
  float uv[4];              // u0, v0, u1, v1 of the bitmap in the page
  int w, h;                 // bitmap size in pixels, gutter included
  int x0, y_top;            // pen-relative ink box, in device pixels
  uint64_t wait_frame;      // for GPU_ATLAS_WAIT: the frame to wait for
} GpuAtlasHit;

void gpu_atlas_init(GpuAtlas *atlas);
void gpu_atlas_free(GpuAtlas *atlas);

/** Starts encoding a frame. `seq` must strictly increase; pages touched during it are recorded
 *  with it. */
void gpu_atlas_begin_frame(GpuAtlas *atlas, uint64_t seq);

/** Records that the GPU finished frame `seq`. Pages whose last use is at or before it are safe to
 *  reset. */
void gpu_atlas_completed(GpuAtlas *atlas, uint64_t seq);

/** Looks a glyph up, rasterizing and packing it on a miss. Marks its page as used this frame. */
GpuAtlasHit gpu_atlas_glyph(GpuAtlas *atlas, const GpuGlyphKey *key,
                            const GpuGlyphRasterizer *rasterizer);

/** Takes the page's accumulated upload region, or answers 0 when nothing is new. The host copies
 *  `pixels + y*stride + x*bytes` for the rect, then the atlas forgets the region. `pixels` and
 *  `stride` are the page's own bytes for a whole page; `rect` is in page pixels. */
int gpu_atlas_take_upload(GpuAtlas *atlas, int kind, int page, GpuAtlasRect *rect,
                          const uint8_t **pixels, size_t *stride);

/** A page's CPU pixels, for tests and for the host's upload. NULL for an unallocated page, and
 *  NULL once the page's last upload was taken: the pixels are re-made, zeroed, when the next
 *  glyph packs into it. */
uint8_t *gpu_atlas_page_pixels(GpuAtlas *atlas, int kind, int page);

/** A page's pixel size: pages of one kind may differ, so a texture matches the page it holds. */
void gpu_atlas_page_dims(const GpuAtlas *atlas, int kind, int page, int *w, int *h);

/** The host finished uploading the page's taken rect: the CPU pixels are dropped, since the
 *  page's texture is now the only copy anything samples. The next packed glyph re-makes them. */
void gpu_atlas_uploaded(GpuAtlas *atlas, int kind, int page);

/** Bytes a page pixel takes. */
int gpu_atlas_pixel_size(int kind);

#endif
