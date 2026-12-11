// Canvas 2D: the drawing half of a <canvas>. Each context owns a bitmap in the host; the page
// paints that bitmap wherever the element sits. Only the API's own state (styles, fonts, the
// transform) lives here; the path, the clip and the pixels live in the host.
//
// The canvas state stack is kept here rather than in CoreGraphics because a restore also has to
// put back what the host holds outside the graphics state (the fill and stroke styles, the font,
// the pen). After a host restore, this class re-applies the restored state in one go.

import { parseColor } from "../shared/css/colors.ts";
import { FF_SANS } from "../shared/props.ts";
import { fontRunForFamilies, runtimeFamilyIds } from "./style.ts";
import { invalidatePaint, markPaintDirty, markSurfaceDirty } from "./invalidation.ts";
import type { HTMLCanvasElement, HTMLImageElement, Node } from "./dom.ts";
import {
  hostCanvasCreate, hostCanvasResize, hostCanvasSave, hostCanvasRestore, hostCanvasSetTransform,
  hostCanvasSetAlpha, hostCanvasSetComposite, hostCanvasSetLineWidth, hostCanvasSetLineCap,
  hostCanvasSetLineJoin, hostCanvasSetLineDash, hostCanvasSetFillColor, hostCanvasSetStrokeColor, hostCanvasSetFillGradient,
  hostCanvasSetStrokeGradient, hostCanvasSetFont, hostCanvasSetFilter, hostCanvasBeginPath,
  hostCanvasMoveTo, hostCanvasLineTo,
  hostCanvasQuadraticTo, hostCanvasBezierTo, hostCanvasClosePath, hostCanvasArc, hostCanvasArcTo,
  hostCanvasRect, hostCanvasFill, hostCanvasStroke, hostCanvasClip, hostCanvasFillRect,
  hostCanvasStrokeRect, hostCanvasClearRect, hostCanvasFillText, hostCanvasStrokeText,
  hostMeasureText, hostTextMetrics, hostFontAscent, hostFontDescent,
  hostCanvasGetImageData, hostCanvasPutImageData, hostCanvasDrawImage, hostCanvasDrawCanvas,
} from "./host.ts";

// globalCompositeOperation names, in the order the host's blend mode table has them.
const COMPOSITES: string[] = [
  "source-over", "lighter", "copy", "destination-out",
  "multiply", "screen", "overlay", "darken", "lighten", "xor",
  "source-in", "source-out", "source-atop", "destination-in", "destination-atop", "destination-over",
];

const BLACK = 0x000000ff;

/**
 * A gradient is an immutable definition — a kind, a gradient line and a stop list — that a
 * context hands to the host when it paints with it. Keeping it here rather than in the host is
 * what lets a dropped gradient free its native pieces: scriptc reclaims this object, and the
 * host only ever holds the definition of the style the canvas is painting with now.
 */
export class CanvasGradient {
  get [Symbol.toStringTag](): string { return "CanvasGradient"; }
  /** 0 for a linear gradient, 1 for a radial one. */
  private readonly kind: number;
  /** The gradient line: x0, y0, x1, y1 for a linear one, x0, y0, r0, x1, y1, r1 for a radial. */
  private readonly line: number[];
  /** Stop colours (packed 0xRRGGBBAA) and offsets, kept sorted by offset. */
  private colors: number[] = [];
  private offsets: number[] = [];
  /** Bumped when a stop changes, so a context knows to send the definition again. */
  version = 0;

  constructor(kind: number, line: number[]) {
    this.kind = kind;
    this.line = line;
  }

  addColorStop(offset: number, color: string): void {
    const c = parseColor(color);
    const v = c === null ? BLACK : c;
    const at = Math.max(0, Math.min(1, offset));
    // Keep the stops sorted; a stop at the same offset replaces the earlier one.
    let i = 0;
    for (; i < this.offsets.length; i++) {
      if (at === this.offsets[i]) {
        this.colors[i] = v;
        this.version++;
        return;
      }
      if (at < this.offsets[i]) break;
    }
    this.offsets.splice(i, 0, at);
    this.colors.splice(i, 0, v);
    this.version++;
  }

  /** The host's text form: "l;x0,y0,x1,y1" or "r;x0,y0,r0,x1,y1,r1", then ";colour,offset" per stop. */
  definition(): string {
    let s = (this.kind === 0 ? "l;" : "r;") + this.line.join(",");
    for (let i = 0; i < this.offsets.length; i++) s += ";" + this.colors[i] + "," + this.offsets[i];
    return s;
  }
}

export class TextMetrics {
  get [Symbol.toStringTag](): string { return "TextMetrics"; }
  /** How far the run advances from where it starts. */
  readonly width: number;
  /** The ink's bounds around the start of the run: negative left is ink reaching left of it. */
  readonly actualBoundingBoxLeft: number;
  readonly actualBoundingBoxRight: number;
  readonly actualBoundingBoxAscent: number;
  readonly actualBoundingBoxDescent: number;
  /** The font's own ascent and descent: the box every run in it sits in, ink or not. */
  readonly fontBoundingBoxAscent: number;
  readonly fontBoundingBoxDescent: number;
  /** The baselines a run can be aligned to, each a distance above (negative: below) the alphabetic
   *  one; the hanging baseline sits at 70% of the font size, as a browser's does. */
  readonly hangingBaseline: number;
  readonly alphabeticBaseline: number = 0;
  readonly ideographicBaseline: number;

  constructor(m: number[], size: number) {
    this.width = m[0];
    this.actualBoundingBoxLeft = m[1];
    this.actualBoundingBoxRight = m[2];
    this.actualBoundingBoxAscent = m[3];
    this.actualBoundingBoxDescent = m[4];
    this.fontBoundingBoxAscent = m[5];
    this.fontBoundingBoxDescent = m[6];
    this.hangingBaseline = 0.7 * size;
    this.ideographicBaseline = -m[6];
  }
}

/** The color spaces a page may name for an ImageData. */
const COLOR_SPACES = ["srgb", "srgb-linear", "display-p3", "display-p3-linear"];

/** What `new ImageData(..., settings)` and `getImageData(..., settings)` may ask for. */
export interface ImageDataSettings {
  colorSpace?: string;
  pixelFormat?: string;
}

/** A settings argument, or the empty settings an omitted one names. */
function settingsOf(settings: ImageDataSettings | null | undefined): ImageDataSettings {
  if (settings === undefined || settings === null) return {};
  if (typeof settings !== "object") throw new TypeError("TypeError: the ImageData settings must be an object");
  return settings;
}

/** The settings' colorSpace as the enum value it names, or the fallback when it names none. */
function colorSpaceOf(settings: ImageDataSettings, fallback: string): string {
  const value = settings.colorSpace;
  if (value === undefined) return fallback;
  if (COLOR_SPACES.indexOf(value) >= 0) return value;
  throw new TypeError("TypeError: the ImageData colorSpace is not a predefined color space");
}

