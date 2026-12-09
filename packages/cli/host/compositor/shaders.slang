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
  float4 s = (f & 4u) != 0u ? tex0.Sample(samp_linear, in.uv) : tex0.Sample(samp_nearest, in.uv);
  // A single-channel texture (a mask or a coverage page) samples as its red channel, as the old
  // texture2d<float> did on Metal.
  float c = s.r;
  float a = 1.0f;
  // A WebGL buffer holds straight colour (MT_SAMPLE_PREMULTIPLY), and one without `alpha` is
  // opaque whatever its alpha channel says (MT_SAMPLE_OPAQUE).
  if ((f & 2u) != 0u) a = 1.0f;
  if ((f & 1u) != 0u) c *= a;
  return float4(c * u.tint.r, c * u.tint.g, c * u.tint.b, a * u.tint.a) * u.params.x;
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
