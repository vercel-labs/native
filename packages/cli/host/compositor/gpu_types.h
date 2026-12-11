// The GPU rasterizer's shared instance layouts: one header for the C host and the Metal shaders,
// so the bytes the host writes are the bytes the shaders read.
//
// Layout rules (they are enforced below, not just described):
// - Every struct has a size that is a multiple of 16 and is declared with 16-byte alignment. The
//   frame ring bump-allocates at 16-byte offsets, so an instance array starts where both sides
//   expect it.
// - Fields are scalar arrays (float[N], not float4/float2) in C *and* in MSL. MSL's float4 has
//   16-byte alignment while a C float[4] has 4, so declaring one side as float4 and the other as
//   float[4] moves every following field. GpuTransform is the case that matters: its inverse
//   linear part starts at byte 24, which a float4 cannot be.
// - Static asserts check sizeof on both sides and the C offsets of GpuTransform's fields.
//
// Later stages add primitive kinds; this header holds all six now so their builders share one
// layout from the start. Stage A fills only GpuQuad and GpuImage.

#ifndef NATIVE_GPU_TYPES_H
#define NATIVE_GPU_TYPES_H

#ifdef __SLANG__
// Slang has no C typedefs and spells a struct declaration through a typedef as a conflict, so the
// shared layouts reach it as `struct name_s` behind a typealias. Its static_assert has no sizeof,
// and the C offsets below are checked by the compiler's own static asserts.
typealias gpu_u32 = uint;
typealias gpu_u8 = uint8_t;
#define GPU_STATIC_ASSERT(cond, msg)
#elif defined(__METAL_VERSION__)
#include <metal_stdlib>
using namespace metal;
typedef unsigned int gpu_u32;
typedef unsigned char gpu_u8;
#define GPU_STATIC_ASSERT(cond, msg) static_assert(cond, msg)
#else
#include <stddef.h>
#include <stdint.h>
typedef uint32_t gpu_u32;
typedef uint8_t gpu_u8;
#define GPU_STATIC_ASSERT(cond, msg) _Static_assert(cond, msg)
#endif

#ifdef __SLANG__
#define GPU_STRUCT(name) struct name##_s
#elif defined(_MSC_VER)
#define GPU_STRUCT(name) __declspec(align(16)) struct name
#elif defined(__cplusplus)
#define GPU_STRUCT(name) struct alignas(16) name
#else
#define GPU_STRUCT(name) struct __attribute__((aligned(16))) name
#endif

/** Triple-buffered frame ring: one slot may be sampled while the next is encoded. */
#define GPU_RING_SLOTS 3
/** A ring slot starts at 256 KB and doubles, up to 32 MB, only when a frame outgrows it: a
 *  small page should not pay for two megabytes a slot before its first frame. */
#define GPU_RING_INITIAL_BYTES (256u * 1024u)
#define GPU_RING_MAX_BYTES (32u * 1024u * 1024u)

/** GpuTransform.flags */
enum {
  GPU_XFORM_AXIS_ALIGNED = 1u << 0,         // b == 0 && c == 0
  GPU_XFORM_HAS_NON_SCROLL_TRANSFORM = 1u << 1, // snapping uses the device grid
};

/** GpuClip.curve0_mode / curve1_mode */
enum {
  GPU_CLIP_CURVE_NONE = 0,
  GPU_CLIP_CURVE_ROUNDED_RECT = 1,
  GPU_CLIP_CURVE_ELLIPSE = 2,
  GPU_CLIP_CURVE_ROTATED_RECT = 3,
};

/** GpuQuad.flags */
enum {
  GPU_QUAD_RING = 1u << 0,        // draw the border/ring between border_w and the inner edge
  GPU_QUAD_DASHED = 1u << 1,      // border_w.x = dash period, border_w.y = dash on length
  GPU_QUAD_ELLIPTICAL = 1u << 2,  // radii are rx, ry pairs, not circular
  GPU_QUAD_AXIS_FAST = 1u << 3,   // box is axis-aligned in device space (exact rect coverage)
};

/** GpuShadow.flags */
enum {
  GPU_SHADOW_INSET = 1u << 0,
  GPU_SHADOW_ELLIPTICAL = 1u << 1,
  GPU_SHADOW_HARD_SNAPPED = 1u << 2,
};