/** The settings' pixelFormat; only the 8-bit format the canvas stores exists here. */
function pixelFormatOf(settings: ImageDataSettings): string {
  const value = settings.pixelFormat;
  if (value === undefined) return "rgba-unorm8";
  if (value === "rgba-unorm8") return "rgba-unorm8";
  if (value === "rgba-float16") throw new Error("NotSupportedError: rgba-float16 ImageData is not supported");
  throw new TypeError("TypeError: the ImageData pixelFormat is not a pixel format");
}

/** A rect of pixels: a byte an RGBA channel, straight (not premultiplied), rows top down. */
export class ImageData {
  get [Symbol.toStringTag](): string { return "ImageData"; }
  private _width = 0;
  private _height = 0;
  private _data: Uint8ClampedArray = new Uint8ClampedArray(0);
  private _colorSpace = "srgb";
  private _pixelFormat = "rgba-unorm8";

  get width(): number { return this._width; }
  get height(): number { return this._height; }
  get data(): Uint8ClampedArray { return this._data; }
  get colorSpace(): string { return this._colorSpace; }
  get pixelFormat(): string { return this._pixelFormat; }
  // The DOM's are read-only accessors: a page's assignment leaves them as they were. The setters
  // are no-ops instead of absent because a compiled page is a module and would throw on a store
  // to a getter-only property, while a browser's classic script silently keeps the old value.
  set width(value: number) { void value; }
  set height(value: number) { void value; }
  set data(value: any) { void value; }
  set colorSpace(value: string) { void value; }
  set pixelFormat(value: string) { void value; }

  /** `new ImageData(width, height, settings)`; the third argument may also be the data array the
   *  engine's own callers pass, which a size-first Chrome constructor doesn't take. */
  constructor(width: number, height: number, data?: Uint8ClampedArray | ImageDataSettings,
    settings?: ImageDataSettings);
  /** `new ImageData(data, width)`, `(data, width, height)` or `(data, width, height, settings)`,
   *  the form a page converting pixels back from a canvas writes. */
  constructor(data: Uint8ClampedArray, width: number, height?: number, settings?: ImageDataSettings);
  /** Any other view is a TypeError at run time, as a browser's ImageDataArray conversion is; the
   *  overload keeps the compiler from refusing the call the page makes before the check runs. */
  constructor(data: Uint8Array | Int8Array, width: number, height?: number, settings?: ImageDataSettings);
  constructor(a: number | Uint8ClampedArray | Uint8Array | Int8Array, b?: number, c?: Uint8ClampedArray | number | ImageDataSettings,
    d?: ImageDataSettings) {
    if (b === undefined) throw new TypeError("TypeError: ImageData needs a size");
    if (typeof a === "number") {
      const width = a >>> 0, height = b >>> 0;
      const opts = settingsOf(c instanceof Uint8ClampedArray ? d : (c as ImageDataSettings | undefined));
      if (width === 0 || height === 0) throw new Error("IndexSizeError: an ImageData can't have an empty size");
      const size = width * height * 4;
      if (!(size < 2147483648)) throw new Error("IndexSizeError: the ImageData is too big");
      this._colorSpace = colorSpaceOf(opts, "srgb");
      this._pixelFormat = pixelFormatOf(opts);
      this._width = width;
      this._height = height;
      this._data = c instanceof Uint8ClampedArray && c.length === size ? c : new Uint8ClampedArray(size);
      return;
    }
    if (!(a instanceof Uint8ClampedArray))
      throw new TypeError("TypeError: the ImageData data must be a Uint8ClampedArray");
    // Chrome converts an explicit height to an unsigned long whenever one is present: an
    // undefined height is only an omitted one when no settings argument follows it. Null and any
    // other non-number convert to 0, which is an IndexSizeError.
    if (c === undefined) {
      if (d !== undefined)
        throw new Error("IndexSizeError: the ImageData height is zero or not a number");
    } else if (typeof c !== "number") {
      throw new Error("IndexSizeError: the ImageData height is zero or not a number");
    }
    const width = b >>> 0;
    const length = a.length;
    if (length === 0) throw new Error("InvalidStateError: the ImageData data is empty");
    if (length % 4 !== 0) throw new Error("InvalidStateError: the data length is not a multiple of 4");
    if (width === 0) throw new Error("IndexSizeError: the ImageData width is zero");
    const pixels = length / 4;
    if (pixels % width !== 0) throw new Error("IndexSizeError: the data length does not match the ImageData size");
    const height = pixels / width;
    if (typeof c === "number" && c !== height)
      throw new Error("IndexSizeError: the data length does not match the ImageData size");
    const opts = settingsOf(d);
    this._colorSpace = colorSpaceOf(opts, "srgb");
    this._pixelFormat = pixelFormatOf(opts);
    this._width = width;
    this._height = height;
    this._data = a as Uint8ClampedArray;
  }
}

/** A Uint8ClampedArray's bytes as the Uint8Array an FFI buffer parameter takes: the same
 *  storage, no copy. */
function bytesView(bytes: Uint8ClampedArray): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** The long an argument converts to: a finite number truncated toward zero and inside the
 *  32-bit range, else a TypeError, as WebIDL's [EnforceRange] does. */
function enforceLong(v: number | undefined): number {
  const n = +v!;
  if (n !== n || n === Infinity || n === -Infinity) throw new TypeError("TypeError: the argument is not a finite number");
  const t = whole(n);
  if (t < -2147483648 || t > 2147483647) throw new TypeError("TypeError: the argument is outside the range of a long");
  return t;
}

/** A byte for a value on 0..255, rounded to nearest with ties to even, as Chrome's pixel
 *  conversion rounds. */
function unorm8(v: number): number {
  const x = v < 0 ? 0 : v > 255 ? 255 : v;
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return (f & 1) === 1 ? f + 1 : f;
}

/** One sRGB byte as linear-light sRGB. */
function srgbToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** One linear-light sRGB channel as the sRGB value it shows. */
function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** A row of linear-light sRGB into XYZ D65, and the inverse. */
function linearSrgbToXyz(r: number, g: number, b: number): number[] {
  return [
    0.41239079926595934 * r + 0.357584339383878 * g + 0.1804807884018343 * b,
    0.21263900587151027 * r + 0.7151686787677559 * g + 0.07219231536073371 * b,
    0.019330818715591851 * r + 0.11919477979462599 * g + 0.9505321522496606 * b,
  ];
}

function xyzToLinearSrgb(x: number, y: number, z: number): number[] {
  return [
    3.2409699419045217 * x - 1.5373831775700939 * y - 0.49861076029300333 * z,
    -0.96924363628087951 * x + 1.8759675015077204 * y + 0.041555057407175584 * z,
    0.05563007969699358 * x - 0.20397695888897649 * y + 1.0569715142428784 * z,
  ];
}

