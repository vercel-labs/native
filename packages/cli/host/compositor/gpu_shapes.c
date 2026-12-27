// Stage B lowering, mirroring the CoreGraphics replay in packages/cli/host/macos.m: the same
// snapping, the same radius clamping, the same polygon parsing. What differs is the output: one
// GpuQuad per shape (or a run of quads for a decoration line), and GpuPoly instances for convex
// path subpaths.
#include "gpu_shapes.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

/** The most quads one decoration line may expand to. */
#define LINE_MAX_QUADS 512
/** The most vertices a parsed subpath may hold (a rounded border side has dozens). */
#define POLY_MAX_POINTS 64

void gpu_color_unpack(uint32_t rgba, float out[4]) {
  float a = (float)(rgba & 255u) / 255.0f;
  out[0] = (float)((rgba >> 24) & 255u) / 255.0f * a;
  out[1] = (float)((rgba >> 16) & 255u) / 255.0f * a;
  out[2] = (float)((rgba >> 8) & 255u) / 255.0f * a;
  out[3] = a;
}

// --- Snapping. These are macos.m's snapped_rect / snapped_for_ctm / snap_vertex, against a
// GpuTransform instead of a CGContext. ---

static void snap_user_space(double *x, double *y, double *w, double *h) {
  double x0 = round(*x), y0 = round(*y), x1 = round(*x + *w), y1 = round(*y + *h);
  *x = x0;
  *y = y0;
  *w = x1 - x0;
  *h = y1 - y0;
}

/** A device-space y rounded the way the replay's flipped CTM rounds it: CoreGraphics rounds in
 *  its y-up space, so a half-pixel tie lands on the lower device row. The target height is a
 *  whole number of pixels, which makes this exactly that space's rounding reflected back. */
static double snap_device_y(double y) {
  return ceil(y - 0.5);
}

static int keeps_rect_axis_aligned(const GpuTransform *t, int *diagonal, int *anti) {
  double a = t->m[0], b = t->m[1], c = t->m[2], d = t->m[3];
  *diagonal = b == 0 && c == 0 && a != 0 && d != 0;
  *anti = a == 0 && d == 0 && b != 0 && c != 0;
  return *diagonal || *anti;
}

static void snap_rect(const GpuTransform *t, int transformed, double *x, double *y, double *w,
                      double *h) {
  if (!transformed) {
    snap_user_space(x, y, w, h);
    return;
  }
  int diagonal = 0, anti = 0;
  if (!keeps_rect_axis_aligned(t, &diagonal, &anti)) {
    snap_user_space(x, y, w, h);
    return;
  }
  double a = t->m[0], b = t->m[1], c = t->m[2], d = t->m[3], tx = t->t[0], ty = t->t[1];
  double px[2] = {*x, *x + *w}, py[2] = {*y, *y + *h};
  double dx[4], dy[4];
  for (int i = 0; i < 4; i++) {
    dx[i] = a * px[i & 1] + c * py[i >> 1] + tx;
    dy[i] = b * px[i & 1] + d * py[i >> 1] + ty;
  }
  double x0 = fmin(fmin(dx[0], dx[1]), fmin(dx[2], dx[3]));
  double x1 = fmax(fmax(dx[0], dx[1]), fmax(dx[2], dx[3]));
  double y0 = fmin(fmin(dy[0], dy[1]), fmin(dy[2], dy[3]));
  double y1 = fmax(fmax(dy[0], dy[1]), fmax(dy[2], dy[3]));
  x0 = round(x0);
  y0 = snap_device_y(y0);
  x1 = round(x1);
  y1 = snap_device_y(y1);
  double den = a * d - b * c;
  double ux[4], uy[4];
  for (int i = 0; i < 4; i++) {
    double X = (i & 1) ? x1 : x0, Y = (i >> 1) ? y1 : y0;
    double rx = X - tx, ry = Y - ty;
    ux[i] = (d * rx - c * ry) / den;
    uy[i] = (a * ry - b * rx) / den;
  }
  double X0 = fmin(fmin(ux[0], ux[1]), fmin(ux[2], ux[3]));
  double X1 = fmax(fmax(ux[0], ux[1]), fmax(ux[2], ux[3]));
  double Y0 = fmin(fmin(uy[0], uy[1]), fmin(uy[2], uy[3]));
  double Y1 = fmax(fmax(uy[0], uy[1]), fmax(uy[2], uy[3]));
  *x = X0;
  *y = Y0;
  *w = X1 - X0;
  *h = Y1 - Y0;
}

