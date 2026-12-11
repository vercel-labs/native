// The build-time feature surface: a generated `features.ts` installs the
// implementations the build compiled in, and the core modules call through
// this module instead of importing the implementations. A build that never
// names a feature does not import its module, so the feature is not compiled
// into the executable at all.
//
// Only type imports live here: importing a value from canvas.ts or webgl.ts
// would link that module in every build, which is the thing this module
// exists to avoid.

import type { CanvasRenderingContext2D, ImageData } from "./canvas.ts";
import type { WebGL2RenderingContext, WebGLContextAttributes } from "./webgl.ts";
import type { HTMLCanvasElement } from "./dom.ts";

/** The constructors and factory a 2D canvas build installs. */
export interface CanvasFeature {
  CanvasRenderingContext2D: new (...args: never[]) => CanvasRenderingContext2D;
  ImageData: new (...args: never[]) => ImageData;
  createContext(width: number, height: number): CanvasRenderingContext2D;
}

/** The constructors and factory a WebGL build installs. */
export interface WebGLFeature {
  WebGL2RenderingContext: new (...args: never[]) => WebGL2RenderingContext;
  createWebGL2Context(
    el: HTMLCanvasElement,
    width: number,
    height: number,
    attributes: WebGLContextAttributes | null,
  ): WebGL2RenderingContext | null;
}

let canvasFeature: CanvasFeature | null = null;
let webglFeature: WebGLFeature | null = null;

/** Installs what the generated features module compiled in; null for a
 * feature this build left out. Called once, before the page boots. */
export function installCanvasFeatures(canvas: CanvasFeature | null, webgl: WebGLFeature | null): void {
  canvasFeature = canvas;
  webglFeature = webgl;
}

export function canvasFeatures(): CanvasFeature | null {
  return canvasFeature;
}

export function webglFeatures(): WebGLFeature | null {
  return webglFeature;
}