/** XYZ D65 into linear-light Display P3, and the inverse. */
function xyzToLinearP3(x: number, y: number, z: number): number[] {
  return [
    2.493496911941425 * x - 0.93138361791912372 * y - 0.40271078445071679 * z,
    -0.8294889695615747 * x + 1.7626640603183459 * y + 0.023624685841943584 * z,
    0.035845830243784363 * x - 0.076172389268041762 * y + 0.95688452400768709 * z,
  ];
}

function linearP3ToXyz(r: number, g: number, b: number): number[] {
  return [
    0.4865709486482162 * r + 0.26566769316909306 * g + 0.1982172852343625 * b,
    0.2289745640697488 * r + 0.6917385218365064 * g + 0.079286914093745 * b,
    0.04511338185890264 * g + 1.043944368900976 * b,
  ];
}

/** Rewrites straight RGBA bytes in Chrome's sRGB into another of the predefined spaces. */
function convertFromSrgb(bytes: Uint8ClampedArray, to: string): void {
  for (let i = 0; i < bytes.length; i += 4) {
    const lr = srgbToLinear(bytes[i]), lg = srgbToLinear(bytes[i + 1]), lb = srgbToLinear(bytes[i + 2]);
    let r = lr, g = lg, b = lb;
    if (to !== "srgb-linear") {
      const xyz = linearSrgbToXyz(lr, lg, lb);
      const p3 = xyzToLinearP3(xyz[0], xyz[1], xyz[2]);
      if (to === "display-p3-linear") {
        r = p3[0]; g = p3[1]; b = p3[2];
      } else {
        r = linearToSrgb(p3[0]); g = linearToSrgb(p3[1]); b = linearToSrgb(p3[2]);
      }
    }
    bytes[i] = unorm8(r * 255);
    bytes[i + 1] = unorm8(g * 255);
    bytes[i + 2] = unorm8(b * 255);
  }
}

/** Rewrites straight RGBA bytes in one of the predefined spaces into Chrome's sRGB. */
function convertToSrgb(bytes: Uint8ClampedArray, from: string): void {
  for (let i = 0; i < bytes.length; i += 4) {
    let lr: number, lg: number, lb: number;
    if (from === "srgb-linear") {
      lr = bytes[i] / 255; lg = bytes[i + 1] / 255; lb = bytes[i + 2] / 255;
    } else if (from === "display-p3-linear") {
      const xyz = linearP3ToXyz(bytes[i] / 255, bytes[i + 1] / 255, bytes[i + 2] / 255);
      const rgb = xyzToLinearSrgb(xyz[0], xyz[1], xyz[2]);
      lr = rgb[0]; lg = rgb[1]; lb = rgb[2];
    } else {
      const xyz = linearP3ToXyz(srgbToLinear(bytes[i]), srgbToLinear(bytes[i + 1]), srgbToLinear(bytes[i + 2]));
      const rgb = xyzToLinearSrgb(xyz[0], xyz[1], xyz[2]);
      lr = rgb[0]; lg = rgb[1]; lb = rgb[2];
    }
    bytes[i] = unorm8(linearToSrgb(lr) * 255);
    bytes[i + 1] = unorm8(linearToSrgb(lg) * 255);
    bytes[i + 2] = unorm8(linearToSrgb(lb) * 255);
  }
}

/** A count of pixels, or the whole number a fraction of one names: toward zero, as a long is. */
function whole(v: number): number { return v < 0 ? -Math.floor(-v) : Math.floor(v); }

/** The seven numbers hostTextMetrics packs, as the doubles they are. */
function unpackMetrics(bytes: Uint8Array): number[] {
  const raw = new Uint8Array(56);
  for (let i = 0; i < 56 && i < bytes.length; i++) raw[i] = bytes[i];
  const doubles = new Float64Array(raw.buffer);
  const out: number[] = [];
  for (let i = 0; i < 7; i++) out.push(doubles[i]);
  return out;
}

/** One level of the canvas state stack. */
class ContextState {
  m: number[] = [1, 0, 0, 1, 0, 0];
  fill: string | CanvasGradient = "#000000";
  stroke: string | CanvasGradient = "#000000";
  alpha = 1;
  composite = 0;
  lineWidth = 1;
  cap = 0;
  join = 0;
  /** The dash pattern, odd lengths already doubled, and the phase it starts at. */
  dashes: number[] = [];
  dashOffset = 0;
  fontSize = 10;
  fontKey = FF_SANS * 10000 + 400;
  fontText = "10px sans-serif";
  // How text is placed relative to its point: the drawing state's own, though the host never sees
  // it (the painter offsets each run before the call).
  textAlign = "start";
  textBaseline = "alphabetic";
  /** The filter string as set, and the definition packed for the host. */
  filterText = "none";
  filter = "";
}

/** [a, b, c, d, e, f] under the canvas convention: x' = a*x + c*y + e, y' = b*x + d*y + f. */
function multiply(a: number[], b: number[]): number[] {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

/** A family name as CSS serializes it: bare when it is one identifier, else quoted. */
function familyCss(name: string): string {
  if (/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name)) return name;
  return '"' + name.replace(/"/g, '\\"') + '"';
}

/** The family names a canvas font's list holds, in order, or null when it isn't a list. */
function parseFamilies(text: string): string[] | null {
  const out: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    while (i < n && text[i] === " ") i++;
    if (i >= n) return null;
    let name = "";
    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i];
      i++;
      while (i < n && text[i] !== quote) name += text[i++];
      if (i >= n) return null; // an unterminated string
      i++;
      while (i < n && text[i] === " ") i++;
    } else {
      while (i < n && text[i] !== ",") name += text[i++];
      name = name.trim();
    }
    if (name === "") return null;
    out.push(name);
    if (i < n && text[i] === ",") {
      i++;
      while (i < n && text[i] === " ") i++;
      if (i >= n) return null;
    } else if (i < n) return null;
  }
  return out.length > 0 ? out : null;
}

// The font-stretch keywords, as the percentages a variation run carries.
const STRETCH: Record<string, number> = {
  "ultra-condensed": 50, "extra-condensed": 62.5, condensed: 75, "semi-condensed": 87.5,
  "semi-expanded": 112.5, expanded: 125, "extra-expanded": 150, "ultra-expanded": 200,
};

interface CanvasFont {
  /** The font shorthand as its getter reads it back. */
  text: string;
  size: number;
  families: number[];
  weight: number;
  italic: boolean;
  stretch: number;
}

/**
 * A canvas font, parsed as the CSS font shorthand a browser takes: the style, variant, weight and
 * stretch before a size in px (with an optional line height), then the family list. A value the
 * shorthand can't parse is null, and setting `font` to null leaves the previous font as it was.
 */
