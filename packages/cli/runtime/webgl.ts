// WebGL 2: the drawing half of a <canvas> that asked for a "webgl2" context.
//
// The API runs on the host's own OpenGL 4.1 core context (host/macos.m, "WebGL2"): each canvas
// owns one, and the calls below forward one-to-one. Object handles are the GL context's names
// wrapped in classes so page code gets the API's own types. Shader sources arrive as GLSL ES 3.00
// and the host makes them desktop GLSL; every other call is shared between the two.
//
// The drawing buffer is a framebuffer object, and painting the canvas reads it back into the
// canvas bitmap, so the display list and everything else stays CoreGraphics.

import { hostCanvasCreate, hostCanvasResize, hostGlAttach, hostGlSetAlpha, hostGlSupported, hostGlActiveTexture,
  hostGlCreateBuffer, hostGlCreateTexture, hostGlCreateFramebuffer, hostGlCreateRenderbuffer,
  hostGlCreateProgram, hostGlCreateShader, hostGlCreateVertexArray, hostGlDeleteObject,
  hostGlBindBuffer, hostGlBufferData, hostGlBufferDataSize, hostGlBufferSubData, hostGlBindTexture,
  hostGlTexImage2D, hostGlTexImage2DNull, hostGlTexImage3D, hostGlTexSubImage2D,
  hostGlTexParameteri, hostGlTexParameterf, hostGlTexStorage2D, hostGlGenerateMipmap, hostGlPixelStorei,
  hostGlShaderSource, hostGlCompileShader, hostGlGetShaderParameter, hostGlGetShaderInfoLog,
  hostGlAttachShader, hostGlDetachShader, hostGlBindAttribLocation, hostGlLinkProgram,
  hostGlUseProgram, hostGlGetProgramParameter, hostGlGetProgramInfoLog, hostGlGetAttribLocation,
  hostGlGetUniformLocation, hostGlGetUniformBlockIndex, hostGlActiveUniformName, hostGlActiveUniformType,
  hostGlActiveUniformSize,
  hostGlActiveAttribName, hostGlActiveAttribType, hostGlActiveAttribSize, hostGlUniform1f,
  hostGlUniform1i, hostGlUniform, hostGlUniformMatrix, hostGlBindVertexArray,
  hostGlEnableVertexAttribArray, hostGlDisableVertexAttribArray, hostGlVertexAttribPointer,
  hostGlVertexAttribIPointer, hostGlVertexAttribDivisor, hostGlVertexAttrib,
  hostGlBindFramebuffer, hostGlBindRenderbuffer, hostGlFramebufferTexture2D,
  hostGlFramebufferRenderbuffer, hostGlRenderbufferStorage, hostGlCheckFramebufferStatus,
  hostGlDrawArrays, hostGlDrawElements, hostGlDrawArraysInstanced, hostGlDrawElementsInstanced,
  hostGlEnable, hostGlDisable, hostGlClear, hostGlClearColor, hostGlClearDepth, hostGlClearStencil,
  hostGlColorMask, hostGlDepthMask, hostGlStencilMask, hostGlCullFace, hostGlFrontFace,
  hostGlDepthFunc, hostGlDepthRange, hostGlBlendFunc, hostGlBlendFuncSeparate, hostGlBlendEquation,
  hostGlBlendEquationSeparate, hostGlBlendColor, hostGlPolygonOffset, hostGlStencilFunc,
  hostGlStencilOp, hostGlViewport, hostGlScissor, hostGlLineWidth, hostGlFinish, hostGlFlush,
  hostGlGetParameterInt, hostGlGetParameterInts, hostGlGetParameterFloats,
  hostGlGetParameterString, hostGlExtensionCount, hostGlExtensionString,
  hostGlTexImage2DFromImage, hostGlTexSubImage2DFromImage, hostGlDrawBuffers,
  hostGlGetError, hostGlReadPixels, hostGlRenderbufferStorageMultisample, hostGlBlitFramebuffer,
  hostGlInvalidateFramebuffer, hostGlReadBuffer, hostGlCopyTexImage2D, hostGlCopyTexSubImage2D,
  hostGlCopyTexSubImage3D, hostGlTexStorage3D, hostGlTexSubImage3D, hostGlFramebufferTextureLayer,
  hostGlCompressedTexImage2D, hostGlCompressedTexSubImage2D, hostGlCompressedTexImage3D,
  hostGlCompressedTexSubImage3D, hostGlClearBufferfv, hostGlClearBufferiv, hostGlClearBufferuiv,
  hostGlClearBufferfi, hostGlBindBufferRange, hostGlBindBufferBase, hostGlUniformBlockBinding,
  hostGlGetActiveUniformBlockParameter, hostGlGetActiveUniformBlockName, hostGlGetActiveUniforms,
  hostGlGetInternalformatParameter, hostGlGetRenderbufferParameter,
  hostGlGetFramebufferAttachmentParameter, hostGlGetBufferSubData, hostGlGetIndexedParameter,
  hostGlCreateQuery, hostGlDeleteQuery, hostGlBeginQuery, hostGlEndQuery, hostGlGetQueryParameter,
  hostGlFenceSync, hostGlClientWaitSync, hostGlWaitSync, hostGlGetSyncParameter, hostGlDeleteSync,
  hostGlCreateSampler, hostGlDeleteSampler, hostGlBindSampler, hostGlSamplerParameteri,
  hostGlSamplerParameterf, hostGlCreateTransformFeedback, hostGlDeleteTransformFeedback,
  hostGlBindTransformFeedback, hostGlBeginTransformFeedback, hostGlEndTransformFeedback,
  hostGlPauseTransformFeedback, hostGlResumeTransformFeedback, hostGlTransformFeedbackVaryings,
  hostGlTransformFeedbackVaryingName, hostGlTransformFeedbackVaryingType,
  hostGlTransformFeedbackVaryingSize, hostGlGetShaderSource, hostGlUniform1ui, hostGlUniform2ui,
  hostGlUniform3ui, hostGlUniform4ui } from "./host.ts";
import { Event } from "./dom.ts";
import type { HTMLCanvasElement } from "./dom.ts";
import { invalidatePaintOf } from "./invalidation.ts";

// The array types the API accepts as data: typed arrays, or plain arrays when the page has them.
type GlView = Float32Array | Uint8Array | Uint16Array | Uint32Array | Int32Array;

/**
 * An element a texture upload reads instead of pixels: the DOM's <img>, which the host has
 * already decoded. An image uploads as RGBA8, as a browser's own does whatever the file encodes.
 */
export interface ImageSource {
  width: number;
  height: number;
  /** The host's id for the decoded image, or -1 before it loads. */
  decodedImageId(): number;
}
type FloatList = Float32Array | number[];
type IntList = Int32Array | number[];
type UIntList = Uint32Array | number[];

function toFloat32(v: FloatList): Float32Array {
  if (v instanceof Float32Array) return v;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i];
  return out;
}

function toInt32(v: IntList): Int32Array {
  if (v instanceof Int32Array) return v;
  const out = new Int32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i];
  return out;
}

function toUint32(v: UIntList): Uint32Array {
  if (v instanceof Uint32Array) return v;
  const out = new Uint32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i];
  return out;
}

// The bytes of a typed array, as the host takes buffer and texture data.
function viewBytes(v: GlView): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (v instanceof Float32Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof Uint16Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof Uint32Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  const ints = v as Int32Array;
  return new Uint8Array(ints.buffer, ints.byteOffset, ints.byteLength);
}

/** The bytes one pixel of a format/type pair takes, or 0 when this count does not know the pair.
 *  A 0 is never an upload to pass on: the caller refuses it, since a driver that does not reject
 *  the pair itself would read a region nothing bounded. */
function pixelBytes(format: number, type: number): number {
  // Component counts, in elements.
  let components = 0;
  switch (format) {
    case 0x1906 /* ALPHA */: case 0x1909 /* LUMINANCE */: case 0x1903 /* RED */:
    case 0x8D94 /* RED_INTEGER */: case 0x1902 /* DEPTH_COMPONENT */: components = 1; break;
    case 0x190A /* LUMINANCE_ALPHA */: case 0x8227 /* RG */: case 0x8228 /* RG_INTEGER */: components = 2; break;
    case 0x1907 /* RGB */: case 0x8C40 /* SRGB_EXT */: case 0x8D98 /* RGB_INTEGER */: components = 3; break;
    case 0x1908 /* RGBA */: case 0x8C42 /* SRGB_ALPHA_EXT */: case 0x8D99 /* RGBA_INTEGER */: components = 4; break;
    case 0x84F9 /* DEPTH_STENCIL */: components = 0; break;
    default: return 0;
  }
  // Element sizes, and the packed types that carry a whole pixel (or depth/stencil pair) at once.
  switch (type) {
    case 0x1401 /* UNSIGNED_BYTE */: case 0x1400 /* BYTE */:
      return components * 1;
    case 0x1403 /* UNSIGNED_SHORT */: case 0x1402 /* SHORT */: case 0x140B /* HALF_FLOAT */:
      return components * 2;
    case 0x1405 /* UNSIGNED_INT */: case 0x1404 /* INT */: case 0x1406 /* FLOAT */:
      return components * 4;
    case 0x8363 /* UNSIGNED_SHORT_5_6_5 */:
      return format === 0x1907 ? 2 : 0;
    case 0x8033 /* UNSIGNED_SHORT_4_4_4_4 */: case 0x8034 /* UNSIGNED_SHORT_5_5_5_1 */:
      // Both pack a whole RGBA pixel into one 16-bit value: two bytes, not four.
      return format === 0x1908 ? 2 : 0;
    case 0x8368 /* UNSIGNED_INT_2_10_10_10_REV */:
      return format === 0x1908 || format === 0x8D99 /* RGBA_INTEGER */ ? 4 : 0;
    case 0x8C3E /* UNSIGNED_INT_5_9_9_9_REV */:
      return format === 0x1907 /* RGB */ ? 4 : 0;
    case 0x8C3B /* UNSIGNED_INT_10F_11F_11F_REV */:
      return format === 0x1907 ? 4 : 0;
    case 0x84FA /* UNSIGNED_INT_24_8 */:
      return format === 0x84F9 ? 4 : 0;
    case 0x8DAD /* FLOAT_32_UNSIGNED_INT_24_8_REV */:
      return format === 0x84F9 ? 8 : 0;
    default:
      return 0;
  }
}

/** True when an upload's last argument is an element to read, not numbers: an <img>. */
function isImageSource(v: any): v is ImageSource {
  return v !== null && v !== undefined && typeof v === "object" &&
    typeof (v as ImageSource).decodedImageId === "function";
}

/**
 * A canvas an upload can read: its pixels are its drawing context's. The canvas class lives in
 * dom.ts, which this module is imported by, so the shape is read through the API itself rather
 * than by importing the class (which would be a cycle).
 */
interface CanvasSource {
  width: number;
  height: number;
  getContext(kind: string): any;
}

/** The pixel view of an ImageData, or of a canvas read back through its 2D context. */
interface PixelSource {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

function isPixelSource(v: any): v is PixelSource {
  return v !== null && v !== undefined && typeof v === "object" &&
    typeof v.width === "number" && typeof v.height === "number" &&
    (v.data instanceof Uint8ClampedArray || v.data instanceof Uint8Array);
}

function isCanvasSource(v: any): v is CanvasSource {
  return v !== null && v !== undefined && typeof v === "object" &&
    typeof v.getContext === "function" && typeof v.width === "number" &&
    typeof v.height === "number" && !isImageSource(v) && !isPixelSource(v);
}

/** A canvas's pixels as straight RGBA, or null when it has no context that can read them. */
function canvasPixels(canvas: CanvasSource): PixelSource | null {
  const w = Math.floor(canvas.width);
  const h = Math.floor(canvas.height);
  if (!(w > 0) || !(h > 0)) return null;
  const two = canvas.getContext("2d");
  if (two !== null && two !== undefined) return two.getImageData(0, 0, w, h);
  // A canvas that draws with WebGL has no 2D context; its drawing buffer is the picture, and
  // readPixels gives it in the same straight RGBA rows.
  const gl = canvas.getContext("webgl2");
  if (gl === null || gl === undefined) return null;
  const data = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, 0x1908, 0x1401, data);
  return { width: w, height: h, data };
}

const RGBA = 0x1908;
const UNSIGNED_BYTE = 0x1401;

/** One upload's pixels with the two unpack options applied, for RGBA8 data only. */
function unpackPixels(bytes: Uint8Array, width: number, height: number, format: number, type: number,
                      flipY: boolean, premultiply: boolean): Uint8Array {
  if ((!flipY && !premultiply) || format !== RGBA || type !== UNSIGNED_BYTE) return bytes;
  const stride = width * 4;
  const out = new Uint8Array(bytes.length);
  for (let y = 0; y < height; y++) {
    const from = (flipY ? height - 1 - y : y) * stride;
    const to = y * stride;
    for (let x = 0; x < width; x++) {
      const s = from + x * 4;
      const d = to + x * 4;
      let r = bytes[s], g = bytes[s + 1], b = bytes[s + 2];
      const a = bytes[s + 3];
      if (premultiply) {
        r = (r * a + 127) / 255 | 0;
        g = (g * a + 127) / 255 | 0;
        b = (b * a + 127) / 255 | 0;
      }
      out[d] = r;
      out[d + 1] = g;
      out[d + 2] = b;
      out[d + 3] = a;
    }
  }
  return out;
}

function floatBytes(v: FloatList): Uint8Array {
  const f = toFloat32(v);
  return new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
}

function intBytes(v: IntList): Uint8Array {
  const i = toInt32(v);
  return new Uint8Array(i.buffer, i.byteOffset, i.byteLength);
}

function uintBytes(v: UIntList): Uint8Array {
  const u = toUint32(v);
  return new Uint8Array(u.buffer, u.byteOffset, u.byteLength);
}

// The GL location of a uniform, or -1 for the null location that drawing has no effect on.
function loc(location: WebGLUniformLocation | null): number {
  return location === null ? -1 : location.location;
}

// ---------------------------------------------------------------------------
// The objects a context hands out. They carry the GL name and nothing else: the API gives them no
// methods or state of their own.

