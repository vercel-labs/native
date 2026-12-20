#include "gpu_atlas.h"

#include <limits.h>
#include <stdlib.h>
#include <string.h>

static int pixel_size(int kind) { return kind == GPU_ATLAS_COLOR ? 4 : 1; }

static int page_w(int kind) { return kind == GPU_ATLAS_COLOR ? GPU_ATLAS_COLOR_PAGE_W : GPU_ATLAS_MONO_PAGE_W; }
static int page_h(int kind) { return kind == GPU_ATLAS_COLOR ? GPU_ATLAS_COLOR_PAGE_H : GPU_ATLAS_MONO_PAGE_H; }

/** The size a page of `kind` gets when it is opened: the first page starts at the initial size and
 *  each later one doubles, up to the kind's maximum, so a page that needs a lot of glyphs opens
 *  big while a page of a few dozen glyphs stays small. */
static void page_size_for(int kind, int index, int *out_w, int *out_h) {
  int w = page_w(kind), h = page_h(kind);
  if (kind == GPU_ATLAS_MONO) {
    for (int i = 0; i < index; i++) {
      if (w >= GPU_ATLAS_MONO_PAGE_MAX || h >= GPU_ATLAS_MONO_PAGE_MAX) break;
      w *= 2;
      h *= 2;
    }
    if (w > GPU_ATLAS_MONO_PAGE_MAX) w = GPU_ATLAS_MONO_PAGE_MAX;
    if (h > GPU_ATLAS_MONO_PAGE_MAX) h = GPU_ATLAS_MONO_PAGE_MAX;
  }
  *out_w = w;
  *out_h = h;
}

// --- Skyline packing ---------------------------------------------------------
//
// The skyline is the top edge of the packed glyphs: a list of horizontal segments, left to right,
// each with a height. A rectangle goes at the lowest edge that leaves room for its width, which
// lays text out in rows and leaves the pages' corners for the glyphs that arrive later.

static void skyline_init(GpuSkyline *s, int width, int height) {
  s->width = width;
  s->height = height;
  s->count = 1;
  s->nodes[0].x = 0;
  s->nodes[0].y = 0;
  s->nodes[0].width = width;
}

static void skyline_merge(GpuSkyline *s) {
  int i = 0;
  while (i < s->count) {
    if (s->nodes[i].width <= 0) {
      memmove(&s->nodes[i], &s->nodes[i + 1], (size_t)(s->count - i - 1) * sizeof(GpuSkylineNode));
      s->count--;
      continue;
    }
    if (i + 1 < s->count && s->nodes[i].y == s->nodes[i + 1].y) {
      s->nodes[i].width += s->nodes[i + 1].width;
      memmove(&s->nodes[i + 1], &s->nodes[i + 2],
              (size_t)(s->count - i - 2) * sizeof(GpuSkylineNode));
      s->count--;
      continue;
    }
    i++;
  }
}

