// The compositor's pipelines: every layer is a textured quad drawn with quad_vertex and
// quad_fragment, and a 2D canvas's fills can be drawn with sdf_vertex and sdf_fragment, which work
// out each edge's coverage from the shape instead of sampling it. The build compiles this file into
// the metallib the app carries, so a launch never compiles it.
#include <metal_stdlib>
using namespace metal;
#include "gpu_types.h"

struct Uniforms {
  float4x4 m;
  float4 params;
  float2 view;
  float2 flags; // MT_SAMPLE_* bits (metal.m), then unused
  float4 tint;
  float4 blur; // the blur pass: 1 along y (0 along x), the tap count, then unused
  // The blur pass's kernel, centre first: the weight of the tap i texels from the centre, filled
  // by the host so the shader never recomputes a Gaussian for every pixel. A tap reach past 128
  // texels is not used: the host keeps the CPU kernel for those.
  float w[129];
};
struct VOut { float4 pos [[position]]; float2 uv; };

vertex VOut quad_vertex(uint vid [[vertex_id]], constant Uniforms &u [[buffer(0)]]) {
  float2 c = float2((vid & 1) ? 1.0f : 0.0f, (vid & 2) ? 1.0f : 0.0f);
  float2 src = float2(c.x * u.params.y, c.y * u.params.z);
  float4 d = u.m * float4(src, 0.0f, 1.0f);
  VOut o;
  o.pos = float4(d.x / u.view.x * 2.0f - 1.0f, 1.0f - d.y / u.view.y * 2.0f, 0.0, 1.0);
  o.uv = c;
  return o;
}

fragment float4 quad_fragment(VOut in [[stage_in]], texture2d<float> tex [[texture(0)]],
                              constant Uniforms &u [[buffer(0)]]) {
  constexpr sampler s(coord::normalized, filter::nearest, address::clamp_to_edge);
  if (u.params.w > 0.0f) {
    float2 size = float2(u.params.y, u.params.z);
    float2 p = in.uv * size;
    float2 q = abs(p - size * 0.5f) - (size * 0.5f - u.params.w);
    if (max(q.x, q.y) > 0.0f) discard_fragment();
  }
  constexpr sampler lin(coord::normalized, filter::linear, address::clamp_to_edge);
  uint f = uint(u.flags.x);
  // A quad that scales or turns its texels filters between them (MT_SAMPLE_LINEAR).
  float4 c = (f & 4u) != 0u ? tex.sample(lin, in.uv) : tex.sample(s, in.uv);
  // A WebGL buffer holds straight colour (MT_SAMPLE_PREMULTIPLY), and one without `alpha` is
  // opaque whatever its alpha channel says (MT_SAMPLE_OPAQUE).
  if ((f & 2u) != 0u) c.a = 1.0f;
  if ((f & 1u) != 0u) c.rgb *= c.a;
  return float4(c.rgb * u.tint.rgb, c.a * u.tint.a) * u.params.x;
}

// A mask the compositor split: the content's texels cut by the mask image's alpha, both sampled at
// the same point of the same rect. The content is premultiplied, so scaling every channel by the
// coverage is what the CPU path's per-channel multiply does.
fragment float4 quad_mask_fragment(VOut in [[stage_in]], texture2d<float> content [[texture(0)]],
                                   texture2d<float> mask [[texture(1)]],
                                   constant Uniforms &u [[buffer(0)]]) {
  constexpr sampler s(coord::normalized, filter::nearest, address::clamp_to_edge);
  float4 c = content.sample(s, in.uv);
  float a = mask.sample(s, in.uv).a;
  return c * a * u.params.x;
}

// A separable Gaussian blur: run it twice, once along x and once along y, with `flags.x/y` the
// direction and `flags.z` the tap count, `params.w` the sigma in texels. It is the pass a blurred
// line or a blurred backdrop runs on the GPU instead of three box passes over the CPU bitmap.
fragment float4 blur_fragment(VOut in [[stage_in]], texture2d<float> tex [[texture(0)]],
                              constant Uniforms &u [[buffer(0)]]) {
  constexpr sampler lin(coord::normalized, filter::linear, address::clamp_to_edge);  float2 texel = float2(1.0f / max(u.params.y, 1.0f), 1.0f / max(u.params.z, 1.0f));
  float2 dir = float2(1.0f - u.blur.x, u.blur.x);
  int taps = (int)u.blur.y;
  if (taps < 1) return tex.sample(lin, in.uv);
  // The kernel is symmetric and comes from the host: one fetch per tap either side, weighted.
  float4 sum = tex.sample(lin, in.uv) * u.w[0];
  float wsum = u.w[0];
  for (int i = 1; i <= taps; i++) {
    float w = u.w[i];
    sum += tex.sample(lin, in.uv + dir * texel * float(i)) * w;
    sum += tex.sample(lin, in.uv - dir * texel * float(i)) * w;
    wsum += 2.0f * w;
  }
  return sum / wsum;
}

// The same Gaussian for a filtered group's own layer: outside the layer is transparent, as the
// CG filter bitmap is, so a blur at the edge fades instead of extending the last row outward.
fragment float4 blur_group_fragment(VOut in [[stage_in]], texture2d<float> tex [[texture(0)]],
                                    constant Uniforms &u [[buffer(0)]]) {
  constexpr sampler lin(coord::normalized, filter::linear, address::clamp_to_zero);
  float2 texel = float2(1.0f / max(u.params.y, 1.0f), 1.0f / max(u.params.z, 1.0f));
  float2 dir = float2(1.0f - u.blur.x, u.blur.x);
  int taps = (int)u.blur.y;
  if (taps < 1) return tex.sample(lin, in.uv);
  // The kernel is symmetric and comes from the host: one fetch per tap either side, weighted.
  float4 sum = tex.sample(lin, in.uv) * u.w[0];
  float wsum = u.w[0];
  for (int i = 1; i <= taps; i++) {
    float w = u.w[i];
    sum += tex.sample(lin, in.uv + dir * texel * float(i)) * w;
    sum += tex.sample(lin, in.uv - dir * texel * float(i)) * w;
    wsum += 2.0f * w;
  }
  return sum / wsum;
}

// A backdrop filter's colour change: the 4x5 matrix CSS filters are defined as, on straight
// colour, with the offsets already scaled to 0..1. The backdrop itself has been blurred into the
// texture already; this draws it over the box with that change and the element's corner shape.
struct BackdropColor {
  float4 row0;
  float4 row1;
  float4 row2;
  float4 row3;
  float4 off;
  // The clips the chunk sits inside that round their corners, in the blurred texture's texels: x,
  // y, w, h, then the radius along each axis. A box of no width or height is unused.
  float4 clipBox[4];
  float4 clipRadii[4];
};

fragment float4 backdrop_fragment(VOut in [[stage_in]], texture2d<float> tex [[texture(0)]],
                                  constant Uniforms &u [[buffer(0)]],
                                  constant BackdropColor &cm [[buffer(1)]]) {
  constexpr sampler lin(coord::normalized, filter::linear, address::clamp_to_edge);
  float2 size = float2(u.params.y, u.params.z);
  if (u.params.w > 0.0f) {
    float2 p = in.uv * size;
    // The corner radius is measured in the blurred texture's texels, and the box is not square
    // there, so each axis has its own: params.w along x, flags.x along y.
    float2 r = float2(u.params.w, u.flags.x > 0.0f ? u.flags.x : u.params.w);
    // CSS clamps a radius to half the box on each axis. Without the clamp a radius larger than a
    // side leaves that side's term positive across the whole box, and the test below discards
    // strips along the two edges the radius does not fit instead of just the corners.
    r = min(r, size * 0.5f);
    float2 q = abs(p - size * 0.5f) - (size * 0.5f - r);
    float2 qn = q / r;
    if (max(qn.x, qn.y) > 0.0f && length(max(qn, 0.0f)) > 1.0f) discard_fragment();
  }
  // The rounded clips around the element cut the filtered pixels too: an overflow box with a
  // border radius keeps its content, and the blur drawn under it, out of its corners.
  for (int i = 0; i < 4; i++) {
    float2 box = cm.clipBox[i].zw;
    if (box.x <= 0.0f || box.y <= 0.0f) continue;
    float2 local = in.uv * size - cm.clipBox[i].xy;
    if (local.x < 0.0f || local.y < 0.0f || local.x > box.x || local.y > box.y) discard_fragment();
    float2 rr = min(float2(cm.clipRadii[i].x, cm.clipRadii[i].y), box * 0.5f);
    if (rr.x <= 0.0f || rr.y <= 0.0f) continue;
    float2 q = abs(local - box * 0.5f) - (box * 0.5f - rr);
    float2 qn = q / rr;
    if (max(qn.x, qn.y) > 0.0f && length(max(qn, 0.0f)) > 1.0f) discard_fragment();
  }
  float4 c = tex.sample(lin, in.uv);
  // The matrices are defined on straight colour; a transparent pixel keeps its alpha.
  if (c.a <= 0.0f) return float4(0.0f);
  float3 s = c.rgb / c.a;
  float4 o;
  o.x = dot(cm.row0.xyz, s) + cm.row0.w * c.a + cm.off.x;
  o.y = dot(cm.row1.xyz, s) + cm.row1.w * c.a + cm.off.y;
  o.z = dot(cm.row2.xyz, s) + cm.row2.w * c.a + cm.off.z;
  o.w = dot(cm.row3.xyz, s) + cm.row3.w * c.a + cm.off.w;
  o = clamp(o, 0.0f, 1.0f);
  return float4(o.rgb * o.a, o.a) * u.tint * u.params.x;
}
// A canvas fill an implicit shape describes: a rect or an oval. The host sends one per shape in one
// vertex buffer, and each shape is a quad over its device-space bounds, padded by a pixel and a
// half so the edge's coverage ramp has room. The fragment converts the interpolated local point to
// a distance in device pixels and turns that into coverage, which is smooth at any fractional
// position without multisampling.
struct SdfShape {
  float4 m;      // a, b, c, d: local x, local y -> device x = a*x + c*y + tx, y = b*x + d*y + ty
  float4 origin; // tx, ty, kind (1 rect, 2 oval), unused
  float4 box;    // x, y, w, h in local space
  float4 radii;  // oval: rx, ry; rect: unused
  float4 color;  // premultiplied
};