function parseFont(font: string): CanvasFont | null {
  const raw = font.trim().replace(/\s+/g, " ");
  if (raw === "") return null;
  let style = "";
  let variant = "";
  let weight = 400;
  let weightText = "";
  let stretch = 100;
  let stretchText = "";
  let sizeText = "";
  let at = 0;
  const n = raw.length;
  let sawSize = false;
  while (at < n && !sawSize) {
    let j = at;
    while (j < n && raw[j] !== " " && raw[j] !== "/") j++;
    const tok = raw.slice(at, j).toLowerCase();
    if (tok === "") return null;
    if (/^[0-9.]+px$/.test(tok) && parseFloat(tok) > 0) {
      sizeText = tok;
      sawSize = true;
      at = j;
      break;
    }
    if (tok === "italic" || tok === "oblique") style = tok;
    else if (tok === "small-caps") variant = tok;
    else if (tok === "bold") { weight = 700; weightText = "bold"; }
    else if (tok === "bolder") { weight = 700; weightText = "700"; }
    else if (tok === "lighter") { weight = 300; weightText = "300"; }
    else if (/^[0-9]+$/.test(tok)) {
      const w = parseInt(tok, 10);
      if (w < 1 || w > 1000) return null;
      weight = w;
      weightText = w === 400 ? "" : tok;
    } else if (STRETCH[tok] !== undefined) {
      stretch = STRETCH[tok];
      stretchText = tok;
    } else if (tok !== "normal") return null;
    at = j;
    while (at < n && raw[at] === " ") at++;
  }
  if (!sawSize) return null;
  // CSS allows whitespace around the line-height slash (`12px / 1.5 Inter`). A canvas font has no
  // line height, so Chrome parses it and leaves it out of the shorthand it reads back.
  let afterSize = at;
  while (afterSize < n && raw[afterSize] === " ") afterSize++;
  if (raw[afterSize] === "/") {
    let j = afterSize + 1;
    while (j < n && raw[j] === " ") j++;
    let k = j;
    while (k < n && raw[k] !== " ") k++;
    if (k === j) return null; // a slash with no line height
    at = k;
    while (at < n && raw[at] === " ") at++;
  } else {
    at = afterSize;
  }
  const names = parseFamilies(raw.slice(at).trim());
  if (names === null) return null;
  const families = runtimeFamilyIds(names);
  let text = "";
  if (style !== "") text += style + " ";
  if (variant !== "") text += variant + " ";
  if (weightText !== "") text += weightText + " ";
  if (stretchText !== "") text += stretchText + " ";
  text += sizeText;
  text += " ";
  for (let i = 0; i < names.length; i++) text += (i > 0 ? ", " : "") + familyCss(names[i]);
  return { text, size: parseFloat(sizeText), families, weight, italic: style !== "", stretch };
}

/** The font packed for the host: its run (the families after the first and its stretch), its
 *  first family, its italic flag and its weight, as the rest of the runtime packs a text run. */
function canvasFontKey(f: CanvasFont): number {
  const run = fontRunForFamilies(f.families, f.stretch);
  return run * 10000000 + f.families[0] * 10000 + (f.italic ? 1000 : 0) + f.weight;
}

// The CSS filter functions the canvas knows, in the order the host's FILTER_* kinds count them:
// a function's kind is its index here plus one.
const FILTER_NAMES: string[] = [
  "blur", "brightness", "contrast", "saturate", "grayscale", "sepia", "hue-rotate", "invert", "opacity",
];

/**
 * One filter function's argument, as the number the host takes: a percentage is a fraction, an
 * angle is degrees, and a length is pixels. NaN when the argument isn't one the function accepts.
 */
function filterArgument(kind: number, arg: string): number {
  let text = arg;
  let scale = 1;
  const n = arg.length;
  if (n > 1 && text[n - 1] === "%") {
    text = text.slice(0, n - 1);
    scale = 0.01;
    // blur takes a length, never a percentage; hue-rotate an angle.
    if (kind === 1 || kind === 7) return NaN;
  } else if (n > 4 && text.slice(n - 4) === "grad" && kind === 7) {
    text = text.slice(0, n - 4);
    scale = 0.9;
  } else if (n > 2 && text.slice(n - 2) === "px") {
    if (kind === 7) return NaN;
    text = text.slice(0, n - 2);
  } else if (n > 3 && text.slice(n - 3) === "deg" && kind === 7) {
    text = text.slice(0, n - 3);
  } else if (n > 3 && text.slice(n - 3) === "rad" && kind === 7) {
    text = text.slice(0, n - 3);
    scale = 180 / Math.PI;
  } else if (n > 4 && text.slice(n - 4) === "turn" && kind === 7) {
    text = text.slice(0, n - 4);
    scale = 360;
  }
  if (text.length === 0) return NaN;
  const value = Number(text);
  if (!Number.isFinite(value)) return NaN;
  return value * scale;
}

/**
 * The CSS filter string as the host takes it: "kind arg" per function, ';' between them, and "" for
 * none. Null when the string holds something that isn't a filter this canvas knows, which leaves the
 * property as it was, as a browser does.
 */
function parseFilter(value: string): string | null {
  const text = value.trim().toLowerCase();
  if (text === "none") return "";
  let out = "";
  let i = 0;
  while (i < text.length) {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
    if (i >= text.length) break;
    const open = text.indexOf("(", i);
    if (open < 0) return null;
    const name = text.slice(i, open).trim();
    const close = text.indexOf(")", open + 1);
    if (close < 0) return null;
    const kind = FILTER_NAMES.indexOf(name);
    if (kind < 0) return null;
    const arg = filterArgument(kind + 1, text.slice(open + 1, close).trim());
    if (!Number.isFinite(arg) || arg < 0) return null;
    out += (out.length > 0 ? ";" : "") + (kind + 1) + " " + arg;
    i = close + 1;
  }
  return out.length > 0 ? out : null;
}

/** One corner's radii for roundRect: an x radius and a y radius. */
export interface RoundRectRadius {
  x: number;
  y: number;
}

/**
 * What roundRect accepts for its radii: one number for every corner, one point, or a list of one
 * to four of either. The union is named because a parameter whose type spells out
 * `Array<number | RoundRectRadius>` inline can't be given a bare point at compile time.
 */
export type RoundRectRadii = number | RoundRectRadius | Array<number | RoundRectRadius>;

/** sequence<unrestricted double> for an IDL argument: the value has to be an object with an
 *  iterator, and each item converts with ToNumber. A string, a number, a boolean, null, a plain
 *  object and an array-like without an iterator are all TypeErrors, as a browser's conversion
 *  gives them; an array, a typed array, a Set and a generator are sequences. */
function toDoubleSequence(value: any, method: string): number[] {
  const refuse = new TypeError("Failed to execute '" + method + "' on 'CanvasRenderingContext2D': The provided value cannot be converted to a sequence.");
  if (value === null || value === undefined) throw refuse;
  const type = typeof value;
  if (type !== "object" && type !== "function") throw refuse;
  const out: number[] = [];
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) out.push(Number(value[i]));
    return out;
  }
  // A typed array, a Set, a generator: anything with the iterator protocol. Reading the value as
  // a sequence type first keeps the protocol static; a value without an iterator throws the
  // TypeError a browser gives.
  const iterable = value as Iterable<number>;
  const iterator = iterable[Symbol.iterator]();
  let step = iterator.next();
  while (step.done !== true) {
    out.push(Number(step.value));
    step = iterator.next();
  }
  return out;
}

