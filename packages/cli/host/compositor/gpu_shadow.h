// Box shadows as GPU primitives: the CPU side. Encodes one CMD_SHADOW or CMD_SHADOW_INSET into
// the GpuShadow instance the ui_shadow shader draws, reproducing the geometry the CoreGraphics
// replay draws today: the spread-adjusted caster (CSS Backgrounds 3), the offset, and for a
// shadow with no blur the same device-pixel snapping a background gets.
//
// The instance itself and the transform it indexes are gpu_types.h's, shared byte for byte with
// the shader.

#ifndef NATIVE_GPU_SHADOW_H
#define NATIVE_GPU_SHADOW_H

#include <math.h>

#include "gpu_types.h"

/** The inverse of a 2x3 transform in the GpuTransform packing: local = inv * device + inv_t. */
static inline void gpu_transform_invert(const double m[4], const double t[2],
                                        float inv[4], float inv_t[2]) {
  double det = m[0] * m[3] - m[1] * m[2];
  if (fabs(det) < 1e-12) det = det < 0 ? -1e-12 : 1e-12;
  double i0 = m[3] / det, i1 = -m[2] / det, i2 = -m[1] / det, i3 = m[0] / det;
  inv[0] = (float)i0; inv[1] = (float)i1; inv[2] = (float)i2; inv[3] = (float)i3;
  inv_t[0] = (float)(-(i0 * t[0] + i1 * t[1]));
  inv_t[1] = (float)(-(i2 * t[0] + i3 * t[1]));
}

/** Whether every corner of a shadow shape has no radius. */
static inline int gpu_shadow_square(const double *r) {
  for (int k = 0; k < 8; k++) if (r[k] != 0) return 0;
  return 1;
}

/**
 * How much of the box's edge a corner covers: twice the smaller share of the width and the
 * height its radii take up (CSS Backgrounds 3). The same expression as the replay's
 * shadow_coverage, because the shadow's spread must agree with the box the replay draws.
 */
static inline double gpu_shadow_coverage(double rw, double rh, double w, double h) {
  double a = 2 * rw / w, b = 2 * rh / h;
  if (isnan(a) || isnan(b)) return 0;
  return a < b ? a : b;
}

/** The radius a shadow spreads to on one axis: the outset-adjusted border radius. */
static inline double gpu_shadow_spread_radius(double r, double spread, double coverage) {
  if (!(r > 0)) return 0;
  if (r > spread || coverage > 1) return r + spread;
  double q = 1 - r / spread;
  return r + spread * (1 - q * q * q * (1 - coverage * coverage * coverage));
}

/** The corner radius of the hole an inset shadow's spread leaves; a square corner stays square. */
static inline double gpu_shadow_inset_radius(double r, double spread) {
  if (!(r > 0)) return 0;
  double d = -spread;
  if (!(d > 0)) {
    double v = r + d;
    return v > 0 ? v : 0;
  }
  return gpu_shadow_spread_radius(r, d, 0);
}

/**
 * Snap a local-space box the way the replay's snapped_for_ctm does. Without a transform it
 * rounds the user-space coordinates. With one, only a transform that keeps rectangles
 * axis-aligned (a scale, a quarter turn, a reflection) snaps in device space; anything else,
 * a rotation or a skew included, rounds in user space and lets the rasterizer antialias it.
 */
static inline void gpu_shadow_snap_box(double x, double y, double w, double h,
                                       const double m[4], const double t[2], int transformed,
                                       double ph, double out[4]) {
  if (transformed) {
    int diagonal = m[1] == 0 && m[2] == 0 && m[0] != 0 && m[3] != 0;
    int anti = m[0] == 0 && m[3] == 0 && m[1] != 0 && m[2] != 0;
    if (diagonal || anti) {
      // The replay snaps in device space through its CTM, which is the page map flipped about
      // the target height: a half-pixel tie rounds the other way than it would in the y-down
      // space, so this mirrors the replay's corners, rounding and inverse exactly.
      double ta = m[0], tb = -m[1], tc = m[2], td = -m[3];
      double ttx = t[0], tty = ph - t[1];
      double den = ta * td - tb * tc;
      double px[2] = {x, x + w}, py[2] = {y, y + h};
      double ux[4], uy[4];
      for (int i = 0; i < 4; i++) {
        double X = ta * px[i & 1] + tc * py[i >> 1] + ttx;
        double Y = tb * px[i & 1] + td * py[i >> 1] + tty;
        X = round(X);
        Y = round(Y);
        ux[i] = (td * (X - ttx) - tc * (Y - tty)) / den;
        uy[i] = (ta * (Y - tty) - tb * (X - ttx)) / den;
      }
      double X0 = fmin(fmin(ux[0], ux[1]), fmin(ux[2], ux[3]));
      double X1 = fmax(fmax(ux[0], ux[1]), fmax(ux[2], ux[3]));
      double Y0 = fmin(fmin(uy[0], uy[1]), fmin(uy[2], uy[3]));
      double Y1 = fmax(fmax(uy[0], uy[1]), fmax(uy[2], uy[3]));
      out[0] = X0; out[1] = Y0; out[2] = X1 - X0; out[3] = Y1 - Y0;
      return;
    }
  }
  double x0 = round(x), y0 = round(y), x1 = round(x + w), y1 = round(y + h);
  out[0] = x0; out[1] = y0; out[2] = x1 - x0; out[3] = y1 - y0;
}