struct SdfOut { float4 pos [[position]]; float2 local; uint which [[flat]]; };

static float2 sdf_device(const device SdfShape &s, float2 p) {
  return float2(s.m.x * p.x + s.m.z * p.y + s.origin.x,
                s.m.y * p.x + s.m.w * p.y + s.origin.y);
}

vertex SdfOut sdf_vertex(uint vid [[vertex_id]], const device SdfShape *shapes [[buffer(0)]],
                         constant float2 &view [[buffer(1)]]) {
  uint which = vid / 6u;
  const device SdfShape &s = shapes[which];
  // Two triangles for the shape's quad: (0,0) (1,0) (1,1), then (0,0) (1,1) (0,1).
  uint k = vid % 6u;
  float2 corner = float2((k == 1u || k == 2u || k == 4u) ? 1.0f : 0.0f,
                         (k == 2u || k == 4u || k == 5u) ? 1.0f : 0.0f);
  float2 q00 = sdf_device(s, s.box.xy);
  float2 q10 = sdf_device(s, s.box.xy + float2(s.box.z, 0.0f));
  float2 q11 = sdf_device(s, s.box.xy + s.box.zw);
  float2 q01 = sdf_device(s, s.box.xy + float2(0.0f, s.box.w));
  float2 lo = min(min(q00, q10), min(q11, q01)) - 1.5f;
  float2 hi = max(max(q00, q10), max(q11, q01)) + 1.5f;
  float2 q = float2(corner.x > 0.5f ? hi.x : lo.x, corner.y > 0.5f ? hi.y : lo.y);
  SdfOut o;
  o.pos = float4(q.x / view.x * 2.0f - 1.0f, 1.0f - q.y / view.y * 2.0f, 0.0f, 1.0f);
  // The local point this padded corner maps back to, so the local coordinate the fragment gets is
  // the exact inverse of the shape's transform at every pixel.
  float det = s.m.x * s.m.w - s.m.y * s.m.z;
  float2 t = q - s.origin.xy;
  o.local = float2((s.m.w * t.x - s.m.z * t.y) / det, (-s.m.y * t.x + s.m.x * t.y) / det);
  o.which = which;
  return o;
}

// The fraction of the unit pixel at `centre` that lies inside the rect with corners a, b, c, d
// (any convex quadrilateral in device space): clip the square by each edge and take the area.
//
// The corners are moved to the pixel's own corner before any of the arithmetic. At the far edge
// of a large canvas they are thousands of pixels from the origin, and the cross products that sum
// to a thin rect's area are then each millions of times larger than the area they add up to: a
// quarter-pixel band loses its coverage to the rounding, and a band thinner still can round to
// nothing. Relative to the pixel every corner is within a pixel or two of the origin.
static float rect_pixel_coverage(float2 centre, float2 a, float2 b, float2 c, float2 d) {
  float2 o = centre - float2(0.5f, 0.5f); // the pixel's top-left corner
  float2 corners[4] = {a - o, b - o, c - o, d - o};
  float2 poly[8], out[8];
  poly[0] = float2(0.0f, 0.0f);
  poly[1] = float2(1.0f, 0.0f);
  poly[2] = float2(1.0f, 1.0f);
  poly[3] = float2(0.0f, 1.0f);
  float area2 = 0.0f;
  for (int i = 0; i < 4; i++) {
    float2 p0 = corners[i], p1 = corners[(i + 1) & 3];
    area2 += p0.x * p1.y - p1.x * p0.y;
  }
  float sgn = area2 < 0.0f ? -1.0f : 1.0f;
  int n = 4;
  for (int e = 0; e < 4 && n > 0; e++) {
    float2 p0 = corners[e], p1 = corners[(e + 1) & 3];
    float2 dir = p1 - p0;
    float2 nrm = float2(-dir.y, dir.x) * sgn;
    int m = 0;
    for (int i = 0; i < n; i++) {
      float2 cur = poly[i], nxt = poly[(i + 1) % n];
      float dc = dot(nrm, cur - p0);
      float dn = dot(nrm, nxt - p0);
      if (dc >= 0.0f) out[m++] = cur;
      if ((dc >= 0.0f) != (dn >= 0.0f)) out[m++] = cur + (nxt - cur) * (dc / (dc - dn));
    }
    for (int i = 0; i < m; i++) poly[i] = out[i];
    n = m;
  }
  float area = 0.0f;
  for (int i = 0; i < n; i++) {
    float2 p0 = poly[i], p1 = poly[(i + 1) % n];
    area += p0.x * p1.y - p1.x * p0.y;
  }
  return clamp(fabs(area) * 0.5f, 0.0f, 1.0f);
}

fragment float4 sdf_fragment(SdfOut in [[stage_in]], const device SdfShape *shapes [[buffer(0)]]) {
  const SdfShape s = shapes[in.which];
  float2 p = in.local;
  float2 c = s.box.xy + s.box.zw * 0.5f;
  float det = s.m.x * s.m.w - s.m.y * s.m.z;
  float cov;
  if (s.origin.z < 1.5f) {
    // A rect's coverage is the product of its two edges' coverages: the area of the pixel on the
    // shape's side of each edge, which is exact for an axis-aligned rect and a close estimate
    // when it is turned. The device distance along each local axis is the local distance over the
    // length of that axis's device-space gradient.
    if (fabs(s.m.y) < 1e-6f && fabs(s.m.z) < 1e-6f) {
      // Axis-aligned: the exact fraction of the pixel each axis covers. Both edges count, which a
      // ramp from the nearest edge cannot do: a rect thinner than a pixel is inside the pixel, not
      // partly outside it, so it would otherwise be drawn at nearly full opacity.
      float x0 = s.m.x * s.box.x + s.origin.x;
      float x1 = s.m.x * (s.box.x + s.box.z) + s.origin.x;
      float y0 = s.m.w * s.box.y + s.origin.y;
      float y1 = s.m.w * (s.box.y + s.box.w) + s.origin.y;
      float lx = min(x0, x1), hx = max(x0, x1);
      float ly = min(y0, y1), hy = max(y0, y1);
      float fx = clamp(min(in.pos.x + 0.5f, hx) - max(in.pos.x - 0.5f, lx), 0.0f, 1.0f);
      float fy = clamp(min(in.pos.y + 0.5f, hy) - max(in.pos.y - 0.5f, ly), 0.0f, 1.0f);
      cov = fx * fy;
    } else {
      // Turned: the pixel is a square in device space and the rect is a parallelogram; their exact
      // intersection area is the coverage, so a rect thinner than a pixel is the fraction of the
      // pixel the band covers, however it is turned, and both of its edges count.
      float2 ex = float2(s.m.x, s.m.y);
      float2 ey = float2(s.m.z, s.m.w);
      float2 o = s.origin.xy + ex * s.box.x + ey * s.box.y;
      float2 c0 = o;
      float2 c1 = o + ex * s.box.z;
      float2 c3 = o + ey * s.box.w;
      float2 c2 = o + ex * s.box.z + ey * s.box.w;
      cov = rect_pixel_coverage(in.pos.xy, c0, c1, c2, c3);
    }
  } else {
    // An oval's edge at the pixel centre: its implicit value over its device-space gradient.
    float2 r = max(s.radii.xy, float2(1e-5f));
    float2 u = (p - c) / r;
    float l = max(length(u), 1e-5f);
    float2 g = (p - c) / (r * r * l);
    float2 dg = float2((s.m.w * g.x - s.m.y * g.y) / det, (-s.m.z * g.x + s.m.x * g.y) / det);
    cov = clamp(0.5f - (l - 1.0f) / max(length(dg), 1e-6f), 0.0f, 1.0f);
  }
  return float4(s.color.rgb * cov, s.color.a * cov);
}

// ---------------------------------------------------------------------------
// The GPU rasterizer's shape pipelines: solid and rounded rects, borders, rings, decoration line
// spans and convex polygons, all indexed through the frame's GpuTransform and GpuClip tables.
// A rounded corner measures distance to the cubic the CPU replay draws (`round_path`), not to a
// circle, so the antialiased edge agrees with what the page looks like today.

#define UI_CORNER_K 0.5522847498f

static float2 ui_xform_point(const GpuTransform t, float2 p) {
  return float2(t.m[0] * p.x + t.m[2] * p.y + t.t[0],
                t.m[1] * p.x + t.m[3] * p.y + t.t[1]);
}

static float ui_axis_coverage(float lo, float hi, float centre) {
  return clamp(min(centre + 0.5f, hi) - max(centre - 0.5f, lo), 0.0f, 1.0f);
}

static float ui_rect_coverage(float4 rect, float2 p) {
  return ui_axis_coverage(rect.x, rect.x + rect.z, p.x) *
         ui_axis_coverage(rect.y, rect.y + rect.w, p.y);
}