export class WebGLBuffer {
  get [Symbol.toStringTag](): string { return "WebGLBuffer"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLTexture {
  get [Symbol.toStringTag](): string { return "WebGLTexture"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLFramebuffer {
  get [Symbol.toStringTag](): string { return "WebGLFramebuffer"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLRenderbuffer {
  get [Symbol.toStringTag](): string { return "WebGLRenderbuffer"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLProgram {
  get [Symbol.toStringTag](): string { return "WebGLProgram"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLShader {
  get [Symbol.toStringTag](): string { return "WebGLShader"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLVertexArrayObject {
  get [Symbol.toStringTag](): string { return "WebGLVertexArrayObject"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLQuery {
  get [Symbol.toStringTag](): string { return "WebGLQuery"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLSampler {
  get [Symbol.toStringTag](): string { return "WebGLSampler"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLSync {
  get [Symbol.toStringTag](): string { return "WebGLSync"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLTransformFeedback {
  get [Symbol.toStringTag](): string { return "WebGLTransformFeedback"; }
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
}

export class WebGLUniformLocation {
  get [Symbol.toStringTag](): string { return "WebGLUniformLocation"; }
  readonly location: number;
  constructor(location: number) {
    this.location = location;
  }
}

export class WebGLActiveInfo {
  get [Symbol.toStringTag](): string { return "WebGLActiveInfo"; }
  readonly size: number;
  readonly type: number;
  readonly name: string;
  constructor(size: number, type: number, name: string) {
    this.size = size;
    this.type = type;
    this.name = name;
  }
}

export class WebGLShaderPrecisionFormat {
  get [Symbol.toStringTag](): string { return "WebGLShaderPrecisionFormat"; }
  readonly rangeMin: number;
  readonly rangeMax: number;
  readonly precision: number;
  constructor(rangeMin: number, rangeMax: number, precision: number) {
    this.rangeMin = rangeMin;
    this.rangeMax = rangeMax;
    this.precision = precision;
  }
}

/**
 * A WebGL extension object. Most of the API's extensions have nothing to call: the capability
 * behind them is the context's own, and a page only asks whether getExtension() returned one.
 */
export class WebGLExtension {}

/** EXT_texture_filter_anisotropic: the two pnames that go to texParameteri/texParameterf. */
export class WebGLAnisotropicFilteringExtension extends WebGLExtension {
  get [Symbol.toStringTag](): string { return "WebGLAnisotropicFilteringExtension"; }
  readonly TEXTURE_MAX_ANISOTROPY_EXT = 0x84FE;
  readonly MAX_TEXTURE_MAX_ANISOTROPY_EXT = 0x84FF;
}

/** WEBGL_debug_renderer_info: the two pnames that name the driver behind the context. */
export class WebGLDebugRendererInfoExtension extends WebGLExtension {
  get [Symbol.toStringTag](): string { return "WebGLDebugRendererInfoExtension"; }
  readonly UNMASKED_VENDOR_WEBGL = 0x9245;
  readonly UNMASKED_RENDERER_WEBGL = 0x9246;
}

const UNMASKED_VENDOR_WEBGL = 0x9245;
const UNMASKED_RENDERER_WEBGL = 0x9246;

/** The attributes a context was created with, as `getContext("webgl2", attributes)` gave them. */
export interface WebGLContextAttributes {
  alpha?: boolean;
  depth?: boolean;
  stencil?: boolean;
  antialias?: boolean;
  premultipliedAlpha?: boolean;
  preserveDrawingBuffer?: boolean;
  powerPreference?: string;
  failIfMajorPerformanceCaveat?: boolean;
  desynchronized?: boolean;
}

function given(value: boolean | undefined, fallback: boolean): boolean {
  return value === undefined ? fallback : value;
}

// The attributes a context runs with: what the page asked for, over the browser defaults.
class Attributes {
  alpha = true;
  depth = true;
  stencil = false;
  antialias = true;
  premultipliedAlpha = true;
  preserveDrawingBuffer = false;
  powerPreference = "default";
  failIfMajorPerformanceCaveat = false;
  desynchronized = false;

  constructor(asked: WebGLContextAttributes | null) {
    if (asked === null) return;
    this.alpha = given(asked.alpha, true);
    this.depth = given(asked.depth, true);
    this.stencil = given(asked.stencil, false);
    this.antialias = given(asked.antialias, true);
    this.premultipliedAlpha = given(asked.premultipliedAlpha, true);
    this.preserveDrawingBuffer = given(asked.preserveDrawingBuffer, false);
    this.failIfMajorPerformanceCaveat = given(asked.failIfMajorPerformanceCaveat, false);
    this.desynchronized = given(asked.desynchronized, false);
    const preference = asked.powerPreference;
    if (preference !== undefined) this.powerPreference = preference;
  }
}

/** The event the element fires before getContext answers null, as the specification orders it. */
function reportContextCreationFailure(canvas: HTMLCanvasElement, statusMessage: string): void {
  const failure = new Event("webglcontextcreationerror") as Event & { statusMessage: string };
  failure.statusMessage = statusMessage;
  canvas.dispatchEvent(failure);
}

/** Makes the drawing buffer and GL context for a newly requested "webgl2" canvas context. */
export function createWebGL2Context(canvas: HTMLCanvasElement, width: number, height: number,
                                    asked: WebGLContextAttributes | null): WebGL2RenderingContext | null {
  // A platform whose host has no WebGL 2 backend answers exactly as a browser without WebGL 2
  // does: null, after the creation-error event, so a page can feature-detect and fall back.
  if (hostGlSupported() <= 0) {
    reportContextCreationFailure(canvas, "WebGL 2 is not supported on this platform");
    return null;
  }
  const w = width < 1 ? 1 : width;
  const h = height < 1 ? 1 : height;
  const attributes = new Attributes(asked);
  const hostId = hostCanvasCreate(w, h);
  const ok = hostGlAttach(hostId, w, h, attributes.depth ? 1 : 0, attributes.stencil ? 1 : 0,
                          attributes.antialias ? 1 : 0);
  if (ok <= 0) {
    // The spec has the element announce the failure before getContext answers null, so a page can
    // tell a machine without WebGL from one that refused this particular context.
    reportContextCreationFailure(canvas, "Could not create a WebGL 2 context");
    return null;
  }
  return new WebGL2RenderingContext(canvas, hostId, w, h, asked);
}

export class WebGL2RenderingContext {
  get [Symbol.toStringTag](): string { return "WebGL2RenderingContext"; }
  /** The host canvas whose bitmap painting reads the drawing buffer into. */
  readonly hostId: number;
  readonly canvas: HTMLCanvasElement;
  drawingBufferWidth: number;
  drawingBufferHeight: number;

  private attributes: Attributes;
  private depthBuffer: boolean;
  private stencilBuffer: boolean;
  private antialiasBuffer: boolean;
  // The pixel-store settings WebGL keeps for itself; the host never sees these.
  private unpackFlipY = false;
  private unpackPremultiplyAlpha = false;
  private unpackColorSpaceConversion = 0x9244; // BROWSER_DEFAULT_WEBGL
  // The WebGL 2 pixel storage parameters; an upload's view must hold the bytes they describe.
  private unpackAlignment = 4;
  private unpackRowLength = 0;
  private unpackImageHeight = 0;
  private unpackSkipPixels = 0;
  private unpackSkipRows = 0;
  private unpackSkipImages = 0;
  private generateMipmapHint = 0x1100; // DONT_CARE
  /** The colour spaces of the drawing buffer and of unpacked pixels. Kept because pages (three.js
   *  among them) set them and read them back; there is no colour management behind them yet. */
  drawingBufferColorSpace = "srgb";
  unpackColorSpace = "srgb";
  /** The extension names and objects this context offers, worked out once on first ask. */
  private extensionNames: string[] | null = null;
  private extensionObjects: WebGLExtension[] = [];
  /** The errors WebGL itself detects, ahead of the driver's own: getError returns them first. */
  private errors: number[] = [];
  /** Objects by GL name, so an attachment query can answer the API's object, not a bare name. */
  private buffers = new Map<number, WebGLBuffer>();
  private textures = new Map<number, WebGLTexture>();
  private renderbuffers = new Map<number, WebGLRenderbuffer>();
  private framebuffers = new Map<number, WebGLFramebuffer>();
  private queries = new Map<number, WebGLQuery>();
  private activeQueries = new Map<number, WebGLQuery>();
  private samplers = new Map<number, WebGLSampler>();
  private syncs = new Map<number, WebGLSync>();
  private transformFeedbacks = new Map<number, WebGLTransformFeedback>();
  /** The read and draw framebuffer bindings, and the renderbuffer binding, as the page set them. */
  private readFramebuffer: WebGLFramebuffer | null = null;
  private drawFramebuffer: WebGLFramebuffer | null = null;
  private renderbufferBinding: WebGLRenderbuffer | null = null;
  /** What each renderbuffer's storage call made, for sample counts and attachment queries. */
  private renderbufferInfo = new Map<number, { internalformat: number; width: number; height: number; samples: number }>();
  /** What each texture's base level was stored as, for attachment formats and sizes. */
  private textureInfo = new Map<number, { internalformat: number; width: number; height: number }>();
  /** The texture bound to each target, so a storage call knows which texture it reserves. */
  private textureBindings = new Map<number, WebGLTexture | null>();
  /** The buffer bound to each target, and every buffer's byte size, for range and readback checks. */
  private bufferBindings = new Map<number, WebGLBuffer | null>();
  private bufferInfo = new Map<number, { size: number }>();
  /** The buffer at each indexed binding point (uniform blocks, transform feedback). */
  private indexedBindings = new Map<number, Map<number, WebGLBuffer | null>>();
  /** The read buffer the page selected, checked when pixels are read rather than when it is set. */
  /** The read buffer each framebuffer selected, keyed by framebuffer id (0 for the default). */
  private readBuffers = new Map<number, number>();
  /** Each framebuffer's attachments, with the format and size a blit has to reason about. */
  private framebufferInfo = new Map<number, Map<number,
    { kind: number; id: number; level: number; layer: number; format: number; width: number; height: number }>>();

  constructor(canvas: HTMLCanvasElement, hostId: number, width: number, height: number,
              asked: WebGLContextAttributes | null) {
    this.canvas = canvas;
    this.hostId = hostId;
    this.drawingBufferWidth = width;
    this.drawingBufferHeight = height;
    this.attributes = new Attributes(asked);
    this.depthBuffer = this.attributes.depth;
    this.stencilBuffer = this.attributes.stencil;
    this.antialiasBuffer = this.attributes.antialias;
    hostGlSetAlpha(hostId, this.attributes.alpha ? 1 : 0);
  }

  // The API's constants (GLenum values), as the WebGL 2 specification defines them.
  readonly ACTIVE_ATTRIBUTES = 0x8B89;
  readonly ACTIVE_TEXTURE = 0x84E0;
  readonly ACTIVE_UNIFORMS = 0x8B86;
  readonly ACTIVE_UNIFORM_BLOCKS = 0x8A36;
  readonly ALIASED_LINE_WIDTH_RANGE = 0x846E;
  readonly ALIASED_POINT_SIZE_RANGE = 0x846D;
  readonly ALPHA = 0x1906;
  readonly ALPHA_BITS = 0xD55;
  readonly ALREADY_SIGNALED = 0x911A;
  readonly ALWAYS = 0x207;
  readonly ANY_SAMPLES_PASSED = 0x8C2F;
  readonly ANY_SAMPLES_PASSED_CONSERVATIVE = 0x8D6A;
  readonly ARRAY_BUFFER = 0x8892;
  readonly ARRAY_BUFFER_BINDING = 0x8894;
  readonly ATTACHED_SHADERS = 0x8B85;
  readonly BACK = 0x405;
  readonly BLEND = 0xBE2;
  readonly BLEND_COLOR = 0x8005;
  readonly BLEND_DST_ALPHA = 0x80CA;
  readonly BLEND_DST_RGB = 0x80C8;
  readonly BLEND_EQUATION = 0x8009;
  readonly BLEND_EQUATION_ALPHA = 0x883D;
  readonly BLEND_EQUATION_RGB = 0x8009;
  readonly BLEND_SRC_ALPHA = 0x80CB;
  readonly BLEND_SRC_RGB = 0x80C9;
  readonly BLUE_BITS = 0xD54;
  readonly BOOL = 0x8B56;
  readonly BOOL_VEC2 = 0x8B57;
  readonly BOOL_VEC3 = 0x8B58;
  readonly BOOL_VEC4 = 0x8B59;
  readonly BROWSER_DEFAULT_WEBGL = 0x9244;
  readonly BUFFER_SIZE = 0x8764;
  readonly BUFFER_USAGE = 0x8765;
  readonly BYTE = 0x1400;
  readonly CCW = 0x901;
  readonly CLAMP_TO_EDGE = 0x812F;
  readonly COLOR = 0x1800;
  readonly COLOR_ATTACHMENT0 = 0x8CE0;
  readonly COLOR_ATTACHMENT1 = 0x8CE1;
  readonly COLOR_ATTACHMENT10 = 0x8CEA;
  readonly COLOR_ATTACHMENT11 = 0x8CEB;
  readonly COLOR_ATTACHMENT12 = 0x8CEC;
  readonly COLOR_ATTACHMENT13 = 0x8CED;
  readonly COLOR_ATTACHMENT14 = 0x8CEE;
  readonly COLOR_ATTACHMENT15 = 0x8CEF;
  readonly COLOR_ATTACHMENT2 = 0x8CE2;
  readonly COLOR_ATTACHMENT3 = 0x8CE3;
  readonly COLOR_ATTACHMENT4 = 0x8CE4;
  readonly COLOR_ATTACHMENT5 = 0x8CE5;
  readonly COLOR_ATTACHMENT6 = 0x8CE6;
  readonly COLOR_ATTACHMENT7 = 0x8CE7;
  readonly COLOR_ATTACHMENT8 = 0x8CE8;
  readonly COLOR_ATTACHMENT9 = 0x8CE9;
  readonly COLOR_BUFFER_BIT = 0x4000;
  readonly COLOR_CLEAR_VALUE = 0xC22;
  readonly COLOR_WRITEMASK = 0xC23;
  readonly COMPARE_REF_TO_TEXTURE = 0x884E;
  readonly COMPILE_STATUS = 0x8B81;
  readonly COMPRESSED_TEXTURE_FORMATS = 0x86A3;
  readonly CONDITION_SATISFIED = 0x911C;
  readonly CONSTANT_ALPHA = 0x8003;
  readonly CONSTANT_COLOR = 0x8001;
  readonly CONTEXT_LOST_WEBGL = 0x9242;
  readonly COPY_READ_BUFFER = 0x8F36;
  readonly COPY_READ_BUFFER_BINDING = 0x8F36;
  readonly COPY_WRITE_BUFFER = 0x8F37;
  readonly COPY_WRITE_BUFFER_BINDING = 0x8F37;
  readonly CULL_FACE = 0xB44;
  readonly CULL_FACE_MODE = 0xB45;
  readonly CURRENT_PROGRAM = 0x8B8D;
  readonly CURRENT_QUERY = 0x8865;
  readonly CURRENT_VERTEX_ATTRIB = 0x8626;
  readonly CW = 0x900;
  readonly DECR = 0x1E03;
  readonly DECR_WRAP = 0x8508;
  readonly DELETE_STATUS = 0x8B80;
  readonly DEPTH = 0x1801;
  readonly DEPTH24_STENCIL8 = 0x88F0;
  readonly DEPTH32F_STENCIL8 = 0x8CAD;
  readonly DEPTH_ATTACHMENT = 0x8D00;
  readonly DEPTH_BITS = 0xD56;
  readonly DEPTH_BUFFER_BIT = 0x100;
  readonly DEPTH_CLEAR_VALUE = 0xB73;
  readonly DEPTH_COMPONENT = 0x1902;
  readonly DEPTH_COMPONENT16 = 0x81A5;
  readonly DEPTH_COMPONENT24 = 0x81A6;
  readonly DEPTH_COMPONENT32F = 0x8CAC;
  readonly DEPTH_FUNC = 0xB74;
  readonly DEPTH_RANGE = 0xB70;
  readonly DEPTH_STENCIL = 0x84F9;
  readonly DEPTH_STENCIL_ATTACHMENT = 0x821A;
  readonly DEPTH_TEST = 0xB71;
  readonly DEPTH_WRITEMASK = 0xB72;
  readonly DITHER = 0xBD0;
  readonly DONT_CARE = 0x1100;
  readonly DRAW_BUFFER0 = 0x8825;
  readonly DRAW_BUFFER1 = 0x8826;
  readonly DRAW_BUFFER10 = 0x882F;
  readonly DRAW_BUFFER11 = 0x8830;
  readonly DRAW_BUFFER12 = 0x8831;
  readonly DRAW_BUFFER13 = 0x8832;
  readonly DRAW_BUFFER14 = 0x8833;
  readonly DRAW_BUFFER15 = 0x8834;
  readonly DRAW_BUFFER2 = 0x8827;
  readonly DRAW_BUFFER3 = 0x8828;
  readonly DRAW_BUFFER4 = 0x8829;
  readonly DRAW_BUFFER5 = 0x882A;
  readonly DRAW_BUFFER6 = 0x882B;
  readonly DRAW_BUFFER7 = 0x882C;
  readonly DRAW_BUFFER8 = 0x882D;
  readonly DRAW_BUFFER9 = 0x882E;
  readonly DRAW_FRAMEBUFFER = 0x8CA9;
  readonly DRAW_FRAMEBUFFER_BINDING = 0x8CA6;
  readonly DST_ALPHA = 0x304;
  readonly DST_COLOR = 0x306;
  readonly DYNAMIC_COPY = 0x88EA;
  readonly DYNAMIC_DRAW = 0x88E8;
  readonly DYNAMIC_READ = 0x88E9;
  readonly ELEMENT_ARRAY_BUFFER = 0x8893;
  readonly ELEMENT_ARRAY_BUFFER_BINDING = 0x8895;
  readonly EQUAL = 0x202;
  readonly FASTEST = 0x1101;
  readonly FLOAT = 0x1406;
  readonly FLOAT_32_UNSIGNED_INT_24_8_REV = 0x8DAD;
  readonly FLOAT_MAT2 = 0x8B5A;
  readonly FLOAT_MAT3 = 0x8B5B;
  readonly FLOAT_MAT4 = 0x8B5C;
  readonly FLOAT_VEC2 = 0x8B50;
  readonly FLOAT_VEC3 = 0x8B51;
  readonly FLOAT_VEC4 = 0x8B52;
  readonly FRAGMENT_SHADER = 0x8B30;
  readonly FRAGMENT_SHADER_DERIVATIVE_HINT = 0x8B8B;
  readonly FRAMEBUFFER = 0x8D40;
  readonly FRAMEBUFFER_ATTACHMENT_ALPHA_SIZE = 0x8215;
  readonly FRAMEBUFFER_ATTACHMENT_BLUE_SIZE = 0x8214;
  readonly FRAMEBUFFER_ATTACHMENT_COLOR_ENCODING = 0x8210;
  readonly FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE = 0x8211;
  readonly FRAMEBUFFER_ATTACHMENT_DEPTH_SIZE = 0x8216;
  readonly FRAMEBUFFER_ATTACHMENT_GREEN_SIZE = 0x8213;
  readonly FRAMEBUFFER_ATTACHMENT_OBJECT_NAME = 0x8CD1;
  readonly FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE = 0x8CD0;
  readonly FRAMEBUFFER_ATTACHMENT_RED_SIZE = 0x8212;
  readonly FRAMEBUFFER_ATTACHMENT_STENCIL_SIZE = 0x8217;
  readonly FRAMEBUFFER_ATTACHMENT_TEXTURE_CUBE_MAP_FACE = 0x8CD3;
  readonly FRAMEBUFFER_ATTACHMENT_TEXTURE_LAYER = 0x8CD4;
  readonly FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL = 0x8CD2;
  readonly FRAMEBUFFER_BINDING = 0x8CA6;
  readonly FRAMEBUFFER_COMPLETE = 0x8CD5;
  readonly FRAMEBUFFER_DEFAULT = 0x8218;
  readonly FRAMEBUFFER_INCOMPLETE_ATTACHMENT = 0x8CD6;
  readonly FRAMEBUFFER_INCOMPLETE_DIMENSIONS = 0x8CD9;
  readonly FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT = 0x8CD7;
  readonly FRAMEBUFFER_INCOMPLETE_MULTISAMPLE = 0x8D56;
  readonly FRAMEBUFFER_UNSUPPORTED = 0x8CDD;
  readonly FRONT = 0x404;
  readonly FRONT_AND_BACK = 0x408;
  readonly FRONT_FACE = 0xB46;
  readonly FUNC_ADD = 0x8006;
  readonly FUNC_REVERSE_SUBTRACT = 0x800B;
  readonly FUNC_SUBTRACT = 0x800A;
  readonly GENERATE_MIPMAP_HINT = 0x8192;
  readonly GEQUAL = 0x206;
  readonly GREATER = 0x204;
  readonly GREEN_BITS = 0xD53;
  readonly HALF_FLOAT = 0x140B;
  readonly HIGH_FLOAT = 0x8DF2;
  readonly HIGH_INT = 0x8DF5;
  readonly IMPLEMENTATION_COLOR_READ_FORMAT = 0x8B9B;
  readonly IMPLEMENTATION_COLOR_READ_TYPE = 0x8B9A;
  readonly INCR = 0x1E02;
  readonly INCR_WRAP = 0x8507;
  readonly INT = 0x1404;
  readonly INTERLEAVED_ATTRIBS = 0x8C8C;
  readonly INT_2_10_10_10_REV = 0x8D9F;
  readonly INT_SAMPLER_2D = 0x8DCA;
  readonly INT_SAMPLER_2D_ARRAY = 0x8DCF;
  readonly INT_SAMPLER_3D = 0x8DCB;
  readonly INT_SAMPLER_CUBE = 0x8DCC;
  readonly INT_VEC2 = 0x8B53;
  readonly INT_VEC3 = 0x8B54;
  readonly INT_VEC4 = 0x8B55;
  readonly INVALID_ENUM = 0x500;
  readonly INVALID_FRAMEBUFFER_OPERATION = 0x506;
  readonly INVALID_INDEX = 0xFFFFFFFF;
  readonly INVALID_OPERATION = 0x502;
  readonly INVALID_VALUE = 0x501;
  readonly INVERT = 0x150A;
  readonly KEEP = 0x1E00;
  readonly LEQUAL = 0x203;
  readonly LESS = 0x201;
  readonly LINEAR = 0x2601;
  readonly LINEAR_MIPMAP_LINEAR = 0x2703;
  readonly LINEAR_MIPMAP_NEAREST = 0x2701;
  readonly LINES = 0x1;
  readonly LINE_LOOP = 0x2;
  readonly LINE_STRIP = 0x3;
  readonly LINE_WIDTH = 0xB21;
  readonly LINK_STATUS = 0x8B82;
  readonly LOW_FLOAT = 0x8DF0;
  readonly LOW_INT = 0x8DF3;
  readonly LUMINANCE = 0x1909;
  readonly LUMINANCE_ALPHA = 0x190A;
  readonly MAX = 0x8008;
  readonly MAX_3D_TEXTURE_SIZE = 0x8073;
  readonly MAX_ARRAY_TEXTURE_LAYERS = 0x88FF;
  readonly MAX_CLIENT_WAIT_TIMEOUT_WEBGL = 0x9247;
  readonly MAX_COLOR_ATTACHMENTS = 0x8CDF;
  readonly MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS = 0x8A33;
  readonly MAX_COMBINED_TEXTURE_IMAGE_UNITS = 0x8B4D;
  readonly MAX_COMBINED_UNIFORM_BLOCKS = 0x8A2E;
  readonly MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS = 0x8A31;
  readonly MAX_CUBE_MAP_TEXTURE_SIZE = 0x851C;
  readonly MAX_DRAW_BUFFERS = 0x8824;
  readonly MAX_ELEMENTS_INDICES = 0x80E9;
  readonly MAX_ELEMENTS_VERTICES = 0x80E8;
  readonly MAX_ELEMENT_INDEX = 0x8D6B;
  readonly MAX_FRAGMENT_INPUT_COMPONENTS = 0x9125;
  readonly MAX_FRAGMENT_UNIFORM_BLOCKS = 0x8A2D;
  readonly MAX_FRAGMENT_UNIFORM_COMPONENTS = 0x8B49;
  readonly MAX_FRAGMENT_UNIFORM_VECTORS = 0x8DFD;
  readonly MAX_PROGRAM_TEXEL_OFFSET = 0x8905;
  readonly MAX_RENDERBUFFER_SIZE = 0x84E8;
  readonly MAX_SAMPLES = 0x8D57;
  readonly MAX_SERVER_WAIT_TIMEOUT = 0x9111;
  readonly MAX_TEXTURE_IMAGE_UNITS = 0x8872;
  readonly MAX_TEXTURE_LOD_BIAS = 0x84FD;
  readonly MAX_TEXTURE_SIZE = 0xD33;
  readonly MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS = 0x8C8A;
  readonly MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS = 0x8C8B;
  readonly MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS = 0x8C80;
  readonly MAX_UNIFORM_BLOCK_SIZE = 0x8A30;
  readonly MAX_UNIFORM_BUFFER_BINDINGS = 0x8A2F;
  readonly MAX_VARYING_COMPONENTS = 0x8B4B;
  readonly MAX_VARYING_VECTORS = 0x8DFC;
  readonly MAX_VERTEX_ATTRIBS = 0x8869;
  readonly MAX_VERTEX_OUTPUT_COMPONENTS = 0x9122;
  readonly MAX_VERTEX_TEXTURE_IMAGE_UNITS = 0x8B4C;
  readonly MAX_VERTEX_UNIFORM_BLOCKS = 0x8A2B;
  readonly MAX_VERTEX_UNIFORM_COMPONENTS = 0x8B4A;
  readonly MAX_VERTEX_UNIFORM_VECTORS = 0x8DFB;
  readonly MAX_VIEWPORT_DIMS = 0xD3A;
  readonly MEDIUM_FLOAT = 0x8DF1;
  readonly MEDIUM_INT = 0x8DF4;
  readonly MIN = 0x8007;
  readonly MIN_PROGRAM_TEXEL_OFFSET = 0x8904;
  readonly MIRRORED_REPEAT = 0x8370;
  readonly NEAREST = 0x2600;
  readonly NEAREST_MIPMAP_LINEAR = 0x2702;
  readonly NEAREST_MIPMAP_NEAREST = 0x2700;
  readonly NEVER = 0x200;
  readonly NICEST = 0x1102;
  readonly NOTEQUAL = 0x205;
  readonly OBJECT_TYPE = 0x9112;
  readonly ONE_MINUS_CONSTANT_ALPHA = 0x8004;
  readonly ONE_MINUS_CONSTANT_COLOR = 0x8002;
  readonly ONE_MINUS_DST_ALPHA = 0x305;
  readonly ONE_MINUS_DST_COLOR = 0x307;
  readonly ZERO = 0;
  readonly ONE = 1;
  readonly NONE = 0;
  readonly NO_ERROR = 0;
  readonly ONE_MINUS_SRC_ALPHA = 0x303;
  readonly ONE_MINUS_SRC_COLOR = 0x301;
  readonly OUT_OF_MEMORY = 0x505;
  readonly PACK_ALIGNMENT = 0xD05;
  readonly PACK_ROW_LENGTH = 0xD02;
  readonly PACK_SKIP_PIXELS = 0xD04;
  readonly PACK_SKIP_ROWS = 0xD03;
  readonly PIXEL_PACK_BUFFER = 0x88EB;
  readonly PIXEL_PACK_BUFFER_BINDING = 0x88ED;
  readonly PIXEL_UNPACK_BUFFER = 0x88EC;
  readonly PIXEL_UNPACK_BUFFER_BINDING = 0x88EF;
  readonly POINTS = 0x0;
  readonly POLYGON_OFFSET_FACTOR = 0x8038;
  readonly POLYGON_OFFSET_FILL = 0x8037;
  readonly POLYGON_OFFSET_UNITS = 0x2A00;
  readonly QUERY_RESULT = 0x8866;
  readonly QUERY_RESULT_AVAILABLE = 0x8867;
  readonly R11F_G11F_B10F = 0x8C3A;
  readonly R16F = 0x822D;
  readonly R16I = 0x8233;
  readonly R16UI = 0x8234;
  readonly R32F = 0x822E;
  readonly R32I = 0x8235;
  readonly R32UI = 0x8236;
  readonly R8 = 0x8229;
  readonly R8I = 0x8231;
  readonly R8UI = 0x8232;
  readonly R8_SNORM = 0x8F94;
  readonly RASTERIZER_DISCARD = 0x8C89;
  readonly READ_BUFFER = 0xC02;
  readonly READ_FRAMEBUFFER = 0x8CA8;
  readonly READ_FRAMEBUFFER_BINDING = 0x8CAA;
  readonly RED = 0x1903;
  readonly RED_BITS = 0xD52;
  readonly RED_INTEGER = 0x8D94;
  readonly RENDERBUFFER = 0x8D41;
  readonly RENDERBUFFER_ALPHA_SIZE = 0x8D53;
  readonly RENDERBUFFER_BINDING = 0x8CA7;
  readonly RENDERBUFFER_BLUE_SIZE = 0x8D52;
  readonly RENDERBUFFER_DEPTH_SIZE = 0x8D54;
  readonly RENDERBUFFER_GREEN_SIZE = 0x8D51;
  readonly RENDERBUFFER_HEIGHT = 0x8D43;
  readonly RENDERBUFFER_INTERNAL_FORMAT = 0x8D44;
  readonly RENDERBUFFER_RED_SIZE = 0x8D50;
  readonly RENDERBUFFER_SAMPLES = 0x8CAB;
  readonly RENDERBUFFER_STENCIL_SIZE = 0x8D55;
  readonly RENDERBUFFER_WIDTH = 0x8D42;
  readonly RENDERER = 0x1F01;
  readonly REPEAT = 0x2901;
  readonly REPLACE = 0x1E01;
  readonly RG = 0x8227;
  readonly RG16F = 0x822F;
  readonly RG16I = 0x8239;
  readonly RG16UI = 0x823A;
  readonly RG32F = 0x8230;
  readonly RG32I = 0x823B;
  readonly RG32UI = 0x823C;
  readonly RG8 = 0x822B;
  readonly RG8I = 0x8237;
  readonly RG8UI = 0x8238;
  readonly RG8_SNORM = 0x8F95;
  readonly RGB = 0x1907;
  readonly RGB10_A2 = 0x8059;
  readonly RGB10_A2UI = 0x906F;
  readonly RGB16F = 0x881B;
  readonly RGB16I = 0x8D89;
  readonly RGB16UI = 0x8D77;
  readonly RGB32F = 0x8815;
  readonly RGB32I = 0x8D83;
  readonly RGB32UI = 0x8D71;
  readonly RGB565 = 0x8D62;
  readonly RGB5_A1 = 0x8057;
  readonly RGB8 = 0x8051;
  readonly RGB8I = 0x8D8F;
  readonly RGB8UI = 0x8D7D;
  readonly RGB8_SNORM = 0x8F96;
  readonly RGB9_E5 = 0x8C3D;
  readonly RGBA = 0x1908;
  readonly RGBA16F = 0x881A;
  readonly RGBA16I = 0x8D88;
  readonly RGBA16UI = 0x8D76;
  readonly RGBA32F = 0x8814;
  readonly RGBA32I = 0x8D82;
  readonly RGBA32UI = 0x8D70;
  readonly RGBA4 = 0x8056;
  readonly RGBA8 = 0x8058;
  readonly RGBA8I = 0x8D8E;
  readonly RGBA8UI = 0x8D7C;
  readonly RGBA8_SNORM = 0x8F97;
  readonly RGBA_INTEGER = 0x8D99;
  readonly RGB_INTEGER = 0x8D98;
  readonly RG_INTEGER = 0x8228;
  readonly SAMPLER_2D = 0x8B5E;
  readonly SAMPLER_2D_ARRAY = 0x8DC1;
  readonly SAMPLER_2D_ARRAY_SHADOW = 0x8DC4;
  readonly SAMPLER_2D_SHADOW = 0x8B62;
  readonly SAMPLER_3D = 0x8B5F;
  readonly SAMPLER_BINDING = 0x8919;
  readonly SAMPLER_CUBE = 0x8B60;
  readonly SAMPLER_CUBE_SHADOW = 0x8DC5;
  readonly SAMPLES = 0x80A9;
  readonly SAMPLE_ALPHA_TO_COVERAGE = 0x809E;
  readonly SAMPLE_BUFFERS = 0x80A8;
  readonly SAMPLE_COVERAGE = 0x80A0;
  readonly SAMPLE_COVERAGE_INVERT = 0x80AB;
  readonly SAMPLE_COVERAGE_VALUE = 0x80AA;
  readonly SCISSOR_BOX = 0xC10;
  readonly SCISSOR_TEST = 0xC11;
  readonly SEPARATE_ATTRIBS = 0x8C8D;
  readonly SHADER_TYPE = 0x8B4F;
  readonly SHADING_LANGUAGE_VERSION = 0x8B8C;
  readonly SHORT = 0x1402;
  readonly SIGNALED = 0x9119;
  readonly SIGNED_NORMALIZED = 0x8F9C;
  readonly SRC_ALPHA = 0x302;
  readonly SRC_ALPHA_SATURATE = 0x308;
  readonly SRC_COLOR = 0x300;
  readonly SRGB = 0x8C40;
  readonly SRGB8 = 0x8C41;
  readonly SRGB8_ALPHA8 = 0x8C43;
  readonly STATIC_COPY = 0x88E6;
  readonly STATIC_DRAW = 0x88E4;
  readonly STATIC_READ = 0x88E5;
  readonly STENCIL = 0x1802;
  readonly STENCIL_ATTACHMENT = 0x8D20;
  readonly STENCIL_BACK_FAIL = 0x8801;
  readonly STENCIL_BACK_FUNC = 0x8800;
  readonly STENCIL_BACK_PASS_DEPTH_FAIL = 0x8802;
  readonly STENCIL_BACK_PASS_DEPTH_PASS = 0x8803;
  readonly STENCIL_BACK_REF = 0x8CA3;
  readonly STENCIL_BACK_VALUE_MASK = 0x8CA4;
  readonly STENCIL_BACK_WRITEMASK = 0x8CA5;
  readonly STENCIL_BITS = 0xD57;
  readonly STENCIL_BUFFER_BIT = 0x400;
  readonly STENCIL_CLEAR_VALUE = 0xB91;
  readonly STENCIL_FAIL = 0xB94;
  readonly STENCIL_FUNC = 0xB92;
  readonly STENCIL_INDEX8 = 0x8D48;
  readonly STENCIL_PASS_DEPTH_FAIL = 0xB95;
  readonly STENCIL_PASS_DEPTH_PASS = 0xB96;
  readonly STENCIL_REF = 0xB97;
  readonly STENCIL_TEST = 0xB90;
  readonly STENCIL_VALUE_MASK = 0xB93;
  readonly STENCIL_WRITEMASK = 0xB98;
  readonly STREAM_COPY = 0x88E2;
  readonly STREAM_DRAW = 0x88E0;
  readonly STREAM_READ = 0x88E1;
  readonly SUBPIXEL_BITS = 0xD50;
  readonly SYNC_CONDITION = 0x9113;
  readonly SYNC_FENCE = 0x9116;
  readonly SYNC_FLAGS = 0x9115;
  readonly SYNC_FLUSH_COMMANDS_BIT = 0x1;
  readonly SYNC_GPU_COMMANDS_COMPLETE = 0x9117;
  readonly SYNC_STATUS = 0x9114;
  readonly TEXTURE = 0x1702;
  readonly TEXTURE0 = 0x84C0;
  readonly TEXTURE1 = 0x84C1;
  readonly TEXTURE10 = 0x84CA;
  readonly TEXTURE11 = 0x84CB;
  readonly TEXTURE12 = 0x84CC;
  readonly TEXTURE13 = 0x84CD;
  readonly TEXTURE14 = 0x84CE;
  readonly TEXTURE15 = 0x84CF;
  readonly TEXTURE16 = 0x84D0;
  readonly TEXTURE17 = 0x84D1;
  readonly TEXTURE18 = 0x84D2;
  readonly TEXTURE19 = 0x84D3;
  readonly TEXTURE2 = 0x84C2;
  readonly TEXTURE20 = 0x84D4;
  readonly TEXTURE21 = 0x84D5;
  readonly TEXTURE22 = 0x84D6;
  readonly TEXTURE23 = 0x84D7;
  readonly TEXTURE24 = 0x84D8;
  readonly TEXTURE25 = 0x84D9;
  readonly TEXTURE26 = 0x84DA;
  readonly TEXTURE27 = 0x84DB;
  readonly TEXTURE28 = 0x84DC;
  readonly TEXTURE29 = 0x84DD;
  readonly TEXTURE3 = 0x84C3;
  readonly TEXTURE30 = 0x84DE;
  readonly TEXTURE31 = 0x84DF;
  readonly TEXTURE4 = 0x84C4;
  readonly TEXTURE5 = 0x84C5;
  readonly TEXTURE6 = 0x84C6;
  readonly TEXTURE7 = 0x84C7;
  readonly TEXTURE8 = 0x84C8;
  readonly TEXTURE9 = 0x84C9;
  readonly TEXTURE_2D = 0xDE1;
  readonly TEXTURE_2D_ARRAY = 0x8C1A;
  readonly TEXTURE_3D = 0x806F;
  readonly TEXTURE_BASE_LEVEL = 0x813C;
  readonly TEXTURE_BINDING_2D = 0x8069;
  readonly TEXTURE_BINDING_2D_ARRAY = 0x8C1D;
  readonly TEXTURE_BINDING_3D = 0x806A;
  readonly TEXTURE_BINDING_CUBE_MAP = 0x8514;
  readonly TEXTURE_COMPARE_FUNC = 0x884D;
  readonly TEXTURE_COMPARE_MODE = 0x884C;
  readonly TEXTURE_CUBE_MAP = 0x8513;
  readonly TEXTURE_CUBE_MAP_NEGATIVE_X = 0x8516;
  readonly TEXTURE_CUBE_MAP_NEGATIVE_Y = 0x8518;
  readonly TEXTURE_CUBE_MAP_NEGATIVE_Z = 0x851A;
  readonly TEXTURE_CUBE_MAP_POSITIVE_X = 0x8515;
  readonly TEXTURE_CUBE_MAP_POSITIVE_Y = 0x8517;
  readonly TEXTURE_CUBE_MAP_POSITIVE_Z = 0x8519;
  readonly TEXTURE_IMMUTABLE_FORMAT = 0x912F;
  readonly TEXTURE_IMMUTABLE_LEVELS = 0x82DF;
  readonly TEXTURE_MAG_FILTER = 0x2800;
  readonly TEXTURE_MAX_LEVEL = 0x813D;
  readonly TEXTURE_MAX_LOD = 0x813B;
  readonly TEXTURE_MIN_FILTER = 0x2801;
  readonly TEXTURE_MIN_LOD = 0x813A;
  readonly TEXTURE_WRAP_R = 0x8072;
  readonly TEXTURE_WRAP_S = 0x2802;
  readonly TEXTURE_WRAP_T = 0x2803;
  readonly TIMEOUT_EXPIRED = 0x911B;
  readonly TIMEOUT_IGNORED = -1;
  readonly TRANSFORM_FEEDBACK = 0x8E22;
  readonly TRANSFORM_FEEDBACK_ACTIVE = 0x8E24;
  readonly TRANSFORM_FEEDBACK_BINDING = 0x8E25;
  readonly TRANSFORM_FEEDBACK_BUFFER = 0x8C8E;
  readonly TRANSFORM_FEEDBACK_BUFFER_BINDING = 0x8C8F;
  readonly TRANSFORM_FEEDBACK_BUFFER_MODE = 0x8C7F;
  readonly TRANSFORM_FEEDBACK_BUFFER_SIZE = 0x8C85;
  readonly TRANSFORM_FEEDBACK_BUFFER_START = 0x8C84;
  readonly TRANSFORM_FEEDBACK_PAUSED = 0x8E23;
  readonly TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN = 0x8C88;
  readonly TRANSFORM_FEEDBACK_VARYINGS = 0x8C83;
  readonly TRIANGLES = 0x4;
  readonly TRIANGLE_FAN = 0x6;
  readonly TRIANGLE_STRIP = 0x5;
  readonly UNIFORM_ARRAY_STRIDE = 0x8A3C;
  readonly UNIFORM_BLOCK_ACTIVE_UNIFORMS = 0x8A42;
  readonly UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES = 0x8A43;
  readonly UNIFORM_BLOCK_BINDING = 0x8A3F;
  readonly UNIFORM_BLOCK_DATA_SIZE = 0x8A40;
  readonly UNIFORM_BLOCK_INDEX = 0x8A3A;
  readonly UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER = 0x8A46;
  readonly UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER = 0x8A44;
  readonly UNIFORM_BUFFER = 0x8A11;
  readonly UNIFORM_BUFFER_BINDING = 0x8A28;
  readonly UNIFORM_BUFFER_OFFSET_ALIGNMENT = 0x8A34;
  readonly UNIFORM_BUFFER_SIZE = 0x8A2A;
  readonly UNIFORM_BUFFER_START = 0x8A29;
  readonly UNIFORM_IS_ROW_MAJOR = 0x8A3E;
  readonly UNIFORM_MATRIX_STRIDE = 0x8A3D;
  readonly UNIFORM_OFFSET = 0x8A3B;
  readonly UNIFORM_SIZE = 0x8A38;
  readonly UNIFORM_TYPE = 0x8A37;
  readonly UNPACK_ALIGNMENT = 0xCF5;
  readonly UNPACK_COLORSPACE_CONVERSION_WEBGL = 0x9243;
  readonly UNPACK_FLIP_Y_WEBGL = 0x9240;
  readonly UNPACK_IMAGE_HEIGHT = 0x806E;
  readonly UNPACK_PREMULTIPLY_ALPHA_WEBGL = 0x9241;
  readonly UNPACK_ROW_LENGTH = 0xCF2;
  readonly UNPACK_SKIP_IMAGES = 0x806D;
  readonly UNPACK_SKIP_PIXELS = 0xCF4;
  readonly UNPACK_SKIP_ROWS = 0xCF3;
  readonly UNSIGNALED = 0x9118;
  readonly UNSIGNED_BYTE = 0x1401;
  readonly UNSIGNED_INT = 0x1405;
  readonly UNSIGNED_INT_10F_11F_11F_REV = 0x8C3B;
  readonly UNSIGNED_INT_24_8 = 0x84FA;
  readonly UNSIGNED_INT_2_10_10_10_REV = 0x8368;
  readonly UNSIGNED_INT_5_9_9_9_REV = 0x8C3E;
  readonly UNSIGNED_INT_SAMPLER_2D = 0x8DD2;
  readonly UNSIGNED_INT_SAMPLER_2D_ARRAY = 0x8DD7;
  readonly UNSIGNED_INT_SAMPLER_3D = 0x8DD3;
  readonly UNSIGNED_INT_SAMPLER_CUBE = 0x8DD4;
  readonly UNSIGNED_INT_VEC2 = 0x8DC6;
  readonly UNSIGNED_INT_VEC3 = 0x8DC7;
  readonly UNSIGNED_INT_VEC4 = 0x8DC8;
  readonly UNSIGNED_NORMALIZED = 0x8C17;
  readonly UNSIGNED_SHORT = 0x1403;
  readonly UNSIGNED_SHORT_4_4_4_4 = 0x8033;
  readonly UNSIGNED_SHORT_5_5_5_1 = 0x8034;
  readonly UNSIGNED_SHORT_5_6_5 = 0x8363;
  readonly VALIDATE_STATUS = 0x8B83;
  readonly VENDOR = 0x1F00;
  readonly VERSION = 0x1F02;
  readonly VERTEX_ARRAY_BINDING = 0x85B5;
  readonly VERTEX_ATTRIB_ARRAY_BUFFER_BINDING = 0x889F;
  readonly VERTEX_ATTRIB_ARRAY_DIVISOR = 0x88FE;
  readonly VERTEX_ATTRIB_ARRAY_ENABLED = 0x8622;
  readonly VERTEX_ATTRIB_ARRAY_INTEGER = 0x88FD;
  readonly VERTEX_ATTRIB_ARRAY_NORMALIZED = 0x886A;
  readonly VERTEX_ATTRIB_ARRAY_POINTER = 0x8645;
  readonly VERTEX_ATTRIB_ARRAY_SIZE = 0x8623;
  readonly VERTEX_ATTRIB_ARRAY_STRIDE = 0x8624;
  readonly VERTEX_ATTRIB_ARRAY_TYPE = 0x8625;
  readonly VERTEX_SHADER = 0x8B31;
  readonly VIEWPORT = 0xBA2;
  readonly WAIT_FAILED = 0x911D;

  /** Grows or shrinks the drawing buffer, as setting the canvas's width or height does. */
  resize(width: number, height: number): void {
    const w = width < 1 ? 1 : width;
    const h = height < 1 ? 1 : height;
    this.drawingBufferWidth = w;
    this.drawingBufferHeight = h;
    hostCanvasResize(this.hostId, w, h);
    hostGlAttach(this.hostId, w, h, this.depthBuffer ? 1 : 0, this.stencilBuffer ? 1 : 0,
                 this.antialiasBuffer ? 1 : 0);
    invalidatePaintOf(this.canvas);
  }

  getContextAttributes(): WebGLContextAttributes {
    const a = this.attributes;
    return { alpha: a.alpha, depth: a.depth, stencil: a.stencil, antialias: a.antialias,
      premultipliedAlpha: a.premultipliedAlpha, preserveDrawingBuffer: a.preserveDrawingBuffer,
      powerPreference: a.powerPreference, failIfMajorPerformanceCaveat: a.failIfMajorPerformanceCaveat,
      desynchronized: a.desynchronized };
  }

  isContextLost(): boolean {
    return false;
  }

  getError(): number {
    // WebGL's own checks answer first; the driver's errors follow, one per call.
    if (this.errors.length > 0) return this.errors.shift()!;
    return hostGlGetError(this.hostId);
  }

  /** Records one error the specification raises before any GL call, the first of each kind kept. */
  private fail(error: number): void {
    if (this.errors.indexOf(error) < 0) this.errors.push(error);
  }

  /** The maximum sample count the context supports; a larger request is INVALID_OPERATION. */
  private maxSamples(): number {
    const max = hostGlGetParameterInt(this.hostId, 0x8D57); // GL_MAX_SAMPLES
    return max > 0 ? max : 1;
  }

  /** The sample count of a framebuffer: its most-sampled attachment, or the drawing buffer's own. */
  private framebufferSamples(framebuffer: WebGLFramebuffer | null): number {
    if (framebuffer === null) return this.antialiasBuffer ? Math.min(4, this.maxSamples()) : 0;
    const attachments = this.framebufferInfo.get(framebuffer.id);
    if (attachments === undefined) return 0;
    let samples = 0;
    for (const attachment of attachments.values()) {
      const info = this.renderbufferInfo.get(attachment.id);
      if (attachment.kind === 3 && info !== undefined && info.samples > samples) samples = info.samples;
    }
    return samples;
  }

  /** The size of a framebuffer: its largest attachment, or the drawing buffer's own. */
  private framebufferSize(framebuffer: WebGLFramebuffer | null): { width: number; height: number } {
    if (framebuffer === null) return { width: this.drawingBufferWidth, height: this.drawingBufferHeight };
    const attachments = this.framebufferInfo.get(framebuffer.id);
    let width = 0, height = 0;
    if (attachments !== undefined) {
      for (const attachment of attachments.values()) {
        width = Math.max(width, attachment.width);
        height = Math.max(height, attachment.height);
      }
    }
    return { width, height };
  }

  /** One attachment's record, with a depth-stencil attachment answering for either half. */
  private framebufferAttachment(framebuffer: WebGLFramebuffer | null, attachment: number): {
    kind: number; id: number; level: number; layer: number; format: number; width: number; height: number;
  } | null {
    if (framebuffer === null) return { kind: 0, id: 0, level: 0, layer: 0, format: this.RGBA8,
      width: this.drawingBufferWidth, height: this.drawingBufferHeight };
    const attachments = this.framebufferInfo.get(framebuffer.id);
    if (attachments === undefined) return null;
    const direct = attachments.get(attachment);
    if (direct !== undefined) return direct;
    if (attachment === this.DEPTH_ATTACHMENT || attachment === this.STENCIL_ATTACHMENT) {
      return attachments.get(this.DEPTH_STENCIL_ATTACHMENT) ?? null;
    }
    return null;
  }

  /** Whether the read and draw framebuffers share an object behind the attachment's mask. */
  private framebufferAliases(read: WebGLFramebuffer | null, draw: WebGLFramebuffer | null, attachment: number): boolean {
    const a = this.framebufferAttachment(read, attachment);
    const b = this.framebufferAttachment(draw, attachment);
    return a !== null && b !== null && a.kind !== 0 && a.kind === b.kind && a.id === b.id;
  }

  private currentReadFramebuffer(): WebGLFramebuffer | null {
    return this.readFramebuffer;
  }

  private currentDrawFramebuffer(): WebGLFramebuffer | null {
    return this.drawFramebuffer;
  }

  private framebufferComplete(framebuffer: WebGLFramebuffer | null, target: number): boolean {
    if (framebuffer === null) return true;
    return this.checkFramebufferStatus(target) === this.FRAMEBUFFER_COMPLETE;
  }

  /** The base-level size of a texture attached at `level`, as a framebuffer sees it. */
  private attachmentSize(texture: WebGLTexture, level: number): { width: number; height: number } {
    const info = this.textureInfo.get(texture.id);
    if (info === undefined) return { width: 0, height: 0 };
    return { width: Math.max(1, info.width >> level), height: Math.max(1, info.height >> level) };
  }

  private attachInfo(framebuffer: WebGLFramebuffer | undefined, attachment: number, kind: number,
                     id: number, level: number, layer: number, format: number, width: number,
                     height: number): void {
    if (framebuffer === undefined) return;
    let map = this.framebufferInfo.get(framebuffer.id);
    if (map === undefined) {
      map = new Map();
      this.framebufferInfo.set(framebuffer.id, map);
    }
    if (id === 0) map.delete(attachment);
    else map.set(attachment, { kind, id, level, layer, format, width, height });
  }

  getExtension(name: string): any {
    const index = this.extensions().indexOf(name);
    return index < 0 ? null : this.extensionObjects[index];
  }

  getSupportedExtensions(): string[] {
    return this.extensions().slice();
  }

  /**
   * The extensions this context offers, each one only when the GL context can back it:
   * - EXT_texture_filter_anisotropic is still an extension in GL 4.1, so its name comes from
   *   GL's own list and nothing is assumed about the driver;
   * - EXT_color_buffer_float, EXT_color_buffer_half_float and OES_texture_float_linear are core
   *   in a desktop GL 3.0+ context, which is the only kind the host makes (4.1 core): float and
   *   half-float colour buffers are renderable there and their textures filter linearly.
   * - WEBGL_debug_renderer_info always answers: the vendor and renderer strings are GL's, and a
   *   browser without the extension in front of a driver still reports them to this API.
   * Everything else is absent, the way a browser without the extension answers.
   */
  private extensions(): string[] {
    if (this.extensionNames !== null) return this.extensionNames;
    const names: string[] = ["WEBGL_debug_renderer_info"];
    const objects: WebGLExtension[] = [new WebGLDebugRendererInfoExtension()];
    if (this.parameterInt(0x821B) >= 3) { // GL_MAJOR_VERSION
      names.push("OES_texture_float_linear", "EXT_color_buffer_float", "EXT_color_buffer_half_float");
      objects.push(new WebGLExtension(), new WebGLExtension(), new WebGLExtension());
    }
    if (this.hostExtensions().indexOf("GL_EXT_texture_filter_anisotropic") >= 0) {
      names.push("EXT_texture_filter_anisotropic");
      objects.push(new WebGLAnisotropicFilteringExtension());
    }
    this.extensionNames = names;
    this.extensionObjects = objects;
    return names;
  }

  /** GL's extension list, which a core context keeps indexed rather than as one string. */
  private hostExtensions(): string[] {
    const names: string[] = [];
    const count = hostGlExtensionCount(this.hostId);
    for (let i = 0; i < count; i++) {
      hostGlExtensionString(this.hostId, i, (name: string) => {
        names.push(name);
      });
    }
    return names;
  }

  getShaderPrecisionFormat(shaderType: number, precisionType: number): WebGLShaderPrecisionFormat {
    if (precisionType === this.LOW_INT || precisionType === this.MEDIUM_INT || precisionType === this.HIGH_INT) {
      return new WebGLShaderPrecisionFormat(31, 31, 0);
    }
    return new WebGLShaderPrecisionFormat(127, 127, 23);
  }

  getParameter(pname: number): any {
    if (pname === this.VERSION) return "WebGL 2.0 (" + this.parameterString(0x1F02) + ")";
    if (pname === this.SHADING_LANGUAGE_VERSION) {
      return "WebGL GLSL ES 3.00 (" + this.parameterString(0x1F02) + ")";
    }
    if (pname === this.VENDOR || pname === this.RENDERER) return this.parameterString(pname);
    // WEBGL_debug_renderer_info's pnames read the driver's own strings (GL_VENDOR, GL_RENDERER).
    if (pname === UNMASKED_VENDOR_WEBGL) return this.parameterString(0x1F00);
    if (pname === UNMASKED_RENDERER_WEBGL) return this.parameterString(0x1F01);
    // The vector limits are component counts in desktop GL.
    if (pname === this.MAX_VERTEX_UNIFORM_VECTORS) return this.parameterInt(0x8B4A) / 4;
    if (pname === this.MAX_FRAGMENT_UNIFORM_VECTORS) return this.parameterInt(0x8B49) / 4;
    if (pname === this.MAX_VARYING_VECTORS) return this.parameterInt(0x8B4B) / 4;
    if (pname === this.MAX_ELEMENT_INDEX) return 4294967295;
    if (pname === this.MAX_CLIENT_WAIT_TIMEOUT_WEBGL) return 0;
    if (pname === this.DRAW_FRAMEBUFFER_BINDING || pname === this.FRAMEBUFFER_BINDING) {
      return this.drawFramebuffer;
    }
    if (pname === this.READ_FRAMEBUFFER_BINDING) return this.readFramebuffer;
    if (pname === this.GENERATE_MIPMAP_HINT) return this.generateMipmapHint;
    if (pname === this.UNPACK_FLIP_Y_WEBGL) return this.unpackFlipY;
    if (pname === this.UNPACK_PREMULTIPLY_ALPHA_WEBGL) return this.unpackPremultiplyAlpha;
    if (pname === this.UNPACK_COLORSPACE_CONVERSION_WEBGL) return this.unpackColorSpaceConversion;
    if (pname === this.SAMPLES) return this.antialiasBuffer ? 4 : 0;
    if (pname === this.DEPTH_BITS) return this.depthBuffer ? 24 : 0;
    if (pname === this.STENCIL_BITS) return this.stencilBuffer ? 8 : 0;
    if (pname === this.RED_BITS || pname === this.GREEN_BITS || pname === this.BLUE_BITS) return 8;
    if (pname === this.ALPHA_BITS) return this.attributes.alpha ? 8 : 0;
    if (pname === this.VIEWPORT || pname === this.SCISSOR_BOX) return this.parameterInts(pname, 4);
    if (pname === this.MAX_VIEWPORT_DIMS) return this.parameterInts(pname, 2);
    if (pname === this.COLOR_CLEAR_VALUE || pname === this.BLEND_COLOR || pname === this.DEPTH_RANGE) {
      return this.parameterFloats(pname, 4);
    }
    if (pname === this.ALIASED_LINE_WIDTH_RANGE) return this.parameterFloats(pname, 2);
    if (pname === this.ALIASED_POINT_SIZE_RANGE) return new Float32Array([1, 1]);
    if (pname === this.COLOR_WRITEMASK) {
      const mask = this.parameterInts(0x0C23, 4);
      const out = [mask[0] !== 0, mask[1] !== 0, mask[2] !== 0, mask[3] !== 0];
      return out;
    }
    return this.parameterInt(pname);
  }

  private parameterString(pname: number): string {
    let value = "";
    hostGlGetParameterString(this.hostId, pname, (v: string) => {
      value = v;
    });
    return value;
  }

  private parameterInt(pname: number): number {
    return hostGlGetParameterInt(this.hostId, pname);
  }

  private parameterInts(pname: number, count: number): Int32Array {
    const bytes = new Uint8Array(count * 4);
    hostGlGetParameterInts(this.hostId, pname, bytes);
    return new Int32Array(bytes.buffer);
  }

  private parameterFloats(pname: number, count: number): Float32Array {
    const bytes = new Uint8Array(count * 4);
    hostGlGetParameterFloats(this.hostId, pname, bytes);
    return new Float32Array(bytes.buffer);
  }

  // Buffers
  createBuffer(): WebGLBuffer {
    const buffer = new WebGLBuffer(hostGlCreateBuffer(this.hostId));
    this.buffers.set(buffer.id, buffer);
    return buffer;
  }

  deleteBuffer(buffer: WebGLBuffer | null): void {
    if (buffer === null) return;
    hostGlDeleteObject(this.hostId, 0, buffer.id);
    this.buffers.delete(buffer.id);
    this.bufferInfo.delete(buffer.id);
    for (const [target, bound] of this.bufferBindings) {
      if (bound === buffer) this.bufferBindings.set(target, null);
    }
    for (const byIndex of this.indexedBindings.values()) {
      for (const [index, bound] of byIndex) if (bound === buffer) byIndex.set(index, null);
    }
  }

  isBuffer(buffer: WebGLBuffer | null): boolean {
    return buffer !== null && this.buffers.has(buffer.id);
  }

  bindBuffer(target: number, buffer: WebGLBuffer | null): void {
    this.bufferBindings.set(target, buffer);
    hostGlBindBuffer(this.hostId, target, buffer === null ? 0 : buffer.id);
  }

  bufferData(target: number, data: GlView | number, usage: number): void {
    let size: number;
    if (typeof data === "number") {
      size = data;
      hostGlBufferDataSize(this.hostId, target, data, usage);
    } else {
      const bytes = viewBytes(data);
      size = bytes.length;
      hostGlBufferData(this.hostId, target, usage, bytes);
    }
    const buffer = this.bufferBindings.get(target) ?? null;
    if (buffer !== null) this.bufferInfo.set(buffer.id, { size });
  }

  bufferSubData(target: number, offset: number, data: GlView): void {
    hostGlBufferSubData(this.hostId, target, offset, viewBytes(data));
  }

  // Textures
  createTexture(): WebGLTexture {
    const texture = new WebGLTexture(hostGlCreateTexture(this.hostId));
    this.textures.set(texture.id, texture);
    return texture;
  }

  deleteTexture(texture: WebGLTexture | null): void {
    if (texture !== null) {
      hostGlDeleteObject(this.hostId, 1, texture.id);
      this.textures.delete(texture.id);
      this.textureInfo.delete(texture.id);
    }
  }

  isTexture(texture: WebGLTexture | null): boolean {
    return texture !== null && this.textures.has(texture.id);
  }

  activeTexture(texture: number): void {
    hostGlActiveTexture(this.hostId, texture);
  }

  bindTexture(target: number, texture: WebGLTexture | null): void {
    const key = target >= this.TEXTURE_CUBE_MAP_POSITIVE_X && target <= this.TEXTURE_CUBE_MAP_NEGATIVE_Z
      ? this.TEXTURE_CUBE_MAP : target;
    this.textureBindings.set(key, texture);
    hostGlBindTexture(this.hostId, target, texture === null ? 0 : texture.id);
  }

  texParameteri(target: number, pname: number, param: number): void {
    hostGlTexParameteri(this.hostId, target, pname, param);
  }

  texParameterf(target: number, pname: number, param: number): void {
    hostGlTexParameterf(this.hostId, target, pname, param);
  }

  generateMipmap(target: number): void {
    hostGlGenerateMipmap(this.hostId, target);
  }

  // The IDL converts a boolean here too, which is how three.js sets flipY and premultiplyAlpha.
  pixelStorei(pname: number, param: number | boolean): void {
    const value = Number(param);
    if (pname === 0x9240) this.unpackFlipY = value !== 0;
    else if (pname === 0x9241) this.unpackPremultiplyAlpha = value !== 0;
    else if (pname === 0x9243) this.unpackColorSpaceConversion = value;
    else {
      // A value GL rejects (INVALID_VALUE: a negative row length, image height or skip, an
      // alignment other than 1, 2, 4 or 8) leaves the driver's state as it was, so this shadow
      // of it must stay as it was too: the upload count below walks the view the driver reads.
      const accepted = pname === this.UNPACK_ALIGNMENT
        ? value === 1 || value === 2 || value === 4 || value === 8
        : value >= 0;
      if (accepted) {
        if (pname === this.UNPACK_ALIGNMENT) this.unpackAlignment = value;
        else if (pname === this.UNPACK_ROW_LENGTH) this.unpackRowLength = value;
        else if (pname === this.UNPACK_IMAGE_HEIGHT) this.unpackImageHeight = value;
        else if (pname === this.UNPACK_SKIP_PIXELS) this.unpackSkipPixels = value;
        else if (pname === this.UNPACK_SKIP_ROWS) this.unpackSkipRows = value;
        else if (pname === this.UNPACK_SKIP_IMAGES) this.unpackSkipImages = value;
      }
      hostGlPixelStorei(this.hostId, pname, value);
    }
  }

  /**
   * The bytes an upload's view must hold: the region laid out with the pixel storage parameters
   * (UNPACK_ROW_LENGTH, UNPACK_IMAGE_HEIGHT, the skips, and the aligned row length), as Chrome
   * counts them before it hands the driver a pointer. 0 when nothing is read from the view (a
   * bound PIXEL_UNPACK_BUFFER, or a dimension the driver rejects before it reads), and -1 when
   * the region cannot be counted: the format/type pair is not one this table knows, the alignment
   * is not 1, 2, 4 or 8, or an arithmetic span is no longer exact. A -1 is refused, never passed
   * on: a driver that does not reject the call itself would read past the view.
   */
  private requiredUploadBytes(width: number, height: number, depth: number, format: number,
                              type: number, threeDimensional: boolean): number {
    if ((this.bufferBindings.get(this.PIXEL_UNPACK_BUFFER) ?? null) !== null) return 0;
    const bytesPerPixel = pixelBytes(format, type);
    if (bytesPerPixel <= 0) return -1;
    const alignment = this.unpackAlignment;
    if (alignment !== 1 && alignment !== 2 && alignment !== 4 && alignment !== 8) return -1;
    // A dimension the driver refuses is a INVALID_VALUE from the call, before it reads anything.
    if (width <= 0 || height <= 0 || depth <= 0) return 0;
    if (width > 65536 || height > 65536 || depth > 65536) return -1;
    const rowLength = this.unpackRowLength > 0 ? this.unpackRowLength : width;
    const rowBytes = rowLength * bytesPerPixel;
    // Chrome's count: every row but the last is padded to the alignment, the last is not, and a
    // row length that differs from the width leaves the last row its own width.
    const lastRowBytes = this.unpackRowLength > 0 && this.unpackRowLength !== width
      ? width * bytesPerPixel : rowBytes;
    const paddedRowBytes = rowBytes + (alignment - (rowBytes % alignment)) % alignment;
    // A span the double arithmetic can no longer hold exactly is not a view's length: it is
    // refused, since no view can be that long and the count that reached it is not a bound.
    const exact = (span: number): number => (span <= 9007199254740992 ? span : -1);
    if (!threeDimensional) {
      // A 2D upload ignores UNPACK_IMAGE_HEIGHT and UNPACK_SKIP_IMAGES, as Chrome does.
      const imageBytes = paddedRowBytes * (height - 1) + lastRowBytes;
      const skipBytes = this.unpackSkipRows * paddedRowBytes +
        this.unpackSkipPixels * bytesPerPixel;
      return exact(imageBytes + skipBytes);
    }
    // A 3D upload reads its region out of a source image UNPACK_IMAGE_HEIGHT rows tall (the region
    // height when that is 0). A region that would run past the image's bottom is
    // INVALID_OPERATION, whatever the view's length, as Chrome raises it: -2 says so below.
    const imageHeight = this.unpackImageHeight > 0 ? this.unpackImageHeight : height;
    if (this.unpackSkipRows + height > imageHeight) return -2;
    // Each image is imageHeight padded rows; the region sits at skipRows rows into the first, and
    // every later image follows a whole image (skip images before it too).
    const imageStride = paddedRowBytes * imageHeight;
    const regionBytes = paddedRowBytes * (this.unpackSkipRows + height - 1) + lastRowBytes;
    return exact(this.unpackSkipImages * imageStride + (depth - 1) * imageStride + regionBytes +
      this.unpackSkipPixels * bytesPerPixel);
  }

  /** Whether a pixel view holds the bytes the region needs. A shorter one is INVALID_OPERATION
   *  with no upload, as Chrome refuses it, so the driver never reads past the view; a region the
   *  count cannot bound (-1) is refused the same way rather than left to the driver. */
  private uploadFits(width: number, height: number, depth: number, format: number, type: number,
                     pixels: GlView, threeDimensional: boolean): boolean {
    const needed = this.requiredUploadBytes(width, height, depth, format, type, threeDimensional);
    if (needed === -2 || needed === -1 || viewBytes(pixels).length < needed) {
      this.fail(this.INVALID_OPERATION);
      return false;
    }
    return true;
  }

  // Uploads take any typed array, as the IDL's ArrayBufferView allows: three.js sends half-float
  // (Uint16Array) and float (Float32Array) data as well as bytes. The short form uploads a source
  // instead — an <img>, an ImageData, or a canvas read through its own context — which the host
  // or this module turns into RGBA8 rows.
  texImage2D(target: number, level: number, internalformat: number, width: number, height: number,
             border: number, format: number, type: number, pixels: GlView | null): void;
  texImage2D(target: number, level: number, internalformat: number, format: number, type: number,
             source: ImageSource | PixelSource | CanvasSource): void;
  texImage2D(target: number, level: number, internalformat: number, width: number,
             heightOrType: number, borderOrSource: number | ImageSource | PixelSource | CanvasSource | null = null,
             format: number = 0, type: number = 0, pixels: GlView | null = null): void {
    if (isImageSource(borderOrSource)) {
      const id = borderOrSource.decodedImageId();
      if (id >= 0) {
        hostGlTexImage2DFromImage(this.hostId, target, level, internalformat, id, this.unpackFlipY ? 1 : 0,
                                  this.unpackPremultiplyAlpha ? 1 : 0);
        this.noteTexture(target, level, internalformat, borderOrSource.width, borderOrSource.height);
      }
      return;
    }
    const source = isPixelSource(borderOrSource) ? borderOrSource
      : isCanvasSource(borderOrSource) ? canvasPixels(borderOrSource) : null;
    if (source !== null) {
      this.uploadPixels(target, level, internalformat, source);
      return;
    }
    const height = heightOrType;
    const border = typeof borderOrSource === "number" ? borderOrSource : 0;
    if (pixels === null) {
      hostGlTexImage2DNull(this.hostId, target, level, internalformat, width, height, border, format, type);
    } else {
      if (!this.uploadFits(width, height, 1, format, type, pixels, false)) return;
      hostGlTexImage2D(this.hostId, target, level, internalformat, width, height, border, format, type,
                       viewBytes(pixels));
    }
    this.noteTexture(target, level, internalformat, width, height);
  }

  /** A source upload's rows are built in this module, not walked by the pixel-store parameters:
   *  Chrome ignores them for an element, an ImageData or a canvas, so the driver reads the rows
   *  with the tight state and the program's own values return afterwards. An app that set
   *  UNPACK_ROW_LENGTH for its own views expects that state back for the next upload. */
  private withTightUnpack(upload: () => void): void {
    const tight = this.unpackRowLength === 0 && this.unpackImageHeight === 0 &&
      this.unpackSkipRows === 0 && this.unpackSkipPixels === 0 && this.unpackSkipImages === 0;
    if (!tight) {
      hostGlPixelStorei(this.hostId, this.UNPACK_ROW_LENGTH, 0);
      hostGlPixelStorei(this.hostId, this.UNPACK_IMAGE_HEIGHT, 0);
      hostGlPixelStorei(this.hostId, this.UNPACK_SKIP_ROWS, 0);
      hostGlPixelStorei(this.hostId, this.UNPACK_SKIP_PIXELS, 0);
      hostGlPixelStorei(this.hostId, this.UNPACK_SKIP_IMAGES, 0);
    }
    upload();
    if (!tight) {
      hostGlPixelStorei(this.hostId, this.UNPACK_ROW_LENGTH, this.unpackRowLength);
      hostGlPixelStorei(this.hostId, this.UNPACK_IMAGE_HEIGHT, this.unpackImageHeight);
      hostGlPixelStorei(this.hostId, this.UNPACK_SKIP_ROWS, this.unpackSkipRows);
      hostGlPixelStorei(this.hostId, this.UNPACK_SKIP_PIXELS, this.unpackSkipPixels);
      hostGlPixelStorei(this.hostId, this.UNPACK_SKIP_IMAGES, this.unpackSkipImages);
    }
  }

  /** A whole texture from a canvas or ImageData: straight RGBA8 rows, unpack options applied. */
  private uploadPixels(target: number, level: number, internalformat: number, source: PixelSource): void {
    const width = Math.floor(source.width);
    const height = Math.floor(source.height);
    if (!(width > 0) || !(height > 0)) return;
    const bytes = source.data instanceof Uint8Array ? source.data : new Uint8Array(source.data);
    const rows = unpackPixels(bytes, width, height, RGBA, UNSIGNED_BYTE, this.unpackFlipY,
                              this.unpackPremultiplyAlpha);
    this.withTightUnpack(() => hostGlTexImage2D(this.hostId, target, level, internalformat, width, height, 0,
                                                RGBA, UNSIGNED_BYTE, rows));
    this.noteTexture(target, level, internalformat, width, height);
  }

  texImage3D(target: number, level: number, internalformat: number, width: number, height: number,
             depth: number, border: number, format: number, type: number, pixels: GlView | null): void {
    if (pixels !== null && !this.uploadFits(width, height, depth, format, type, pixels, true)) return;
    hostGlTexImage3D(this.hostId, target, level, internalformat, width, height, depth, border, format, type,
                     pixels === null ? new Uint8Array(0) : viewBytes(pixels));
    this.noteTexture(target, level, internalformat, width, height);
  }

  texSubImage2D(target: number, level: number, x: number, y: number, width: number, height: number,
                format: number, type: number, pixels: GlView): void;
  texSubImage2D(target: number, level: number, x: number, y: number, format: number, type: number,
                source: ImageSource | PixelSource | CanvasSource): void;
  texSubImage2D(target: number, level: number, x: number, y: number, width: number,
                heightOrFormat: number, formatOrType: number | ImageSource | PixelSource | CanvasSource | null = null,
                typeOrSource: number | ImageSource | PixelSource | CanvasSource | null = null,
                pixels: GlView | null = null): void {
    if (isImageSource(formatOrType)) {
      const id = formatOrType.decodedImageId();
      if (id >= 0) {
        hostGlTexSubImage2DFromImage(this.hostId, target, level, x, y, id, this.unpackFlipY ? 1 : 0,
                                     this.unpackPremultiplyAlpha ? 1 : 0);
      }
      return;
    }
    const source = isPixelSource(formatOrType) ? formatOrType
      : isCanvasSource(formatOrType) ? canvasPixels(formatOrType) : null;
    if (source !== null) {
      this.uploadSubPixels(target, level, x, y, source);
      return;
    }
    if (pixels === null) return;
    const height = heightOrFormat;
    const format = typeof formatOrType === "number" ? formatOrType : 0;
    const type = typeof typeOrSource === "number" ? typeOrSource : 0;
    if (!this.uploadFits(width, height, 1, format, type, pixels, false)) return;
    hostGlTexSubImage2D(this.hostId, target, level, x, y, width, height, format, type, viewBytes(pixels));
  }

  /** A sub-rect of a texture from a canvas or ImageData: straight RGBA8 rows, unpack applied. */
  private uploadSubPixels(target: number, level: number, x: number, y: number, source: PixelSource): void {
    const width = Math.floor(source.width);
    const height = Math.floor(source.height);
    if (!(width > 0) || !(height > 0)) return;
    const bytes = source.data instanceof Uint8Array ? source.data : new Uint8Array(source.data);
    const rows = unpackPixels(bytes, width, height, RGBA, UNSIGNED_BYTE, this.unpackFlipY,
                              this.unpackPremultiplyAlpha);
    this.withTightUnpack(() => hostGlTexSubImage2D(this.hostId, target, level, x, y, width, height,
                                                   RGBA, UNSIGNED_BYTE, rows));
  }

  /** Remembers the format and base size a texture was stored with, for attachment reasoning. */
  private noteTexture(target: number, level: number, internalformat: number, width: number,
                      height: number): void {
    if (level !== 0) return;
    const key = target >= this.TEXTURE_CUBE_MAP_POSITIVE_X && target <= this.TEXTURE_CUBE_MAP_NEGATIVE_Z
      ? this.TEXTURE_CUBE_MAP : target;
    const texture = this.textureBindings.get(key) ?? null;
    if (texture !== null) this.textureInfo.set(texture.id, { internalformat, width, height });
  }

  texStorage2D(target: number, levels: number, internalformat: number, width: number, height: number): void {
    hostGlTexStorage2D(this.hostId, target, levels, internalformat, width, height);
    this.noteTexture(target, 0, internalformat, width, height);
  }

  // Shaders and programs
  createShader(type: number): WebGLShader {
    return new WebGLShader(hostGlCreateShader(this.hostId, type));
  }

  deleteShader(shader: WebGLShader | null): void {
    if (shader !== null) hostGlDeleteObject(this.hostId, 5, shader.id);
  }

  shaderSource(shader: WebGLShader, source: string): void {
    hostGlShaderSource(this.hostId, shader.id, source);
  }

  compileShader(shader: WebGLShader): void {
    hostGlCompileShader(this.hostId, shader.id);
  }

  /** The status queries answer with a boolean and the rest with a number, as browsers do. */
  getShaderParameter(shader: WebGLShader, pname: number): any {
    const value = hostGlGetShaderParameter(this.hostId, shader.id, pname);
    if (pname === this.DELETE_STATUS || pname === this.COMPILE_STATUS) return value !== 0;
    return value;
  }

  getShaderInfoLog(shader: WebGLShader): string {
    let log = "";
    hostGlGetShaderInfoLog(this.hostId, shader.id, (v: string) => {
      log = v;
    });
    return log;
  }

  createProgram(): WebGLProgram {
    return new WebGLProgram(hostGlCreateProgram(this.hostId));
  }

  deleteProgram(program: WebGLProgram | null): void {
    if (program !== null) hostGlDeleteObject(this.hostId, 4, program.id);
  }

  attachShader(program: WebGLProgram, shader: WebGLShader): void {
    hostGlAttachShader(this.hostId, program.id, shader.id);
  }

  detachShader(program: WebGLProgram, shader: WebGLShader): void {
    hostGlDetachShader(this.hostId, program.id, shader.id);
  }

  bindAttribLocation(program: WebGLProgram, index: number, name: string): void {
    hostGlBindAttribLocation(this.hostId, program.id, index, name);
  }

  linkProgram(program: WebGLProgram): void {
    hostGlLinkProgram(this.hostId, program.id);
  }

  useProgram(program: WebGLProgram | null): void {
    hostGlUseProgram(this.hostId, program === null ? 0 : program.id);
  }

  /** The status queries answer with a boolean and the rest with a number, as browsers do. */
  getProgramParameter(program: WebGLProgram, pname: number): any {
    const value = hostGlGetProgramParameter(this.hostId, program.id, pname);
    if (pname === this.DELETE_STATUS || pname === this.LINK_STATUS || pname === this.VALIDATE_STATUS) return value !== 0;
    return value;
  }

  getProgramInfoLog(program: WebGLProgram): string {
    let log = "";
    hostGlGetProgramInfoLog(this.hostId, program.id, (v: string) => {
      log = v;
    });
    return log;
  }

  getAttribLocation(program: WebGLProgram, name: string): number {
    return hostGlGetAttribLocation(this.hostId, program.id, name);
  }

  getUniformLocation(program: WebGLProgram, name: string): WebGLUniformLocation | null {
    const location = hostGlGetUniformLocation(this.hostId, program.id, name);
    return location < 0 ? null : new WebGLUniformLocation(location);
  }

  getActiveUniform(program: WebGLProgram, index: number): WebGLActiveInfo | null {
    let name = "";
    hostGlActiveUniformName(this.hostId, program.id, index, (v: string) => {
      name = v;
    });
    const size = hostGlActiveUniformSize(this.hostId, program.id, index);
    const type = hostGlActiveUniformType(this.hostId, program.id, index);
    return name === "" ? null : new WebGLActiveInfo(size, type, name);
  }

  getActiveAttrib(program: WebGLProgram, index: number): WebGLActiveInfo | null {
    let name = "";
    hostGlActiveAttribName(this.hostId, program.id, index, (v: string) => {
      name = v;
    });
    const size = hostGlActiveAttribSize(this.hostId, program.id, index);
    const type = hostGlActiveAttribType(this.hostId, program.id, index);
    return name === "" ? null : new WebGLActiveInfo(size, type, name);
  }

  // Uniforms. The vector forms pack their components for one host call; `kind` names the shape.
  uniform1f(location: WebGLUniformLocation | null, x: number): void {
    hostGlUniform1f(this.hostId, loc(location), x);
  }

  // WebGL's IDL converts a boolean argument to a number, and three.js uploads a `bool` uniform
  // through uniform1i with the value it kept for the cache, which is the boolean itself.
  uniform1i(location: WebGLUniformLocation | null, x: number | boolean): void {
    hostGlUniform1i(this.hostId, loc(location), Number(x));
  }

  uniform2f(location: WebGLUniformLocation | null, x: number, y: number): void {
    hostGlUniform(this.hostId, loc(location), 2, floatBytes([x, y]));
  }

  uniform2i(location: WebGLUniformLocation | null, x: number, y: number): void {
    hostGlUniform(this.hostId, loc(location), 6, intBytes([x, y]));
  }

  uniform3f(location: WebGLUniformLocation | null, x: number, y: number, z: number): void {
    hostGlUniform(this.hostId, loc(location), 3, floatBytes([x, y, z]));
  }

  uniform3i(location: WebGLUniformLocation | null, x: number, y: number, z: number): void {
    hostGlUniform(this.hostId, loc(location), 7, intBytes([x, y, z]));
  }

  uniform4f(location: WebGLUniformLocation | null, x: number, y: number, z: number, w: number): void {
    hostGlUniform(this.hostId, loc(location), 4, floatBytes([x, y, z, w]));
  }

  uniform4i(location: WebGLUniformLocation | null, x: number, y: number, z: number, w: number): void {
    hostGlUniform(this.hostId, loc(location), 8, intBytes([x, y, z, w]));
  }

  uniform1fv(location: WebGLUniformLocation | null, value: FloatList): void {
    hostGlUniform(this.hostId, loc(location), 1, floatBytes(value));
  }

  uniform2fv(location: WebGLUniformLocation | null, value: FloatList): void {
    hostGlUniform(this.hostId, loc(location), 2, floatBytes(value));
  }

  uniform3fv(location: WebGLUniformLocation | null, value: FloatList): void {
    hostGlUniform(this.hostId, loc(location), 3, floatBytes(value));
  }

  uniform4fv(location: WebGLUniformLocation | null, value: FloatList): void {
    hostGlUniform(this.hostId, loc(location), 4, floatBytes(value));
  }

  uniform1iv(location: WebGLUniformLocation | null, value: IntList): void {
    hostGlUniform(this.hostId, loc(location), 5, intBytes(value));
  }

  uniform2iv(location: WebGLUniformLocation | null, value: IntList): void {
    hostGlUniform(this.hostId, loc(location), 6, intBytes(value));
  }

  uniform3iv(location: WebGLUniformLocation | null, value: IntList): void {
    hostGlUniform(this.hostId, loc(location), 7, intBytes(value));
  }

  uniform4iv(location: WebGLUniformLocation | null, value: IntList): void {
    hostGlUniform(this.hostId, loc(location), 8, intBytes(value));
  }

  uniform1uiv(location: WebGLUniformLocation | null, value: UIntList): void {
    hostGlUniform(this.hostId, loc(location), 9, uintBytes(value));
  }

  uniform2uiv(location: WebGLUniformLocation | null, value: UIntList): void {
    hostGlUniform(this.hostId, loc(location), 10, uintBytes(value));
  }

  uniform3uiv(location: WebGLUniformLocation | null, value: UIntList): void {
    hostGlUniform(this.hostId, loc(location), 11, uintBytes(value));
  }

  uniform4uiv(location: WebGLUniformLocation | null, value: UIntList): void {
    hostGlUniform(this.hostId, loc(location), 12, uintBytes(value));
  }

  uniformMatrix2fv(location: WebGLUniformLocation | null, transpose: boolean, value: FloatList): void {
    hostGlUniformMatrix(this.hostId, loc(location), 2, transpose ? 1 : 0, floatBytes(value));
  }

  uniformMatrix3fv(location: WebGLUniformLocation | null, transpose: boolean, value: FloatList): void {
    hostGlUniformMatrix(this.hostId, loc(location), 3, transpose ? 1 : 0, floatBytes(value));
  }

  uniformMatrix4fv(location: WebGLUniformLocation | null, transpose: boolean, value: FloatList): void {
    hostGlUniformMatrix(this.hostId, loc(location), 4, transpose ? 1 : 0, floatBytes(value));
  }

  // Vertex attributes
  createVertexArray(): WebGLVertexArrayObject {
    return new WebGLVertexArrayObject(hostGlCreateVertexArray(this.hostId));
  }

  deleteVertexArray(array: WebGLVertexArrayObject | null): void {
    if (array !== null) hostGlDeleteObject(this.hostId, 6, array.id);
  }

  bindVertexArray(array: WebGLVertexArrayObject | null): void {
    hostGlBindVertexArray(this.hostId, array === null ? 0 : array.id);
  }

  enableVertexAttribArray(index: number): void {
    hostGlEnableVertexAttribArray(this.hostId, index);
  }

  disableVertexAttribArray(index: number): void {
    hostGlDisableVertexAttribArray(this.hostId, index);
  }

  vertexAttribPointer(index: number, size: number, type: number, normalized: boolean, stride: number,
                      offset: number): void {
    hostGlVertexAttribPointer(this.hostId, index, size, type, normalized ? 1 : 0, stride, offset);
  }

  vertexAttribIPointer(index: number, size: number, type: number, stride: number, offset: number): void {
    hostGlVertexAttribIPointer(this.hostId, index, size, type, stride, offset);
  }

  vertexAttribDivisor(index: number, divisor: number): void {
    hostGlVertexAttribDivisor(this.hostId, index, divisor);
  }

  vertexAttrib1f(index: number, x: number): void {
    hostGlVertexAttrib(this.hostId, index, 1, floatBytes([x]));
  }

  vertexAttrib2f(index: number, x: number, y: number): void {
    hostGlVertexAttrib(this.hostId, index, 2, floatBytes([x, y]));
  }

  vertexAttrib3f(index: number, x: number, y: number, z: number): void {
    hostGlVertexAttrib(this.hostId, index, 3, floatBytes([x, y, z]));
  }

  vertexAttrib4f(index: number, x: number, y: number, z: number, w: number): void {
    hostGlVertexAttrib(this.hostId, index, 4, floatBytes([x, y, z, w]));
  }

  vertexAttrib1fv(index: number, value: FloatList): void {
    hostGlVertexAttrib(this.hostId, index, 1, floatBytes(value));
  }

  vertexAttrib2fv(index: number, value: FloatList): void {
    hostGlVertexAttrib(this.hostId, index, 2, floatBytes(value));
  }

  vertexAttrib3fv(index: number, value: FloatList): void {
    hostGlVertexAttrib(this.hostId, index, 3, floatBytes(value));
  }

  vertexAttrib4fv(index: number, value: FloatList): void {
    hostGlVertexAttrib(this.hostId, index, 4, floatBytes(value));
  }

  // Framebuffers and renderbuffers
  createFramebuffer(): WebGLFramebuffer {
    const framebuffer = new WebGLFramebuffer(hostGlCreateFramebuffer(this.hostId));
    this.framebuffers.set(framebuffer.id, framebuffer);
    return framebuffer;
  }

  deleteFramebuffer(framebuffer: WebGLFramebuffer | null): void {
    if (framebuffer === null) return;
    hostGlDeleteObject(this.hostId, 2, framebuffer.id);
    this.framebuffers.delete(framebuffer.id);
    this.framebufferInfo.delete(framebuffer.id);
    this.readBuffers.delete(framebuffer.id);
    if (this.readFramebuffer === framebuffer) this.readFramebuffer = null;
    if (this.drawFramebuffer === framebuffer) this.drawFramebuffer = null;
  }

  isFramebuffer(framebuffer: WebGLFramebuffer | null): boolean {
    return framebuffer !== null && this.framebuffers.has(framebuffer.id);
  }

  bindFramebuffer(target: number, framebuffer: WebGLFramebuffer | null): void {
    if (target === this.FRAMEBUFFER || target === this.DRAW_FRAMEBUFFER) this.drawFramebuffer = framebuffer;
    if (target === this.FRAMEBUFFER || target === this.READ_FRAMEBUFFER) this.readFramebuffer = framebuffer;
    hostGlBindFramebuffer(this.hostId, target, framebuffer === null ? 0 : framebuffer.id);
  }

  createRenderbuffer(): WebGLRenderbuffer {
    const renderbuffer = new WebGLRenderbuffer(hostGlCreateRenderbuffer(this.hostId));
    this.renderbuffers.set(renderbuffer.id, renderbuffer);
    return renderbuffer;
  }

  deleteRenderbuffer(renderbuffer: WebGLRenderbuffer | null): void {
    if (renderbuffer === null) return;
    hostGlDeleteObject(this.hostId, 3, renderbuffer.id);
    this.renderbuffers.delete(renderbuffer.id);
    this.renderbufferInfo.delete(renderbuffer.id);
    if (this.renderbufferBinding === renderbuffer) this.renderbufferBinding = null;
  }

  isRenderbuffer(renderbuffer: WebGLRenderbuffer | null): boolean {
    return renderbuffer !== null && this.renderbuffers.has(renderbuffer.id);
  }

  bindRenderbuffer(target: number, renderbuffer: WebGLRenderbuffer | null): void {
    if (target === this.RENDERBUFFER) this.renderbufferBinding = renderbuffer;
    hostGlBindRenderbuffer(this.hostId, target, renderbuffer === null ? 0 : renderbuffer.id);
  }

  renderbufferStorage(target: number, internalformat: number, width: number, height: number): void {
    if (target !== this.RENDERBUFFER) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    if (width < 0 || height < 0 || width > this.getParameter(this.MAX_RENDERBUFFER_SIZE) ||
        height > this.getParameter(this.MAX_RENDERBUFFER_SIZE)) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    hostGlRenderbufferStorage(this.hostId, target, internalformat, width, height);
    if (this.renderbufferBinding !== null) {
      this.renderbufferInfo.set(this.renderbufferBinding.id,
        { internalformat, width, height, samples: 0 });
    }
  }

  renderbufferStorageMultisample(target: number, samples: number, internalformat: number, width: number,
                                 height: number): void {
    if (target !== this.RENDERBUFFER) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    if (width < 0 || height < 0 || width > this.getParameter(this.MAX_RENDERBUFFER_SIZE) ||
        height > this.getParameter(this.MAX_RENDERBUFFER_SIZE)) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    const count = Math.floor(samples);
    if (count < 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    // A sample count past the implementation's maximum is INVALID_OPERATION, as Chrome reports.
    if (count > this.maxSamples()) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    hostGlRenderbufferStorageMultisample(this.hostId, target, count, internalformat, width, height);
    if (this.renderbufferBinding !== null) {
      this.renderbufferInfo.set(this.renderbufferBinding.id,
        { internalformat, width, height, samples: count });
    }
  }

  getRenderbufferParameter(target: number, pname: number): any {
    if (target !== this.RENDERBUFFER) {
      this.fail(this.INVALID_ENUM);
      return null;
    }
    if (this.renderbufferBinding === null) {
      this.fail(this.INVALID_OPERATION);
      return null;
    }
    return hostGlGetRenderbufferParameter(this.hostId, target, pname);
  }

  framebufferTexture2D(target: number, attachment: number, textarget: number,
                       texture: WebGLTexture | null, level: number): void {
    hostGlFramebufferTexture2D(this.hostId, target, attachment, textarget,
                               texture === null ? 0 : texture.id, level);
    const framebuffer = target === this.READ_FRAMEBUFFER ? this.readFramebuffer : this.drawFramebuffer;
    if (texture === null) {
      this.attachInfo(framebuffer ?? undefined, attachment, 0, 0, 0, 0, 0, 0, 0);
    } else {
      const info = this.textureInfo.get(texture.id);
      const size = this.attachmentSize(texture, level);
      this.attachInfo(framebuffer ?? undefined, attachment, 1, texture.id, level, 0,
                      info?.internalformat ?? 0, size.width, size.height);
    }
  }

  framebufferTextureLayer(target: number, attachment: number, texture: WebGLTexture | null, level: number,
                          layer: number): void {
    if (layer < 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    hostGlFramebufferTextureLayer(this.hostId, target, attachment, 0,
                                  texture === null ? 0 : texture.id, level, layer);
    const framebuffer = target === this.READ_FRAMEBUFFER ? this.readFramebuffer : this.drawFramebuffer;
    if (texture === null) {
      this.attachInfo(framebuffer ?? undefined, attachment, 0, 0, 0, 0, 0, 0, 0);
    } else {
      const info = this.textureInfo.get(texture.id);
      const size = this.attachmentSize(texture, level);
      this.attachInfo(framebuffer ?? undefined, attachment, 1, texture.id, level, layer,
                      info?.internalformat ?? 0, size.width, size.height);
    }
  }

  framebufferRenderbuffer(target: number, attachment: number, rbTarget: number,
                          renderbuffer: WebGLRenderbuffer | null): void {
    hostGlFramebufferRenderbuffer(this.hostId, target, attachment, rbTarget,
                                  renderbuffer === null ? 0 : renderbuffer.id);
    const framebuffer = target === this.READ_FRAMEBUFFER ? this.readFramebuffer : this.drawFramebuffer;
    if (renderbuffer === null) {
      this.attachInfo(framebuffer ?? undefined, attachment, 0, 0, 0, 0, 0, 0, 0);
    } else {
      const info = this.renderbufferInfo.get(renderbuffer.id);
      this.attachInfo(framebuffer ?? undefined, attachment, 3, renderbuffer.id, 0, 0,
                      info?.internalformat ?? 0, info?.width ?? 0, info?.height ?? 0);
    }
  }

  getFramebufferAttachmentParameter(target: number, attachment: number, pname: number): any {
    if (target !== this.FRAMEBUFFER && target !== this.READ_FRAMEBUFFER && target !== this.DRAW_FRAMEBUFFER) {
      this.fail(this.INVALID_ENUM);
      return null;
    }
    const framebuffer = target === this.READ_FRAMEBUFFER ? this.readFramebuffer : this.drawFramebuffer;
    if (framebuffer === null) {
      // The drawing buffer's colour attachment has no object behind it; Chrome answers null for
      // both the object type and the name, and the component sizes come from the driver.
      if (pname === this.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE ||
          pname === this.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) return null;
      return hostGlGetFramebufferAttachmentParameter(this.hostId, target, attachment, pname);
    }
    const value = hostGlGetFramebufferAttachmentParameter(this.hostId, target, attachment, pname);
    if (pname === this.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) {
      const info = this.framebufferInfo.get(framebuffer.id)?.get(attachment);
      if (info === undefined) return null;
      return info.kind === 3 ? this.renderbuffers.get(info.id) ?? null : this.textures.get(info.id) ?? null;
    }
    return value;
  }

  checkFramebufferStatus(target: number): number {
    return hostGlCheckFramebufferStatus(this.hostId, target);
  }

  /**
   * The colour attachments a draw writes to. A browser calls this after binding a framebuffer:
   * BACK means the canvas itself, COLOR_ATTACHMENTi a render target's texture, null means none.
   */
  drawBuffers(buffers: (number | null)[]): void {
    const ids = new Uint32Array(buffers.length);
    for (let i = 0; i < buffers.length; i++) ids[i] = buffers[i] === null ? 0 : (buffers[i] as number);
    hostGlDrawBuffers(this.hostId, ids.length, viewBytes(ids));
  }

  // Drawing. The canvas is repainted after every change to the drawing buffer.
  drawArrays(mode: number, first: number, count: number): void {
    hostGlDrawArrays(this.hostId, mode, first, count);
    invalidatePaintOf(this.canvas);
  }

  drawElements(mode: number, count: number, type: number, offset: number): void {
    hostGlDrawElements(this.hostId, mode, count, type, offset);
    invalidatePaintOf(this.canvas);
  }

  drawArraysInstanced(mode: number, first: number, count: number, instanceCount: number): void {
    hostGlDrawArraysInstanced(this.hostId, mode, first, count, instanceCount);
    invalidatePaintOf(this.canvas);
  }

  drawElementsInstanced(mode: number, count: number, type: number, offset: number, instanceCount: number): void {
    hostGlDrawElementsInstanced(this.hostId, mode, count, type, offset, instanceCount);
    invalidatePaintOf(this.canvas);
  }

  clear(mask: number): void {
    hostGlClear(this.hostId, mask);
    invalidatePaintOf(this.canvas);
  }

  clearColor(red: number, green: number, blue: number, alpha: number): void {
    hostGlClearColor(this.hostId, red, green, blue, alpha);
  }

  clearDepth(depth: number): void {
    hostGlClearDepth(this.hostId, depth);
  }

  clearStencil(s: number): void {
    hostGlClearStencil(this.hostId, s);
  }

  colorMask(red: boolean, green: boolean, blue: boolean, alpha: boolean): void {
    hostGlColorMask(this.hostId, red ? 1 : 0, green ? 1 : 0, blue ? 1 : 0, alpha ? 1 : 0);
  }

  depthMask(flag: boolean): void {
    hostGlDepthMask(this.hostId, flag ? 1 : 0);
  }

  stencilMask(mask: number): void {
    hostGlStencilMask(this.hostId, mask);
  }

  cullFace(mode: number): void {
    hostGlCullFace(this.hostId, mode);
  }

  frontFace(mode: number): void {
    hostGlFrontFace(this.hostId, mode);
  }

  depthFunc(func: number): void {
    hostGlDepthFunc(this.hostId, func);
  }

  depthRange(near: number, far: number): void {
    hostGlDepthRange(this.hostId, near, far);
  }

  blendFunc(src: number, dst: number): void {
    hostGlBlendFunc(this.hostId, src, dst);
  }

  blendFuncSeparate(srcRGB: number, dstRGB: number, srcAlpha: number, dstAlpha: number): void {
    hostGlBlendFuncSeparate(this.hostId, srcRGB, dstRGB, srcAlpha, dstAlpha);
  }

  blendEquation(mode: number): void {
    hostGlBlendEquation(this.hostId, mode);
  }

  blendEquationSeparate(rgb: number, alpha: number): void {
    hostGlBlendEquationSeparate(this.hostId, rgb, alpha);
  }

  blendColor(red: number, green: number, blue: number, alpha: number): void {
    hostGlBlendColor(this.hostId, red, green, blue, alpha);
  }

  polygonOffset(factor: number, units: number): void {
    hostGlPolygonOffset(this.hostId, factor, units);
  }

  stencilFunc(func: number, ref: number, mask: number): void {
    hostGlStencilFunc(this.hostId, func, ref, mask);
  }

  stencilOp(fail: number, zfail: number, zpass: number): void {
    hostGlStencilOp(this.hostId, fail, zfail, zpass);
  }

  enable(cap: number): void {
    hostGlEnable(this.hostId, cap);
  }

  disable(cap: number): void {
    hostGlDisable(this.hostId, cap);
  }

  viewport(x: number, y: number, width: number, height: number): void {
    hostGlViewport(this.hostId, x, y, width, height);
  }

  scissor(x: number, y: number, width: number, height: number): void {
    hostGlScissor(this.hostId, x, y, width, height);
  }

  lineWidth(width: number): void {
    hostGlLineWidth(this.hostId, width);
  }

  hint(target: number, mode: number): void {
    if (target === this.GENERATE_MIPMAP_HINT) this.generateMipmapHint = mode;
  }

  finish(): void {
    hostGlFinish(this.hostId);
  }

  flush(): void {
    hostGlFlush(this.hostId);
  }

  // --- WebGL 2: multisample resolve, blits and copies -----------------------------------------

  blitFramebuffer(srcX0: number, srcY0: number, srcX1: number, srcY1: number, dstX0: number,
                  dstY0: number, dstX1: number, dstY1: number, mask: number, filter: number): void {
    if (filter !== this.NEAREST && filter !== this.LINEAR) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    const allowed = this.COLOR_BUFFER_BIT | this.DEPTH_BUFFER_BIT | this.STENCIL_BUFFER_BIT;
    // An empty mask is a no-op; only bits the specification does not name are INVALID_VALUE.
    if ((mask & ~allowed) !== 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (mask === 0) return;
    const read = this.currentReadFramebuffer();
    const draw = this.currentDrawFramebuffer();
    if (read === draw) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    // An attachment object behind the same point on both sides is a feedback loop.
    for (let attachment = this.COLOR_ATTACHMENT0;
         attachment < this.COLOR_ATTACHMENT0 + 16; attachment++) {
      if (this.framebufferAliases(read, draw, attachment)) {
        this.fail(this.INVALID_OPERATION);
        return;
      }
    }
    if (this.framebufferAliases(read, draw, this.DEPTH_ATTACHMENT) ||
        this.framebufferAliases(read, draw, this.STENCIL_ATTACHMENT)) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    if (!this.framebufferComplete(read, this.READ_FRAMEBUFFER) ||
        !this.framebufferComplete(draw, this.DRAW_FRAMEBUFFER)) {
      this.fail(this.INVALID_FRAMEBUFFER_OPERATION);
      return;
    }
    const depthOrStencil = (mask & (this.DEPTH_BUFFER_BIT | this.STENCIL_BUFFER_BIT)) !== 0;
    if (depthOrStencil && filter !== this.NEAREST) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    const readSamples = this.framebufferSamples(read);
    const drawSamples = this.framebufferSamples(draw);
    const multisampled = readSamples > 0 || drawSamples > 0;
    // A multisampled destination cannot be written by a blit at all (a resolve writes the
    // single-sample side); two multisampled buffers are refused the same way.
    if (drawSamples > 0) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    const x0 = Math.trunc(srcX0), y0 = Math.trunc(srcY0), x1 = Math.trunc(srcX1), y1 = Math.trunc(srcY1);
    const dx0 = Math.trunc(dstX0), dy0 = Math.trunc(dstY0), dx1 = Math.trunc(dstX1), dy1 = Math.trunc(dstY1);
    const resized = x1 - x0 !== dx1 - dx0 || y1 - y0 !== dy1 - dy0;
    if (multisampled) {
      // A resolve cannot scale, flip or read outside the drawing buffer: Chrome answers
      // INVALID_OPERATION for each of those.
      const readSize = this.framebufferSize(read);
      const drawSize = this.framebufferSize(draw);
      if (x0 >= x1 || y0 >= y1 || dx0 >= dx1 || dy0 >= dy1 ||
          x0 < 0 || y0 < 0 || x1 > readSize.width || y1 > readSize.height ||
          dx0 < 0 || dy0 < 0 || dx1 > drawSize.width || dy1 > drawSize.height) {
        this.fail(this.INVALID_OPERATION);
        return;
      }
      if (resized) {
        this.fail(this.INVALID_OPERATION);
        return;
      }
    } else if (depthOrStencil && resized) {
      // Depth and stencil copies cannot be scaled; a single-sample colour blit can.
      this.fail(this.INVALID_OPERATION);
      return;
    }
    const sameFormat = (attachment: number): boolean => {
      const a = this.framebufferAttachment(read, attachment);
      const b = this.framebufferAttachment(draw, attachment);
      return a === null || b === null || a.kind === 0 || b.kind === 0 || a.format === b.format;
    };
    if ((mask & this.COLOR_BUFFER_BIT) !== 0 && multisampled) {
      for (let attachment = this.COLOR_ATTACHMENT0;
           attachment < this.COLOR_ATTACHMENT0 + 16; attachment++) {
        if (!sameFormat(attachment)) {
          this.fail(this.INVALID_OPERATION);
          return;
        }
      }
    }
    // Depth and stencil copies need identical formats when both sides carry the attachment.
    if ((mask & this.DEPTH_BUFFER_BIT) !== 0 && !sameFormat(this.DEPTH_ATTACHMENT)) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    if ((mask & this.STENCIL_BUFFER_BIT) !== 0 && !sameFormat(this.STENCIL_ATTACHMENT)) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    // A masked buffer either side does not carry is a no-op, not an error, as Chrome answers.
    let effective = mask;
    if ((effective & this.DEPTH_BUFFER_BIT) !== 0 &&
        (this.framebufferAttachment(read, this.DEPTH_ATTACHMENT) === null ||
         this.framebufferAttachment(draw, this.DEPTH_ATTACHMENT) === null)) {
      effective &= ~this.DEPTH_BUFFER_BIT;
    }
    if ((effective & this.STENCIL_BUFFER_BIT) !== 0 &&
        (this.framebufferAttachment(read, this.STENCIL_ATTACHMENT) === null ||
         this.framebufferAttachment(draw, this.STENCIL_ATTACHMENT) === null)) {
      effective &= ~this.STENCIL_BUFFER_BIT;
    }
    if (effective === 0) return;
    hostGlBlitFramebuffer(this.hostId, srcX0, srcY0, srcX1, srcY1, dstX0, dstY0, dstX1, dstY1, effective,
                          filter);
  }

  invalidateFramebuffer(target: number, attachments: number[]): void {
    if (target !== this.FRAMEBUFFER && target !== this.READ_FRAMEBUFFER && target !== this.DRAW_FRAMEBUFFER) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    for (const attachment of attachments) {
      const color = attachment >= this.COLOR_ATTACHMENT0 && attachment <= this.COLOR_ATTACHMENT15;
      const other = attachment === this.DEPTH_ATTACHMENT || attachment === this.STENCIL_ATTACHMENT ||
        attachment === this.DEPTH_STENCIL_ATTACHMENT || attachment === this.DEPTH ||
        attachment === this.STENCIL || attachment === this.BACK;
      if (!color && !other) {
        this.fail(this.INVALID_ENUM);
        return;
      }
    }
    const ids = new Uint32Array(attachments.length);
    for (let i = 0; i < attachments.length; i++) ids[i] = attachments[i];
    hostGlInvalidateFramebuffer(this.hostId, target, ids.length, viewBytes(ids));
  }

  readBuffer(src: number): void {
    const color = src >= this.COLOR_ATTACHMENT0 && src <= this.COLOR_ATTACHMENT15;
    if (src !== this.BACK && src !== this.NONE && !color) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    const framebuffer = this.currentReadFramebuffer();
    if (framebuffer === null && color) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    if (framebuffer !== null && src === this.BACK) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    // The selection belongs to the framebuffer that is bound: one framebuffer's NONE or an
    // unattached attachment must not change another's read.
    this.readBuffers.set(framebuffer === null ? 0 : framebuffer.id, src);
    // Naming a colour attachment the framebuffer does not carry is legal here; the error arrives
    // when pixels are read, as Chrome defers it. The driver is only told about attachments that
    // exist, so it does not raise at once.
    if (framebuffer !== null && color &&
        this.framebufferAttachment(framebuffer, src) === null) return;
    hostGlReadBuffer(this.hostId, src);
  }

  copyTexImage2D(target: number, level: number, internalformat: number, x: number, y: number,
                 width: number, height: number, border: number): void {
    if (border !== 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (x < 0 || y < 0 || width < 0 || height < 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (this.currentReadFramebuffer() !== null &&
        !this.framebufferComplete(this.currentReadFramebuffer(), this.READ_FRAMEBUFFER)) {
      this.fail(this.INVALID_FRAMEBUFFER_OPERATION);
      return;
    }
    hostGlCopyTexImage2D(this.hostId, target, level, internalformat, x, y, width, height, border);
  }

  copyTexSubImage2D(target: number, level: number, xoffset: number, yoffset: number, x: number,
                    y: number, width: number, height: number): void {
    if (xoffset < 0 || yoffset < 0 || x < 0 || y < 0 || width < 0 || height < 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (this.currentReadFramebuffer() !== null &&
        !this.framebufferComplete(this.currentReadFramebuffer(), this.READ_FRAMEBUFFER)) {
      this.fail(this.INVALID_FRAMEBUFFER_OPERATION);
      return;
    }
    hostGlCopyTexSubImage2D(this.hostId, target, level, xoffset, yoffset, x, y, width, height);
  }

  copyTexSubImage3D(target: number, level: number, xoffset: number, yoffset: number, zoffset: number,
                    x: number, y: number, width: number, height: number): void {
    if (xoffset < 0 || yoffset < 0 || zoffset < 0 || x < 0 || y < 0 || width < 0 || height < 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (this.currentReadFramebuffer() !== null &&
        !this.framebufferComplete(this.currentReadFramebuffer(), this.READ_FRAMEBUFFER)) {
      this.fail(this.INVALID_FRAMEBUFFER_OPERATION);
      return;
    }
    hostGlCopyTexSubImage3D(this.hostId, target, level, xoffset, yoffset, zoffset, x, y, width, height);
  }

  // --- 3D and array textures ------------------------------------------------------------------

  texStorage3D(target: number, levels: number, internalformat: number, width: number, height: number,
               depth: number): void {
    if (levels < 1 || width < 1 || height < 1 || depth < 1) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    hostGlTexStorage3D(this.hostId, target, levels, internalformat, width, height, depth);
    this.noteTexture(target, 0, internalformat, width, height);
  }

  texSubImage3D(target: number, level: number, xoffset: number, yoffset: number, zoffset: number,
                width: number, height: number, depth: number, format: number, type: number,
                pixels: GlView | null): void {
    if (xoffset < 0 || yoffset < 0 || zoffset < 0 || width < 0 || height < 0 || depth < 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (pixels !== null && !this.uploadFits(width, height, depth, format, type, pixels, true)) return;
    hostGlTexSubImage3D(this.hostId, target, level, xoffset, yoffset, zoffset, width, height, depth,
                        format, type, pixels === null ? new Uint8Array(0) : viewBytes(pixels));
  }

  /**
   * The bytes a compressed upload sends: WebGL passes the view and an optional sub-range. Chrome
   * reads the compressed entry points' srcOffset/srcLengthOverride as byte counts into the view
   * (its views-with-offsets test and this host both do; the specification's prose says elements,
   * but only Uint8Array is exercised there, where the two agree).
   */
  private compressedView(data: GlView, srcOffset: number, srcLengthOverride: number): {
    bytes: Uint8Array; size: number;
  } {
    const all = viewBytes(data);
    const offset = srcOffset > 0 ? Math.min(srcOffset, all.length) : 0;
    const length = srcLengthOverride > 0
      ? Math.min(srcLengthOverride, all.length - offset) : all.length - offset;
    return { bytes: all.subarray(offset, offset + length), size: length };
  }

  compressedTexImage2D(target: number, level: number, internalformat: number, width: number,
                       height: number, border: number, data: GlView, srcOffset: number = 0,
                       srcLengthOverride: number = 0): void {
    const { bytes, size } = this.compressedView(data, srcOffset, srcLengthOverride);
    hostGlCompressedTexImage2D(this.hostId, target, level, internalformat, width, height, border,
                               size, bytes);
  }

  compressedTexSubImage2D(target: number, level: number, xoffset: number, yoffset: number,
                          width: number, height: number, format: number, data: GlView,
                          srcOffset: number = 0, srcLengthOverride: number = 0): void {
    const { bytes, size } = this.compressedView(data, srcOffset, srcLengthOverride);
    hostGlCompressedTexSubImage2D(this.hostId, target, level, xoffset, yoffset, width, height, format,
                                  size, bytes);
  }

  compressedTexImage3D(target: number, level: number, internalformat: number, width: number,
                       height: number, depth: number, border: number, data: GlView,
                       srcOffset: number = 0, srcLengthOverride: number = 0): void {
    const { bytes, size } = this.compressedView(data, srcOffset, srcLengthOverride);
    hostGlCompressedTexImage3D(this.hostId, target, level, internalformat, width, height, depth,
                               border, size, bytes);
  }

  compressedTexSubImage3D(target: number, level: number, xoffset: number, yoffset: number,
                          zoffset: number, width: number, height: number, depth: number,
                          format: number, data: GlView, srcOffset: number = 0,
                          srcLengthOverride: number = 0): void {
    const { bytes, size } = this.compressedView(data, srcOffset, srcLengthOverride);
    hostGlCompressedTexSubImage3D(this.hostId, target, level, xoffset, yoffset, zoffset, width, height,
                                  depth, format, size, bytes);
  }

  // --- Clearing individual buffers ------------------------------------------------------------

  /** Whether an internal format holds integer values, which decides the clear call's type. */
  private isIntegerFormat(format: number): boolean {
    switch (format) {
      case this.R8I: case this.R8UI: case this.R16I: case this.R16UI: case this.R32I: case this.R32UI:
      case this.RG8I: case this.RG8UI: case this.RG16I: case this.RG16UI: case this.RG32I: case this.RG32UI:
      case this.RGB8I: case this.RGB8UI: case this.RGB16I: case this.RGB16UI:
      case this.RGB32I: case this.RGB32UI:
      case this.RGBA8I: case this.RGBA8UI: case this.RGBA16I: case this.RGBA16UI:
      case this.RGBA32I: case this.RGBA32UI: case this.RGB10_A2UI:
        return true;
      default:
        return false;
    }
  }

  /** The colour format a clear of `drawbuffer` would write, or 0 when it has no attachment. */
  private clearColorFormat(drawbuffer: number): number {
    const draw = this.currentDrawFramebuffer();
    if (draw === null) return this.RGBA8;
    const attachment = this.framebufferAttachment(draw, this.COLOR_ATTACHMENT0 + drawbuffer);
    return attachment === null ? 0 : attachment.format;
  }

  /** Whether a typed colour clear matches the attachment's integer or normalized type. */
  private clearTypeMatches(drawbuffer: number, integerValues: boolean): boolean {
    const format = this.clearColorFormat(drawbuffer);
    if (format === 0) return true; // no attachment: the call is a no-op
    return this.isIntegerFormat(format) === integerValues;
  }

  private checkClearBuffer(buffer: number, drawbuffer: number): boolean {
    if (buffer !== this.COLOR && buffer !== this.DEPTH && buffer !== this.STENCIL) {
      this.fail(this.INVALID_ENUM);
      return false;
    }
    const max = this.getParameter(this.MAX_DRAW_BUFFERS) as number;
    if (drawbuffer < 0 || drawbuffer >= max) {
      this.fail(this.INVALID_VALUE);
      return false;
    }
    if (!this.framebufferComplete(this.currentDrawFramebuffer(), this.DRAW_FRAMEBUFFER)) {
      this.fail(this.INVALID_FRAMEBUFFER_OPERATION);
      return false;
    }
    // Clearing a depth or stencil buffer the framebuffer does not carry is a no-op, as Chrome.
    if (buffer === this.DEPTH &&
        this.framebufferAttachment(this.currentDrawFramebuffer(), this.DEPTH_ATTACHMENT) === null) {
      return false;
    }
    if (buffer === this.STENCIL &&
        this.framebufferAttachment(this.currentDrawFramebuffer(), this.STENCIL_ATTACHMENT) === null) {
      return false;
    }
    return true;
  }

  clearBufferfv(buffer: number, drawbuffer: number, values: FloatList): void {
    if (!this.checkClearBuffer(buffer, drawbuffer)) return;
    if (buffer === this.COLOR && !this.clearTypeMatches(drawbuffer, false)) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    hostGlClearBufferfv(this.hostId, buffer, drawbuffer, floatBytes(values));
  }

  clearBufferiv(buffer: number, drawbuffer: number, values: IntList): void {
    if (!this.checkClearBuffer(buffer, drawbuffer)) return;
    if (buffer === this.COLOR && !this.clearTypeMatches(drawbuffer, true)) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    hostGlClearBufferiv(this.hostId, buffer, drawbuffer, intBytes(values));
  }

  clearBufferuiv(buffer: number, drawbuffer: number, values: UIntList): void {
    if (!this.checkClearBuffer(buffer, drawbuffer)) return;
    if (buffer === this.COLOR && !this.clearTypeMatches(drawbuffer, true)) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    hostGlClearBufferuiv(this.hostId, buffer, drawbuffer, uintBytes(values));
  }

  clearBufferfi(buffer: number, drawbuffer: number, depth: number, stencil: number): void {
    // The combined clear names DEPTH_STENCIL; DEPTH or STENCIL here is INVALID_ENUM, as Chrome.
    if (buffer !== this.DEPTH_STENCIL) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    const max = this.getParameter(this.MAX_DRAW_BUFFERS) as number;
    if (drawbuffer < 0 || drawbuffer >= max) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (!this.framebufferComplete(this.currentDrawFramebuffer(), this.DRAW_FRAMEBUFFER)) {
      this.fail(this.INVALID_FRAMEBUFFER_OPERATION);
      return;
    }
    hostGlClearBufferfi(this.hostId, buffer, drawbuffer, depth, stencil);
  }

  // --- Uniform blocks and buffer ranges ------------------------------------------------------

  /** The indexed target's limit, or -1 when the target is not an indexed binding point. */
  private indexedLimit(target: number): number {
    if (target === this.UNIFORM_BUFFER) return this.getParameter(this.MAX_UNIFORM_BUFFER_BINDINGS) as number;
    if (target === this.TRANSFORM_FEEDBACK_BUFFER) {
      return this.getParameter(this.MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS) as number;
    }
    return -1;
  }

  private noteIndexedBinding(target: number, index: number, buffer: WebGLBuffer | null): void {
    // BindBufferBase and BindBufferRange also bind the buffer to the target's generic binding
    // point, so a later getBufferSubData (or a data upload) reads the buffer just bound rather
    // than whichever bindBuffer left there before.
    this.bufferBindings.set(target, buffer);
    let byIndex = this.indexedBindings.get(target);
    if (byIndex === undefined) {
      byIndex = new Map();
      this.indexedBindings.set(target, byIndex);
    }
    byIndex.set(index, buffer);
  }

  bindBufferRange(target: number, index: number, buffer: WebGLBuffer | null, offset: number,
                  size: number): void {
    const limit = this.indexedLimit(target);
    if (limit < 0) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    if (index < 0 || index >= limit) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (offset < 0 || size <= 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (target === this.UNIFORM_BUFFER) {
      const alignment = this.getParameter(this.UNIFORM_BUFFER_OFFSET_ALIGNMENT) as number;
      if (alignment > 1 && offset % alignment !== 0) {
        this.fail(this.INVALID_VALUE);
        return;
      }
    } else if (offset % 4 !== 0 || size % 4 !== 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    if (buffer !== null) {
      const info = this.bufferInfo.get(buffer.id);
      if (info !== undefined && offset + size > info.size) {
        this.fail(this.INVALID_VALUE);
        return;
      }
    }
    this.noteIndexedBinding(target, index, buffer);
    hostGlBindBufferRange(this.hostId, target, index, buffer === null ? 0 : buffer.id, offset, size);
  }

  bindBufferBase(target: number, index: number, buffer: WebGLBuffer | null): void {
    const limit = this.indexedLimit(target);
    if (limit < 0) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    if (index < 0 || index >= limit) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    this.noteIndexedBinding(target, index, buffer);
    hostGlBindBufferBase(this.hostId, target, index, buffer === null ? 0 : buffer.id);
  }

  /** Whether a buffer sits on a transform feedback binding point, which bars reading it back. */
  private boundForTransformFeedback(buffer: WebGLBuffer): boolean {
    const byIndex = this.indexedBindings.get(this.TRANSFORM_FEEDBACK_BUFFER);
    if (byIndex === undefined) return false;
    for (const bound of byIndex.values()) if (bound === buffer) return true;
    return false;
  }

  getUniformBlockIndex(program: WebGLProgram, uniformBlockName: string): number {
    const index = hostGlGetUniformBlockIndex(this.hostId, program.id, uniformBlockName);
    return index < 0 ? this.INVALID_INDEX : index;
  }

  uniformBlockBinding(program: WebGLProgram, uniformBlockIndex: number, uniformBlockBinding: number): void {
    hostGlUniformBlockBinding(this.hostId, program.id, uniformBlockIndex, uniformBlockBinding);
  }

  getActiveUniformBlockParameter(program: WebGLProgram, uniformBlockIndex: number, pname: number): any {
    if (pname === this.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES) {
      // The list can be as long as the block's active uniform count, which is often more than a
      // fixed 1024-byte buffer holds; ask for the count first, then allocate exactly.
      const count = this.getActiveUniformBlockParameter(program, uniformBlockIndex,
        this.UNIFORM_BLOCK_ACTIVE_UNIFORMS) as number;
      const out = new Uint8Array(Math.max(count, 1) * 4);
      const wrote = hostGlGetActiveUniformBlockParameter(this.hostId, program.id, uniformBlockIndex,
                                                          pname, out);
      return new Uint32Array(out.buffer, 0, wrote);
    }
    const out = new Uint8Array(4);
    hostGlGetActiveUniformBlockParameter(this.hostId, program.id, uniformBlockIndex, pname, out);
    return new Int32Array(out.buffer, 0, 1)[0];
  }

  getActiveUniformBlockName(program: WebGLProgram, uniformBlockIndex: number): string | null {
    let name = "";
    hostGlGetActiveUniformBlockName(this.hostId, program.id, uniformBlockIndex, (v: string) => { name = v; });
    return name === "" ? null : name;
  }

  getActiveUniforms(program: WebGLProgram, uniformIndices: UIntList, pname: number): Int32Array {
    const indices = toUint32(uniformIndices);
    const out = new Uint8Array(indices.length * 4);
    hostGlGetActiveUniforms(this.hostId, program.id, indices.length, viewBytes(indices), pname, out);
    return new Int32Array(out.buffer, 0, indices.length);
  }

  getInternalformatParameter(target: number, internalformat: number, pname: number): Int32Array | null {
    if (target !== this.RENDERBUFFER) {
      this.fail(this.INVALID_ENUM);
      return null;
    }
    // WebGL 2 exposes only SAMPLES; NUM_SAMPLE_COUNTS is not a WebGL parameter (Chrome raises
    // INVALID_ENUM for it even though OpenGL ES knows it).
    if (pname !== this.SAMPLES) {
      this.fail(this.INVALID_ENUM);
      return null;
    }
    const out = new Uint8Array(64 * 4);
    const count = hostGlGetInternalformatParameter(this.hostId, target, internalformat, pname, out);
    return new Int32Array(out.buffer, 0, count);
  }

  // --- Buffer readback -----------------------------------------------------------------------

  getBufferSubData(target: number, srcByteOffset: number, dstData: ArrayBufferView,
                   dstOffset: number = 0, length: number = 0): void {
    const valid = target === this.ARRAY_BUFFER || target === this.ELEMENT_ARRAY_BUFFER ||
      target === this.COPY_READ_BUFFER || target === this.PIXEL_PACK_BUFFER ||
      target === this.UNIFORM_BUFFER || target === this.TRANSFORM_FEEDBACK_BUFFER;
    if (!valid) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    const buffer = this.bufferBindings.get(target) ?? null;
    if (buffer === null) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    if (this.boundForTransformFeedback(buffer)) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    if (srcByteOffset < 0 || dstOffset < 0) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    const bytes = new Uint8Array(dstData.buffer, dstData.byteOffset, dstData.byteLength);
    const elementSize = (dstData as any).BYTES_PER_ELEMENT ?? 1;
    const start = dstOffset * elementSize;
    const want = length > 0 ? length * elementSize : bytes.length - start;
    if (start + want > bytes.length) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    const info = this.bufferInfo.get(buffer.id);
    if (info !== undefined && srcByteOffset + want > info.size) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    const view = bytes.subarray(start, start + want);
    hostGlGetBufferSubData(this.hostId, target, srcByteOffset, view);
  }

  /**
   * Whether `pname` is one of WebGL 2's indexed queries. Each of them answers a single integer, so
   * the host hands the driver a pointer one GLint wide. A desktop GL query that answers a vector —
   * a compute work-group count or size — is not one of them: glGetIntegeri_v would write three
   * ints through that pointer, and WebGL 2 has no compute shaders to ask about.
   */
  private indexedQuery(pname: number): boolean {
    return pname === this.TRANSFORM_FEEDBACK_BUFFER_BINDING ||
      pname === this.TRANSFORM_FEEDBACK_BUFFER_START ||
      pname === this.TRANSFORM_FEEDBACK_BUFFER_SIZE ||
      pname === this.UNIFORM_BUFFER_BINDING ||
      pname === this.UNIFORM_BUFFER_START ||
      pname === this.UNIFORM_BUFFER_SIZE;
  }

  getIndexedParameter(target: number, index: number): any {
    // An indexed query the specification doesn't list is INVALID_ENUM, and none of the listed ones
    // answers more than one value.
    if (!this.indexedQuery(target)) {
      this.fail(this.INVALID_ENUM);
      return null;
    }
    const binding = target === this.UNIFORM_BUFFER_BINDING || target === this.TRANSFORM_FEEDBACK_BUFFER_BINDING;
    const out = new Uint8Array(8);
    const count = hostGlGetIndexedParameter(this.hostId, index, target, out);
    if (count < 1) return null;
    const id = new Int32Array(out.buffer, 0, 1)[0];
    if (binding) return id === 0 ? null : this.buffers.get(id) ?? null;
    return id;
  }

  // --- Queries -------------------------------------------------------------------------------

  createQuery(): WebGLQuery {
    const query = new WebGLQuery(hostGlCreateQuery(this.hostId));
    this.queries.set(query.id, query);
    return query;
  }

  deleteQuery(query: WebGLQuery | null): void {
    if (query === null) return;
    hostGlDeleteQuery(this.hostId, query.id);
    this.queries.delete(query.id);
  }

  isQuery(query: WebGLQuery | null): boolean {
    return query !== null && this.queries.has(query.id);
  }

  beginQuery(target: number, query: WebGLQuery): void {
    hostGlBeginQuery(this.hostId, target, query.id);
    this.activeQueries.set(target, query);
  }

  endQuery(target: number): void {
    hostGlEndQuery(this.hostId, target);
    this.activeQueries.delete(target);
  }

  getQuery(target: number, pname: number): WebGLQuery | null {
    if (pname !== this.CURRENT_QUERY) return null;
    return this.activeQueries.get(target) ?? null;
  }

  getQueryParameter(query: WebGLQuery, pname: number): any {
    const value = hostGlGetQueryParameter(this.hostId, query.id, pname);
    if (pname === this.QUERY_RESULT_AVAILABLE) return value !== 0;
    return value;
  }

  // --- Samplers ------------------------------------------------------------------------------

  createSampler(): WebGLSampler {
    const sampler = new WebGLSampler(hostGlCreateSampler(this.hostId));
    this.samplers.set(sampler.id, sampler);
    return sampler;
  }

  deleteSampler(sampler: WebGLSampler | null): void {
    if (sampler === null) return;
    hostGlDeleteSampler(this.hostId, sampler.id);
    this.samplers.delete(sampler.id);
  }

  isSampler(sampler: WebGLSampler | null): boolean {
    return sampler !== null && this.samplers.has(sampler.id);
  }

  bindSampler(unit: number, sampler: WebGLSampler | null): void {
    if (unit < 0 || unit >= (this.getParameter(this.MAX_COMBINED_TEXTURE_IMAGE_UNITS) as number)) {
      this.fail(this.INVALID_VALUE);
      return;
    }
    hostGlBindSampler(this.hostId, unit, sampler === null ? 0 : sampler.id);
  }

  samplerParameteri(sampler: WebGLSampler, pname: number, param: number): void {
    hostGlSamplerParameteri(this.hostId, sampler.id, pname, param);
  }

  samplerParameterf(sampler: WebGLSampler, pname: number, param: number): void {
    hostGlSamplerParameterf(this.hostId, sampler.id, pname, param);
  }

  // --- Sync objects --------------------------------------------------------------------------

  fenceSync(condition: number, flags: number): WebGLSync {
    const sync = new WebGLSync(hostGlFenceSync(this.hostId, condition, flags));
    this.syncs.set(sync.id, sync);
    return sync;
  }

  isSync(sync: WebGLSync | null): boolean {
    return sync !== null && this.syncs.has(sync.id);
  }

  deleteSync(sync: WebGLSync | null): void {
    if (sync === null) return;
    hostGlDeleteSync(this.hostId, sync.id);
    this.syncs.delete(sync.id);
  }

  clientWaitSync(sync: WebGLSync, flags: number, timeout: number): number {
    // A timeout longer than MAX_CLIENT_WAIT_TIMEOUT_WEBGL is INVALID_OPERATION, and the call
    // answers WAIT_FAILED; Chrome reports the maximum as 0, so only timeout 0 is accepted.
    const max = this.getParameter(this.MAX_CLIENT_WAIT_TIMEOUT_WEBGL) as number;
    if (timeout > max) {
      this.fail(this.INVALID_OPERATION);
      return this.WAIT_FAILED;
    }
    return hostGlClientWaitSync(this.hostId, sync.id, flags, timeout);
  }

  waitSync(sync: WebGLSync, flags: number, timeout: number): void {
    const t = timeout === this.TIMEOUT_IGNORED ? -1 : timeout;
    hostGlWaitSync(this.hostId, sync.id, flags, t);
  }

  getSyncParameter(sync: WebGLSync, pname: number): any {
    const value = hostGlGetSyncParameter(this.hostId, sync.id, pname);
    if (pname === this.OBJECT_TYPE) return this.SYNC_FENCE;
    return value;
  }

  // --- Transform feedback --------------------------------------------------------------------

  createTransformFeedback(): WebGLTransformFeedback {
    const feedback = new WebGLTransformFeedback(hostGlCreateTransformFeedback(this.hostId));
    this.transformFeedbacks.set(feedback.id, feedback);
    return feedback;
  }

  deleteTransformFeedback(feedback: WebGLTransformFeedback | null): void {
    if (feedback === null) return;
    hostGlDeleteTransformFeedback(this.hostId, feedback.id);
    this.transformFeedbacks.delete(feedback.id);
  }

  isTransformFeedback(feedback: WebGLTransformFeedback | null): boolean {
    return feedback !== null && this.transformFeedbacks.has(feedback.id);
  }

  bindTransformFeedback(target: number, feedback: WebGLTransformFeedback | null): void {
    // Apple's GL answers INVALID_VALUE for a wrong target where the specification says INVALID_ENUM.
    if (target !== this.TRANSFORM_FEEDBACK) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    hostGlBindTransformFeedback(this.hostId, target, feedback === null ? 0 : feedback.id);
  }

  beginTransformFeedback(primitiveMode: number): void {
    // The primitive mode is checked before the state (a program must be current), as Chrome does.
    if (primitiveMode !== this.POINTS && primitiveMode !== this.LINES &&
        primitiveMode !== this.TRIANGLES) {
      this.fail(this.INVALID_ENUM);
      return;
    }
    hostGlBeginTransformFeedback(this.hostId, primitiveMode);
  }

  endTransformFeedback(): void {
    hostGlEndTransformFeedback(this.hostId);
  }

  pauseTransformFeedback(): void {
    hostGlPauseTransformFeedback(this.hostId);
  }

  resumeTransformFeedback(): void {
    hostGlResumeTransformFeedback(this.hostId);
  }

  transformFeedbackVaryings(program: WebGLProgram, varyings: string[], bufferMode: number): void {
    hostGlTransformFeedbackVaryings(this.hostId, program.id, varyings.length, varyings.join("\n"), bufferMode);
  }

  getTransformFeedbackVarying(program: WebGLProgram, index: number): WebGLActiveInfo | null {
    let name = "";
    hostGlTransformFeedbackVaryingName(this.hostId, program.id, index, (v: string) => { name = v; });
    if (name === "") return null;
    const type = hostGlTransformFeedbackVaryingType(this.hostId, program.id, index);
    const size = hostGlTransformFeedbackVaryingSize(this.hostId, program.id, index);
    return new WebGLActiveInfo(size, type, name);
  }

  // --- Program and shader reflection -------------------------------------------------------

  getShaderSource(shader: WebGLShader): string {
    let source = "";
    hostGlGetShaderSource(this.hostId, shader.id, (v: string) => { source = v; });
    return source;
  }

  uniform1ui(location: WebGLUniformLocation | null, v0: number): void {
    hostGlUniform1ui(this.hostId, loc(location), v0);
  }

  uniform2ui(location: WebGLUniformLocation | null, v0: number, v1: number): void {
    hostGlUniform2ui(this.hostId, loc(location), v0, v1);
  }

  uniform3ui(location: WebGLUniformLocation | null, v0: number, v1: number, v2: number): void {
    hostGlUniform3ui(this.hostId, loc(location), v0, v1, v2);
  }

  uniform4ui(location: WebGLUniformLocation | null, v0: number, v1: number, v2: number, v3: number): void {
    hostGlUniform4ui(this.hostId, loc(location), v0, v1, v2, v3);
  }

  readPixels(x: number, y: number, width: number, height: number, format: number, type: number,
             pixels: Uint8Array): void {
    const read = this.currentReadFramebuffer();
    const selection = this.readBuffers.get(read === null ? 0 : read.id) ??
      (read === null ? this.BACK : this.COLOR_ATTACHMENT0);
    const color = selection >= this.COLOR_ATTACHMENT0 && selection <= this.COLOR_ATTACHMENT15;
    if (selection === this.NONE ||
        (read !== null && color && this.framebufferAttachment(read, selection) === null)) {
      this.fail(this.INVALID_OPERATION);
      return;
    }
    hostGlReadPixels(this.hostId, x, y, width, height, pixels);
  }
}
