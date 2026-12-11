// The compositor's GPU pipelines, written once and compiled offline by scripts/compile-shaders.ts
// into the three generated headers the hosts compile in: shaders_gen.metal (Metal 3.0),
// shaders_spv.h (Vulkan 1.1 SPIR-V) and shaders_dxil.h (SM 6.0 DXIL). The shared instance layouts
// come from gpu_types.h, so the bytes a host writes are the bytes every shader reads.
//
// The binding table is the same on every target: buffer 0/1/2/4 are the instance ring slot,
// transform and clip tables and the auxiliary block; buffer 3 is the view (a push constant on
// Vulkan); texture 0/1 and sampler 0/1 are the pipelines' inputs. Slang's MSL backend emits these
// as the [[buffer(n)]], [[texture(n)]] and [[sampler(n)]] slots the Metal host already binds.
//
// Layout rules for this file (portability across MSL, SPIR-V and DXIL):
// - No float2x2/float4x4 constructors or multiplies: matrix math is explicit on float arrays, so
//   no backend disagrees about row or column major packing.
// - Large flat tables stay in ByteAddressBuffer loads, never in constant buffers with arrays, so
//   their scalar offsets match C byte for byte.
// - Every varying carries an HLSL semantic: MSL uses the locations, DXIL needs the names.

#include "gpu_types.h"

[[vk::binding(0, 0)]] ByteAddressBuffer instances : register(t0, space0);
[[vk::binding(1, 0)]] StructuredBuffer<GpuTransform> xforms : register(t1, space0);
[[vk::binding(2, 0)]] StructuredBuffer<GpuClip> clips : register(t2, space0);

struct ViewPush {
  float2 view;   // device width, height
  float2 _pad;
};
[[vk::push_constant]] ConstantBuffer<ViewPush> u_view : register(b3, space0);

// Auxiliary per-draw blocks (gradient stops, glyph tuning, backdrop colour). Gradients arrive in
// Stage E; the slot is part of the shared table from the first pipeline.
[[vk::binding(4, 0)]] ByteAddressBuffer aux : register(t4, space0);
[[vk::binding(0, 1)]] Texture2D<float4> tex0 : register(t0, space1);
[[vk::binding(1, 1)]] Texture2D<float4> tex1 : register(t1, space1);
[[vk::binding(2, 1)]] SamplerState samp_nearest : register(s0, space0);
[[vk::binding(3, 1)]] SamplerState samp_linear : register(s1, space0);

// ---------------------------------------------------------------------------
// Textured quads: a layer's texture drawn into the window's picture, or a mask cut out of it.

// A quad's uniform block. It must match MTUniforms in metal.m byte for byte. The matrix is the
// host's column-major float[16]; the vertex stage evaluates the two rows it needs explicitly.
struct QuadUniforms {
  float m[16];     // source pixels -> device pixels, column-major
  float4 params;   // opacity, source width, source height, corner radius
  float2 view;     // device width, height
  float2 flags;    // MT_SAMPLE_* bits, then unused
  float4 tint;     // colour multiplied into the sample, white for a plain quad
  float4 blur;     // the blur pass: 1 along y (0 along x), the tap count, then unused
  float w[129];    // the blur pass's kernel, centre first
};

struct QuadOut {
  float4 pos : SV_Position;
  float2 uv : TEXCOORD0;
};

[shader("vertex")]
QuadOut quad_vertex(uint vid : SV_VertexID) {
  QuadUniforms u = instances.Load<QuadUniforms>(0);
  float2 c = float2((vid & 1u) != 0u ? 1.0f : 0.0f, (vid & 2u) != 0u ? 1.0f : 0.0f);
  float2 src = float2(c.x * u.params.y, c.y * u.params.z);
  float dx = u.m[0] * src.x + u.m[4] * src.y + u.m[12];
  float dy = u.m[1] * src.x + u.m[5] * src.y + u.m[13];
  QuadOut o;
  o.pos = float4(dx / u.view.x * 2.0f - 1.0f, 1.0f - dy / u.view.y * 2.0f, 0.0f, 1.0f);
  o.uv = c;
  return o;
}