struct UiQuadOut {
  float4 pos [[position]];
  float2 local;
  uint iid [[flat]];
  uint clip_id [[flat]];
};

static float2 ui_xform_inverse(const GpuTransform t, float2 d) {
  float det = t.m[0] * t.m[3] - t.m[1] * t.m[2];
  if (fabs(det) < 1e-20f) det = 1e-20f;
  float2 q = d - float2(t.t[0], t.t[1]);
  return float2((t.m[3] * q.x - t.m[2] * q.y) / det, (-t.m[1] * q.x + t.m[0] * q.y) / det);
}

// Distance, in device pixels, from a point e (relative to the box's half extents) to a square
// corner. gx and gy are |M^-1 e_x| and |M^-1 e_y|: one device pixel is gx local units along x.
static float ui_square_distance(float2 e, float gx, float gy) {
  float dx = e.x / gx;
  float dy = e.y / gy;
  if (e.x > 0.0f && e.y > 0.0f) return length(float2(dx, dy));
  if (e.x > 0.0f) return dx;
  if (e.y > 0.0f) return dy;
  return max(dx, dy);
}

static float2 ui_bezier(float2 a, float2 b, float2 c, float2 d, float t) {
  float u = 1.0f - t;
  return u * u * u * a + 3.0f * u * u * t * b + 3.0f * u * t * t * c + t * t * t * d;
}

static float2 ui_bezier_deriv(float2 a, float2 b, float2 c, float2 d, float t) {
  float u = 1.0f - t;
  return 3.0f * u * u * (b - a) + 6.0f * u * t * (c - b) + 3.0f * t * t * (d - c);
}

static float2 ui_bezier_second(float2 a, float2 b, float2 c, float2 d, float t) {
  return 6.0f * (1.0f - t) * (c - 2.0f * b + a) + 6.0f * t * (d - 2.0f * c + b);
}

// Distance from a local point to a corner's cubic arc. A coarse sample picks the closest stretch,
// then Newton steps on (B(t) - p) . B'(t) = 0 refine it to the curve itself. A flattened polyline
// is a chord inside the arc, and on the tight end of an elliptical corner its sagitta is a visible
// fraction of a pixel; the refined distance does not depend on the arc's size.
static float ui_corner_distance(float2 p, float2 s, float2 k1, float2 k2, float2 e) {
  float best = 3.0e38f;
  float t = 0.0f;
  for (int i = 0; i <= 8; i++) {
    float u = (float)i / 8.0f;
    float d = length(p - ui_bezier(s, k1, k2, e, u));
    if (d < best) {
      best = d;
      t = u;
    }
  }
  for (int i = 0; i < 4; i++) {
    float2 b = ui_bezier(s, k1, k2, e, t);
    float2 b1 = ui_bezier_deriv(s, k1, k2, e, t);
    float2 b2 = ui_bezier_second(s, k1, k2, e, t);
    float f = dot(b - p, b1);
    float fp = dot(b1, b1) + dot(b - p, b2);
    if (fabs(fp) < 1e-9f) break;
    float next = clamp(t - f / fp, 0.0f, 1.0f);
    if (fabs(next - t) < 1e-6f) {
      t = next;
      break;
    }
    t = next;
  }
  return length(p - ui_bezier(s, k1, k2, e, t));
}

// The signed distance to one corner's arc: positive outside it, and far inside where the pixel is
// not in that corner's quadrant, so it says nothing about the shape there. `k` is 0 top-left,
// 1 top-right, 2 bottom-right, 3 bottom-left.
static float ui_corner_sd(const GpuTransform t, float2 p, float2 lo, float2 hi,
                          float rx, float ry, int k) {
  if (rx <= 1e-6f || ry <= 1e-6f) return -3.0e38f;
  float2 s, end, k1, k2, cc;
  if (k == 0) {
    s = float2(lo.x, lo.y + ry);
    end = float2(lo.x + rx, lo.y);
    k1 = s + float2(0.0f, -UI_CORNER_K * ry);
    k2 = end + float2(-UI_CORNER_K * rx, 0.0f);
    cc = float2(lo.x + rx, lo.y + ry);
  } else if (k == 1) {
    s = float2(hi.x - rx, lo.y);
    end = float2(hi.x, lo.y + ry);
    k1 = s + float2(UI_CORNER_K * rx, 0.0f);
    k2 = end + float2(0.0f, -UI_CORNER_K * ry);
    cc = float2(hi.x - rx, lo.y + ry);
  } else if (k == 2) {
    s = float2(hi.x, hi.y - ry);
    end = float2(hi.x - rx, hi.y);
    k1 = s + float2(0.0f, UI_CORNER_K * ry);
    k2 = end + float2(UI_CORNER_K * rx, 0.0f);
    cc = float2(hi.x - rx, hi.y - ry);
  } else {
    s = float2(lo.x + rx, hi.y);
    end = float2(lo.x, hi.y - ry);
    k1 = s + float2(-UI_CORNER_K * rx, 0.0f);
    k2 = end + float2(0.0f, UI_CORNER_K * ry);
    cc = float2(lo.x + rx, hi.y - ry);
  }
  float2 l = p - cc;
  bool inX = (k == 0 || k == 3) ? l.x <= 0.0f : l.x >= 0.0f;
  bool inY = (k == 0 || k == 1) ? l.y <= 0.0f : l.y >= 0.0f;
  if (!inX || !inY) return -3.0e38f;
  // Inside is the ellipse's side of the arc. Comparing the point's distance to the corner
  // centre with the closest point's is unreliable on an eccentric corner: the boundary's
  // distance from that centre runs from one radius to the other along the arc.
  float2 u = l / float2(rx, ry);
  float dl = ui_corner_distance(p, s, k1, k2, end);
  return (dot(u, u) > 1.0f ? 1.0f : -1.0f) * dl * t.scale;
}

// Coverage of one filled rounded rect at the device pixel in.pos.xy, from the local point.
static float ui_rounded_coverage(const GpuTransform t, float2 p, float4 box, float4 r0, float4 r1) {
  float2 hsize = 0.5f * box.zw;
  if (hsize.x < 0.0f) hsize.x = 0.0f;
  if (hsize.y < 0.0f) hsize.y = 0.0f;
  // CSS 3's overlap scaling: a side whose two radii overflow it shrinks every radius by the
  // least ratio, so neighbouring arcs can meet but never cross.
  // The packing is r0 = top-left, top-right; r1 = bottom-right, bottom-left (see ui_quad_vertex's
  // radii upload), so the bottom row's two corners are read the other way round.
  float tl_x = max(0.0f, r0.x), tl_y = max(0.0f, r0.y);
  float tr_x = max(0.0f, r0.z), tr_y = max(0.0f, r0.w);
  float br_x = max(0.0f, r1.x), br_y = max(0.0f, r1.y);
  float bl_x = max(0.0f, r1.z), bl_y = max(0.0f, r1.w);
  float f = 1.0f;
  if (box.z > 0.0f) f = min(f, box.z / max(tl_x + tr_x, 1e-6f));
  if (box.z > 0.0f) f = min(f, box.z / max(bl_x + br_x, 1e-6f));
  if (box.w > 0.0f) f = min(f, box.w / max(tl_y + bl_y, 1e-6f));
  if (box.w > 0.0f) f = min(f, box.w / max(tr_y + br_y, 1e-6f));
  float2 e = abs(p - (box.xy + hsize)) - hsize;
  float2x2 inv = float2x2(float2(t.inv[0], t.inv[1]), float2(t.inv[2], t.inv[3]));
  float gx = length(inv * float2(1.0f, 0.0f));
  float gy = length(inv * float2(0.0f, 1.0f));
  float d = ui_square_distance(e, gx, gy);
  // Every corner whose quadrant holds the pixel constrains it, not the corner its midpoint falls
  // towards: with a radius over half a side the two disagree, and the midpoint's corner painted
  // pixels outside its own arc that the replay leaves empty.
  float2 lo = box.xy, hi = box.xy + box.zw;
  d = max(d, ui_corner_sd(t, p, lo, hi, tl_x * f, tl_y * f, 0));
  d = max(d, ui_corner_sd(t, p, lo, hi, tr_x * f, tr_y * f, 1));
  d = max(d, ui_corner_sd(t, p, lo, hi, br_x * f, br_y * f, 2));
  d = max(d, ui_corner_sd(t, p, lo, hi, bl_x * f, bl_y * f, 3));
  return clamp(0.5f - d, 0.0f, 1.0f);
}