export class CanvasRenderingContext2D {
  get [Symbol.toStringTag](): string { return "CanvasRenderingContext2D"; }
  /** The host bitmap; paint draws it wherever the element is. */
  readonly hostId: number;
  /** The canvas element the context draws on, so a draw damages that box rather than the page. */
  canvasEl: Node | null = null;
  private width = 0;
  private height = 0;

  private m: number[] = [1, 0, 0, 1, 0, 0];
  private fillValue: string | CanvasGradient = "#000000";
  private strokeValue: string | CanvasGradient = "#000000";
  /** The gradient the host's fill and stroke styles hold, and its version when it was sent. */
  private sentFill: CanvasGradient | null = null;
  private sentFillVersion = -1;
  private sentStroke: CanvasGradient | null = null;
  private sentStrokeVersion = -1;
  private alpha = 1;
  private composite = 0;
  private penWidth = 1;
  /** The line dash state: the resolved pattern (an odd list doubled) and the phase. */
  private dashPattern: number[] = [];
  private dashPhase = 0;
  private cap = 0;
  private join = 0;
  private fontSize = 10;
  private fontKey = FF_SANS * 10000 + 400;
  private fontText = "10px sans-serif";
  private filterText = "none";
  private filterDef = "";
  private stack: ContextState[] = [];