static void gpu_snap_vertex(const GpuTransform *t, int transformed, double *px, double *py) {
  if (!transformed) {
    *px = round(*px);
    *py = round(*py);
    return;
  }
  int diagonal = 0, anti = 0;
  if (!keeps_rect_axis_aligned(t, &diagonal, &anti)) return;
  double a = t->m[0], b = t->m[1], c = t->m[2], d = t->m[3], tx = t->t[0], ty = t->t[1];
  double X = round(a * *px + c * *py + tx);
  double Y = snap_device_y(b * *px + d * *py + ty);
  double rx = X - tx, ry = Y - ty;
  double den = a * d - b * c;
  *px = (d * rx - c * ry) / den;
  *py = (a * ry - b * rx) / den;
}

// --- Primitive filling. ---

static void quad_init(GpuQuad *q, const GpuTransform *xf, uint32_t xform_id, uint32_t clip_id) {
  (void)xf;
  memset(q, 0, sizeof *q);
  q->xform_id = xform_id;
  q->clip_id = clip_id;
}

static int rect_is_axis_aligned(const GpuTransform *t) {
  return t->m[1] == 0.0 && t->m[2] == 0.0;
}

static int any_radius_nonzero(const double r[8]) {
  for (int i = 0; i < 8; i++) {
    if (r[i] != 0.0) return 1;
  }
  return 0;
}

static int radii_elliptical(const double r[8]) {
  for (int i = 0; i < 8; i += 2) {
    if (r[i] != r[i + 1]) return 1;
  }
  return 0;
}

// Clamps the eight radii the way round_path does: negatives to zero, x radii to the width, y
// radii to the height, and a corner square when either of its radii is zero (the runtime's own
// borderRadii does this too; round_path's degenerate curve fills the same region).
static void clamp_radii(double r[8], double w, double h) {
  for (int i = 0; i < 8; i++) {
    double v = r[i];
    if (v < 0) v = 0;
    if ((i & 1) == 0) {
      if (v > w) v = w;
    } else {
      if (v > h) v = h;
    }
    r[i] = v;
  }
  for (int i = 0; i < 8; i += 2) {
    if (!(r[i] > 0) || !(r[i + 1] > 0)) r[i] = r[i + 1] = 0;
  }
}

static void fill_quad_shape(GpuQuad *q, double x, double y, double w, double h, const double r[8],
                            uint32_t color, const GpuTransform *xf, uint32_t xform_id,
                            uint32_t clip_id) {
  quad_init(q, xf, xform_id, clip_id);
  q->box[0] = (float)x;
  q->box[1] = (float)y;
  q->box[2] = (float)w;
  q->box[3] = (float)h;
  for (int i = 0; i < 4; i++) q->radii0[i] = (float)r[i];
  for (int i = 0; i < 4; i++) q->radii1[i] = (float)r[4 + i];
  gpu_color_unpack(color, q->fill_color);
  if (!any_radius_nonzero(r) && rect_is_axis_aligned(xf)) q->flags |= GPU_QUAD_AXIS_FAST;
  if (radii_elliptical(r)) q->flags |= GPU_QUAD_ELLIPTICAL;
}

int gpu_quads_for_fill(double x, double y, double w, double h, double radius, uint32_t color,
                       const GpuTransform *xf, int transformed, uint32_t xform_id, uint32_t clip_id,
                       GpuQuad *out, int max) {
  if (max < 1) return GPU_SHAPES_FALLBACK;
  snap_rect(xf, transformed, &x, &y, &w, &h);
  if (!(w > 0) || !(h > 0)) return 0;
  double r[8] = {0, 0, 0, 0, 0, 0, 0, 0};
  if (radius > 0) {
    double m = (w < h ? w : h) / 2;
    if (radius > m) radius = m;
    for (int i = 0; i < 8; i++) r[i] = radius;
  }
  fill_quad_shape(&out[0], x, y, w, h, r, color, xf, xform_id, clip_id);
  return 1;
}

int gpu_quads_for_fill_round(double x, double y, double w, double h, const double r[8],
                             uint32_t color, const GpuTransform *xf, uint32_t xform_id,
                             uint32_t clip_id, GpuQuad *out, int max) {
  if (max < 1) return GPU_SHAPES_FALLBACK;
  if (w < 0) w = 0;
  if (h < 0) h = 0;
  if (!(w > 0) || !(h > 0)) return 0;
  double cr[8];
  memcpy(cr, r, sizeof cr);
  clamp_radii(cr, w, h);
  fill_quad_shape(&out[0], x, y, w, h, cr, color, xf, xform_id, clip_id);
  return 1;
}