// Coverage of the clip at a device pixel: the rect every draw is held to, then the up to two
// rounded clips the fragment's box sits in. The corner math is ui_rounded_coverage's, in device
// space: a unit transform means its distances and radii are already device pixels.
static float ui_clip_coverage(const GpuClip cl, float2 dev) {
  float cov = ui_rect_coverage(float4(cl.rect[0], cl.rect[1], cl.rect[2] - cl.rect[0],
                                      cl.rect[3] - cl.rect[1]), dev);
  if (cov <= 0.0f) return 0.0f;
  if (cl.curve0_mode == 0u && cl.curve1_mode == 0u) return cov;
  GpuTransform t;
  t.m[0] = 1.0f; t.m[1] = 0.0f; t.m[2] = 0.0f; t.m[3] = 1.0f;
  t.t[0] = 0.0f; t.t[1] = 0.0f;
  t.inv[0] = 1.0f; t.inv[1] = 0.0f; t.inv[2] = 0.0f; t.inv[3] = 1.0f;
  t.inv_t[0] = 0.0f; t.inv_t[1] = 0.0f;
  t.scale = 1.0f;
  t.flags = 0u;
  if (cl.curve0_mode == GPU_CLIP_CURVE_ROUNDED_RECT) {
    cov *= ui_rounded_coverage(t, dev,
                               float4(cl.curve0_box[0], cl.curve0_box[1], cl.curve0_box[2], cl.curve0_box[3]),
                               float4(cl.curve0_r0[0], cl.curve0_r0[1], cl.curve0_r0[2], cl.curve0_r0[3]),
                               float4(cl.curve0_r1[0], cl.curve0_r1[1], cl.curve0_r1[2], cl.curve0_r1[3]));
    if (cov <= 0.0f) return 0.0f;
  }
  if (cl.curve1_mode == GPU_CLIP_CURVE_ROUNDED_RECT) {
    cov *= ui_rounded_coverage(t, dev,
                               float4(cl.curve1_box[0], cl.curve1_box[1], cl.curve1_box[2], cl.curve1_box[3]),
                               float4(cl.curve1_r0[0], cl.curve1_r0[1], cl.curve1_r0[2], cl.curve1_r0[3]),
                               float4(cl.curve1_r1[0], cl.curve1_r1[1], cl.curve1_r1[2], cl.curve1_r1[3]));
  }
  return cov;
}

static bool ui_has_radii(const GpuQuad q) {
  for (int i = 0; i < 4; i++) {
    if (q.radii0[i] != 0.0f || q.radii1[i] != 0.0f) return true;
  }
  return false;
}

static float ui_quad_coverage(const GpuTransform t, const GpuQuad q, float2 lp, float2 dev) {
  bool ring = (q.flags & GPU_QUAD_RING) != 0u;
  if ((q.flags & GPU_QUAD_AXIS_FAST) != 0u && !ui_has_radii(q)) {
    // Axis-aligned solid rect: the exact fraction of the pixel inside both edges.
    float x0 = t.m[0] * q.box[0] + t.t[0];
    float x1 = t.m[0] * (q.box[0] + q.box[2]) + t.t[0];
    float y0 = t.m[3] * q.box[1] + t.t[1];
    float y1 = t.m[3] * (q.box[1] + q.box[3]) + t.t[1];
    return ui_axis_coverage(min(x0, x1), max(x0, x1), dev.x) *
           ui_axis_coverage(min(y0, y1), max(y0, y1), dev.y);
  }
  if (!ui_has_radii(q) && !ring) {
    // A turned rect: the exact intersection of the pixel square and the parallelogram.
    float2 ex = float2(t.m[0], t.m[1]);
    float2 ey = float2(t.m[2], t.m[3]);
    float2 o = float2(t.t[0], t.t[1]) + ex * q.box[0] + ey * q.box[1];
    float2 c0 = o;
    float2 c1 = o + ex * q.box[2];
    float2 c3 = o + ey * q.box[3];
    float2 c2 = o + ex * q.box[2] + ey * q.box[3];
    return rect_pixel_coverage(dev, c0, c1, c2, c3);
  }
  float outer = ui_rounded_coverage(t, lp, float4(q.box[0], q.box[1], q.box[2], q.box[3]),
                                    float4(q.radii0[0], q.radii0[1], q.radii0[2], q.radii0[3]),
                                    float4(q.radii1[0], q.radii1[1], q.radii1[2], q.radii1[3]));
  float inner = 0.0f;
  if (ring) {
    float bt = q.border_w[0], br = q.border_w[1], bb = q.border_w[2], bl = q.border_w[3];
    float iw = q.box[2] - bl - br, ih = q.box[3] - bt - bb;
    if (iw > 0.0f && ih > 0.0f) {
      float r0[4] = {max(0.0f, q.radii0[0] - bl), max(0.0f, q.radii0[1] - bt),
                     max(0.0f, q.radii0[2] - br), max(0.0f, q.radii0[3] - bt)};
      float r1[4] = {max(0.0f, q.radii1[0] - br), max(0.0f, q.radii1[1] - bb),
                     max(0.0f, q.radii1[2] - bl), max(0.0f, q.radii1[3] - bb)};
      float4 ibox = float4(q.box[0] + bl, q.box[1] + bt, iw, ih);
      inner = ui_rounded_coverage(t, lp, ibox, float4(r0[0], r0[1], r0[2], r0[3]),
                                  float4(r1[0], r1[1], r1[2], r1[3]));
    }
  }
  return clamp(outer - inner, 0.0f, 1.0f);
}

vertex UiQuadOut ui_quad_vertex(uint vid [[vertex_id]], uint iid [[instance_id]],
                                const device GpuQuad *quads [[buffer(0)]],
                                const device GpuTransform *xforms [[buffer(1)]],
                                constant float2 &view [[buffer(3)]]) {
  const GpuQuad q = quads[iid];
  const GpuTransform x = xforms[q.xform_id];
  float2 origin = float2(q.box[0], q.box[1]);
  float2 size = float2(q.box[2], q.box[3]);
  float2 p00 = ui_xform_point(x, origin);
  float2 p10 = ui_xform_point(x, origin + float2(size.x, 0.0f));
  float2 p01 = ui_xform_point(x, origin + float2(0.0f, size.y));
  float2 p11 = ui_xform_point(x, origin + size);
  float2 lo = min(min(p00, p10), min(p01, p11));
  float2 hi = max(max(p00, p10), max(p01, p11));
  // One and a half device pixels around the box, so the coverage ramp at a fractional edge has a
  // fragment to land in.
  float2 corner = float2((vid & 1u) ? 1.0f : 0.0f, (vid & 2u) ? 1.0f : 0.0f);
  float2 p = float2(corner.x > 0.5f ? hi.x + 1.5f : lo.x - 1.5f,
                    corner.y > 0.5f ? hi.y + 1.5f : lo.y - 1.5f);
  UiQuadOut o;
  o.pos = float4(p.x / view.x * 2.0f - 1.0f, 1.0f - p.y / view.y * 2.0f, 0.0f, 1.0f);
  o.local = ui_xform_inverse(x, p);
  o.iid = iid;
  o.clip_id = q.clip_id;
  return o;
}

fragment float4 ui_quad_fragment(UiQuadOut in [[stage_in]],
                                 const device GpuQuad *quads [[buffer(0)]],
                                 const device GpuTransform *xforms [[buffer(1)]],
                                 const device GpuClip *clips [[buffer(2)]]) {
  const GpuQuad q = quads[in.iid];
  const GpuTransform x = xforms[q.xform_id];
  float cov = ui_quad_coverage(x, q, in.local, in.pos.xy);
  GpuClip cl = clips[in.clip_id];
  cov *= ui_clip_coverage(cl, in.pos.xy);
  float4 c = (q.flags & GPU_QUAD_RING) != 0u
                 ? float4(q.border_color[0], q.border_color[1], q.border_color[2], q.border_color[3])
                 : float4(q.fill_color[0], q.fill_color[1], q.fill_color[2], q.fill_color[3]);
  return float4(c.rgb * cov, c.a * cov);
}

struct UiPolyOut {
  float4 pos [[position]];
  uint iid [[flat]];
  uint clip_id [[flat]];
};

vertex UiPolyOut ui_poly_vertex(uint vid [[vertex_id]], uint iid [[instance_id]],
                                const device GpuPoly *polys [[buffer(0)]],
                                const device GpuTransform *xforms [[buffer(1)]],
                                constant float2 &view [[buffer(3)]]) {
  const GpuPoly g = polys[iid];
  const GpuTransform x = xforms[g.xform_id];
  float2 lo = float2(3.0e38f, 3.0e38f), hi = float2(-3.0e38f, -3.0e38f);
  uint n = g.count < 3u ? 3u : (g.count > 8u ? 8u : g.count);
  for (uint i = 0u; i < n; i++) {
    float2 d = ui_xform_point(x, float2(g.pos[i][0], g.pos[i][1]));
    lo = min(lo, d);
    hi = max(hi, d);
  }
  float2 corner = float2((vid & 1u) ? 1.0f : 0.0f, (vid & 2u) ? 1.0f : 0.0f);
  float2 dev = float2(corner.x > 0.5f ? hi.x + 1.5f : lo.x - 1.5f,
                      corner.y > 0.5f ? hi.y + 1.5f : lo.y - 1.5f);
  UiPolyOut o;
  o.pos = float4(dev.x / view.x * 2.0f - 1.0f, 1.0f - dev.y / view.y * 2.0f, 0.0f, 1.0f);
  o.iid = iid;
  o.clip_id = g.clip_id;
  return o;
}

// Exact area of the pixel at `centre` inside the convex polygon: clip the pixel square by every
// edge's half-plane and take the area. The polygon's winding sets which side is inside.
static float ui_convex_coverage(float2 centre, thread float2 *pts, int n) {
  float2 o = centre - float2(0.5f, 0.5f);
  float2 poly[16], out[16];
  poly[0] = float2(0.0f, 0.0f);
  poly[1] = float2(1.0f, 0.0f);
  poly[2] = float2(1.0f, 1.0f);
  poly[3] = float2(0.0f, 1.0f);
  int m = 4;
  float area2 = 0.0f;
  for (int i = 0; i < n; i++) {
    float2 p0 = pts[i] - o, p1 = pts[(i + 1) % n] - o;
    area2 += p0.x * p1.y - p1.x * p0.y;
  }
  float sgn = area2 < 0.0f ? -1.0f : 1.0f;
  for (int e = 0; e < n && m > 0; e++) {
    float2 p0 = pts[e] - o, p1 = pts[(e + 1) % n] - o;
    float2 dir = p1 - p0;
    float2 nrm = float2(-dir.y, dir.x) * sgn;
    int k = 0;
    for (int i = 0; i < m; i++) {
      float2 cur = poly[i], nxt = poly[(i + 1) % m];
      float dc = dot(nrm, cur - p0);
      float dn = dot(nrm, nxt - p0);
      if (dc >= 0.0f) out[k++] = cur;
      if ((dc >= 0.0f) != (dn >= 0.0f)) out[k++] = cur + (nxt - cur) * (dc / (dc - dn));
    }
    for (int i = 0; i < k; i++) poly[i] = out[i];
    m = k;
  }
  float area = 0.0f;
  for (int i = 0; i < m; i++) {
    float2 p0 = poly[i], p1 = poly[(i + 1) % m];
    area += p0.x * p1.y - p1.x * p0.y;
  }
  return clamp(fabs(area) * 0.5f, 0.0f, 1.0f);
}