  textAlign = "start";
  textBaseline = "alphabetic";

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.hostId = hostCanvasCreate(width, height);
    hostCanvasSetFont(this.hostId, this.fontSize, this.fontKey);
  }

  /** A draw changed what the canvas shows: its own box needs painting again, not the page. A
   *  canvas that isn't in the document has no pixels on screen — a page that samples one, or
   *  paints a picture into one to draw later, isn't repainting anything of its own. The box is a
   *  surface of its own, so the damage it carries never makes a frame paint the whole page. */
  private touched(): void {
    if (this.canvasEl === null) invalidatePaint();
    else if (this.canvasEl.isConnected) markSurfaceDirty(this.canvasEl);
  }

  /** Setting width or height resets the canvas to a blank slate, as on the web. */
  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    hostCanvasResize(this.hostId, width, height);
    this.stack = [];
    this.m = [1, 0, 0, 1, 0, 0];
    this.fillValue = "#000000";
    this.strokeValue = "#000000";
    this.sentFill = this.sentStroke = null;
    this.alpha = 1;
    this.composite = 0;
    this.penWidth = 1;
    this.dashPattern = [];
    this.dashPhase = 0;
    hostCanvasSetLineDash(this.hostId, "0");
    this.cap = 0;
    this.join = 0;
    this.fontSize = 10;
    this.fontKey = FF_SANS * 10000 + 400;
    this.fontText = "10px sans-serif";
    this.filterText = "none";
    this.filterDef = "";
    this.textAlign = "start";
    this.textBaseline = "alphabetic";
    hostCanvasSetTransform(this.hostId, 1, 0, 0, 1, 0, 0);
    hostCanvasSetFillColor(this.hostId, BLACK);
    hostCanvasSetStrokeColor(this.hostId, BLACK);
    hostCanvasSetAlpha(this.hostId, 1);
    hostCanvasSetComposite(this.hostId, 0);
    hostCanvasSetLineWidth(this.hostId, 1);
    hostCanvasSetLineCap(this.hostId, 0);
    hostCanvasSetLineJoin(this.hostId, 0);
    hostCanvasSetFont(this.hostId, 10, this.fontKey);
    hostCanvasSetFilter(this.hostId, "");
  }

  // --- State ---------------------------------------------------------------

  get fillStyle(): string | CanvasGradient {
    return this.fillValue;
  }
  set fillStyle(value: string | CanvasGradient) {
    this.fillValue = value;
    if (typeof value === "string") {
      this.sentFill = null;
      const c = parseColor(value);
      hostCanvasSetFillColor(this.hostId, c === null ? BLACK : c);
    } else {
      this.sendFill(value);
    }
  }

  private sendFill(g: CanvasGradient): void {
    hostCanvasSetFillGradient(this.hostId, g.definition());
    this.sentFill = g;
    this.sentFillVersion = g.version;
  }

  private sendStroke(g: CanvasGradient): void {
    hostCanvasSetStrokeGradient(this.hostId, g.definition());
    this.sentStroke = g;
    this.sentStrokeVersion = g.version;
  }

  /** Sends a gradient style again when its stops changed since the host last heard of it. */
  private syncGradients(): void {
    const f = this.fillValue;
    if (typeof f !== "string" && (f !== this.sentFill || f.version !== this.sentFillVersion)) this.sendFill(f);
    const s = this.strokeValue;
    if (typeof s !== "string" && (s !== this.sentStroke || s.version !== this.sentStrokeVersion)) this.sendStroke(s);
  }

  get strokeStyle(): string | CanvasGradient {
    return this.strokeValue;
  }
  set strokeStyle(value: string | CanvasGradient) {
    this.strokeValue = value;
    if (typeof value === "string") {
      this.sentStroke = null;
      const c = parseColor(value);
      hostCanvasSetStrokeColor(this.hostId, c === null ? BLACK : c);
    } else {
      this.sendStroke(value);
    }
  }

  get globalAlpha(): number {
    return this.alpha;
  }
  set globalAlpha(value: number) {
    this.alpha = Math.max(0, Math.min(1, value));
    hostCanvasSetAlpha(this.hostId, this.alpha);
  }

  get globalCompositeOperation(): string {
    return COMPOSITES[this.composite];
  }
  set globalCompositeOperation(value: string) {
    const i = COMPOSITES.indexOf(value);
    this.composite = i < 0 ? 0 : i;
    hostCanvasSetComposite(this.hostId, this.composite);
  }

  get lineWidth(): number {
    return this.penWidth;
  }
  set lineWidth(value: number) {
    this.penWidth = value > 0 ? value : 1;
    hostCanvasSetLineWidth(this.hostId, this.penWidth);
  }

  get lineCap(): string {
    return this.cap === 1 ? "round" : this.cap === 2 ? "square" : "butt";
  }
  set lineCap(value: string) {
    this.cap = value === "round" ? 1 : value === "square" ? 2 : 0;
    hostCanvasSetLineCap(this.hostId, this.cap);
  }

  get lineJoin(): string {
    return this.join === 1 ? "round" : this.join === 2 ? "bevel" : "miter";
  }
  set lineJoin(value: string) {
    this.join = value === "round" ? 1 : value === "bevel" ? 2 : 0;
    hostCanvasSetLineJoin(this.hostId, this.join);
  }

  /** The dash pattern in effect, as a copy; an odd list comes back as it was doubled. */
  getLineDash(): number[] {
    return this.dashPattern.slice();
  }

  /** Sets the dash pattern. An odd list is repeated so the pattern has no seam; a list with a
   *  negative or non-finite length is ignored, leaving the pattern as it was; an all-zero list is
   *  kept as given (the host strokes it solid). A value that cannot convert to a sequence is a
   *  TypeError, as WebIDL's sequence conversion has it. */
  setLineDash(segments: any): void {
    const values = toDoubleSequence(segments, "setLineDash");
    const list: number[] = [];
    for (const value of values) {
      if (!isFinite(value) || value < 0) return;
      list.push(value);
    }
    if (list.length % 2 === 1) {
      const odd = list.length;
      for (let i = 0; i < odd; i++) list.push(list[i]);
    }
    this.dashPattern = list;
    this.sendLineDash();
  }

  get lineDashOffset(): number {
    return this.dashPhase;
  }
  set lineDashOffset(value: number) {
    const phase = Number(value);
    if (!isFinite(phase)) return;
    this.dashPhase = phase;
    this.sendLineDash();
  }

  /** Hands the host "<offset> <d0> <d1> …", the shape its canvas parses. */
  private sendLineDash(): void {
    let text = String(this.dashPhase);
    for (let i = 0; i < this.dashPattern.length; i++) text += " " + this.dashPattern[i];
    hostCanvasSetLineDash(this.hostId, text);
  }

  get font(): string {
    return this.fontText;
  }
  set font(value: string) {
    const f = parseFont(value);
    if (f === null) return; // a value the shorthand can't parse leaves the font as it was
    this.fontSize = f.size;
    this.fontKey = canvasFontKey(f);
    this.fontText = f.text;
    hostCanvasSetFont(this.hostId, this.fontSize, this.fontKey);
  }

  /** The CSS filter string drawing operations go through; "none" for no filter. */
  get filter(): string {
    return this.filterText;
  }
  set filter(value: string) {
    const def = parseFilter(value);
    if (def === null) return;
    // The property reads back the filter as CSS serializes it: lowercased, trimmed.
    this.filterText = value.trim().toLowerCase();
    this.filterDef = def;
    hostCanvasSetFilter(this.hostId, def);
  }

  save(): void {
    const s = new ContextState();
    s.m = this.m.slice();
    s.fill = this.fillValue;
    s.stroke = this.strokeValue;
    s.alpha = this.alpha;
    s.composite = this.composite;
    s.lineWidth = this.penWidth;
    s.cap = this.cap;
    s.join = this.join;
    s.dashes = this.dashPattern.slice();
    s.dashOffset = this.dashPhase;
    s.fontSize = this.fontSize;
    s.fontKey = this.fontKey;
    s.fontText = this.fontText;
    s.textAlign = this.textAlign;
    s.textBaseline = this.textBaseline;
    s.filterText = this.filterText;
    s.filter = this.filterDef;
    this.stack.push(s);
    hostCanvasSave(this.hostId);
  }

  restore(): void {
    const n = this.stack.length;
    if (n === 0) return;
    const s = this.stack[n - 1];
    this.stack.splice(n - 1, 1);
    hostCanvasRestore(this.hostId);
    // The graphics state is back; the styles and the font the host keeps beside it are not.
    this.m = s.m;
    hostCanvasSetTransform(this.hostId, s.m[0], s.m[1], s.m[2], s.m[3], s.m[4], s.m[5]);
    this.fillValue = s.fill;
    this.strokeValue = s.stroke;
    if (typeof s.fill === "string") {
      this.sentFill = null;
      const c = parseColor(s.fill);
      hostCanvasSetFillColor(this.hostId, c === null ? BLACK : c);
    } else {
      this.sendFill(s.fill);
    }
    if (typeof s.stroke === "string") {
      this.sentStroke = null;
      const c = parseColor(s.stroke);
      hostCanvasSetStrokeColor(this.hostId, c === null ? BLACK : c);
    } else {
      this.sendStroke(s.stroke);
    }
    this.alpha = s.alpha;
    hostCanvasSetAlpha(this.hostId, s.alpha);
    this.composite = s.composite;
    hostCanvasSetComposite(this.hostId, s.composite);
    this.penWidth = s.lineWidth;
    hostCanvasSetLineWidth(this.hostId, s.lineWidth);
    this.cap = s.cap;
    hostCanvasSetLineCap(this.hostId, s.cap);
    this.join = s.join;
    hostCanvasSetLineJoin(this.hostId, s.join);
    this.dashPattern = s.dashes.slice();
    this.dashPhase = s.dashOffset;
    this.sendLineDash();
    this.fontSize = s.fontSize;
    this.fontKey = s.fontKey;
    this.fontText = s.fontText;
    hostCanvasSetFont(this.hostId, s.fontSize, s.fontKey);
    this.textAlign = s.textAlign;
    this.textBaseline = s.textBaseline;
    this.filterText = s.filterText;
    this.filterDef = s.filter;
    hostCanvasSetFilter(this.hostId, s.filter);
  }

  // --- Transforms ----------------------------------------------------------

  private setMatrix(m: number[]): void {
    this.m = m;
    hostCanvasSetTransform(this.hostId, m[0], m[1], m[2], m[3], m[4], m[5]);
  }

  translate(x: number, y: number): void {
    this.setMatrix(multiply(this.m, [1, 0, 0, 1, x, y]));
  }
  scale(x: number, y: number): void {
    this.setMatrix(multiply(this.m, [x, 0, 0, y, 0, 0]));
  }
  rotate(angle: number): void {
    const c = Math.cos(angle), s = Math.sin(angle);
    this.setMatrix(multiply(this.m, [c, s, -s, c, 0, 0]));
  }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.setMatrix(multiply(this.m, [a, b, c, d, e, f]));
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.setMatrix([a, b, c, d, e, f]);
  }
  resetTransform(): void {
    this.setMatrix([1, 0, 0, 1, 0, 0]);
  }

  // --- Paths ---------------------------------------------------------------

  beginPath(): void {
    hostCanvasBeginPath(this.hostId);
  }
  closePath(): void {
    hostCanvasClosePath(this.hostId);
  }
  moveTo(x: number, y: number): void {
    hostCanvasMoveTo(this.hostId, x, y);
  }
  lineTo(x: number, y: number): void {
    hostCanvasLineTo(this.hostId, x, y);
  }
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    hostCanvasQuadraticTo(this.hostId, cpx, cpy, x, y);
  }
  bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void {
    hostCanvasBezierTo(this.hostId, c1x, c1y, c2x, c2y, x, y);
  }
  arc(x: number, y: number, radius: number, start: number, end: number, counterclockwise: boolean = false): void {
    hostCanvasArc(this.hostId, x, y, radius, start, end, counterclockwise ? 1 : 0);
  }
  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void {
    hostCanvasArcTo(this.hostId, x1, y1, x2, y2, radius);
  }
  rect(x: number, y: number, w: number, h: number): void {
    hostCanvasRect(this.hostId, x, y, w, h);
  }
  /**
   * Adds a closed rounded rectangle to the path. `radii` is one radius for every corner, a point
   * for one corner, or a list of one to four of either, spread over the corners the way
   * border-radius spreads them: one value for all four, two for top-left/bottom-right then
   * top-right/bottom-left, three for top-left, top-right/bottom-left, bottom-right, and four for
   * top-left, top-right, bottom-right, bottom-left. A radius is measured in x and y, so a corner
   * can be elliptical. Radii too large for the sides shrink by one factor until they fit, and a
   * negative width or height draws the same rounded rectangle flipped.
   */
  roundRect(x: number, y: number, w: number, h: number, radii: RoundRectRadii = 0): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return;
    // A single radius or point is a list of one.
    let list: Array<number | RoundRectRadius>;
    if (typeof radii === "number") list = [radii];
    else if (Array.isArray(radii)) list = radii;
    else list = [radii];
    if (list.length < 1 || list.length > 4) {
      throw new Error("RangeError: the radii of roundRect take one to four values, not " + list.length);
    }
    const pairs: number[][] = [];
    for (const value of list) {
      let rx = 0, ry = 0;
      if (typeof value === "number") {
        if (!Number.isFinite(value)) return;
        rx = value;
        ry = value;
      } else {
        rx = value.x === undefined ? 0 : value.x;
        ry = value.y === undefined ? 0 : value.y;
        if (!Number.isFinite(rx) || !Number.isFinite(ry)) return;
      }
      if (rx < 0 || ry < 0) throw new Error("RangeError: a radius of roundRect can't be negative");
      pairs.push([rx, ry]);
    }
    // The corners in path order — top-left, top-right, bottom-right, bottom-left — each as its
    // own pair, so the scaling below can't feed back into another corner.
    const copy = (at: number): number[] => [pairs[at][0], pairs[at][1]];
    const tl = copy(0);
    const tr = copy(pairs.length === 1 ? 0 : 1);
    const br = copy(pairs.length < 3 ? 0 : 2);
    const bl = copy(pairs.length === 1 ? 0 : pairs.length === 4 ? 3 : 1);
    if (w < 0) {
      x += w;
      w = -w;
    }
    if (h < 0) {
      y += h;
      h = -h;
    }
    // Radii that would overlap across a side shrink together, by the tightest factor.
    let scale = 1;
    const fit = (sum: number, side: number): void => {
      if (sum > side && sum > 0) scale = Math.min(scale, side / sum);
    };
    fit(tl[0] + tr[0], w);
    fit(bl[0] + br[0], w);
    fit(tl[1] + bl[1], h);
    fit(tr[1] + br[1], h);
    if (scale < 1) {
      for (const corner of [tl, tr, br, bl]) {
        corner[0] *= scale;
        corner[1] *= scale;
      }
    }
    if (tl[0] + tr[0] + br[0] + bl[0] + tl[1] + tr[1] + br[1] + bl[1] === 0) {
      this.rect(x, y, w, h);
      return;
    }
    // One corner's quarter arc around its centre, from one edge to the next; a corner with no
    // extent in one direction is that straight segment instead.
    const corner = (cx: number, cy: number, rx: number, ry: number, from: number, to: number): void => {
      if (rx > 0 && ry > 0) this.ellipse(cx, cy, rx, ry, 0, from, to, false);
      else this.lineTo(cx + rx, cy);
    };
    const QUARTER = Math.PI / 2;
    this.moveTo(x + tl[0], y);
    this.lineTo(x + w - tr[0], y);
    corner(x + w - tr[0], y + tr[1], tr[0], tr[1], -QUARTER, 0);
    this.lineTo(x + w, y + h - br[1]);
    corner(x + w - br[0], y + h - br[1], br[0], br[1], 0, QUARTER);
    this.lineTo(x + bl[0], y + h);
    corner(x + bl[0], y + h - bl[1], bl[0], bl[1], QUARTER, Math.PI);
    this.lineTo(x, y + tl[1]);
    corner(x + tl[0], y + tl[1], tl[0], tl[1], Math.PI, Math.PI + QUARTER);
    this.closePath();
  }
  /** An ellipse is the unit circle under a scale, which the path records like any other transform. */
  ellipse(x: number, y: number, rx: number, ry: number, rotation: number, start: number, end: number, counterclockwise: boolean = false): void {
    if (rx < 0 || ry < 0) return;
    const m = this.m;
    this.translate(x, y);
    this.rotate(rotation);
    this.scale(rx, ry);
    hostCanvasArc(this.hostId, 0, 0, 1, start, end, counterclockwise ? 1 : 0);
    this.setMatrix(m);
  }

  fill(rule: string = "nonzero"): void {
    this.syncGradients();
    hostCanvasFill(this.hostId, rule === "evenodd" ? 1 : 0);
    this.touched();
  }
  stroke(): void {
    this.syncGradients();
    hostCanvasStroke(this.hostId);
    this.touched();
  }
  clip(rule: string = "nonzero"): void {
    hostCanvasClip(this.hostId, rule === "evenodd" ? 1 : 0);
  }

  // --- Rectangles ----------------------------------------------------------

  fillRect(x: number, y: number, w: number, h: number): void {
    this.syncGradients();
    hostCanvasFillRect(this.hostId, x, y, w, h);
    this.touched();
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    this.syncGradients();
    hostCanvasStrokeRect(this.hostId, x, y, w, h);
    this.touched();
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    hostCanvasClearRect(this.hostId, x, y, w, h);
    this.touched();
  }

  // --- Pixels --------------------------------------------------------------

  /** A blank ImageData of the given size in device pixels, for filling in and putting back. A
   *  negative size names its magnitude; a zero one is an IndexSizeError, as in a browser. */
  createImageData(a: number | ImageData, b?: number, settings?: ImageDataSettings): ImageData {
    if (a instanceof ImageData) {
      return new ImageData(a.width, a.height, { colorSpace: a.colorSpace, pixelFormat: a.pixelFormat });
    }
    const w = enforceLong(a), h = enforceLong(b);
    if (w === 0 || h === 0) throw new Error("IndexSizeError: an ImageData can't have an empty size");
    return new ImageData(w < 0 ? -w : w, h < 0 ? -h : h, settings);
  }

  /** The bitmap's pixels in the rect (in device pixels) as straight RGBA: what the canvas holds
   *  now, with the parts of the rect outside it transparent. A negative width or height turns
   *  the rect around its origin, and a zero one is an IndexSizeError, as Chrome does. The
   *  transform doesn't apply. */
  getImageData(sx: number, sy: number, sw: number, sh: number, settings?: ImageDataSettings): ImageData {
    let x = enforceLong(sx), y = enforceLong(sy);
    let w = enforceLong(sw), h = enforceLong(sh);
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    if (w === 0 || h === 0) throw new Error("IndexSizeError: a rect of getImageData can't have an empty size");
    if (w > 16384 || h > 16384) throw new Error("IndexSizeError: a rect of getImageData is too big");
    const opts = settingsOf(settings);
    const space = colorSpaceOf(opts, "srgb");
    pixelFormatOf(opts);
    const image = new ImageData(w, h, { colorSpace: space });
    hostCanvasGetImageData(this.hostId, x, y, w, h, bytesView(image.data));
    if (space !== "srgb") convertFromSrgb(image.data, space);
    return image;
  }

  /** Draws an image or another canvas into the bitmap: the source rect (in the source's own
   *  pixels) scaled into the destination rect, as the DOM's drawImage does. Both sources are
   *  blitted by the host, so the context transform, globalAlpha and composite mode apply. */
  drawImage(image: HTMLImageElement | HTMLCanvasElement, dx: number, dy: number): void;
  drawImage(image: HTMLImageElement | HTMLCanvasElement, dx: number, dy: number, dw: number, dh: number): void;
  drawImage(image: HTMLImageElement | HTMLCanvasElement, sx: number, sy: number, sw: number, sh: number,
    dx: number, dy: number, dw: number, dh: number): void;
  drawImage(image: HTMLImageElement | HTMLCanvasElement, a: number, b: number, c?: number, d?: number,
    e?: number, f?: number, g?: number, h?: number): void {
    const source = image as unknown as {
      decodedImageId?: () => number; naturalWidth?: number; naturalHeight?: number;
      width?: number; height?: number; getContext?: (kind: "2d") => CanvasRenderingContext2D | null;
    };
    const isImage = typeof source.decodedImageId === "function";
    const srcW = isImage ? (source.naturalWidth ?? 0) : (source.width ?? 0);
    const srcH = isImage ? (source.naturalHeight ?? 0) : (source.height ?? 0);
    let sx = 0, sy = 0, sw = srcW, sh = srcH, dx = 0, dy = 0, dw = srcW, dh = srcH;
    if (h === undefined) {
      // drawImage(image, dx, dy) or drawImage(image, dx, dy, dw, dh).
      if (d === undefined) { dw = srcW; dh = srcH; } else { dw = c ?? srcW; dh = d ?? srcH; }
      dx = a; dy = b;
    } else {
      sx = a; sy = b; sw = c ?? srcW; sh = d ?? srcH; dx = e ?? 0; dy = f ?? 0; dw = g ?? 0; dh = h ?? 0;
    }
    if (!(dw > 0) || !(dh > 0) || !(sw > 0) || !(sh > 0)) return;
    if (isImage) {
      const id = source.decodedImageId!();
      if (id >= 0) hostCanvasDrawImage(this.hostId, id, dx, dy, dw, dh, sx, sy, sw, sh, 1);
      this.touched();
      return;
    }
    // A canvas source is blitted from its own bitmap by the host.
    const from = source.getContext === undefined ? null : source.getContext("2d");
    if (from === null) return;
    hostCanvasDrawCanvas(this.hostId, from.hostId, dx, dy, dw, dh, sx, sy, sw, sh, 1);
    this.touched();
  }

  /** Writes pixels into the bitmap at (dx, dy), device pixels, replacing what is there: the
   *  transform, the clip and globalAlpha don't apply, as a browser's putImageData doesn't either.
   *  The dirty rect picks the part of the image to write, in the image's own coordinates; a
   *  negative width or height turns it around its origin, as Chrome does. */
  putImageData(data: ImageData, dx: number, dy: number, dirtyX: number = 0, dirtyY: number = 0,
    dirtyWidth: number = data.width, dirtyHeight: number = data.height): void {
    if (!(data instanceof ImageData)) throw new TypeError("TypeError: putImageData needs an ImageData");
    const destX = enforceLong(dx), destY = enforceLong(dy);
    let x = enforceLong(dirtyX), y = enforceLong(dirtyY);
    let w = enforceLong(dirtyWidth), h = enforceLong(dirtyHeight);
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (x + w > data.width) w = data.width - x;
    if (y + h > data.height) h = data.height - y;
    if (w <= 0 || h <= 0) return;
    if (data.colorSpace === "srgb") {
      // The image's own bytes go across as they are; the host premultiplies them.
      hostCanvasPutImageData(this.hostId, destX, destY, data.width, x, y, w, h, bytesView(data.data));
    } else {
      // A color-managed ImageData is converted into the bitmap's sRGB first.
      const pixels = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
          const from = ((row + y) * data.width + (col + x)) * 4;
          const to = (row * w + col) * 4;
          pixels[to] = data.data[from];
          pixels[to + 1] = data.data[from + 1];
          pixels[to + 2] = data.data[from + 2];
          pixels[to + 3] = data.data[from + 3];
        }
      }
      convertToSrgb(pixels, data.colorSpace);
      hostCanvasPutImageData(this.hostId, destX + x, destY + y, w, 0, 0, w, h, bytesView(pixels));
    }
    this.touched();
  }

  // --- Text ----------------------------------------------------------------

  private textWidth(text: string): number {
    return hostMeasureText(text, this.fontSize, this.fontKey, 0, 0);
  }

  measureText(text: string): TextMetrics {
    let m: number[] = [0, 0, 0, 0, 0, 0, 0];
    hostTextMetrics(text, this.fontSize, this.fontKey, 0, 0, (bytes) => { m = unpackMetrics(bytes); });
    return new TextMetrics(m, this.fontSize);
  }

  private alignOffset(width: number): number {
    if (this.textAlign === "center") return -width / 2;
    if (this.textAlign === "right" || this.textAlign === "end") return -width;
    return 0;
  }

  private baselineOffset(): number {
    const ascent = hostFontAscent(this.fontSize, this.fontKey);
    const descent = hostFontDescent(this.fontSize, this.fontKey);
    if (this.textBaseline === "top" || this.textBaseline === "hanging") return ascent;
    if (this.textBaseline === "middle") return (ascent - descent) / 2;
    if (this.textBaseline === "bottom" || this.textBaseline === "ideographic") return -descent;
    return 0;
  }

  fillText(text: string, x: number, y: number, maxWidth: number = 0): void {
    this.syncGradients();
    const tx = x + this.alignOffset(this.textWidth(text));
    hostCanvasFillText(text, this.hostId, tx, y + this.baselineOffset(), maxWidth);
    this.touched();
  }
  strokeText(text: string, x: number, y: number, maxWidth: number = 0): void {
    this.syncGradients();
    const tx = x + this.alignOffset(this.textWidth(text));
    hostCanvasStrokeText(text, this.hostId, tx, y + this.baselineOffset(), maxWidth);
    this.touched();
  }

  // --- Gradients -----------------------------------------------------------

  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradient {
    return new CanvasGradient(0, [x0, y0, x1, y1]);
  }
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): CanvasGradient {
    return new CanvasGradient(1, [x0, y0, Math.max(0, r0), x1, y1, Math.max(0, r1)]);
  }
}

/** Turns a canvas's pixel dimensions into the host-side bitmap of a new context. */
export function createContext(width: number, height: number): CanvasRenderingContext2D {
  return new CanvasRenderingContext2D(width, height);
}