/** Packs a w by h rect, answering its top-left, or 0 when the page has no room. */
static int skyline_pack(GpuSkyline *s, int w, int h, int *out_x, int *out_y) {
  if (w <= 0 || h <= 0 || w > s->width || h > s->height) return 0;
  int best = -1;
  int best_y = INT_MAX;
  int best_waste = INT_MAX;
  for (int i = 0; i < s->count; i++) {
    int y = s->nodes[i].y;
    int x = s->nodes[i].x;
    if (y + h > s->height || x + w > s->width) continue;
    // The width this level offers: consecutive segments no taller than y, until w is covered.
    int remaining = w;
    int j = i;
    int waste = 0;
    while (remaining > 0 && j < s->count) {
      GpuSkylineNode n = s->nodes[j];
      if (n.y > y) break; // a taller segment is in the way
      int use = n.width < remaining ? n.width : remaining;
      waste += use * (y - n.y);
      remaining -= use;
      j++;
    }
    if (remaining > 0) continue;
    if (y < best_y || (y == best_y && waste < best_waste)) {
      best = i;
      best_y = y;
      best_waste = waste;
    }
  }
  if (best < 0) return 0;
  int x_start = s->nodes[best].x;
  int remaining = w;
  int i = best;
  while (remaining > 0 && i < s->count) {
    GpuSkylineNode *n = &s->nodes[i];
    int old_y = n->y;
    if (n->width <= remaining) {
      remaining -= n->width;
      n->y = best_y + h;
      i++;
      continue;
    }
    // Split this segment: the covered part rises, the rest keeps its old height.
    int old_w = n->width;
    n->width = remaining;
    n->y = best_y + h;
    remaining = 0;
    if (s->count < GPU_ATLAS_MAX_SKYLINE) {
      memmove(&s->nodes[i + 2], &s->nodes[i + 1],
              (size_t)(s->count - i - 1) * sizeof(GpuSkylineNode));
      s->nodes[i + 1].x = n->x + n->width;
      s->nodes[i + 1].y = old_y;
      s->nodes[i + 1].width = old_w - n->width;
      s->count++;
    }
    i++;
  }
  skyline_merge(s);
  *out_x = x_start;
  *out_y = best_y;
  return 1;
}

// --- Key hashing -------------------------------------------------------------

static uint32_t key_hash(const GpuGlyphKey *key) {
  const uint8_t *p = (const uint8_t *)key;
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < sizeof(*key); i++) {
    h ^= p[i];
    h *= 16777619u;
  }
  return h;
}

static int key_equal(const GpuGlyphKey *a, const GpuGlyphKey *b) {
  return memcmp(a, b, sizeof(*a)) == 0;
}

// --- Pages -------------------------------------------------------------------

static GpuAtlasPage *page_at(GpuAtlas *atlas, int kind, int index) {
  return kind == GPU_ATLAS_COLOR ? &atlas->color[index] : &atlas->mono[index];
}

static int page_count(GpuAtlas *atlas, int kind) {
  return kind == GPU_ATLAS_COLOR ? atlas->color_count : atlas->mono_count;
}

static int add_page(GpuAtlas *atlas, int kind) {
  int max = kind == GPU_ATLAS_COLOR ? GPU_ATLAS_COLOR_MAX_PAGES : GPU_ATLAS_MONO_MAX_PAGES;
  int count = page_count(atlas, kind);
  if (count >= max) return -1;
  GpuAtlasPage *p = page_at(atlas, kind, count);
  int w = 0, h = 0;
  page_size_for(kind, count, &w, &h);
  memset(p, 0, sizeof(*p));
  // The pixels are made when the first glyph packs; the page's texture is the only copy after
  // its upload (gpu_atlas_uploaded).
  p->width = w;
  p->height = h;
  p->kind = (uint8_t)kind;
  skyline_init(&p->skyline, w, h);
  if (kind == GPU_ATLAS_COLOR) atlas->color_count++;
  else atlas->mono_count++;
  return count;
}

static void free_page(GpuAtlasPage *p) {
  free(p->pixels);
  memset(p, 0, sizeof(*p));
}

/** Drops every entry packed on a page. The old pixels stay until a new glyph overwrites them;
 *  nothing samples those rectangles again. */
static void invalidate_page(GpuAtlas *atlas, int kind, int index) {
  for (int i = 0; i < GPU_ATLAS_MAX_ENTRIES; i++) {
    GpuAtlasEntry *e = &atlas->entries[i];
    if (e->used && (int)e->page == index && e->is_color == (uint8_t)(kind == GPU_ATLAS_COLOR)) {
      e->used = 0;
      atlas->entry_count--;
    }
  }
}

static void reset_page(GpuAtlas *atlas, int kind, int index) {
  GpuAtlasPage *p = page_at(atlas, kind, index);
  invalidate_page(atlas, kind, index);
  skyline_init(&p->skyline, p->width, p->height);
  p->last_used_frame = 0;
  p->entries = 0;
  p->dirty.w = 0;
  p->dirty.h = 0;
  atlas->evictions++;
}