fragment float4 ui_poly_fragment(UiPolyOut in [[stage_in]],
                                 const device GpuPoly *polys [[buffer(0)]],
                                 const device GpuTransform *xforms [[buffer(1)]],
                                 const device GpuClip *clips [[buffer(2)]]) {
  const GpuPoly g = polys[in.iid];
  const GpuTransform x = xforms[g.xform_id];
  int n = (int)g.count;
  if (n < 3) n = 3;
  if (n > 8) n = 8;
  float2 pts[8];
  for (int i = 0; i < n; i++) pts[i] = ui_xform_point(x, float2(g.pos[i][0], g.pos[i][1]));
  float cov = ui_convex_coverage(in.pos.xy, pts, n);
  GpuClip cl = clips[in.clip_id];
  cov *= ui_clip_coverage(cl, in.pos.xy);
  float4 c = float4(g.color[0], g.color[1], g.color[2], g.color[3]);
  return float4(c.rgb * cov, c.a * cov);
}

struct UiImageOut {
  float4 pos [[position]];
  float2 local;
  float4 rect_dev [[flat]]; // the destination box in device pixels: x, y, w, h
  float4 box [[flat]];      // dst_box in local space
  float4 src_uv [[flat]];
  float4 uv_clamp [[flat]];
  float4 tint [[flat]];
  uint clip_id [[flat]];
  uint flags [[flat]];
};

vertex UiImageOut ui_image_vertex(uint vid [[vertex_id]], uint iid [[instance_id]],
                                  const device GpuImage *images [[buffer(0)]],
                                  const device GpuTransform *xforms [[buffer(1)]],
                                  constant float2 &view [[buffer(3)]]) {
  GpuImage im = images[iid];
  GpuTransform x = xforms[im.xform_id];
  float2 origin = float2(im.dst_box[0], im.dst_box[1]);
  float2 size = float2(im.dst_box[2], im.dst_box[3]);
  float2 p00 = ui_xform_point(x, origin);
  float2 p10 = ui_xform_point(x, origin + float2(size.x, 0.0f));
  float2 p01 = ui_xform_point(x, origin + float2(0.0f, size.y));
  float2 p11 = ui_xform_point(x, origin + size);
  float2 lo = min(min(p00, p10), min(p01, p11));
  float2 hi = max(max(p00, p10), max(p01, p11));
  // One and a half device pixels around the box, so the fragment's edge coverage has a
  // fragment to land in at a fractional or turned edge.
  float2 corner = float2((vid & 1u) ? 1.0f : 0.0f, (vid & 2u) ? 1.0f : 0.0f);
  float2 d = float2(corner.x > 0.5f ? hi.x + 1.5f : lo.x - 1.5f,
                    corner.y > 0.5f ? hi.y + 1.5f : lo.y - 1.5f);
  UiImageOut o;
  o.pos = float4(d.x / view.x * 2.0f - 1.0f, 1.0f - d.y / view.y * 2.0f, 0.0f, 1.0f);
  // The local point the padded corner maps back to, so the interpolated local coordinate is
  // the exact inverse of the transform at every pixel.
  float det = x.m[0] * x.m[3] - x.m[1] * x.m[2];
  float2 q = d - float2(x.t[0], x.t[1]);
  o.local = float2((x.m[3] * q.x - x.m[2] * q.y) / det, (-x.m[1] * q.x + x.m[0] * q.y) / det);
  o.rect_dev = float4(lo, hi - lo);
  o.box = float4(im.dst_box[0], im.dst_box[1], im.dst_box[2], im.dst_box[3]);
  o.src_uv = float4(im.src_uv[0], im.src_uv[1], im.src_uv[2], im.src_uv[3]);
  o.uv_clamp = float4(im.uv_clamp[0], im.uv_clamp[1], im.uv_clamp[2], im.uv_clamp[3]);
  o.tint = float4(im.tint[0], im.tint[1], im.tint[2], im.tint[3]);
  o.clip_id = im.clip_id;
  o.flags = im.flags;
  return o;
}

fragment float4 ui_image_fragment(UiImageOut in [[stage_in]],
                                  const device GpuClip *clips [[buffer(2)]],
                                  texture2d<float> tex [[texture(0)]]) {
  float2 u = (in.local - in.box.xy) / max(in.box.zw, float2(1e-6f));
  float2 uv = in.src_uv.xy + u * (in.src_uv.zw - in.src_uv.xy);
  constexpr sampler nearest_s(coord::normalized, filter::nearest, address::clamp_to_edge);
  constexpr sampler linear_s(coord::normalized, filter::linear, address::clamp_to_edge);
  float4 c;
  if ((in.flags & GPU_IMAGE_NEAREST) != 0u) {
    // image-rendering: pixelated / crisp-edges. The texel under the destination pixel centre,
    // computed from the device rect in one step so integer scaling matches Chrome exactly.
    float2 tw = float2((float)tex.get_width(), (float)tex.get_height());
    float2 rel = (in.pos.xy - in.rect_dev.xy) / max(in.rect_dev.zw, float2(1e-6f));
    float2 coord = rel * (in.src_uv.zw - in.src_uv.xy) * tw + in.src_uv.xy * tw;
    if ((in.flags & GPU_IMAGE_FLIP_Y) != 0u) coord.y = tw.y - coord.y;
    coord = clamp(coord, in.uv_clamp.xy * tw, in.uv_clamp.zw * tw);
    uint2 t = uint2(clamp(floor(coord), float2(0.0f), tw - 1.0f));
    c = tex.read(t, 0);
  } else {
    if ((in.flags & GPU_IMAGE_FLIP_Y) != 0u) uv.y = 1.0f - uv.y;
    uv = clamp(uv, in.uv_clamp.xy, in.uv_clamp.zw);
    c = (in.flags & GPU_IMAGE_LINEAR) != 0u ? tex.sample(linear_s, uv) : tex.sample(nearest_s, uv);
  }
  // The compositor's order: an opaque buffer's alpha is forced first, then a straight-alpha
  // buffer is premultiplied.
  if ((in.flags & GPU_IMAGE_OPAQUE) != 0u) c.a = 1.0f;
  if ((in.flags & GPU_IMAGE_PREMULTIPLY) != 0u) c.rgb *= c.a;
  if ((in.flags & GPU_IMAGE_BGRA_SWIZZLE) != 0u) c.rgb = c.bgr;
  GpuClip cl = clips[in.clip_id];
  float cov = ui_rect_coverage(in.rect_dev, in.pos.xy) * ui_clip_coverage(cl, in.pos.xy);
  return c * in.tint * cov;
}

// A mask group: the content's texels cut by the mask image's alpha, both sampled at the same
// point of the same box, then composited as the image quad's tint and clip say.
fragment float4 ui_mask_fragment(UiImageOut in [[stage_in]],
                                 const device GpuClip *clips [[buffer(2)]],
                                 texture2d<float> content [[texture(0)]],
                                 texture2d<float> mask [[texture(1)]]) {
  float2 u = (in.local - in.box.xy) / max(in.box.zw, float2(1e-6f));
  float2 uv = in.src_uv.xy + u * (in.src_uv.zw - in.src_uv.xy);
  constexpr sampler nearest_s(coord::normalized, filter::nearest, address::clamp_to_edge);
  float4 c = content.sample(nearest_s, uv);
  float m = mask.sample(nearest_s, uv).a;
  GpuClip cl = clips[in.clip_id];
  float cov = ui_rect_coverage(in.rect_dev, in.pos.xy) * ui_clip_coverage(cl, in.pos.xy);
  return c * in.tint * (m * cov);
}

// ---------------------------------------------------------------------------
// Gradients (Stage E): the tile box is clipped analytically in the fragment, the gradient is
// evaluated at the local point, and the stops live in the frame ring (buffer 4).

struct UiGradientOut {
  float4 pos [[position]];
  float2 local;
  float4 rect_dev [[flat]];
  float4 geom [[flat]];
  float alpha [[flat]];
  uint stop_offset [[flat]];
  uint stop_count [[flat]];
  uint kind [[flat]];
  uint clip_id [[flat]];
};

