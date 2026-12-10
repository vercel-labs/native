// `background-clip: text` (and its `-webkit-` spelling): a background painted inside the glyphs.
//
// A layer whose clip box is `text` is cut to the element's own text: only the pixels the glyphs
// cover show any of the colour, gradient or image, so `color: transparent` leaves the text itself
// outlined by its background — the gradient-text pattern Tailwind spells `bg-clip-text` plus
// `text-transparent`.
//
// The host's mask layer is the stencil this needs. Painting a mask opens two bitmaps: what is
// recorded up to hostMaskSplit is the mask image, and what follows up to hostMaskPop is the
// content, which keeps as much of its alpha as the mask holds at each pixel. So the glyphs are
// drawn first, in an opaque colour (the colour is the text's, which may be transparent), and the
// text-clipped background layers are painted as the mask's content: every pixel outside a glyph
// comes out transparent, and the inside keeps the layer exactly as it would have painted it.
//
// Everything here measures the box in the page space the background is painted in, the same space
// paint.ts's own text painting uses, so a layer arrives at the glyphs in the place, size and
// orientation the element laid them out with.

import * as P from "../shared/props.ts";
import { Element, FRAG_TEXT, document } from "./dom.ts";
import type { Node } from "./dom.ts";
import { backgroundClipBox, backgroundClipRadii, bg, boxRect, field, hasTextClip, paintBackgroundImages,
  rowOf, scrollsWithContents } from "./background.ts";
import { isScroller } from "./layout/box-model.ts";
import { noteScrollRepaints } from "./compositor.ts";
import { fontKey, isRtl, lastLineAlign, lineAlign, lineHeightPx } from "./style.ts";
import { letterSpacingPx, wordSpacingPx, textWidth } from "./layout.ts";
import { trailingSeparators, itemTextSpacing } from "./layout/inline.ts";
import { hostClipPop, hostClipPush, hostClipPushRound, hostFillRect, hostFillRoundRect, hostMaskPop, hostMaskPush, hostMaskSplit, hostText } from "./host.ts";
import { insetRadii, rounded } from "./radius.ts";
import type { Radii } from "./radius.ts";

/** The colour the glyph stencil is drawn in: the mask reads only its alpha, so it is opaque. */
const STENCIL = 0xffffffff;

/** The clip box of one image layer, cycling the list the way the layer algorithm does. */
function layerClip(el: Node, layer: number): number {
  const clips = rowOf(el, P.P_BACKGROUND_CLIP, bg.clips, P.BG_CLIP);
  return field(clips, layer, 0, 1);
}

/** The number of image layers; a background with no image still has its colour's one layer. */
function layerCount(el: Node): number {
  const images = rowOf(el, P.P_BACKGROUND_IMAGE, bg.images, P.BG_IMAGE);
  return images === null || images.length === 0 ? 1 : images.length;
}

/** The clip box of the background colour, which is painted as the bottom-most layer. */
function colourClip(el: Node): number {
  return layerClip(el, layerCount(el) - 1);
}

/** Whether any of the element's layers asks to be painted inside its text. */
export function hasBackgroundClipText(el: Node): boolean {
  return hasTextClip(el);
}

function alpha(color: number): number {
  return color % 256;
}

/** A colour at the opacity a box is painted with, as paint.ts composes them. */
function withOpacity(color: number, opacity: number): number {
  if (opacity >= 1) return color;
  const a = Math.round((color % 256) * opacity);
  return color - (color % 256) + a;
}

/** Fills a rounded rect, as paint.ts's own painter does. */
function fillRoundRect(x: number, y: number, w: number, h: number, r: Radii, color: number): void {
  if (!rounded(r)) {
    hostFillRect(x, y, w, h, 0, color);
    return;
  }
  hostFillRoundRect(x, y, w, h, r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], color);
}

/**
 * Paints the element's text into the mask that is open, in an opaque colour: the element's own
 * lines, aligned and indented as paint.ts draws them, and then every text run of its inline
 * content, which carries the position and font its own style gave it. Text the box does not draw
 * — a hidden box, a zero font size, a vertical writing mode this pass does not turn — leaves no
 * stencil, so its background stays unpainted, as the glyphs it clips to are.
 */
