// The interface a compositor backend draws through. A backend owns textures (rastered layers and
// tiles), passes that draw into a target, and the quad draws that composite a layer into one. The
// software backend draws with Cairo; a Metal or EGL backend implements the same table.

#ifndef NATIVE_COMPOSITOR_BACKEND_H
#define NATIVE_COMPOSITOR_BACKEND_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** A device-pixel rectangle: x, y, width and height, with the origin at the target's top left. */
typedef struct {
  int x, y, w, h;
} CompRect;

/** A rounded clip a backdrop result is cut by: a device-pixel box and its corner radius, in the
 *  same pixels. A box of no width or height is unused. */
typedef struct {
  float x, y, w, h, r;
} CompRoundClip;

/** How many rounded clips one backdrop pass carries. A chunk inside more than this many rounded
 *  clips keeps the flat replay, which clips it exactly. */
#define COMP_ROUND_CLIPS 4

/** A 4x4 matrix in column-major order, mapping texture pixels to the target's device pixels. */
typedef struct {
  float m[16];
} CompMatrix;

/** The matrix that draws a texture pixel for device pixel: the identity. */
CompMatrix comp_matrix_identity(void);
/** The matrix that moves every point by (x, y). */
CompMatrix comp_matrix_translate(float x, float y);
/** The matrix that scales about the origin. */
CompMatrix comp_matrix_scale(float x, float y);
/** The matrix that applies `a` and then `b` (so b·a, as column vectors multiply). */
CompMatrix comp_matrix_mul(CompMatrix b, CompMatrix a);

typedef struct CompBackend CompBackend;

typedef struct {
  /** Creates a texture of `w` by `h` device pixels and returns its id, or -1. */
  int (*tex_create)(CompBackend *b, int w, int h);
  /** Replaces `dst` of the texture with premultiplied RGBA pixels, rows top down, `stride` apart. */
  void (*tex_upload)(CompBackend *b, int tex, CompRect dst, const unsigned char *pixels, int stride);
  void (*tex_destroy)(CompBackend *b, int tex);

  /**
   * Starts a pass drawing into `target`: a texture id, or -1 for the backend's own drawable.
   * The target is cleared to `background` (0xRRGGBBAA, straight alpha).
   */
  void (*pass_begin)(CompBackend *b, int target, int w, int h, uint32_t background);

  /**
   * Draws `tex`'s `src` rectangle as a quad: its texture pixels are mapped by `matrix` into the
   * pass's device space, then the quad's alpha is multiplied by `opacity` and it is clipped to
   * `clip` (device pixels; NULL for the whole pass). A positive `radius` rounds the quad's corners
   * by that many device pixels, as a rounded layer does.
   */
  void (*draw_quad)(CompBackend *b, int tex, CompRect src, const CompMatrix *matrix, float opacity,
                    const CompRect *clip, float radius);
  /**
   * Blurs `rect` of the pass's target in place and draws the result back over it, for a backdrop
   * filter. The caller has drawn what is behind the element and draws the element over the result.
   * `sigma` is in device pixels, `taps` how far each side the kernel reaches, `radius` rounds the
   * drawn result's corners, and `color` is the 4x5 CSS filter matrix on straight colour (NULL for
   * none). `pre_color` is the chain's colour step when the chain puts it before the blur (NULL for
   * none): CSS applies filter functions in order, so it colours the backdrop the blur then
   * spreads. `rounds`, `nrounds` are the rounded clips the chunk sits inside: the result is cut by
   * their corners as the element's own paint is. Answers 0 when the backend has no blur pass; a
   * host only marks backdrop chunks in its command view when its backend can draw them, so those
   * hosts keep their own path for the frame.
   */
  int (*backdrop_blur)(CompBackend *b, CompRect rect, const CompRect *clip,
                       const CompRoundClip *rounds, int nrounds, const double *pre_color,
                       float sigma, int taps, float radius, const double *color);
  /** Fills a device-space rect with a straight-alpha 0xRRGGBBAA colour. */
  void (*fill_rect)(CompBackend *b, CompRect rect, uint32_t color);

  /**
   * Reads `rect` of `target` back as straight RGBA8, rows top down, `stride` bytes apart. A pixel
   * outside the target reads as transparent black. Returns 1 on success.
   */
  int (*readback)(CompBackend *b, int target, CompRect rect, unsigned char *out, int stride);

  /** Ends the pass: commits the work and, for a drawable target, presents it. */
  void (*present)(CompBackend *b);

  /** Releases everything the backend holds. */
  void (*destroy)(CompBackend *b);
} CompBackendVTable;

struct CompBackend {
  const CompBackendVTable *vt;
  /** The backend's own state. */
  void *impl;
};

#ifdef __cplusplus
}
#endif

#endif