[shader("fragment")]
float4 quad_fragment(QuadOut in) : SV_Target {
  QuadUniforms u = instances.Load<QuadUniforms>(0);
  if (u.params.w > 0.0f) {
    float2 size = float2(u.params.y, u.params.z);
    float2 p = in.uv * size;
    float2 q = abs(p - size * 0.5f) - (size * 0.5f - u.params.w);
    if (max(q.x, q.y) > 0.0f) discard;
  }
  uint f = (uint)u.flags.x;
  // A quad that scales or turns its texels filters between them (MT_SAMPLE_LINEAR).
  float4 c = (f & 4u) != 0u ? tex0.Sample(samp_linear, in.uv) : tex0.Sample(samp_nearest, in.uv);
  // A WebGL buffer holds straight colour (MT_SAMPLE_PREMULTIPLY), and one without `alpha` is
  // opaque whatever its alpha channel says (MT_SAMPLE_OPAQUE).
  if ((f & 2u) != 0u) c.a = 1.0f;
  if ((f & 1u) != 0u) c.rgb *= c.a;
  return float4(c.rgb * u.tint.rgb, c.a * u.tint.a) * u.params.x;
}

// ---------------------------------------------------------------------------
// The GPU rasterizer's solid fills, borders and rings: the exact pixel coverage from the shape.

#define UI_CORNER_K 0.5522847498f

float2 ui_xform_point(GpuTransform t, float2 p) {
  return float2(t.m[0] * p.x + t.m[2] * p.y + t.t[0],
                t.m[1] * p.x + t.m[3] * p.y + t.t[1]);
}

float ui_axis_coverage(float lo, float hi, float centre) {
  return clamp(min(centre + 0.5f, hi) - max(centre - 0.5f, lo), 0.0f, 1.0f);
}

float ui_rect_coverage(float4 rect, float2 p) {
  return ui_axis_coverage(rect.x, rect.x + rect.z, p.x) *
         ui_axis_coverage(rect.y, rect.y + rect.w, p.y);
}

float2 ui_xform_inverse(GpuTransform t, float2 d) {
  float det = t.m[0] * t.m[3] - t.m[1] * t.m[2];
  if (fabs(det) < 1e-20f) det = 1e-20f;
  float2 q = d - float2(t.t[0], t.t[1]);
  return float2((t.m[3] * q.x - t.m[2] * q.y) / det, (-t.m[1] * q.x + t.m[0] * q.y) / det);
}

// Distance, in device pixels, from a point e (relative to the box's half extents) to a square
// corner. gx and gy are |M^-1 e_x| and |M^-1 e_y|: one device pixel is gx local units along x.
float ui_square_distance(float2 e, float gx, float gy) {
  float dx = e.x / gx;
  float dy = e.y / gy;
  if (e.x > 0.0f && e.y > 0.0f) return length(float2(dx, dy));
  if (e.x > 0.0f) return dx;
  if (e.y > 0.0f) return dy;
  return max(dx, dy);
}

float2 ui_bezier(float2 a, float2 b, float2 c, float2 d, float t) {
  float u = 1.0f - t;
  return u * u * u * a + 3.0f * u * u * t * b + 3.0f * u * t * t * c + t * t * t * d;
}

float2 ui_bezier_deriv(float2 a, float2 b, float2 c, float2 d, float t) {
  float u = 1.0f - t;
  return 3.0f * u * u * (b - a) + 6.0f * u * t * (c - b) + 3.0f * t * t * (d - c);
}

float2 ui_bezier_second(float2 a, float2 b, float2 c, float2 d, float t) {
  return 6.0f * (1.0f - t) * (c - 2.0f * b + a) + 6.0f * t * (d - 2.0f * c + b);
}