int gpu_quads_for_ring(double x, double y, double w, double h, double radius, double line_width,
                       uint32_t color, const GpuTransform *xf, uint32_t xform_id, uint32_t clip_id,
                       GpuQuad *out, int max) {
  if (max < 1) return GPU_SHAPES_FALLBACK;
  if (w < 0) w = 0;
  if (h < 0) h = 0;
  if (!(w > 0) || !(h > 0)) return 0;
  if (!(line_width > 0)) return GPU_SHAPES_FALLBACK;
  // rounded() clamps the radius to half the shorter side, circular.
  double m = (w < h ? w : h) / 2;
  if (radius > m) radius = m;
  if (radius < 0) radius = 0;
  double r[8];
  for (int i = 0; i < 8; i++) r[i] = radius;
  if (w - 2 * line_width <= 0 || h - 2 * line_width <= 0) {
    // The inner box has no area, so the even-odd fill leaves the outer shape whole.
    fill_quad_shape(&out[0], x, y, w, h, r, color, xf, xform_id, clip_id);
    return 1;
  }
  quad_init(&out[0], xf, xform_id, clip_id);
  out[0].box[0] = (float)x;
  out[0].box[1] = (float)y;
  out[0].box[2] = (float)w;
  out[0].box[3] = (float)h;
  for (int i = 0; i < 4; i++) out[0].radii0[i] = (float)r[i];
  for (int i = 0; i < 4; i++) out[0].radii1[i] = (float)r[4 + i];
  gpu_color_unpack(color, out[0].border_color);
  out[0].flags |= GPU_QUAD_RING;
  out[0].border_w[0] = out[0].border_w[1] = out[0].border_w[2] = out[0].border_w[3] =
      (float)line_width;
  return 1;
}

int gpu_quads_for_ring_round(double x, double y, double w, double h, const double r[8],
                             double line_width, uint32_t color, const GpuTransform *xf,
                             uint32_t xform_id, uint32_t clip_id, GpuQuad *out, int max) {
  if (max < 1) return GPU_SHAPES_FALLBACK;
  if (w < 0) w = 0;
  if (h < 0) h = 0;
  if (!(w > 0) || !(h > 0)) return 0;
  if (!(line_width > 0)) return GPU_SHAPES_FALLBACK;
  double cr[8];
  memcpy(cr, r, sizeof cr);
  clamp_radii(cr, w, h);
  double iw = w - 2 * line_width, ih = h - 2 * line_width;
  if (!(iw > 0) || !(ih > 0)) {
    // The inner box has no area, so the even-odd fill leaves the outer shape whole.
    fill_quad_shape(&out[0], x, y, w, h, cr, color, xf, xform_id, clip_id);
    return 1;
  }
  quad_init(&out[0], xf, xform_id, clip_id);
  out[0].box[0] = (float)x;
  out[0].box[1] = (float)y;
  out[0].box[2] = (float)w;
  out[0].box[3] = (float)h;
  for (int i = 0; i < 4; i++) out[0].radii0[i] = (float)cr[i];
  for (int i = 0; i < 4; i++) out[0].radii1[i] = (float)cr[4 + i];
  gpu_color_unpack(color, out[0].border_color);
  out[0].flags |= GPU_QUAD_RING;
  out[0].border_w[0] = out[0].border_w[1] = out[0].border_w[2] = out[0].border_w[3] =
      (float)line_width;
  if (radii_elliptical(cr)) out[0].flags |= GPU_QUAD_ELLIPTICAL;
  return 1;
}

static void line_span(GpuQuad *q, const GpuTransform *xf, int transformed, double x, double y,
                      double w, double h, uint32_t color, uint32_t xform_id, uint32_t clip_id) {
  snap_rect(xf, transformed, &x, &y, &w, &h);
  fill_quad_shape(q, x, y, w, h, (double[8]){0, 0, 0, 0, 0, 0, 0, 0}, color, xf, xform_id,
                  clip_id);
}