static void dirty_union(GpuAtlasPage *p, int x, int y, int w, int h) {
  if (p->dirty.w <= 0 || p->dirty.h <= 0) {
    p->dirty.x = x;
    p->dirty.y = y;
    p->dirty.w = w;
    p->dirty.h = h;
    return;
  }
  int x0 = p->dirty.x < x ? p->dirty.x : x;
  int y0 = p->dirty.y < y ? p->dirty.y : y;
  int x1 = p->dirty.x + p->dirty.w > x + w ? p->dirty.x + p->dirty.w : x + w;
  int y1 = p->dirty.y + p->dirty.h > y + h ? p->dirty.y + p->dirty.h : y + h;
  p->dirty.x = x0;
  p->dirty.y = y0;
  p->dirty.w = x1 - x0;
  p->dirty.h = y1 - y0;
}

// --- Hash table --------------------------------------------------------------

static GpuAtlasEntry *find_entry(GpuAtlas *atlas, const GpuGlyphKey *key, int *out_slot) {
  uint32_t at = key_hash(key) & (GPU_ATLAS_MAX_ENTRIES - 1);
  for (int probe = 0; probe < 32; probe++, at = (at + 1) & (GPU_ATLAS_MAX_ENTRIES - 1)) {
    GpuAtlasEntry *e = &atlas->entries[at];
    if (!e->used) {
      if (out_slot != NULL) *out_slot = (int)at;
      return NULL;
    }
    if (key_equal(&e->key, key)) {
      if (out_slot != NULL) *out_slot = (int)at;
      return e;
    }
  }
  if (out_slot != NULL) *out_slot = -1;
  return NULL;
}

/** Empties the table. The pages keep their packed glyphs; they are looked up afresh. */
static void clear_entries(GpuAtlas *atlas) {
  memset(atlas->entries, 0, sizeof(atlas->entries));
  atlas->entry_count = 0;
}

static GpuAtlasHit hit_for(GpuAtlasEntry *e, GpuAtlasPage *p) {
  GpuAtlasHit hit;
  memset(&hit, 0, sizeof(hit));
  hit.status = GPU_ATLAS_OK;
  hit.kind = e->is_color ? GPU_ATLAS_COLOR : GPU_ATLAS_MONO;
  hit.page = (uint8_t)e->page;
  hit.uv[0] = (float)e->x / (float)p->width;
  hit.uv[1] = (float)e->y / (float)p->height;
  hit.uv[2] = (float)(e->x + e->w) / (float)p->width;
  hit.uv[3] = (float)(e->y + e->h) / (float)p->height;
  hit.w = e->w;
  hit.h = e->h;
  hit.x0 = e->x0;
  hit.y_top = e->y_top;
  return hit;
}

static GpuAtlasHit empty_hit(int status) {
  GpuAtlasHit hit;
  memset(&hit, 0, sizeof(hit));
  hit.status = status;
  return hit;
}

// --- Public API --------------------------------------------------------------

void gpu_atlas_init(GpuAtlas *atlas) {
  memset(atlas, 0, sizeof(*atlas));
  atlas->completed = 0;
  atlas->frame = 1;
}

void gpu_atlas_free(GpuAtlas *atlas) {
  for (int i = 0; i < atlas->mono_count; i++) free_page(&atlas->mono[i]);
  for (int i = 0; i < atlas->color_count; i++) free_page(&atlas->color[i]);
  memset(atlas, 0, sizeof(*atlas));
}

void gpu_atlas_begin_frame(GpuAtlas *atlas, uint64_t seq) {
  atlas->frame = seq > atlas->frame ? seq : atlas->frame + 1;
}

void gpu_atlas_completed(GpuAtlas *atlas, uint64_t seq) {
  if (seq > atlas->completed) atlas->completed = seq;
}

int gpu_atlas_pixel_size(int kind) { return pixel_size(kind); }