vertex UiGradientOut ui_gradient_vertex(uint vid [[vertex_id]], uint iid [[instance_id]],
                                        const device GpuGradient *grads [[buffer(0)]],
                                        const device GpuTransform *xforms [[buffer(1)]],
                                        constant float2 &view [[buffer(3)]]) {
  GpuGradient g = grads[iid];
  GpuTransform x = xforms[g.xform_id];
  float2 origin = float2(g.box[0], g.box[1]);
  float2 size = float2(g.box[2], g.box[3]);
  float2 p00 = ui_xform_point(x, origin);
  float2 p10 = ui_xform_point(x, origin + float2(size.x, 0.0f));
  float2 p01 = ui_xform_point(x, origin + float2(0.0f, size.y));
  float2 p11 = ui_xform_point(x, origin + size);
  float2 lo = min(min(p00, p10), min(p01, p11));
  float2 hi = max(max(p00, p10), max(p01, p11));
  float2 corner = float2((vid & 1u) ? 1.0f : 0.0f, (vid & 2u) ? 1.0f : 0.0f);
  float2 d = float2(corner.x > 0.5f ? hi.x + 1.5f : lo.x - 1.5f,
                    corner.y > 0.5f ? hi.y + 1.5f : lo.y - 1.5f);
  UiGradientOut o;
  o.pos = float4(d.x / view.x * 2.0f - 1.0f, 1.0f - d.y / view.y * 2.0f, 0.0f, 1.0f);
  float det = x.m[0] * x.m[3] - x.m[1] * x.m[2];
  float2 q = d - float2(x.t[0], x.t[1]);
  o.local = float2((x.m[3] * q.x - x.m[2] * q.y) / det, (-x.m[1] * q.x + x.m[0] * q.y) / det);
  o.rect_dev = float4(lo, hi - lo);
  o.geom = float4(g.geom[0], g.geom[1], g.geom[2], g.geom[3]);
  o.alpha = g.alpha;
  o.stop_offset = g.stop_offset;
  o.stop_count = g.stop_count;
  o.kind = g.kind;
  o.clip_id = g.clip_id;
  return o;
}

fragment float4 ui_gradient_fragment(UiGradientOut in [[stage_in]],
                                     const device GpuClip *clips [[buffer(2)]],
                                     const device GpuGradientStop *stops [[buffer(4)]]) {
  float2 p = in.local;
  float2 geom0 = in.geom.xy;
  float t;
  if (in.kind == GPU_GRADIENT_LINEAR) {
    float2 d = in.geom.zw - geom0;
    t = dot(p - geom0, d) / max(dot(d, d), 1e-12f);
  } else if (in.kind == GPU_GRADIENT_RADIAL) {
    float2 r = max(in.geom.zw, float2(1e-6f));
    t = length((p - geom0) / r);
  } else {
    float a = atan2(p.y - in.geom.y, p.x - in.geom.x) - in.geom.z;
    t = fract(a / (2.0f * M_PI_F));
  }
  // The stop walk of gradient_colour_at: the last stop with pos <= t starts the segment, a
  // zero-length span holds the start stop's colour, and t clamps to the end colours.
  uint base = in.stop_offset;
  uint n = in.stop_count;
  uint i = 0u;
  while (i + 1u < n && stops[base + i + 1u].pos <= t) i++;
  uint nx = i + 1u < n ? i + 1u : i;
  const device GpuGradientStop &sa = stops[base + i];
  const device GpuGradientStop &sb = stops[base + nx];
  float span = sb.pos - sa.pos;
  float k = (span > 0.0f && t > sa.pos) ? (t - sa.pos) / span : 0.0f;
  k = clamp(k, 0.0f, 1.0f);
  float4 col = float4(sa.color[0] + (sb.color[0] - sa.color[0]) * k,
                      sa.color[1] + (sb.color[1] - sa.color[1]) * k,
                      sa.color[2] + (sb.color[2] - sa.color[2]) * k,
                      sa.color[3] + (sb.color[3] - sa.color[3]) * k);
  float4 result = float4(col.rgb * col.a, col.a) * in.alpha;
  GpuClip cl = clips[in.clip_id];
  float cov = ui_rect_coverage(in.rect_dev, in.pos.xy) * ui_clip_coverage(cl, in.pos.xy);
  return result * cov;
}

// Box shadows
//
// One ui_shadow instance is an outer or inset box-shadow. The caster (or, for an inset shadow,
// the hole) and the box it is clipped against arrive as rounded boxes with per-corner elliptical
// radii, in local space, already spread-adjusted and moved by the shadow offset.
//
// A hard shadow is the caster's exact pixel coverage. A blurred one is the caster's 2D Gaussian
// convolution: a square caster has the closed-form separable erf product, and a rounded one is
// integrated along its shorter axis with 12-point Gauss-Legendre quadrature, the horizontal (or
// vertical) factor of each sample being exact through erf. That covers any blur against any
// radius without an offscreen texture.
//
// The output is the punch/clip combination CSS paints: outer = cast * (1 - box), inset = box *
// (1 - cast). Coverage multiplies the premultiplied colour.

struct ShadowOut {
  float4 pos [[position]];
  uint which [[flat]];
};

static float2 shadow_device(const thread GpuTransform &x, float2 p) {
  return float2(x.m[0] * p.x + x.m[2] * p.y + x.t[0],
                x.m[1] * p.x + x.m[3] * p.y + x.t[1]);
}

vertex ShadowOut ui_shadow_vertex(uint vid [[vertex_id]], uint iid [[instance_id]],
                                  const device GpuShadow *items [[buffer(0)]],
                                  const device GpuTransform *xforms [[buffer(1)]],
                                  constant float2 &view [[buffer(3)]]) {
  const GpuShadow s = items[iid];
  const GpuTransform x = xforms[s.xform_id];
  // The caster, grown by the blur's reach (3 sigma each way; the tail beyond that is under
  // 1/255), unioned with the clip box: the shadow is drawn nowhere else.
  float x0 = s.cast_box[0], y0 = s.cast_box[1];
  float x1 = x0 + s.cast_box[2], y1 = y0 + s.cast_box[3];
  float e = 3.0f * s.sigma;
  x0 -= e; y0 -= e; x1 += e; y1 += e;
  x0 = min(x0, s.clip_box[0]); y0 = min(y0, s.clip_box[1]);
  x1 = max(x1, s.clip_box[0] + s.clip_box[2]);
  y1 = max(y1, s.clip_box[1] + s.clip_box[3]);
  float2 c0 = shadow_device(x, float2(x0, y0));
  float2 c1 = shadow_device(x, float2(x1, y0));
  float2 c2 = shadow_device(x, float2(x1, y1));
  float2 c3 = shadow_device(x, float2(x0, y1));
  // A pixel and a half of slack for the edge's coverage ramp. The vertices are not clamped to
  // the clip: the fragment tests that, and clamping here would cut the quad's own edge.
  float2 lo = min(min(c0, c1), min(c2, c3)) - 1.5f;
  float2 hi = max(max(c0, c1), max(c2, c3)) + 1.5f;
  // A triangle strip over the padded device box: (0,0) (1,0) (0,1) (1,1).
  float2 corner = float2((vid & 1u) ? 1.0f : 0.0f, (vid & 2u) ? 1.0f : 0.0f);
  float2 q = float2(corner.x > 0.5f ? hi.x : lo.x, corner.y > 0.5f ? hi.y : lo.y);
  ShadowOut o;
  o.pos = float4(q.x / view.x * 2.0f - 1.0f, 1.0f - q.y / view.y * 2.0f, 0.0f, 1.0f);
  o.which = iid;
  return o;
}

/** erf from a 2048-entry table over [-4, 4], sampled with linear filtering: a texture fetch
 *  instead of the divider and exponential the polynomial approximation needs. Beyond 4 the
 *  table holds +-1 (|erf(error)| < 4.7e-8 there). */
constant sampler shadow_erf_sampler(coord::normalized, filter::linear, address::clamp_to_edge);

static float shadow_erf(texture2d<float> lut, float x) {
  float u = (clamp(x, -4.0f, 4.0f) + 4.0f) * 0.125f;
  return lut.sample(shadow_erf_sampler, float2(u, 0.5f)).r;
}

/**
 * The local distance |f| the implicit value f stands for, in device pixels. A device pixel maps
 * back to the local space through the inverse transform, so a local gradient g is the device
 * gradient A^-T g; dividing by its length turns the local distance into pixels.
 */
static float shadow_dev_dist(const thread GpuTransform &x, float f, float2 g) {
  float2 dg = float2(x.inv[0] * g.x + x.inv[2] * g.y, x.inv[1] * g.x + x.inv[3] * g.y);
  return fabs(f) / max(length(dg), 1e-6f);
}

static bool shadow_is_square(const thread float *r0, const thread float *r1) {
  for (int i = 0; i < 4; i++) if (r0[i] != 0.0f || r1[i] != 0.0f) return false;
  return true;
}


/** A square caster's exact pixel coverage: axis-aligned is the product of the edge fractions,
 *  turned is the pixel's intersection area with the parallelogram. */
static float shadow_square_cov(float2 dev, const thread float *box, const thread GpuTransform &x) {
  float2 c0 = shadow_device(x, float2(box[0], box[1]));
  float2 c1 = shadow_device(x, float2(box[0] + box[2], box[1]));
  float2 c2 = shadow_device(x, float2(box[0] + box[2], box[1] + box[3]));
  float2 c3 = shadow_device(x, float2(box[0], box[1] + box[3]));
  if (fabs(x.m[1]) < 1e-6f && fabs(x.m[2]) < 1e-6f) {
    float lx = min(c0.x, c1.x), hx = max(c0.x, c1.x);
    float ly = min(c0.y, c3.y), hy = max(c0.y, c3.y);
    float fx = clamp(min(dev.x + 0.5f, hx) - max(dev.x - 0.5f, lx), 0.0f, 1.0f);
    float fy = clamp(min(dev.y + 0.5f, hy) - max(dev.y - 0.5f, ly), 0.0f, 1.0f);
    return fx * fy;
  }
  return rect_pixel_coverage(dev, c0, c1, c2, c3);
}