/** GpuGlyph.flags */
enum {
  GPU_GLYPH_PAGE_SHIFT = 0,
  GPU_GLYPH_PAGE_MASK = 0xffu,
  GPU_GLYPH_IS_COLOR = 1u << 8,
  GPU_GLYPH_APPLY_GAMMA = 1u << 9,
};

/** GpuImage.flags. The low four values match the compositor's MT_SAMPLE_* bits; FLIP_Y and
 *  BGRA_SWIZZLE are rasterizer bits that must not collide with MT_SAMPLE_TRACKED (1 << 3). */
enum {
  GPU_IMAGE_PREMULTIPLY = 1u << 0, // texels are straight alpha
  GPU_IMAGE_OPAQUE = 1u << 1,      // ignore the alpha channel
  GPU_IMAGE_LINEAR = 1u << 2,      // sample with linear filtering
  GPU_IMAGE_TRACKED = 1u << 3,     // the host writes this texture itself
  GPU_IMAGE_FLIP_Y = 1u << 4,
  GPU_IMAGE_BGRA_SWIZZLE = 1u << 5,
  // image-rendering: pixelated / crisp-edges: sample the nearest texel even when the quad scales
  // (Stage E). NEAREST overrides LINEAR when both are present.
  GPU_IMAGE_NEAREST = 1u << 6,
};

/** GpuGradient.kind */
enum {
  GPU_GRADIENT_LINEAR = 0,
  GPU_GRADIENT_RADIAL = 1,
  GPU_GRADIENT_CONIC = 2,
};

/** One draw kind in a frame's run-length batch list. */
typedef enum {
  GPU_BATCH_QUAD = 0,
  GPU_BATCH_SHADOW = 1,
  GPU_BATCH_GRADIENT = 2,
  GPU_BATCH_GLYPH_MONO = 3,
  GPU_BATCH_GLYPH_COLOR = 4,
  GPU_BATCH_IMAGE = 5,
  GPU_BATCH_PATH = 6,
  GPU_BATCH_STENCIL_PUSH = 7,
  GPU_BATCH_STENCIL_POP = 8,
  GPU_BATCH_BACKDROP_BLUR = 9,
  GPU_BATCH_POLY = 10,
  /** An opacity group rendered offscreen and composited back at its alpha. */
  GPU_BATCH_EFFECT_BLUR = 11,
  /** A mask group: content rendered offscreen and composited through the mask image's alpha. */
  GPU_BATCH_MASK = 12,
} GpuBatchKind;

/** Indirection table 0: an active 2D affine map (local -> device) and its inverse. Slot 0 is the
 *  uniform device scale (a = d = scale, b = c = tx = ty = 0). */
typedef GPU_STRUCT(GpuTransform) {
  float m[4];     // a, b, c, d: dev.x = a*x + c*y + tx; dev.y = b*x + d*y + ty
  float t[2];     // tx, ty
  float inv[4];   // inverse linear part (device -> local)
  float inv_t[2]; // inverse translation
  float scale;    // sqrt(|det(m)|): device pixels per local unit for SDF widths
  gpu_u32 flags;  // GPU_XFORM_*
  float _pad[2];
} GpuTransform;

/** Indirection table 1: the active clip state in device pixels. A rect clip is the intersection
 *  of every rect clip; up to two nested curved clips are evaluated analytically per fragment. */
typedef GPU_STRUCT(GpuClip) {
  float rect[4];        // x0, y0, x1, y1 in device pixels
  float curve0_box[4];  // x, y, w, h; w <= 0 means unused. For an ellipse, its bounding box.
  float curve0_r0[4];   // rounded rect: tlx, tly, trx, try; ellipse: cx, cy, rx, ry
  float curve0_r1[4];   // rounded rect: brx, bry, blx, bly
  float curve1_box[4];
  float curve1_r0[4];
  float curve1_r1[4];
  gpu_u32 curve0_mode;  // GPU_CLIP_CURVE_*
  gpu_u32 curve1_mode;
  gpu_u32 _pad[2];
} GpuClip;

/** Primitive 1: solid fills, rounded rects, borders, rings and decoration lines. Stage A emits
 *  only solid, axis-aligned fills (radii zero, flags AXIS_FAST) and solid decoration lines. */