uint8_t *gpu_atlas_page_pixels(GpuAtlas *atlas, int kind, int page) {
  if (page < 0 || page >= page_count(atlas, kind)) return NULL;
  return page_at(atlas, kind, page)->pixels;
}

void gpu_atlas_page_dims(const GpuAtlas *atlas, int kind, int page, int *w, int *h) {
  if (page < 0 || page >= page_count((GpuAtlas *)atlas, kind)) return;
  const GpuAtlasPage *p = page_at((GpuAtlas *)atlas, kind, page);
  if (w != NULL) *w = p->width;
  if (h != NULL) *h = p->height;
}

void gpu_atlas_uploaded(GpuAtlas *atlas, int kind, int page) {
  if (page < 0 || page >= page_count(atlas, kind)) return;
  GpuAtlasPage *p = page_at(atlas, kind, page);
  if (p->dirty.w > 0 && p->dirty.h > 0) return; // an upload still pending keeps them
  // The host does not call this yet: a later upload's dirty rect can span from a new glyph to
  // another new one across rects that only the texture holds, and the re-made zeroed buffer
  // would erase those. Dropping the pixels needs each upload to carry only the rects packed
  // since the last one; until then the page keeps its CPU copy.
  free(p->pixels);
  p->pixels = NULL;
}

/** A page's pixels, made zeroed when the page has none: its earlier glyphs live only in the
 *  page's texture now, and a new glyph writes just its own rectangle. */
static uint8_t *page_pixels(GpuAtlasPage *p) {
  if (p->pixels == NULL && p->width > 0 && p->height > 0) {
    int px = p->kind == GPU_ATLAS_COLOR ? 4 : 1;
    p->pixels = (uint8_t *)calloc((size_t)p->width * (size_t)p->height, (size_t)px);
  }
  return p->pixels;
}

int gpu_atlas_take_upload(GpuAtlas *atlas, int kind, int page, GpuAtlasRect *rect,
                          const uint8_t **pixels, size_t *stride) {
  if (page < 0 || page >= page_count(atlas, kind)) return 0;
  GpuAtlasPage *p = page_at(atlas, kind, page);
  if (p->dirty.w <= 0 || p->dirty.h <= 0) return 0;
  *rect = p->dirty;
  *pixels = p->pixels;
  *stride = (size_t)p->width * (size_t)pixel_size(kind);
  p->dirty.w = 0;
  p->dirty.h = 0;
  return 1;
}

/** Reserves a bitmap on a page of `kind`, resetting a GPU-finished page or opening a new one when
 *  needed. Answers 0 when every page is in flight, with the oldest frame to wait for. */
static int reserve(GpuAtlas *atlas, int kind, int w, int h, int *out_page, int *out_x, int *out_y,
                   uint64_t *out_wait) {
  int count = page_count(atlas, kind);
  for (int i = 0; i < count; i++) {
    GpuAtlasPage *p = page_at(atlas, kind, i);
    if (skyline_pack(&p->skyline, w, h, out_x, out_y)) {
      *out_page = i;
      return 1;
    }
  }
  for (int i = 0; i < count; i++) {
    GpuAtlasPage *p = page_at(atlas, kind, i);
    if (p->last_used_frame <= atlas->completed) {
      reset_page(atlas, kind, i);
      if (skyline_pack(&p->skyline, w, h, out_x, out_y)) {
        *out_page = i;
        return 1;
      }
    }
  }
  int max = kind == GPU_ATLAS_COLOR ? GPU_ATLAS_COLOR_MAX_PAGES : GPU_ATLAS_MONO_MAX_PAGES;
  if (count < max) {
    int added = add_page(atlas, kind);
    if (added >= 0) {
      GpuAtlasPage *p = page_at(atlas, kind, added);
      if (skyline_pack(&p->skyline, w, h, out_x, out_y)) {
        *out_page = added;
        return 1;
      }
    }
  }
  uint64_t oldest = UINT64_MAX;
  for (int i = 0; i < count; i++) {
    GpuAtlasPage *p = page_at(atlas, kind, i);
    if (p->last_used_frame < atlas->frame && p->last_used_frame < oldest)
      oldest = p->last_used_frame;
  }
  if (oldest == UINT64_MAX) {
    for (int i = 0; i < count; i++) {
      GpuAtlasPage *p = page_at(atlas, kind, i);
      if (p->last_used_frame < oldest) oldest = p->last_used_frame;
    }
  }
  *out_wait = oldest;
  return 0;
}