function paintGlyphStencil(el: Node, x: number, y: number): void {
  const vturn = el.vtext !== 0;
  if (!vturn && el.sv[P.P_VISIBILITY] === P.VIS_VISIBLE && el.lines.length > 0 && el.sv[P.P_FONT_SIZE] > 0) {
    const lh = lineHeightPx(el);
    const left = x + el.contentX;
    const align = lineAlign(el);
    const alignLast = lastLineAlign(el);
    const rtl = isRtl(el);
    const size = el.sv[P.P_FONT_SIZE];
    const key = fontKey(el);
    const letter = letterSpacingPx(el);
    const word = wordSpacingPx(el);
    let ty = y + el.contentY;
    if (el.tagName === "BUTTON") ty += Math.max(0, (el.contentH - el.lines.length * lh) / 2);
    for (let i = 0; i < el.lines.length; i++) {
      const line = el.lines[i];
      const first = i === 0;
      const ind = first ? el.textIndent : 0;
      const availW = el.contentW - ind;
      const base = rtl ? left : left + ind;
      // The separators a wrapped or broken line ends with hang past its edge, so they take no
      // room in the centring or the end alignment.
      const hangs = i < el.lines.length - 1 || el.lineForced[i] === 1;
      const trail = hangs ? trailingSeparators(line) : 0;
      const trailW = trail > 0 ? textWidth(el, line.slice(line.length - trail)) : 0;
      const lineW = el.lineWidths[i] - trailW;
      const lastLine = i === el.lines.length - 1 || el.lineForced[i] === 1;
      const now = alignLast >= 0 && lastLine ? alignLast
        : lastLine && align === P.T_JUSTIFY ? (rtl ? P.T_RIGHT : P.T_LEFT) : align;
      let tx = base;
      if (now === P.T_CENTER) tx = base + (availW - lineW) / 2;
      else if (now === P.T_RIGHT) tx = base + availW - lineW;
      // A justified line spreads its spare room over its words and letters, and the separators
      // that end it hang past its edge taking none of that room, the way paint.ts draws it.
      const extraWord = el.lineExtraWord[i] ?? 0;
      const extraLetter = el.lineExtraLetter[i] ?? 0;
      const spacing = letter + extraLetter;
      const wordSpacing = word + extraWord;
      const hang = extraWord !== 0 || extraLetter !== 0 ? trailingSeparators(line) : 0;
      if (hang > 0) {
        const cut = line.length - hang;
        const head = line.slice(0, cut);
        if (cut > 0) hostText(head, tx, ty, lh, size, key, STENCIL, spacing, wordSpacing, 0, 0);
        const [sep, chars] = itemTextSpacing(head);
        hostText(line.slice(cut), tx + textWidth(el, head) + sep * extraWord + chars * extraLetter,
          ty, lh, size, key, STENCIL, spacing, word, 0, 0);
      } else {
        hostText(line, tx, ty, lh, size, key, STENCIL, spacing, wordSpacing, 0, 0);
      }
      ty += lh;
    }
  }
  // A vertical box's content is painted through a quarter turn, which this pass does not open:
  // its glyphs would land in the wrong place, so they are left out rather than misplaced.
  if (vturn) return;
  for (let i = 0; i < el.fragKind.length; i++) {
    if (el.fragKind[i] !== FRAG_TEXT || el.fragLine[i] < 0) continue;
    const style = el.fragStyle[i];
    if (style.sv[P.P_VISIBILITY] !== P.VIS_VISIBLE) continue;
    // A zero font size draws no glyph (the host clamps the size it is given), so it is no part of
    // the stencil either.
    if (style.sv[P.P_FONT_SIZE] <= 0) continue;
    // A justified line spreads its spare room over the words and letters of the runs that opt in,
    // so the glyphs land where the run the line draws puts them.
    const justifies = style.sv[P.P_TEXT_JUSTIFY] !== P.TJUST_NONE;
    const extraWord = justifies ? el.lineExtraWord[el.fragLine[i]] ?? 0 : 0;
    const extraLetter = justifies ? el.lineExtraLetter[el.fragLine[i]] ?? 0 : 0;
    hostText(el.fragText[i], x + el.fragX[i], y + el.fragTop[i], lineHeightPx(style), style.sv[P.P_FONT_SIZE],
      fontKey(style), STENCIL, letterSpacingPx(style) + extraLetter, wordSpacingPx(style) + extraWord, 0, 0);
  }
}

/**
 * The glyph stencil of a box whose text may be scrolled. A scroll container paints its content,
 * its own lines included, moved by (-scrollX, -scrollY) and cut to its padding box (see paint.ts's
 * scroll transform), so the stencil is drawn the same way: the text-clipped layers then show
 * through the glyphs where the scrolled text is, while the layers themselves stay put, as a
 * `scroll`-attached background does. (x, y, w, h) is the border box and `radii` its corners. The
 * background is painted outside the scroll transform the compositor moves, so a scroll of such a
 * box paints it again rather than compositing the content alone.
 */