typedef GPU_STRUCT(GpuQuad) {
  float box[4];          // x, y, w, h in local space, pre-snapped where CSS snaps
  float radii0[4];       // tlx, tly, trx, try
  float radii1[4];       // brx, bry, blx, bly
  float fill_color[4];   // premultiplied RGBA
  float border_color[4]; // premultiplied RGBA (used when GPU_QUAD_RING)
  float border_w[4];     // top, right, bottom, left; or uniform in .x; dash period/on in .xy
  gpu_u32 xform_id;
  gpu_u32 clip_id;
  gpu_u32 flags;         // GPU_QUAD_*
  float _pad;
} GpuQuad;

/** Primitive 2: outer and inset box shadows. */
typedef GPU_STRUCT(GpuShadow) {
  float cast_box[4];
  float cast_r0[4];
  float cast_r1[4];
  float clip_box[4];
  float clip_r0[4];
  float clip_r1[4];
  float color[4];
  float sigma;      // Gaussian sigma in local units (blur * 0.5); 0 for a hard shadow
  gpu_u32 xform_id;
  gpu_u32 clip_id;
  gpu_u32 flags;    // GPU_SHADOW_*
} GpuShadow;

/** Primitive 3: one atlas glyph. Compact for dense text. */
typedef GPU_STRUCT(GpuGlyph) {
  float pos_size[4];    // device (or local) x, y, w, h
  float uv_rect[4];     // normalized u0, v0, u1, v1
  gpu_u32 color_rgba8;  // premultiplied RGBA8
  gpu_u32 xform_id;     // 0: screen-aligned device pixels
  gpu_u32 clip_id;
  gpu_u32 flags;        // GPU_GLYPH_*
} GpuGlyph;

/** Primitive 4: images, 2D canvases, WebGL IOSurfaces, video frames, fallback spans, offscreen
 *  targets. */
typedef GPU_STRUCT(GpuImage) {
  float dst_box[4]; // x, y, w, h in local space
  float src_uv[4];  // normalized u0, v0, u1, v1
  float uv_clamp[4];// half-texel-inset clamp for sliced images
  float tint[4];    // premultiplied multiplier (alpha, alpha, alpha, alpha for plain opacity)
  gpu_u32 texture_id;
  gpu_u32 xform_id;
  gpu_u32 clip_id;
  gpu_u32 flags;    // GPU_IMAGE_*
} GpuImage;

/** An opacity group: the content is a scene of its own, rendered into a texture of the group's
 *  box and composited back at `alpha`. */
typedef GPU_STRUCT(GpuEffect) {
  float box[4];    // device-space x, y, w, h of the group's box
  float sigma;     // blur sigma in device pixels (0 for an opacity group)
  gpu_u32 flags;   // GPU_EFFECT_*
  gpu_u32 scene;   // index of the group's sub-scene
  float alpha;     // the alpha the result composites with
  gpu_u32 clip_id; // the clip the group composites inside
  float _pad[2];
} GpuEffect;

/** A masked group: the mask image and the content are scenes of their own, rendered into
 *  textures of the mask's device box and composited as a single quad. */
typedef GPU_STRUCT(GpuMask) {
  float box[4];    // device-space x, y, w, h of the mask's box
  float alpha;     // the alpha the masked result composites with
  gpu_u32 flags;   // GPU_MASK_*
  gpu_u32 mask_scene;    // sub-scene for the mask image
  gpu_u32 content_scene; // sub-scene for the content
  float radius[4]; // the rounded corners the group sits inside, in device pixels
  gpu_u32 clip_id; // the clip the group composites inside
  float _pad;
} GpuMask;

/** Primitive 5: linear, radial and conic gradients. */
typedef GPU_STRUCT(GpuGradient) {
  float box[4];
  float geom[4];    // linear x0,y0,x1,y1; radial cx,cy,rx,ry; conic cx,cy,angle,0
  gpu_u32 stop_offset;
  gpu_u32 stop_count;
  gpu_u32 kind;     // GPU_GRADIENT_*
  float alpha;
  gpu_u32 xform_id;
  gpu_u32 clip_id;
  gpu_u32 _pad[2];
} GpuGradient;

/** One gradient stop; arrays of these live in the frame ring behind GpuGradient.stop_offset. */
typedef GPU_STRUCT(GpuGradientStop) {
  float color[4]; // straight sRGB RGBA
  float pos;      // 0..1
  float _pad[2];
} GpuGradientStop;