GpuAtlasHit gpu_atlas_glyph(GpuAtlas *atlas, const GpuGlyphKey *key,
                            const GpuGlyphRasterizer *rasterizer) {
  int slot = -1;
  GpuAtlasEntry *found = find_entry(atlas, key, &slot);
  int kind = (key->flags & GPU_GLYPH_COLOR) ? GPU_ATLAS_COLOR : GPU_ATLAS_MONO;
  if (found != NULL) {
    GpuAtlasPage *p = page_at(atlas, kind, found->page);
    p->last_used_frame = atlas->frame;
    found->stamp = ++atlas->stamp;
    return hit_for(found, p);
  }
  atlas->misses++;
  GpuGlyphBox box;
  memset(&box, 0, sizeof(box));
  if (rasterizer == NULL || rasterizer->measure == NULL ||
      !rasterizer->measure(rasterizer->ctx, key, &box) || box.w <= 0 || box.h <= 0) {
    return empty_hit(GPU_ATLAS_EMPTY);
  }
  int w = box.w + 2 * GPU_ATLAS_GUTTER;
  int h = box.h + 2 * GPU_ATLAS_GUTTER;
  if (w > GPU_ATLAS_MAX_GLYPH || h > GPU_ATLAS_MAX_GLYPH) return empty_hit(GPU_ATLAS_TOO_LARGE);
  if (atlas->entry_count >= GPU_ATLAS_MAX_ENTRIES - GPU_ATLAS_MAX_ENTRIES / 8) clear_entries(atlas);
  int page = -1, x = 0, y = 0;
  uint64_t wait_frame = 0;
  if (!reserve(atlas, kind, w, h, &page, &x, &y, &wait_frame)) {
    GpuAtlasHit hit = empty_hit(GPU_ATLAS_WAIT);
    hit.wait_frame = wait_frame;
    return hit;
  }
  if (slot < 0) find_entry(atlas, key, &slot);
  if (slot < 0) return empty_hit(GPU_ATLAS_FULL);
  GpuAtlasPage *p = page_at(atlas, kind, page);
  size_t stride = (size_t)p->width * (size_t)pixel_size(kind);
  uint8_t *base = page_pixels(p);
  if (base == NULL) return empty_hit(GPU_ATLAS_FULL);
  uint8_t *dst = base + (size_t)y * stride + (size_t)x * (size_t)pixel_size(kind);
  for (int row = 0; row < h; row++) {
    memset(dst + (size_t)row * stride, 0, (size_t)w * (size_t)pixel_size(kind));
  }
  if (rasterizer->rasterize != NULL) {
    rasterizer->rasterize(rasterizer->ctx, key, &box, dst, stride);
  }
  GpuAtlasEntry *e = &atlas->entries[slot];
  memset(e, 0, sizeof(*e));
  e->key = *key;
  e->page = (uint16_t)page;
  e->x = (uint16_t)x;
  e->y = (uint16_t)y;
  e->w = (uint16_t)w;
  e->h = (uint16_t)h;
  e->x0 = (int16_t)box.x0;
  e->y_top = (int16_t)box.y_top;
  e->used = 1;
  e->is_color = (uint8_t)kind;
  e->stamp = ++atlas->stamp;
  atlas->entry_count++;
  p->entries++;
  p->last_used_frame = atlas->frame;
  dirty_union(p, x, y, w, h);
  return hit_for(e, p);
}
