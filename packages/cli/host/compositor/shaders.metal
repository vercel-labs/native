// The compositor's pipelines: every layer is a textured quad drawn with quad_vertex and
// quad_fragment, and a 2D canvas's fills can be drawn with sdf_vertex and sdf_fragment, which work
// out each edge's coverage from the shape instead of sampling it. The build compiles this file into
// the metallib the app carries, so a launch never compiles it.
#include <metal_stdlib>
using namespace metal;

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
  constexpr sampler lin(coord::normalized, filter::linear, address::clamp_to_edge);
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