function paintScrolledGlyphStencil(el: Node, x: number, y: number, w: number, h: number, radii: Radii): void {
  const root = el instanceof Element && el === document.documentElement;
  if (!root && !(el instanceof Element && isScroller(el))) {
    paintGlyphStencil(el, x, y);
    return;
  }
  noteScrollRepaints(el);
  // The root's scroll moves the whole page, which the viewport clips; any other scroller clips
  // its content to its padding box, rounded with the border's curve inset by the border widths:
  // the edge paint.ts clips the scroller's own text to, so a bordered, rounded scroller cuts the
  // glyph ink at its corners exactly where it cuts the text.
  const clip = !root;
  if (clip) {
    const pad = boxRect(el, x, y, w, h, P.BX_PADDING);
    const r = insetRadii(radii, pad[0] - x, pad[1] - y, x + w - pad[0] - pad[2], y + h - pad[1] - pad[3]);
    if (rounded(r)) {
      hostClipPushRound(el.serial, P.PK_CLIP_RECT, pad[0], pad[1], pad[2], pad[3], r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7]);
    } else {
      hostClipPush(el.serial, P.PK_CLIP_RECT, pad[0], pad[1], pad[2], pad[3], 0);
    }
  }
  paintGlyphStencil(el, x - el.scrollX, y - el.scrollY);
  if (clip) hostClipPop();
}

/** Whether `fragStyle` draws inside `style`, which is an inline box in `container`'s content. */
function insideStyle(container: Node, style: Node, fragStyle: Node): boolean {
  for (let n: Node | null = fragStyle; n !== null && n !== container; n = n.parentElement) {
    if (n === style) return true;
  }
  return false;
}

/**
 * Paints the text runs `container`'s formatting context holds on `line` inside the inline box
 * `style`, into the mask that is open. (ox, oy) is the formatting context's own origin, the one
 * its fragments are placed against, and `bsign` the direction its block axis runs: the glyphs
 * land exactly where paint.ts draws the runs, whichever piece of the box this is.
 */
function paintInlineGlyphStencil(container: Node, style: Node, line: number, ox: number, oy: number,
  bsign: number): void {
  for (let i = 0; i < container.fragKind.length; i++) {
    if (container.fragKind[i] !== FRAG_TEXT || container.fragLine[i] !== line) continue;
    const run = container.fragStyle[i];
    if (!insideStyle(container, style, run)) continue;
    if (run.sv[P.P_VISIBILITY] !== P.VIS_VISIBLE || run.sv[P.P_FONT_SIZE] <= 0) continue;
    const lh = lineHeightPx(run);
    const top = bsign > 0 ? oy + container.fragTop[i] : oy - container.fragTop[i] - lh;
    const justifies = run.sv[P.P_TEXT_JUSTIFY] !== P.TJUST_NONE;
    const extraWord = justifies ? container.lineExtraWord[line] ?? 0 : 0;
    const extraLetter = justifies ? container.lineExtraLetter[line] ?? 0 : 0;
    hostText(container.fragText[i], ox + container.fragX[i], top, lh, run.sv[P.P_FONT_SIZE], fontKey(run), STENCIL,
      letterSpacingPx(run) + extraLetter, wordSpacingPx(run) + extraWord, 0, 0);
  }
}

/**
 * Paints every layer of `el`'s background in CSS's bottom-to-top order: the colour first, then
 * the image layers from the last listed to the first. Each run of neighbouring layers clipped to
 * the text is painted through one glyph stencil (drawn by `stencil` over the mask rect), in its
 * own place in that order, so a lower layer clipped to a box never covers an upper one clipped to
 * the text, and the other way round. `ordinaryColour` paints a colour clipped to a box, and
 * `ordinaryLayers` the image layers in [lo, hi] that are clipped to a box; either is null when
 * that part is not this pass's to paint.
 */
function paintLayersInOrder(el: Node, x: number, y: number, w: number, h: number, radii: Radii,
  opacity: number, stencil: () => void, ordinaryColour: (() => void) | null,
  ordinaryLayers: ((lo: number, hi: number) => void) | null): void {
  const images = rowOf(el, P.P_BACKGROUND_IMAGE, bg.images, P.BG_IMAGE);
  const count = images === null ? 0 : images.length;
  const color = el.sv[P.P_BACKGROUND_COLOR];
  let open = false;
  const openMask = (): void => {
    if (open) return;
    hostMaskPush(el.serial, P.PK_MASK, x, y, w, h);
    stencil();
    hostMaskSplit();
    open = true;
  };
  const closeMask = (): void => {
    if (!open) return;
    hostMaskPop();
    open = false;
  };
  if (alpha(color) > 0) {
    // The colour is the bottom layer and takes the clip of the last image layer: inside the
    // stencil it fills the whole painting area and is cut to the glyphs.
    if (colourClip(el) === P.BX_TEXT) {
      openMask();
      fillRoundRect(x, y, w, h, radii, withOpacity(color, opacity));
    } else if (ordinaryColour !== null) {
      ordinaryColour();
    }
  }
  let layer = count - 1;
  while (layer >= 0) {
    const text = layerClip(el, layer) === P.BX_TEXT;
    let lo = layer;
    while (lo > 0 && (layerClip(el, lo - 1) === P.BX_TEXT) === text) lo--;
    const hi = layer;
    if (text) {
      openMask();
      paintBackgroundImages(el, x, y, w, h, radii, opacity, (l) => l >= lo && l <= hi);
    } else {
      closeMask();
      if (ordinaryLayers !== null) ordinaryLayers(lo, hi);
    }
    layer = lo - 1;
  }
  closeMask();
}