// Distance from a local point to a corner's cubic arc. A coarse sample picks the closest stretch,
// then Newton steps on (B(t) - p) . B'(t) = 0 refine it to the curve itself. A flattened polyline
// is a chord inside the arc, and on the tight end of an elliptical corner its sagitta is a visible
// fraction of a pixel; the refined distance does not depend on the arc's size.
float ui_corner_distance(float2 p, float2 s, float2 k1, float2 k2, float2 e) {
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
float ui_corner_sd(GpuTransform t, float2 p, float2 lo, float2 hi,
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
  // Inside is the ellipse's side of the arc. Comparing the point's distance to the corner centre
  // with the closest point's is unreliable on an eccentric corner: the boundary's distance from
  // that centre runs from one radius to the other along the arc.
  float2 u = l / float2(rx, ry);
  float dl = ui_corner_distance(p, s, k1, k2, end);
  return (dot(u, u) > 1.0f ? 1.0f : -1.0f) * dl * t.scale;
}

// Coverage of one filled rounded rect at the device pixel in.pos.xy, from the local point.
float ui_rounded_coverage(GpuTransform t, float2 p, float4 box, float4 r0, float4 r1) {
  float2 hsize = 0.5f * box.zw;
  if (hsize.x < 0.0f) hsize.x = 0.0f;
  if (hsize.y < 0.0f) hsize.y = 0.0f;
  // CSS 3's overlap scaling: a side whose two radii overflow it shrinks every radius by the
  // least ratio, so neighbouring arcs can meet but never cross.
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
  // One device pixel is inv[0..1] local units along x and inv[2..3] along y. Evaluated with
  // explicit squares and dot products, never a float2x2 constructor.
  float gx = length(float2(t.inv[0], t.inv[1]));
  float gy = length(float2(t.inv[2], t.inv[3]));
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

bool ui_has_radii(GpuQuad q) {
  for (int i = 0; i < 4; i++) {
    if (q.radii0[i] != 0.0f || q.radii1[i] != 0.0f) return true;
  }
  return false;
}

// The exact fraction of one pixel a convex quad covers, by Sutherland-Hodgman against the pixel
// square. A turned rect's edges are not axis aligned, so this is the only exact answer.
float rect_pixel_coverage(float2 centre, float2 a, float2 b, float2 c, float2 d) {
  float2 o = centre - float2(0.5f, 0.5f); // the pixel's top-left corner
  float2 corners[4] = {a - o, b - o, c - o, d - o};
  float2 poly[8];
  float2 out[8];
  poly[0] = float2(0.0f, 0.0f);
  poly[1] = float2(1.0f, 0.0f);
  poly[2] = float2(1.0f, 1.0f);
  poly[3] = float2(0.0f, 1.0f);
  float area2 = 0.0f;
  for (int i = 0; i < 4; i++) {
    float2 p0 = corners[i];
    float2 p1 = corners[(i + 1) & 3];
    area2 += p0.x * p1.y - p1.x * p0.y;
  }
  float sgn = area2 < 0.0f ? -1.0f : 1.0f;
  int n = 4;
  for (int e = 0; e < 4 && n > 0; e++) {
    float2 p0 = corners[e];
    float2 p1 = corners[(e + 1) & 3];
    float2 dir = p1 - p0;
    float2 nrm = float2(-dir.y, dir.x) * sgn;
    int m = 0;
    for (int i = 0; i < n; i++) {
      float2 cur = poly[i];
      float2 nxt = poly[(i + 1) % n];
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
    float2 p0 = poly[i];
    float2 p1 = poly[(i + 1) % n];
    area += p0.x * p1.y - p1.x * p0.y;
  }
  return clamp(fabs(area) * 0.5f, 0.0f, 1.0f);
}

float ui_quad_coverage(GpuTransform t, GpuQuad q, float2 lp, float2 dev) {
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
      float4 r0 = float4(max(0.0f, q.radii0[0] - bl), max(0.0f, q.radii0[1] - bt),
                         max(0.0f, q.radii0[2] - br), max(0.0f, q.radii0[3] - bt));
      float4 r1 = float4(max(0.0f, q.radii1[0] - br), max(0.0f, q.radii1[1] - bb),
                         max(0.0f, q.radii1[2] - bl), max(0.0f, q.radii1[3] - bb));
      float4 ibox = float4(q.box[0] + bl, q.box[1] + bt, iw, ih);
      inner = ui_rounded_coverage(t, lp, ibox, r0, r1);
    }
  }
  return clamp(outer - inner, 0.0f, 1.0f);
}

struct UiQuadOut {
  float4 pos : SV_Position;
  float2 local : TEXCOORD0;
  nointerpolation uint iid : TEXCOORD1;
  nointerpolation uint clip_id : TEXCOORD2;
};

[shader("vertex")]
UiQuadOut ui_quad_vertex(uint vid : SV_VertexID, uint iid : SV_InstanceID) {
  GpuQuad q = instances.Load<GpuQuad>(iid * sizeof(GpuQuad));
  GpuTransform x = xforms[q.xform_id];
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
  float2 corner = float2((vid & 1u) != 0u ? 1.0f : 0.0f, (vid & 2u) != 0u ? 1.0f : 0.0f);
  float2 p = float2(corner.x > 0.5f ? hi.x + 1.5f : lo.x - 1.5f,
                    corner.y > 0.5f ? hi.y + 1.5f : lo.y - 1.5f);
  UiQuadOut o;
  o.pos = float4(p.x / u_view.view.x * 2.0f - 1.0f, 1.0f - p.y / u_view.view.y * 2.0f, 0.0f, 1.0f);
  o.local = ui_xform_inverse(x, p);
  o.iid = iid;
  o.clip_id = q.clip_id;
  return o;
}

[shader("fragment")]
float4 ui_quad_fragment(UiQuadOut in) : SV_Target {
  GpuQuad q = instances.Load<GpuQuad>(in.iid * sizeof(GpuQuad));
  GpuTransform x = xforms[q.xform_id];
  float cov = ui_quad_coverage(x, q, in.local, in.pos.xy);
  GpuClip cl = clips[in.clip_id];
  cov *= ui_rect_coverage(float4(cl.rect[0], cl.rect[1], cl.rect[2] - cl.rect[0],
                                 cl.rect[3] - cl.rect[1]), in.pos.xy);
  float4 c = (q.flags & GPU_QUAD_RING) != 0u
                 ? float4(q.border_color[0], q.border_color[1], q.border_color[2], q.border_color[3])
                 : float4(q.fill_color[0], q.fill_color[1], q.fill_color[2], q.fill_color[3]);
  return float4(c.rgb * cov, c.a * cov);
}

// ---------------------------------------------------------------------------
// Convex polygons: a border side's mitered quad or a path subpath. The pixel's exact area inside
// the polygon is the pixel square clipped by every edge's half-plane; the polygon's winding sets
// which side is inside.

struct UiPolyOut {
  float4 pos : SV_Position;
  nointerpolation uint iid : TEXCOORD0;
  nointerpolation uint clip_id : TEXCOORD1;
};

[shader("vertex")]
UiPolyOut ui_poly_vertex(uint vid : SV_VertexID, uint iid : SV_InstanceID) {
  GpuPoly g = instances.Load<GpuPoly>(iid * sizeof(GpuPoly));
  GpuTransform x = xforms[g.xform_id];
  float2 lo = float2(3.0e38f, 3.0e38f);
  float2 hi = float2(-3.0e38f, -3.0e38f);
  uint n = g.count < 3u ? 3u : (g.count > 8u ? 8u : g.count);
  for (uint i = 0u; i < n; i++) {
    float2 d = ui_xform_point(x, float2(g.pos[i][0], g.pos[i][1]));
    lo = min(lo, d);
    hi = max(hi, d);
  }
  // A pixel and a half of slack for the edge's coverage ramp.
  float2 corner = float2((vid & 1u) != 0u ? 1.0f : 0.0f, (vid & 2u) != 0u ? 1.0f : 0.0f);
  float2 dev = float2(corner.x > 0.5f ? hi.x + 1.5f : lo.x - 1.5f,
                      corner.y > 0.5f ? hi.y + 1.5f : lo.y - 1.5f);
  UiPolyOut o;
  o.pos = float4(dev.x / u_view.view.x * 2.0f - 1.0f, 1.0f - dev.y / u_view.view.y * 2.0f, 0.0f,
                 1.0f);
  o.iid = iid;
  o.clip_id = g.clip_id;
  return o;
}

[shader("fragment")]
float4 ui_poly_fragment(UiPolyOut in) : SV_Target {
  GpuPoly g = instances.Load<GpuPoly>(in.iid * sizeof(GpuPoly));
  GpuTransform x = xforms[g.xform_id];
  int n = (int)g.count;
  if (n < 3) n = 3;
  if (n > 8) n = 8;
  float2 pts[8];
  for (int i = 0; i < n; i++) pts[i] = ui_xform_point(x, float2(g.pos[i][0], g.pos[i][1]));
  // The exact area of this pixel inside the polygon: clip the pixel square by every edge's
  // half-plane and take the area. The polygon's winding sets which side is inside. Written out
  // here rather than in a helper so both backends keep the arrays in the fragment's own space.
  float2 o = in.pos.xy - float2(0.5f, 0.5f);
  float2 poly[16];
  float2 outv[16];
  poly[0] = float2(0.0f, 0.0f);
  poly[1] = float2(1.0f, 0.0f);
  poly[2] = float2(1.0f, 1.0f);
  poly[3] = float2(0.0f, 1.0f);
  int m = 4;
  float area2 = 0.0f;
  for (int i = 0; i < n; i++) {
    float2 p0 = pts[i] - o;
    float2 p1 = pts[(i + 1) % n] - o;
    area2 += p0.x * p1.y - p1.x * p0.y;
  }
  float sgn = area2 < 0.0f ? -1.0f : 1.0f;
  for (int e = 0; e < n && m > 0; e++) {
    float2 p0 = pts[e] - o;
    float2 p1 = pts[(e + 1) % n] - o;
    float2 dir = p1 - p0;
    float2 nrm = float2(-dir.y, dir.x) * sgn;
    int k = 0;
    for (int i = 0; i < m; i++) {
      float2 cur = poly[i];
      float2 nxt = poly[(i + 1) % m];
      float dc = dot(nrm, cur - p0);
      float dn = dot(nrm, nxt - p0);
      if (dc >= 0.0f) outv[k++] = cur;
      if ((dc >= 0.0f) != (dn >= 0.0f)) outv[k++] = cur + (nxt - cur) * (dc / (dc - dn));
    }
    for (int i = 0; i < k; i++) poly[i] = outv[i];
    m = k;
  }
  float area = 0.0f;
  for (int i = 0; i < m; i++) {
    float2 p0 = poly[i];
    float2 p1 = poly[(i + 1) % m];
    area += p0.x * p1.y - p1.x * p0.y;
  }
  float cov = clamp(fabs(area) * 0.5f, 0.0f, 1.0f);
  GpuClip cl = clips[in.clip_id];
  cov *= ui_rect_coverage(float4(cl.rect[0], cl.rect[1], cl.rect[2] - cl.rect[0],
                                 cl.rect[3] - cl.rect[1]), in.pos.xy);
  float4 c = float4(g.color[0], g.color[1], g.color[2], g.color[3]);
  return float4(c.rgb * cov, c.a * cov);
}

// ---------------------------------------------------------------------------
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
  float4 pos : SV_Position;
  nointerpolation uint which : TEXCOORD0;
};