/**
 * Store eight corner radii, clamped the way the replay's round_path clamps them: a negative
 * radius is zero, a horizontal one at most the box's width, a vertical one at most its height.
 */
static inline void gpu_shadow_store_radii(float dst0[4], float dst1[4], const double r[8],
                                          double w, double h) {
  for (int k = 0; k < 8; k++) {
    double v = r[k];
    if (v < 0) v = 0;
    double lim = (k & 1) ? h : w;
    if (v > lim) v = lim;
    if (k < 4) dst0[k] = (float)v;
    else dst1[k - 4] = (float)v;
  }
}

/**
 * Encode one shadow. `x, y, w, h, r` is the border box for an outer shadow and the padding box
 * for an inset one, in local space; `spread` is the CSS spread and `blur` the CSS blur radius.
 * `m, t` maps local to device and `transformed` says whether a non-scroll CSS transform is
 * active, which is what decides where a hard shadow's boxes snap.
 */
static inline void gpu_shadow_encode(GpuShadow *out, int inset,
                                     double x, double y, double w, double h, const double r[8],
                                     double dx, double dy, double blur, double spread,
                                     uint32_t color, const double m[4], const double t[2],
                                     int transformed, double ph, uint32_t xform_id,
                                     uint32_t clip_id) {
  int hard = !(blur > 0);
  double grown[8], inner[8];
  for (int k = 0; k < 8; k += 2) {
    double cov = gpu_shadow_coverage(r[k], r[k + 1], w, h);
    grown[k] = gpu_shadow_spread_radius(r[k], spread, cov);
    grown[k + 1] = gpu_shadow_spread_radius(r[k + 1], spread, cov);
  }
  for (int k = 0; k < 8; k++) inner[k] = gpu_shadow_inset_radius(r[k], spread);

  double cast[4], clip[4];
  const double *cast_r, *clip_r;
  if (inset) {
    cast[0] = x + spread + dx; cast[1] = y + spread + dy;
    cast[2] = w - 2 * spread; cast[3] = h - 2 * spread;
    clip[0] = x; clip[1] = y; clip[2] = w; clip[3] = h;
    cast_r = inner; clip_r = r;
  } else {
    cast[0] = x - spread + dx; cast[1] = y - spread + dy;
    cast[2] = w + 2 * spread; cast[3] = h + 2 * spread;
    clip[0] = x; clip[1] = y; clip[2] = w; clip[3] = h;
    cast_r = grown; clip_r = r;
  }

  // A hard shadow is the shape itself, so a square one snaps to the pixel grid exactly as the
  // box's own fill does; a rounded one keeps its path unsnapped. A blurred shadow's shape is
  // drawn far off screen and never rasterized, so its own box is never snapped, but its clip is
  // the element's box, which the page paints snapped: an unsnapped clip leaves a fringe along
  // the background at a fractional position.
  if (hard && gpu_shadow_square(cast_r)) {
    double s[4]; gpu_shadow_snap_box(cast[0], cast[1], cast[2], cast[3], m, t, transformed, ph, s);
    cast[0] = s[0]; cast[1] = s[1]; cast[2] = s[2]; cast[3] = s[3];
  }
  if (gpu_shadow_square(clip_r)) {
    double s[4]; gpu_shadow_snap_box(clip[0], clip[1], clip[2], clip[3], m, t, transformed, ph, s);
    clip[0] = s[0]; clip[1] = s[1]; clip[2] = s[2]; clip[3] = s[3];
  }

  out->cast_box[0] = (float)cast[0]; out->cast_box[1] = (float)cast[1];
  out->cast_box[2] = (float)cast[2]; out->cast_box[3] = (float)cast[3];
  gpu_shadow_store_radii(out->cast_r0, out->cast_r1, cast_r, cast[2], cast[3]);
  out->clip_box[0] = (float)clip[0]; out->clip_box[1] = (float)clip[1];
  out->clip_box[2] = (float)clip[2]; out->clip_box[3] = (float)clip[3];
  gpu_shadow_store_radii(out->clip_r0, out->clip_r1, clip_r, clip[2], clip[3]);

  double a = (color & 255) / 255.0;
  out->color[0] = (float)(((color >> 24) & 255) / 255.0 * a);
  out->color[1] = (float)(((color >> 16) & 255) / 255.0 * a);
  out->color[2] = (float)(((color >> 8) & 255) / 255.0 * a);
  out->color[3] = (float)a;
  out->sigma = hard ? 0.0f : (float)(blur * 0.5);

  int elliptical = 0;
  for (int k = 0; k < 8; k += 2) {
    if (cast_r[k] != cast_r[k + 1]) elliptical = 1;
    if (clip_r[k] != clip_r[k + 1]) elliptical = 1;
  }
  out->xform_id = xform_id;
  out->clip_id = clip_id;
  out->flags = (inset ? GPU_SHADOW_INSET : 0u) | (elliptical ? GPU_SHADOW_ELLIPTICAL : 0u) |
               (hard ? GPU_SHADOW_HARD_SNAPPED : 0u);
}

#endif