/**
 * Paints an inline box's background when some of its layers are clipped to its own text: the
 * glyphs are the text runs its formatting context holds on this line, whose style sits inside the
 * box. (ox, oy) is the formatting context's origin and `bsign` its block direction, the frame the
 * runs are placed in; (x, y, w, h) is this line's piece of the box. Returns true when the
 * background is painted, so the caller paints none of its own.
 */
export function paintInlineBackgroundClipText(container: Node, style: Node, line: number,
  ox: number, oy: number, bsign: number,
  x: number, y: number, w: number, h: number, radii: Radii, opacity: number): boolean {
  if (!hasBackgroundClipText(style)) return false;
  const color = style.sv[P.P_BACKGROUND_COLOR];
  paintLayersInOrder(style, x, y, w, h, radii, opacity,
    () => paintInlineGlyphStencil(container, style, line, ox, oy, bsign),
    // An inline box's background fills its pieces: there is no scrolled strip to place here.
    () => fillRoundRect(x, y, w, h, radii, withOpacity(color, opacity)),
    (lo, hi) => paintBackgroundImages(style, x, y, w, h, radii, opacity, (l, clip) => l >= lo && l <= hi && clip !== P.BX_TEXT));
  return true;
}

/**
 * Paints a box's background when some of its layers are clipped to the text, and returns true:
 * every layer paints in its place in the stack, the text-clipped ones inside the glyphs' mask, so
 * the caller has nothing left to paint. Returns false, painting nothing, when no layer names
 * `text` and the ordinary background path should run instead.
 */
export function paintBackgroundClipText(el: Node, x: number, y: number, w: number, h: number,
  radii: Radii, opacity: number): boolean {
  if (!hasBackgroundClipText(el)) return false;
  const color = el.sv[P.P_BACKGROUND_COLOR];
  paintLayersInOrder(el, x, y, w, h, radii, opacity, () => paintScrolledGlyphStencil(el, x, y, w, h, radii), () => {
    const cr = backgroundClipBox(el, x, y, w, h);
    const rr = backgroundClipRadii(el, radii);
    // A colour that scrolls with its element's contents fills a strip that reaches past the
    // padding box's curve, so the scrollport's rounded shape clips it instead (see paint.ts).
    if (rounded(rr) && el instanceof Element && scrollsWithContents(el)) {
      const pad = boxRect(el, x, y, w, h, P.BX_PADDING);
      hostClipPush(el.serial, P.PK_CLIP_RECT, cr[0], cr[1], cr[2], cr[3], 0);
      fillRoundRect(pad[0], pad[1], pad[2], pad[3], rr, withOpacity(color, opacity));
      hostClipPop();
    } else {
      fillRoundRect(cr[0], cr[1], cr[2], cr[3], rr, withOpacity(color, opacity));
    }
  }, (lo, hi) => paintBackgroundImages(el, x, y, w, h, radii, opacity, (l, clip) => l >= lo && l <= hi && clip !== P.BX_TEXT));
  return true;
}

/**
 * Whether the colour of the element whose background becomes the canvas's is clipped to its text:
 * then the colour shows only through that element's glyphs and never as the canvas's own fill.
 */
export function canvasColourClipsText(el: Node): boolean {
  return alpha(el.sv[P.P_BACKGROUND_COLOR]) > 0 && colourClip(el) === P.BX_TEXT;
}

/**
 * Paints the text-clipped layers of the element that became the canvas's, inside the element's own
 * glyphs, (x, y, w, h) being its border box. The layers clipped to a box are the canvas's: they
 * and the colour are already painted over the whole canvas, below the root stacking context and
 * so below a negative z-index child too (see paint.ts's paintCanvasImages call), and this pass
 * paints none of them. Returns false, painting nothing, when no layer names `text`.
 */
export function paintCanvasBackgroundClipText(el: Node, x: number, y: number, w: number, h: number,
  radii: Radii, opacity: number): boolean {
  if (!hasBackgroundClipText(el)) return false;
  paintLayersInOrder(el, x, y, w, h, radii, opacity, () => paintScrolledGlyphStencil(el, x, y, w, h, radii), null, null);
  return true;
}