/** Whether p is inside the ellipse with centre c and radii r. */
static bool shadow_in_ellipse(float2 p, float2 c, float2 r) {
  float2 u = (p - c) / r;
  return dot(u, u) <= 1.0f;
}

/**
 * A rounded caster's exact-ish coverage from its boundary: the distance to the nearest of the
 * four lines and four quarter-ellipse arcs, in device pixels, with inside and outside deciding
 * the sign of the one-pixel ramp. Per-corner elliptical radii and radii larger than half the box
 * are both just geometry here.
 */
static float shadow_round_cov(float2 p, const thread float *box, const thread float *r0, const thread float *r1,
                              const thread GpuTransform &x) {
  float lo_x = box[0], lo_y = box[1];
  float hi_x = lo_x + box[2], hi_y = lo_y + box[3];
  float tlx = max(r0[0], 0.0f), tly = max(r0[1], 0.0f);
  float trx = max(r0[2], 0.0f), try_ = max(r0[3], 0.0f);
  float brx = max(r1[0], 0.0f), bry = max(r1[1], 0.0f);
  float blx = max(r1[2], 0.0f), bly = max(r1[3], 0.0f);
  // A corner is round only when both of its radii are positive; a zero on either axis leaves the
  // same square corner the replay's path draws.
  bool rtl = tlx > 0.0f && tly > 0.0f;
  bool rtr = trx > 0.0f && try_ > 0.0f;
  bool rbr = brx > 0.0f && bry > 0.0f;
  bool rbl = blx > 0.0f && bly > 0.0f;

  bool in = p.x >= lo_x && p.x <= hi_x && p.y >= lo_y && p.y <= hi_y;
  if (in && rtl && p.x < lo_x + tlx && p.y < lo_y + tly)
    in = shadow_in_ellipse(p, float2(lo_x + tlx, lo_y + tly), float2(tlx, tly));
  if (in && rtr && p.x > hi_x - trx && p.y < lo_y + try_)
    in = shadow_in_ellipse(p, float2(hi_x - trx, lo_y + try_), float2(trx, try_));
  if (in && rbr && p.x > hi_x - brx && p.y > hi_y - bry)
    in = shadow_in_ellipse(p, float2(hi_x - brx, hi_y - bry), float2(brx, bry));
  if (in && rbl && p.x < lo_x + blx && p.y > hi_y - bly)
    in = shadow_in_ellipse(p, float2(lo_x + blx, hi_y - bly), float2(blx, bly));

  float dmin = 1e9f;
  // The four straight sides, each only where the shape's boundary really is that line: it starts
  // and ends at the rounded corners, and runs the full side where a corner is square.
  float le0 = rtl ? lo_y + tly : lo_y, le1 = rbl ? hi_y - bly : hi_y;
  if (p.y >= le0 && p.y <= le1)
    dmin = min(dmin, shadow_dev_dist(x, p.x - lo_x, float2(1.0f, 0.0f)));
  float re0 = rtr ? lo_y + try_ : lo_y, re1 = rbr ? hi_y - bry : hi_y;
  if (p.y >= re0 && p.y <= re1)
    dmin = min(dmin, shadow_dev_dist(x, hi_x - p.x, float2(-1.0f, 0.0f)));
  float te0 = rtl ? lo_x + tlx : lo_x, te1 = rtr ? hi_x - trx : hi_x;
  if (p.x >= te0 && p.x <= te1)
    dmin = min(dmin, shadow_dev_dist(x, p.y - lo_y, float2(0.0f, 1.0f)));
  float be0 = rbl ? lo_x + blx : lo_x, be1 = rbr ? hi_x - brx : hi_x;
  if (p.x >= be0 && p.x <= be1)
    dmin = min(dmin, shadow_dev_dist(x, hi_y - p.y, float2(0.0f, -1.0f)));

  // One quarter-ellipse arc per rounded corner, only from the pixels in its corner box.
  if (rtl && p.x < lo_x + tlx && p.y < lo_y + tly) {
    float2 c = float2(lo_x + tlx, lo_y + tly), r = float2(tlx, tly);
    float2 u = (p - c) / r;
    float l = length(u);
    float2 g = (p - c) / (r * r * max(l, 1e-6f));
    dmin = min(dmin, shadow_dev_dist(x, l - 1.0f, g));
  }
  if (rtr && p.x > hi_x - trx && p.y < lo_y + try_) {
    float2 c = float2(hi_x - trx, lo_y + try_), r = float2(trx, try_);
    float2 u = (p - c) / r;
    float l = length(u);
    float2 g = (p - c) / (r * r * max(l, 1e-6f));
    dmin = min(dmin, shadow_dev_dist(x, l - 1.0f, g));
  }
  if (rbr && p.x > hi_x - brx && p.y > hi_y - bry) {
    float2 c = float2(hi_x - brx, hi_y - bry), r = float2(brx, bry);
    float2 u = (p - c) / r;
    float l = length(u);
    float2 g = (p - c) / (r * r * max(l, 1e-6f));
    dmin = min(dmin, shadow_dev_dist(x, l - 1.0f, g));
  }
  if (rbl && p.x < lo_x + blx && p.y > hi_y - bly) {
    float2 c = float2(lo_x + blx, hi_y - bly), r = float2(blx, bly);
    float2 u = (p - c) / r;
    float l = length(u);
    float2 g = (p - c) / (r * r * max(l, 1e-6f));
    dmin = min(dmin, shadow_dev_dist(x, l - 1.0f, g));
  }
  return clamp(0.5f - (in ? -dmin : dmin), 0.0f, 1.0f);
}

/** The two horizontal bounds of an already-clamped rounded box at scanline `sy`. */
static float2 shadow_x_span(float sy, const thread float *box, const thread float *r0, const thread float *r1) {
  float x0 = box[0], y0 = box[1], x1 = x0 + box[2], y1 = y0 + box[3];
  float tlx = max(r0[0], 0.0f), tly = max(r0[1], 0.0f);
  float trx = max(r0[2], 0.0f), try_ = max(r0[3], 0.0f);
  float brx = max(r1[0], 0.0f), bry = max(r1[1], 0.0f);
  float blx = max(r1[2], 0.0f), bly = max(r1[3], 0.0f);
  float xl = x0, xr = x1;
  if (tlx > 0.0f && tly > 0.0f && sy < y0 + tly) {
    float d = (sy - (y0 + tly)) / tly;
    xl = x0 + tlx - tlx * sqrt(max(0.0f, 1.0f - d * d));
  } else if (blx > 0.0f && bly > 0.0f && sy > y1 - bly) {
    float d = (sy - (y1 - bly)) / bly;
    xl = x0 + blx - blx * sqrt(max(0.0f, 1.0f - d * d));
  }
  if (trx > 0.0f && try_ > 0.0f && sy < y0 + try_) {
    float d = (sy - (y0 + try_)) / try_;
    xr = x1 - trx + trx * sqrt(max(0.0f, 1.0f - d * d));
  } else if (brx > 0.0f && bry > 0.0f && sy > y1 - bry) {
    float d = (sy - (y1 - bry)) / bry;
    xr = x1 - brx + brx * sqrt(max(0.0f, 1.0f - d * d));
  }
  return float2(xl, xr);
}

/** The two vertical bounds of an already-clamped rounded box at column `sx`. */
static float2 shadow_y_span(float sx, const thread float *box, const thread float *r0, const thread float *r1) {
  float x0 = box[0], y0 = box[1], x1 = x0 + box[2], y1 = y0 + box[3];
  float tlx = max(r0[0], 0.0f), tly = max(r0[1], 0.0f);
  float trx = max(r0[2], 0.0f), try_ = max(r0[3], 0.0f);
  float brx = max(r1[0], 0.0f), bry = max(r1[1], 0.0f);
  float blx = max(r1[2], 0.0f), bly = max(r1[3], 0.0f);
  float top = y0, bot = y1;
  if (tlx > 0.0f && tly > 0.0f && sx < x0 + tlx) {
    float d = (sx - (x0 + tlx)) / tlx;
    top = y0 + tly - tly * sqrt(max(0.0f, 1.0f - d * d));
  } else if (trx > 0.0f && try_ > 0.0f && sx > x1 - trx) {
    float d = (sx - (x1 - trx)) / trx;
    top = y0 + try_ - try_ * sqrt(max(0.0f, 1.0f - d * d));
  }
  if (blx > 0.0f && bly > 0.0f && sx < x0 + blx) {
    float d = (sx - (x0 + blx)) / blx;
    bot = y1 - bly + bly * sqrt(max(0.0f, 1.0f - d * d));
  } else if (brx > 0.0f && bry > 0.0f && sx > x1 - brx) {
    float d = (sx - (x1 - brx)) / brx;
    bot = y1 - bry + bry * sqrt(max(0.0f, 1.0f - d * d));
  }
  return float2(top, bot);
}

// Gauss-Legendre nodes and weights on [-1, 1], 12 points (the positive half; the negative is
// mirrored).
constant float shadow_gl_node[6] = {
  0.1252334085114689f, 0.3678314989981802f, 0.5873179542866175f,
  0.7699026741943047f, 0.9041172563704749f, 0.9815606342467192f,
};
constant float shadow_gl_weight[6] = {
  0.2491470458134028f, 0.2334925365383548f, 0.2031674267230659f,
  0.1600783285433462f, 0.1069393259953184f, 0.0471753363865118f,
};