/** Primitive 6: one ear-clipped polygon vertex (CMD_POLY). */
typedef GPU_STRUCT(GpuPathVertex) {
  float pos[2];
  gpu_u32 color_rgba8;
  gpu_u32 xform_id;
  gpu_u32 clip_id;
  gpu_u32 _pad[3];
} GpuPathVertex;

/** Primitive 7: one convex filled subpath (CMD_POLY). Stage B: a border side's mitered quad or a
 *  path subpath is one instance whose fragment computes the exact pixel coverage; convex subpaths
 *  that do not touch composite as a union because a pixel lies inside at most one. */
typedef GPU_STRUCT(GpuPoly) {
  float pos[8][2];    // up to 8 convex vertices in local space, either winding
  float color[4];     // premultiplied RGBA
  gpu_u32 count;      // 3..8 vertices
  gpu_u32 xform_id;
  gpu_u32 clip_id;
  gpu_u32 flags;
} GpuPoly;

/** One run of adjacent primitives that share a binding. byte_offset is a 16-byte-aligned offset
 *  in the current frame ring slot. */
typedef GPU_STRUCT(GpuBatch) {
  gpu_u32 kind;        // GpuBatchKind
  gpu_u32 texture_id;  // atlas page, image texture, or 0xffffffff
  gpu_u32 stencil_ref;
  gpu_u32 blend_mode;  // 0: premultiplied source-over, 1: replace
  gpu_u32 byte_offset;
  gpu_u32 count;       // instances, or vertices for GPU_BATCH_PATH
  float bbox[4];       // device x0, y0, x1, y1
} GpuBatch;

GPU_STATIC_ASSERT(sizeof(GpuTransform) == 64, "GpuTransform must be 64 bytes");
GPU_STATIC_ASSERT(sizeof(GpuClip) == 128, "GpuClip must be 128 bytes");
GPU_STATIC_ASSERT(sizeof(GpuQuad) == 112, "GpuQuad must be 112 bytes");
GPU_STATIC_ASSERT(sizeof(GpuShadow) == 128, "GpuShadow must be 128 bytes");
GPU_STATIC_ASSERT(sizeof(GpuGlyph) == 48, "GpuGlyph must be 48 bytes");
GPU_STATIC_ASSERT(sizeof(GpuImage) == 80, "GpuImage must be 80 bytes");
GPU_STATIC_ASSERT(sizeof(GpuGradient) == 64, "GpuGradient must be 64 bytes");
GPU_STATIC_ASSERT(sizeof(GpuGradientStop) == 32, "GpuGradientStop must be 32 bytes");
GPU_STATIC_ASSERT(sizeof(GpuPathVertex) == 32, "GpuPathVertex must be 32 bytes");
GPU_STATIC_ASSERT(sizeof(GpuPoly) == 96, "GpuPoly must be 96 bytes");
GPU_STATIC_ASSERT(sizeof(GpuBatch) == 48, "GpuBatch must be 48 bytes");

#if !defined(__METAL_VERSION__) && !defined(__SLANG__)
// The one struct whose scalar-array layout a float4 would break.
GPU_STATIC_ASSERT(offsetof(struct GpuTransform, m) == 0, "GpuTransform.m must start at 0");
GPU_STATIC_ASSERT(offsetof(struct GpuTransform, t) == 16, "GpuTransform.t must start at 16");
GPU_STATIC_ASSERT(offsetof(struct GpuTransform, inv) == 24, "GpuTransform.inv must start at 24");
GPU_STATIC_ASSERT(offsetof(struct GpuTransform, inv_t) == 40, "GpuTransform.inv_t must start at 40");
GPU_STATIC_ASSERT(offsetof(struct GpuTransform, scale) == 48, "GpuTransform.scale must start at 48");
GPU_STATIC_ASSERT(offsetof(struct GpuTransform, flags) == 52, "GpuTransform.flags must start at 52");
GPU_STATIC_ASSERT(offsetof(struct GpuQuad, xform_id) == 96, "GpuQuad.xform_id must start at 96");
GPU_STATIC_ASSERT(offsetof(struct GpuImage, texture_id) == 64, "GpuImage.texture_id must start at 64");
#endif

#endif
