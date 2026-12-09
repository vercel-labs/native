// Compiling an SVG a page sets as an image at run time into the draw program an SVG file the build
// resolved already has (see compiler/svg-image.ts). The host decodes PNG, JPEG, GIF and BMP bytes
// itself, but it has no SVG rasterizer: an SVG is drawn by the runtime from a program the compiler
// makes. A data: image a script assigns was never seen by the build, so the program is made here,
// once per URL, from the file data-image-url.ts wrote out.

import { Diagnostics } from "../compiler/diagnostics.ts";
import { compileSvgImage } from "../compiler/svg-image.ts";

/** The draw program for a runtime SVG file, or null when it isn't an SVG document. A malformed
 *  document is a broken image: the caller leaves it undrawn rather than failing the page. */
export function compileRuntimeSvg(file: string): string | null {
  try {
    const image = compileSvgImage(file, new Diagnostics());
    return image === null ? null : image.program;
  } catch {
    return null;
  }
}