float2 shadow_device(GpuTransform x, float2 p) {
  return float2(x.m[0] * p.x + x.m[2] * p.y + x.t[0],
                x.m[1] * p.x + x.m[3] * p.y + x.t[1]);
}

[shader("vertex")]
ShadowOut ui_shadow_vertex(uint vid : SV_VertexID, uint iid : SV_InstanceID) {
  GpuShadow s = instances.Load<GpuShadow>(iid * sizeof(GpuShadow));
  GpuTransform x = xforms[s.xform_id];
  // The caster, grown by the blur's reach (3 sigma each way; the tail beyond that is under
  // 1/255), unioned with the clip box: the shadow is drawn nowhere else.
  float x0 = s.cast_box[0], y0 = s.cast_box[1];
  float x1 = x0 + s.cast_box[2], y1 = y0 + s.cast_box[3];
  float e = 3.0f * s.sigma;
  x0 -= e; y0 -= e; x1 += e; y1 += e;
  x0 = min(x0, s.clip_box[0]);
  y0 = min(y0, s.clip_box[1]);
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
  float2 corner = float2((vid & 1u) != 0u ? 1.0f : 0.0f, (vid & 2u) != 0u ? 1.0f : 0.0f);
  float2 q = float2(corner.x > 0.5f ? hi.x : lo.x, corner.y > 0.5f ? hi.y : lo.y);
  ShadowOut o;
  o.pos = float4(q.x / u_view.view.x * 2.0f - 1.0f, 1.0f - q.y / u_view.view.y * 2.0f, 0.0f, 1.0f);
  o.which = iid;
  return o;
}

