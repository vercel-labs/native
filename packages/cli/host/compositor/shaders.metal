// The compositor's one pipeline: every layer is a textured quad drawn with these two functions.
// The build compiles this file into the metallib the app carries, so a launch never compiles it.
#include <metal_stdlib>
using namespace metal;

struct Uniforms {
  float4x4 m;
  float4 params;
  float2 view;
  float2 flags; // MT_SAMPLE_* bits (metal.m), then unused
  float4 tint;
  float4 blur; // the blur pass: 1 along y (0 along x), the tap count, the sigma in texels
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
  float sigma = max(u.blur.z, 0.5f);
  int taps = (int)u.blur.y;
  if (taps < 1) return tex.sample(lin, in.uv);
  float4 sum = float4(0.0f);
  float wsum = 0.0f;
  for (int i = -taps; i <= taps; i++) {
    float w = exp(-float(i * i) / (2.0f * sigma * sigma));
    sum += tex.sample(lin, in.uv + dir * texel * float(i)) * w;
    wsum += w;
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
};

fragment float4 backdrop_fragment(VOut in [[stage_in]], texture2d<float> tex [[texture(0)]],
                                  constant Uniforms &u [[buffer(0)]],
                                  constant BackdropColor &cm [[buffer(1)]]) {
  constexpr sampler lin(coord::normalized, filter::linear, address::clamp_to_edge);
  if (u.params.w > 0.0f) {
    float2 size = float2(u.params.y, u.params.z);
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