int gpu_quads_for_line(double x0, double x1, double y, double thickness, uint32_t color, int style,
                       const GpuTransform *xf, int transformed, uint32_t xform_id, uint32_t clip_id,
                       GpuQuad *out, int max) {
  double span = x1 - x0;
  double t = thickness;
  if (!(span > 0) || !(t > 0)) return 0;
  int n = 0;
  if (style == 1) {
    // Double: two thirds-thick lines, a third apart.
    double part = t / 3;
    if (max < 2) return GPU_SHAPES_FALLBACK;
    line_span(&out[n++], xf, transformed, x0, y, span, part, color, xform_id, clip_id);
    line_span(&out[n++], xf, transformed, x0, y + 2 * part, span, part, color, xform_id, clip_id);
  } else if (style == 2) {
    // Dotted: squares as wide as the line is thick, one square apart.
    for (double x = x0; x < x1; x += 2 * t) {
      double w = fmin(t, x1 - x);
      if (n >= max || n >= LINE_MAX_QUADS) return GPU_SHAPES_FALLBACK;
      line_span(&out[n++], xf, transformed, x, y, w, t, color, xform_id, clip_id);
    }
  } else if (style == 3) {
    // Dashed: three thicknesses on, two off.
    for (double x = x0; x < x1; x += 5 * t) {
      double w = fmin(3 * t, x1 - x);
      if (n >= max || n >= LINE_MAX_QUADS) return GPU_SHAPES_FALLBACK;
      line_span(&out[n++], xf, transformed, x, y, w, t, color, xform_id, clip_id);
    }
  } else if (style == 0) {
    if (max < 1) return GPU_SHAPES_FALLBACK;
    line_span(&out[n++], xf, transformed, x0, y, span, t, color, xform_id, clip_id);
  } else {
    return GPU_SHAPES_FALLBACK; // wavy, stroked
  }
  return n;
}

// --- CMD_POLY: "x,y x,y x,y" points, subpaths separated by ';'. ---

typedef struct {
  double x[POLY_MAX_POINTS], y[POLY_MAX_POINTS];
  int n;
} PolySub;

static const char *gpu_to_num(const char *q) {
  while (*q && *q != ';' && (*q < '0' || *q > '9') && *q != '-' && *q != '+' && *q != '.') q++;
  return q;
}

// Answers the number of subpaths, or -1 when the text has more points than POLY_MAX_POINTS.
static int parse_polys(const char *s, const GpuTransform *xf, int transformed, PolySub *subs,
                       int max_subs) {
  int count = 0;
  int fresh = 1;
  const char *q = s;
  while (*q) {
    q = gpu_to_num(q);
    if (!*q) break;
    if (*q == ';') {
      q++;
      fresh = 1;
      continue;
    }
    char *end;
    double x = strtod(q, &end);
    if (end == q) break;
    q = gpu_to_num(end);
    if (!*q || *q == ';') break;
    double y = strtod(q, &end);
    if (end == q) break;
    q = end;
    gpu_snap_vertex(xf, transformed, &x, &y);
    if (fresh) {
      if (count >= max_subs) return -1;
      subs[count].n = 0;
      count++;
      fresh = 0;
    }
    PolySub *s = &subs[count - 1];
    if (s->n >= POLY_MAX_POINTS) return -1;
    s->x[s->n] = x;
    s->y[s->n] = y;
    s->n++;
  }
  return count;
}

static double sub_signed_area(const PolySub *s) {
  double a = 0;
  for (int i = 0; i < s->n; i++) {
    int j = (i + 1) % s->n;
    a += s->x[i] * s->y[j] - s->x[j] * s->y[i];
  }
  return a * 0.5;
}

static void sub_bbox(const PolySub *s, double b[4]) {
  b[0] = b[2] = s->x[0];
  b[1] = b[3] = s->y[0];
  for (int i = 1; i < s->n; i++) {
    if (s->x[i] < b[0]) b[0] = s->x[i];
    if (s->y[i] < b[1]) b[1] = s->y[i];
    if (s->x[i] > b[2]) b[2] = s->x[i];
    if (s->y[i] > b[3]) b[3] = s->y[i];
  }
}

static int sub_is_axis_rect(const PolySub *s, double b[4]) {
  if (s->n != 4) return 0;
  sub_bbox(s, b);
  for (int i = 0; i < 4; i++) {
    int onx = s->x[i] == b[0] || s->x[i] == b[2];
    int ony = s->y[i] == b[1] || s->y[i] == b[3];
    if (!onx || !ony) return 0;
  }
  return 1;
}