/** A square caster's Gaussian convolution: the exact product of two 1D erf intervals. */
static float shadow_square_blur_cov(texture2d<float> lut, float2 p, const thread float *box,
                                    float sigma) {
  float s2 = sigma * 1.4142135623730951f;
  float fx = 0.5f * (shadow_erf(lut, (p.x - box[0]) / s2) -
                     shadow_erf(lut, (p.x - box[0] - box[2]) / s2));
  float fy = 0.5f * (shadow_erf(lut, (p.y - box[1]) / s2) -
                     shadow_erf(lut, (p.y - box[1] - box[3]) / s2));
  return clamp(fx * fy, 0.0f, 1.0f);
}

/**
 * A rounded caster's Gaussian convolution, integrated along the shorter axis. Each sample takes
 * the box's exact span on the other axis, turns it into the exact erf interval, and is weighted
 * by the 1D Gaussian. The interval is the shape's extent, cut at four sigma so the far tail is
 * skipped without losing measurable mass.
 */
static float shadow_quad_cov(texture2d<float> lut, float2 p, const thread float *box,
                             const thread float *r0, const thread float *r1, float sigma) {
  float s2 = sigma * 1.4142135623730951f;
  float inv_sigma = 1.0f / (sigma * 2.5066282746310002f);
  float total = 0.0f;
  if (box[3] <= box[2]) {
    float a = max(box[1], p.y - 4.0f * sigma);
    float b = min(box[1] + box[3], p.y + 4.0f * sigma);
    if (b <= a) return 0.0f;
    float mid = 0.5f * (a + b), hl = 0.5f * (b - a);
    for (int i = 0; i < 12; i++) {
      int j = i < 6 ? i : i - 6;
      float t = (i < 6 ? -1.0f : 1.0f) * shadow_gl_node[j];
      float sy = mid + hl * t;
      float2 sp = shadow_x_span(sy, box, r0, r1);
      if (sp.y <= sp.x) continue;
      float dy = p.y - sy;
      float g = exp(-dy * dy / (2.0f * sigma * sigma)) * inv_sigma;
      float h = 0.5f * (shadow_erf(lut, (p.x - sp.x) / s2) - shadow_erf(lut, (p.x - sp.y) / s2));
      total += shadow_gl_weight[j] * hl * g * h;
    }
  } else {
    float a = max(box[0], p.x - 4.0f * sigma);
    float b = min(box[0] + box[2], p.x + 4.0f * sigma);
    if (b <= a) return 0.0f;
    float mid = 0.5f * (a + b), hl = 0.5f * (b - a);
    for (int i = 0; i < 12; i++) {
      int j = i < 6 ? i : i - 6;
      float t = (i < 6 ? -1.0f : 1.0f) * shadow_gl_node[j];
      float sx = mid + hl * t;
      float2 sp = shadow_y_span(sx, box, r0, r1);
      if (sp.y <= sp.x) continue;
      float dx = p.x - sx;
      float g = exp(-dx * dx / (2.0f * sigma * sigma)) * inv_sigma;
      float h = 0.5f * (shadow_erf(lut, (p.y - sp.x) / s2) - shadow_erf(lut, (p.y - sp.y) / s2));
      total += shadow_gl_weight[j] * hl * g * h;
    }
  }
  return clamp(total, 0.0f, 1.0f);
}

/** One box's coverage: hard pixel coverage or blurred convolution, whichever sigma says. */
static float shadow_cov(texture2d<float> lut, float2 p, float2 dev, const thread float *box,
                        const thread float *r0, const thread float *r1, float sigma,
                        const thread GpuTransform &x) {
  if (!(box[2] > 0.0f && box[3] > 0.0f)) return 0.0f;
  if (sigma > 1e-6f) {
    if (shadow_is_square(r0, r1)) return shadow_square_blur_cov(lut, p, box, sigma);
    return shadow_quad_cov(lut, p, box, r0, r1, sigma);
  }
  if (shadow_is_square(r0, r1)) return shadow_square_cov(dev, box, x);
  return shadow_round_cov(p, box, r0, r1, x);
}

fragment float4 ui_shadow_fragment(ShadowOut in [[stage_in]],
                                   const device GpuShadow *items [[buffer(0)]],
                                   const device GpuTransform *xforms [[buffer(1)]],
                                   const device GpuClip *clips [[buffer(2)]],
                                   texture2d<float> erf_lut [[texture(1)]]) {
  const GpuShadow s = items[in.which];
  const GpuTransform x = xforms[s.xform_id];
  float2 dev = in.pos.xy;
  // inv_t is already -M^-1 t, so the translation must not be subtracted from dev again.
  float2 d = dev;
  float2 p = float2(x.inv[0] * d.x + x.inv[1] * d.y + x.inv_t[0],
                    x.inv[2] * d.x + x.inv[3] * d.y + x.inv_t[1]);
  float cast = shadow_cov(erf_lut, p, dev, s.cast_box, s.cast_r0, s.cast_r1, s.sigma, x);
  float box = shadow_cov(erf_lut, p, dev, s.clip_box, s.clip_r0, s.clip_r1, 0.0f, x);
  float cov = (s.flags & GPU_SHADOW_INSET) ? box * (1.0f - cast) : cast * (1.0f - box);
  // The clip ramps exactly at its rect edges, and a rounded clip cuts by its corner arcs.
  const GpuClip cl = clips[s.clip_id];
  cov *= ui_clip_coverage(cl, dev);
  return float4(s.color[0] * cov, s.color[1] * cov, s.color[2] * cov, s.color[3] * cov);
}

// Glyphs (Stage D): one instance an atlas glyph, a quad over its ink box sampling its page.

struct GlyphOut {
  float4 pos [[position]];
  float2 uv;
  float4 color;
  uint flags [[flat]];
  uint clip_id [[flat]];
  uint scaled [[flat]];
};

// The two ends of the text coverage curve. The host binds the measured pair (1.0, 1.0).
struct GlyphTune {
  float gamma_dark;
  float gamma_light;
  float pad[2];
};

vertex GlyphOut ui_glyph_vertex(uint vid [[vertex_id]], uint iid [[instance_id]],
                                const device GpuGlyph *glyphs [[buffer(0)]],
                                const device GpuTransform *transforms [[buffer(1)]],
                                constant float2 &view [[buffer(3)]]) {
  GpuGlyph g = glyphs[iid];
  float2 corner = float2((vid & 1u) ? 1.0f : 0.0f, (vid & 2u) ? 1.0f : 0.0f);
  float2 local = float2(g.pos_size[0], g.pos_size[1]) +
                 corner * float2(g.pos_size[2], g.pos_size[3]);
  float2 dev = local;
  if (g.xform_id != 0u) {
    GpuTransform t = transforms[g.xform_id];
    dev = float2(t.m[0] * local.x + t.m[2] * local.y + t.t[0],
                 t.m[1] * local.x + t.m[3] * local.y + t.t[1]);
  }
  GlyphOut o;
  o.pos = float4(dev.x / view.x * 2.0f - 1.0f, 1.0f - dev.y / view.y * 2.0f, 0.0f, 1.0f);
  o.uv = float2(g.uv_rect[0], g.uv_rect[1]) +
         corner * float2(g.uv_rect[2] - g.uv_rect[0], g.uv_rect[3] - g.uv_rect[1]);
  o.color = float4((float)((g.color_rgba8 >> 24) & 255u), (float)((g.color_rgba8 >> 16) & 255u),
                   (float)((g.color_rgba8 >> 8) & 255u), (float)(g.color_rgba8 & 255u)) *
            (1.0f / 255.0f);
  o.flags = g.flags;
  o.clip_id = g.clip_id;
  o.scaled = g.xform_id != 0u ? 1u : 0u;
  return o;
}

fragment float4 ui_glyph_mono_fragment(GlyphOut in [[stage_in]],
                                       texture2d<float> atlas [[texture(0)]],
                                       constant GpuClip *clips [[buffer(2)]],
                                       constant GlyphTune &tune [[buffer(4)]]) {
  // The rect clip is snapped in device pixels, and a rounded ancestor cuts the glyph's coverage.
  float clip_cov = ui_clip_coverage(clips[in.clip_id], in.pos.xy);
  if (clip_cov <= 0.0f) discard_fragment();
  constexpr sampler nearest_s(coord::normalized, filter::nearest, address::clamp_to_edge);
  constexpr sampler linear_s(coord::normalized, filter::linear, address::clamp_to_edge);
  float cov = in.scaled != 0u ? atlas.sample(linear_s, in.uv).r : atlas.sample(nearest_s, in.uv).r;
  float a = in.color.a;
  if ((in.flags & GPU_GLYPH_APPLY_GAMMA) != 0u && a > 0.0f) {
    float3 straight = in.color.rgb / a;
    float luma = dot(straight, float3(0.2126f, 0.7152f, 0.0722f));
    cov = pow(cov, mix(tune.gamma_dark, tune.gamma_light, luma));
  }
  return float4(in.color.rgb * cov * clip_cov, a * cov * clip_cov);
}

// A colour glyph's page holds premultiplied BGRA; the instance's alpha scales all four.
fragment float4 ui_glyph_color_fragment(GlyphOut in [[stage_in]],
                                        texture2d<float> atlas [[texture(0)]],
                                        constant GpuClip *clips [[buffer(2)]]) {
  float clip_cov = ui_clip_coverage(clips[in.clip_id], in.pos.xy);
  if (clip_cov <= 0.0f) discard_fragment();
  constexpr sampler nearest_s(coord::normalized, filter::nearest, address::clamp_to_edge);
  constexpr sampler linear_s(coord::normalized, filter::linear, address::clamp_to_edge);
  float4 c = in.scaled != 0u ? atlas.sample(linear_s, in.uv) : atlas.sample(nearest_s, in.uv);
  return c * in.color.a * clip_cov;
}