/** erf from a 2048-entry table over [-4, 4], sampled with linear filtering: a texture fetch
 *  instead of the divider and exponential the polynomial approximation needs. Beyond 4 the
 *  table holds +-1 (|erf(error)| < 4.7e-8 there). The shadow pipeline binds the table to tex1. */
float shadow_erf(float x) {
  float u = (clamp(x, -4.0f, 4.0f) + 4.0f) * 0.125f;
  return tex1.Sample(samp_linear, float2(u, 0.5f)).r;
}

/**
 * The local distance |f| the implicit value f stands for, in device pixels. A device pixel maps
 * back to the local space through the inverse transform, so a local gradient g is the device
 * gradient A^-T g; dividing by its length turns the local distance into pixels.
 */
float shadow_dev_dist(GpuTransform x, float f, float2 g) {
  float2 dg = float2(x.inv[0] * g.x + x.inv[2] * g.y, x.inv[1] * g.x + x.inv[3] * g.y);
  return fabs(f) / max(length(dg), 1e-6f);
}

bool shadow_is_square(float4 r0, float4 r1) {
  for (int i = 0; i < 4; i++) {
    if (r0[i] != 0.0f || r1[i] != 0.0f) return false;
  }
  return true;
}

/** A square caster's exact pixel coverage: axis-aligned is the product of the edge fractions,
 *  turned is the pixel's intersection area with the parallelogram. */