static int sub_is_convex(const PolySub *s) {
  if (s->n < 3) return 0;
  int sign = 0;
  for (int i = 0; i < s->n; i++) {
    int j = (i + 1) % s->n, k = (i + 2) % s->n;
    double ex = s->x[j] - s->x[i], ey = s->y[j] - s->y[i];
    double fx = s->x[k] - s->x[j], fy = s->y[k] - s->y[j];
    double cross = ex * fy - ey * fx;
    if (fabs(cross) < 1e-9) continue;
    int sg = cross > 0 ? 1 : -1;
    if (sign == 0) sign = sg;
    else if (sign != sg) return 0;
  }
  return sign != 0;
}

static int bboxes_separate(const double a[4], const double b[4]) {
  return a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1];
}

int gpu_primitives_for_poly(const uint8_t *points, size_t len, uint32_t color,
                            const GpuTransform *xf, int transformed, uint32_t xform_id,
                            uint32_t clip_id, GpuQuad *quads, int max_quads, GpuPoly *polys,
                            int max_polys, int *quad_count) {
  (void)len;
  if (quad_count != NULL) *quad_count = 0;
  PolySub subs[16];
  int count = parse_polys((const char *)points, xf, transformed, subs, 16);
  if (count < 0) return GPU_SHAPES_FALLBACK;
  if (count == 0) return 0;
  double bbox[16][4];
  for (int i = 0; i < count; i++) sub_bbox(&subs[i], bbox[i]);

  // A rectangular frame: two rectangular subpaths, opposite winding, inner inside outer. The
  // runtime emits this for a square border ring (paint.ts fillRoundRing); one ring quad is exact.
  if (count == 2 && sub_is_axis_rect(&subs[0], bbox[0]) && sub_is_axis_rect(&subs[1], bbox[1]) &&
      sub_signed_area(&subs[0]) * sub_signed_area(&subs[1]) < 0 && bbox[1][0] >= bbox[0][0] &&
      bbox[1][1] >= bbox[0][1] && bbox[1][2] <= bbox[0][2] && bbox[1][3] <= bbox[0][3]) {
    if (max_quads < 1) return GPU_SHAPES_FALLBACK;
    double w = bbox[0][2] - bbox[0][0], h = bbox[0][3] - bbox[0][1];
    double bl = bbox[1][0] - bbox[0][0], bt = bbox[1][1] - bbox[0][1];
    double br = bbox[0][2] - bbox[1][2], bb = bbox[0][3] - bbox[1][3];
    if (!(w > 0) || !(h > 0) || !(bl > 0) || !(bt > 0) || !(br > 0) || !(bb > 0))
      return GPU_SHAPES_FALLBACK;
    quad_init(&quads[0], xf, xform_id, clip_id);
    quads[0].box[0] = (float)bbox[0][0];
    quads[0].box[1] = (float)bbox[0][1];
    quads[0].box[2] = (float)w;
    quads[0].box[3] = (float)h;
    gpu_color_unpack(color, quads[0].border_color);
    quads[0].flags |= GPU_QUAD_RING;
    quads[0].border_w[0] = (float)bt;
    quads[0].border_w[1] = (float)br;
    quads[0].border_w[2] = (float)bb;
    quads[0].border_w[3] = (float)bl;
    if (quad_count != NULL) *quad_count = 1;
    return 1;
  }

  // Convex subpaths that do not touch: separate instances composite to the same union, because a
  // pixel is inside at most one of them. Touching subpaths would double-blend along the seam, so
  // they fall back instead.
  for (int i = 0; i < count; i++) {
    if (!sub_is_convex(&subs[i]) || subs[i].n > 8) return GPU_SHAPES_FALLBACK;
    for (int j = i + 1; j < count; j++) {
      if (!bboxes_separate(bbox[i], bbox[j])) return GPU_SHAPES_FALLBACK;
    }
  }
  if (count > max_polys) return GPU_SHAPES_FALLBACK;
  float c[4];
  gpu_color_unpack(color, c);
  for (int i = 0; i < count; i++) {
    memset(&polys[i], 0, sizeof polys[i]);
    for (int k = 0; k < subs[i].n; k++) {
      polys[i].pos[k][0] = (float)subs[i].x[k];
      polys[i].pos[k][1] = (float)subs[i].y[k];
    }
    polys[i].count = (gpu_u32)subs[i].n;
    polys[i].xform_id = xform_id;
    polys[i].clip_id = clip_id;
    polys[i].color[0] = c[0];
    polys[i].color[1] = c[1];
    polys[i].color[2] = c[2];
    polys[i].color[3] = c[3];
  }
  return count;
}