float shadow_square_cov(float2 dev, float4 box, GpuTransform x) {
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
bool shadow_in_ellipse(float2 p, float2 c, float2 r) {
  float2 u = (p - c) / r;
  return dot(u, u) <= 1.0f;
}

/**
 * A rounded caster's exact-ish coverage from its boundary: the distance to the nearest of the
 * four lines and four quarter-ellipse arcs, in device pixels, with inside and outside deciding
 * the sign of the one-pixel ramp. Per-corner elliptical radii and radii larger than half the box
 * are both just geometry here.
 */
float shadow_round_cov(float2 p, float4 box, float4 r0, float4 r1, GpuTransform x) {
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

  bool inside = p.x >= lo_x && p.x <= hi_x && p.y >= lo_y && p.y <= hi_y;
  if (inside && rtl && p.x < lo_x + tlx && p.y < lo_y + tly)
    inside = shadow_in_ellipse(p, float2(lo_x + tlx, lo_y + tly), float2(tlx, tly));
  if (inside && rtr && p.x > hi_x - trx && p.y < lo_y + try_)
    inside = shadow_in_ellipse(p, float2(hi_x - trx, lo_y + try_), float2(trx, try_));
  if (inside && rbr && p.x > hi_x - brx && p.y > hi_y - bry)
    inside = shadow_in_ellipse(p, float2(hi_x - brx, hi_y - bry), float2(brx, bry));
  if (inside && rbl && p.x < lo_x + blx && p.y > hi_y - bly)
    inside = shadow_in_ellipse(p, float2(lo_x + blx, hi_y - bly), float2(blx, bly));

  float dmin = 1e9f;
  // The four straight sides, each only where the shape's boundary really is that line: it starts
  // and ends at the rounded corners, and runs the full side where a corner is square.
  float le0 = rtl ? lo_y + tly : lo_y, le1 = rbl ? hi_y - bly : hi_y;
  if (p.y >= le0 && p.y <= le1) dmin = min(dmin, shadow_dev_dist(x, p.x - lo_x, float2(1.0f, 0.0f)));
  float re0 = rtr ? lo_y + try_ : lo_y, re1 = rbr ? hi_y - bry : hi_y;
  if (p.y >= re0 && p.y <= re1) dmin = min(dmin, shadow_dev_dist(x, hi_x - p.x, float2(-1.0f, 0.0f)));
  float te0 = rtl ? lo_x + tlx : lo_x, te1 = rtr ? hi_x - trx : hi_x;
  if (p.x >= te0 && p.x <= te1) dmin = min(dmin, shadow_dev_dist(x, p.y - lo_y, float2(0.0f, 1.0f)));
  float be0 = rbl ? lo_x + blx : lo_x, be1 = rbr ? hi_x - brx : hi_x;
  if (p.x >= be0 && p.x <= be1) dmin = min(dmin, shadow_dev_dist(x, hi_y - p.y, float2(0.0f, -1.0f)));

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
  return clamp(0.5f - (inside ? -dmin : dmin), 0.0f, 1.0f);
}

/** The two horizontal bounds of an already-clamped rounded box at scanline `sy`. */
float2 shadow_x_span(float sy, float4 box, float4 r0, float4 r1) {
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
float2 shadow_y_span(float sx, float4 box, float4 r0, float4 r1) {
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
static const float shadow_gl_node[6] = {
  0.1252334085114689f, 0.3678314989981802f, 0.5873179542866175f,
  0.7699026741943047f, 0.9041172563704749f, 0.9815606342467192f,
};
static const float shadow_gl_weight[6] = {
  0.2491470458134028f, 0.2334925365383548f, 0.2031674267230659f,
  0.1600783285433462f, 0.1069393259953184f, 0.0471753363865118f,
};

/** A square caster's Gaussian convolution: the exact product of two 1D erf intervals. */
float shadow_square_blur_cov(float2 p, float4 box, float sigma) {
  float s2 = sigma * 1.4142135623730951f;
  float fx = 0.5f * (shadow_erf((p.x - box[0]) / s2) - shadow_erf((p.x - box[0] - box[2]) / s2));
  float fy = 0.5f * (shadow_erf((p.y - box[1]) / s2) - shadow_erf((p.y - box[1] - box[3]) / s2));
  return clamp(fx * fy, 0.0f, 1.0f);
}

/**
 * A rounded caster's Gaussian convolution, integrated along the shorter axis. Each sample takes
 * the box's exact span on the other axis, turns it into the exact erf interval, and is weighted
 * by the 1D Gaussian. The interval is the shape's extent, cut at four sigma so the far tail is
 * skipped without losing measurable mass.
 */
float shadow_quad_cov(float2 p, float4 box, float4 r0, float4 r1, float sigma) {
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
      float h = 0.5f * (shadow_erf((p.x - sp.x) / s2) - shadow_erf((p.x - sp.y) / s2));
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
      float h = 0.5f * (shadow_erf((p.y - sp.x) / s2) - shadow_erf((p.y - sp.y) / s2));
      total += shadow_gl_weight[j] * hl * g * h;
    }
  }
  return clamp(total, 0.0f, 1.0f);
}

/** One box's coverage: hard pixel coverage or blurred convolution, whichever sigma says. */
float shadow_cov(float2 p, float2 dev, float4 box, float4 r0, float4 r1, float sigma,
                 GpuTransform x) {
  if (!(box[2] > 0.0f && box[3] > 0.0f)) return 0.0f;
  if (sigma > 1e-6f) {
    if (shadow_is_square(r0, r1)) return shadow_square_blur_cov(p, box, sigma);
    return shadow_quad_cov(p, box, r0, r1, sigma);
  }
  if (shadow_is_square(r0, r1)) return shadow_square_cov(dev, box, x);
  return shadow_round_cov(p, box, r0, r1, x);
}

[shader("fragment")]
float4 ui_shadow_fragment(ShadowOut in) : SV_Target {
  GpuShadow s = instances.Load<GpuShadow>(in.which * sizeof(GpuShadow));
  GpuTransform x = xforms[s.xform_id];
  float2 dev = in.pos.xy;
  // inv_t is already -M^-1 t, so the translation must not be subtracted from dev again.
  float2 d = dev;
  float2 p = float2(x.inv[0] * d.x + x.inv[1] * d.y + x.inv_t[0],
                    x.inv[2] * d.x + x.inv[3] * d.y + x.inv_t[1]);
  float4 cast_box = float4(s.cast_box[0], s.cast_box[1], s.cast_box[2], s.cast_box[3]);
  float4 cast_r0 = float4(s.cast_r0[0], s.cast_r0[1], s.cast_r0[2], s.cast_r0[3]);
  float4 cast_r1 = float4(s.cast_r1[0], s.cast_r1[1], s.cast_r1[2], s.cast_r1[3]);
  float4 clip_box = float4(s.clip_box[0], s.clip_box[1], s.clip_box[2], s.clip_box[3]);
  float4 clip_r0 = float4(s.clip_r0[0], s.clip_r0[1], s.clip_r0[2], s.clip_r0[3]);
  float4 clip_r1 = float4(s.clip_r1[0], s.clip_r1[1], s.clip_r1[2], s.clip_r1[3]);
  float cast = shadow_cov(p, dev, cast_box, cast_r0, cast_r1, s.sigma, x);
  float box = shadow_cov(p, dev, clip_box, clip_r0, clip_r1, 0.0f, x);
  float cov = ((s.flags & GPU_SHADOW_INSET) != 0u) ? box * (1.0f - cast) : cast * (1.0f - box);
  // The clip ramps exactly at its rect edges.
  GpuClip cl = clips[s.clip_id];
  cov *= ui_rect_coverage(float4(cl.rect[0], cl.rect[1], cl.rect[2] - cl.rect[0],
                                 cl.rect[3] - cl.rect[1]), dev);
  return float4(s.color[0] * cov, s.color[1] * cov, s.color[2] * cov, s.color[3] * cov);
}

// ---------------------------------------------------------------------------
// Images: 2D canvases, decoded images, video frames, fallback spans and offscreen targets.

struct UiImageOut {
  float4 pos : SV_Position;
  float2 local : TEXCOORD0;
  nointerpolation float4 rect_dev : TEXCOORD1;  // destination box in device pixels: x, y, w, h
  nointerpolation float4 box : TEXCOORD2;       // dst_box in local space
  nointerpolation float4 src_uv : TEXCOORD3;
  nointerpolation float4 uv_clamp : TEXCOORD4;
  nointerpolation float4 tint : TEXCOORD5;
  nointerpolation uint clip_id : TEXCOORD6;
  nointerpolation uint flags : TEXCOORD7;
};

[shader("vertex")]
UiImageOut ui_image_vertex(uint vid : SV_VertexID, uint iid : SV_InstanceID) {
  GpuImage im = instances.Load<GpuImage>(iid * sizeof(GpuImage));
  GpuTransform x = xforms[im.xform_id];
  float2 origin = float2(im.dst_box[0], im.dst_box[1]);
  float2 size = float2(im.dst_box[2], im.dst_box[3]);
  float2 p00 = ui_xform_point(x, origin);
  float2 p10 = ui_xform_point(x, origin + float2(size.x, 0.0f));
  float2 p01 = ui_xform_point(x, origin + float2(0.0f, size.y));
  float2 p11 = ui_xform_point(x, origin + size);
  float2 lo = min(min(p00, p10), min(p01, p11));
  float2 hi = max(max(p00, p10), max(p01, p11));
  // One and a half device pixels around the box, so the fragment's edge coverage has a fragment
  // to land in at a fractional or turned edge.
  float2 corner = float2((vid & 1u) != 0u ? 1.0f : 0.0f, (vid & 2u) != 0u ? 1.0f : 0.0f);
  float2 d = float2(corner.x > 0.5f ? hi.x + 1.5f : lo.x - 1.5f,
                    corner.y > 0.5f ? hi.y + 1.5f : lo.y - 1.5f);
  UiImageOut o;
  o.pos = float4(d.x / u_view.view.x * 2.0f - 1.0f, 1.0f - d.y / u_view.view.y * 2.0f, 0.0f, 1.0f);
  // The local point the padded corner maps back to, so the interpolated local coordinate is the
  // exact inverse of the transform at every pixel.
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

[shader("fragment")]
float4 ui_image_fragment(UiImageOut in) : SV_Target {
  GpuClip cl = clips[in.clip_id];
  float2 u = (in.local - in.box.xy) / max(in.box.zw, float2(1e-6f, 1e-6f));
  float2 uv = in.src_uv.xy + u * (in.src_uv.zw - in.src_uv.xy);
  float4 c;
  if ((in.flags & GPU_IMAGE_NEAREST) != 0u) {
    // image-rendering: pixelated / crisp-edges. The texel under the destination pixel centre,
    // computed from the device rect in one step so integer scaling matches Chrome exactly.
    uint tw, th;
    tex0.GetDimensions(tw, th);
    float2 tsize = float2((float)tw, (float)th);
    float2 rel = (in.pos.xy - in.rect_dev.xy) / max(in.rect_dev.zw, float2(1e-6f, 1e-6f));
    float2 coord = rel * (in.src_uv.zw - in.src_uv.xy) * tsize + in.src_uv.xy * tsize;
    if ((in.flags & GPU_IMAGE_FLIP_Y) != 0u) coord.y = tsize.y - coord.y;
    coord = clamp(coord, in.uv_clamp.xy * tsize, in.uv_clamp.zw * tsize);
    int2 t = int2(clamp(floor(coord), float2(0.0f, 0.0f), tsize - float2(1.0f, 1.0f)));
    c = tex0.Load(int3(t, 0));
  } else {
    if ((in.flags & GPU_IMAGE_FLIP_Y) != 0u) uv.y = 1.0f - uv.y;
    uv = clamp(uv, in.uv_clamp.xy, in.uv_clamp.zw);
    c = (in.flags & GPU_IMAGE_LINEAR) != 0u ? tex0.Sample(samp_linear, uv) : tex0.Sample(samp_nearest, uv);
  }
  // The compositor's order: an opaque buffer's alpha is forced first, then a straight-alpha
  // buffer is premultiplied.
  if ((in.flags & GPU_IMAGE_OPAQUE) != 0u) c.a = 1.0f;
  if ((in.flags & GPU_IMAGE_PREMULTIPLY) != 0u) c.rgb *= c.a;
  if ((in.flags & GPU_IMAGE_BGRA_SWIZZLE) != 0u) c.rgb = c.bgr;
  float cov = ui_rect_coverage(in.rect_dev, in.pos.xy) *
              ui_rect_coverage(float4(cl.rect[0], cl.rect[1], cl.rect[2] - cl.rect[0],
                                      cl.rect[3] - cl.rect[1]), in.pos.xy);
  return c * in.tint * cov;
}
