// Out-of-flow boxes: absolute and fixed positioning against their containing blocks.

import * as P from "../../shared/props.ts";
import { Node, document, boxKids, isInTopLayer } from "../dom.ts";
import { fitHeight, layoutBox } from "./box.ts";
import { aspectRatio, aspectW, borderBottom, borderLeft, borderRight, borderTop, boundedRatioH, clampH, clampOrthoWidth, clampW, clipsX, clipsY, display, inlineMirrored, intrinsicBoxW, isIntrinsicSize, isOutOfFlow, isReplaced, len, lenPhys, padH, padV, place, sizeUnit, specH, specW, stretchFill, viewport, zeroIfNaN, allChildren } from "./box-model.ts";
import { contentMaxWidth, contentMinWidth, maxContentWidth } from "./text.ts";
import { isRtl, isVerticalText, lineHeightPx, usedWritingMode } from "../style.ts";
import { hasTransform, pageMatrix } from "../transform.ts";
import { LAYER_FILTER, LAYER_TRANSFORM, willChangeBits } from "../layers.ts";
import { mul } from "../../shared/css/transforms.ts";
import type { Matrix } from "../../shared/css/transforms.ts";
import { hasFilterContext } from "../filters.ts";
import { hasClipPath } from "../clip.ts";
import { hasMask } from "../mask.ts";

// ---------------------------------------------------------------------------
// Out-of-flow boxes
//
// Absolute and fixed boxes are laid out once the rest of the tree has its final geometry: their
// containing block is the padding box of the nearest positioned ancestor (the viewport for fixed
// boxes and for boxes with no positioned ancestor), which only exists then.

/**
 * The containing block of an out-of-flow box, or null for the initial containing block. A
 * transformed box is a containing block for all its descendants, positioned or fixed, as though
 * it had been positioned itself; a filtered one is too (CSS Filter Effects), and so is one
 * clipped to a shape or masked (CSS Masking: clip-path and mask-image both make the box a
 * containing block for its out-of-flow descendants).
 */
/**
 * Whether a will-change of a containing-block property makes the box one now, before the property
 * has a value (CSS Will Change 1, 2). The root element never becomes one this way, and transform
 * only does on a box a transform applies to: a non-replaced inline box is not one.
 */
function willChangeContainingBlock(el: Node): boolean {
  const bits = willChangeBits(el);
  if (el === document.documentElement) return false;
  if ((bits & LAYER_FILTER) !== 0) return true;
  return (bits & LAYER_TRANSFORM) !== 0 && (display(el) !== P.D_INLINE || isReplaced(el));
}

export function containingBlock(el: Node): Node | null {
  // An element in the top layer sits in the viewport whatever its ancestors are: a transformed,
  // filtered, clipped or masked ancestor does not place it, as in a browser.
  if (isInTopLayer(el)) return null;
  const fixed = el.sv[P.P_POSITION] === P.POS_FIXED;
  let a = el.parentElement;
  while (a !== null) {
    if (hasTransform(a) || hasFilterContext(a) || hasClipPath(a) || hasMask(a) ||
      willChangeContainingBlock(a) ||
      a.sv[P.P_PERSPECTIVE] >= 0 || a.sv[P.P_BACKFACE_VISIBILITY] === P.BFV_HIDDEN ||
      (a.sv[P.P_CONTAIN] & P.CONTAIN_LAYOUT) !== 0) return a;
    if (!fixed && a.sv[P.P_POSITION] !== P.POS_STATIC) return a;
    a = a.parentElement;
  }
  return null;
}

// The inline box a split inline element forms is the bounding box of its fragments, as the
// padding box of its first and last fragments (CSS 2.1 10.1). These carry the box found for the
// containing block, in the border box coordinates of the block container that holds the
// fragments, and that container.
let inlineBoxX = 0;
let inlineBoxY = 0;
let inlineBoxW = 0;
let inlineBoxH = 0;
let inlineBoxContainer: Node | null = null;

/**
 * Finds the inline box `el` generates: the union of the fragments it owns in the block container
 * around it. Returns false when it generates no fragment (an empty inline still gets its two
 * edges, so this only happens outside any line box).
 */
function findInlineBox(el: Node): boolean {
  for (let c = el.parentElement; c !== null; c = c.parentElement) {
    let left = NaN;
    let top = NaN;
    let right = NaN;
    let bottom = NaN;
    for (let i = 0; i < c.fragStyle.length; i++) {
      if (c.fragStyle[i] !== el) continue;
      const x = c.fragX[i];
      const t = c.fragTop[i];
      const r = x + c.fragW[i];
      const b = t + lineHeightPx(el);
      if (Number.isNaN(left) || x < left) left = x;
      if (Number.isNaN(top) || t < top) top = t;
      if (Number.isNaN(right) || r > right) right = r;
      if (Number.isNaN(bottom) || b > bottom) bottom = b;
    }
    if (!Number.isNaN(left)) {
      // Fragments start at the inline's content edge; the padding box reaches back over its
      // padding. Padding percentages resolve against the block container's content width.
      const basis = c.contentW;
      const pl = zeroIfNaN(len(el, P.P_PADDING_LEFT, basis));
      const pr = zeroIfNaN(len(el, P.P_PADDING_RIGHT, basis));
      const pt = zeroIfNaN(len(el, P.P_PADDING_TOP, basis));
      const pb = zeroIfNaN(len(el, P.P_PADDING_BOTTOM, basis));
      inlineBoxX = left - pl;
      inlineBoxY = top - pt;
      inlineBoxW = right - left + pl + pr;
      inlineBoxH = bottom - top + pt + pb;
      inlineBoxContainer = c;
      return true;
    }
  }
  return false;
}

/**
 * Sum of x (or y) from the element's parent up to, but not including, `stop`. A null stop sums
 * all the way through the root, whose own x/y place it in the viewport.
 */
function chainOffset(el: Node, stop: Node | null, horizontal: boolean): number {
  let s = 0;
  let a = el.parentElement;
  while (a !== null && a !== stop) {
    s += horizontal ? a.x : a.y;
    a = a.parentElement;
  }
  return s;
}

/**
 * The border-box width `width: stretch` asks for in a turned frame: the block axis filled, less the
 * `%` margins that fill nets out, which measure the containing block's inline size down the page
 * (CSS Writing Modes 3 §§7.2-7.3) rather than the width they are taken off. The fill is the
 * inset-modified containing block's (CSS Sizing 4 §5, Position 3): a definite `left` or `right`
 * moves it in, an auto start inset takes the static position, and an auto end inset the block edge,
 * exactly as the horizontal path below resolves the same value.
 */
function orthoStretchWidth(el: Node, cbW: number, cbH: number, staticBlock: number): number {
  return stretchFill(el, true, orthoBlockAvail(el, cbW, staticBlock), cbH);
}

/**
 * The width of the inset-modified containing block in a turned frame, floored at zero before any
 * margin is taken off it (CSS Position 3 §3.5.1), so crossed insets leave negative margins room.
 */
function orthoBlockAvail(el: Node, cbW: number, staticBlock: number): number {
  const left = lenPhys(el, P.P_LEFT, cbW);
  const right = lenPhys(el, P.P_RIGHT, cbW);
  const start = !Number.isNaN(left) ? left : !Number.isNaN(right) ? 0 : staticBlock;
  return Math.max(0, cbW - start - (Number.isNaN(right) ? 0 : right));
}

// ---------------------------------------------------------------------------
// Self-alignment of absolutely positioned boxes (CSS Box Alignment 3 §§6.1-6.2, CSS Position 3
// §§3.5, 4.1-4.3)
//
// `justify-self` aligns along the containing block's inline axis and `align-self` along its block
// axis, so which property drives a physical axis depends on the containing block's writing mode.
// The value is resolved once per physical axis into a packed code: the low bits say where the
// margin box goes (or that the value is `normal`), the flags carry whether the containing block's
// start edge is the axis's high side and which overflow alignment was asked for.

const SA_NORMAL = 0;
const SA_LOW = 1; // the physical left or top edge
const SA_HIGH = 2; // the physical right or bottom edge
const SA_CENTER = 3;
const SA_POS = 3;
const SA_STRETCH = 4; // `stretch`: sized to fill, placed at its fallback (start) when it doesn't
const SA_CB_START_HIGH = 8;
const SA_SAFE = 16;
const SA_UNSAFE = 32;

/**
 * The self-alignment that applies to an absolutely positioned box along one physical axis
 * (`horizontal` for x). `auto` behaves as `normal` when placing an absolutely positioned box (CSS
 * Box Alignment 3 §6.1); `flex-start`/`flex-end` are `start`/`end` outside a flex container;
 * `self-start`/`self-end` name the box's own edges, which the containing block's writing mode may
 * put on the other side; `left`/`right` are line-left/line-right in the inline axis and `start` in
 * the block axis; a baseline position takes its fallback, `safe self-start` for `first baseline` and
 * `safe self-end` for `last baseline` (§4.2), which are the box's own edges as well, so a box
 * running the other way from its containing block still starts from its own side; `stretch` falls
 * back to `flex-start` where it can't fill (§6.1).
 */
function absSelfAlign(el: Node, cbEl: Node, horizontal: boolean, turnedCb: boolean, cbRl: boolean,
  cbInlineMirrored: boolean): number {
  // A horizontal containing block runs its inline axis across the page; a turned one down it.
  const inlineAxis = horizontal !== turnedCb;
  const prop = inlineAxis ? P.P_JUSTIFY_SELF : P.P_ALIGN_SELF;
  const v = el.sv[prop];
  if (v === P.A_AUTO || v === P.A_NORMAL) return SA_NORMAL;
  const u = el.su[prop];
  // The containing block's start edge on this axis.
  const cbStartHigh = horizontal
    ? (turnedCb ? cbRl : isRtl(cbEl))
    : (turnedCb && cbInlineMirrored);
  // The box's own start edge on this axis, in its own writing mode.
  let selfStartHigh: boolean;
  if (!isVerticalText(el)) selfStartHigh = horizontal ? isRtl(el) : false;
  else if (horizontal) {
    const wm = usedWritingMode(el);
    selfStartHigh = wm !== P.WM_VERTICAL_LR && wm !== P.WM_SIDEWAYS_LR;
  } else selfStartHigh = inlineMirrored(el);
  let pos: number;
  let flags = (cbStartHigh ? SA_CB_START_HIGH : 0) |
    (u === P.U_SAFE ? SA_SAFE : u === P.U_UNSAFE ? SA_UNSAFE : 0);
  const start = cbStartHigh ? SA_HIGH : SA_LOW;
  const end = cbStartHigh ? SA_LOW : SA_HIGH;
  switch (v) {
    case P.A_STRETCH: pos = start; flags |= SA_STRETCH; break;
    case P.A_CENTER: pos = SA_CENTER; break;
    case P.A_START: case P.A_FLEX_START: pos = start; break;
    case P.A_END: case P.A_FLEX_END: pos = end; break;
    case P.A_BASELINE: pos = selfStartHigh ? SA_HIGH : SA_LOW; break;
    case P.A_LAST_BASELINE: pos = selfStartHigh ? SA_LOW : SA_HIGH; break;
    case P.A_SELF_START: pos = selfStartHigh ? SA_HIGH : SA_LOW; break;
    case P.A_SELF_END: pos = selfStartHigh ? SA_LOW : SA_HIGH; break;
    case P.A_LEFT: case P.A_RIGHT: {
      if (!inlineAxis) { pos = start; break; }
      // Line-left is the physical left on a horizontal line, and the top of a vertical one except
      // in sideways-lr, whose lines run bottom to top (CSS Writing Modes 3 §6.4).
      const lineLeftHigh = horizontal ? false : usedWritingMode(cbEl) === P.WM_SIDEWAYS_LR;
      pos = (v === P.A_LEFT) !== lineLeftHigh ? SA_LOW : SA_HIGH;
      break;
    }
    default: return SA_NORMAL;
  }
  return pos | flags;
}

/** Whether the automatic size along an axis is the stretch-fit size (CSS Position 3 §4.1). */
function absStretchFits(code: number): boolean {
  return (code & SA_POS) === SA_NORMAL || (code & SA_STRETCH) !== 0;
}

/**
 * Where the margin box of size `outer` starts when it is aligned into the inset-modified
 * containing block running from `a` to `b` in a containing block of size `cbSize` (CSS Position 3
 * §4.3). A crossed pair of insets is first brought back to an empty block by moving the weaker,
 * end-side one (§3.5.2). Without `unsafe`, a box that overflows the inset-modified containing
 * block is kept covering it and inside the overflow limit rect, the union of it and the
 * containing block, or start-aligned in that rect when it can't fit there either (CSS Box
 * Alignment 3 §4.4.1.2).
 */
function absAlignedStart(code: number, a: number, b: number, cbSize: number, outer: number): number {
  const startHigh = (code & SA_CB_START_HIGH) !== 0;
  if (b < a) {
    if (startHigh) a = b;
    else b = a;
  }
  const pos = code & SA_POS;
  const free = b - a - outer;
  let p = pos === SA_LOW ? a : pos === SA_HIGH ? a + free : a + free / 2;
  if (free >= 0 || (code & SA_UNSAFE) !== 0) return p;
  const lo = Math.min(a, 0);
  const hi = Math.max(b, cbSize);
  if (outer > hi - lo) return startHigh ? hi - outer : lo;
  // Cover the inset-modified containing block: start at or before a, end at or after b.
  const min = Math.max(b - outer, lo);
  const max = Math.min(a, hi - outer);
  if (p < min) p = min;
  if (p > max) p = max;
  return p;
}

/** Lays out and places one out-of-flow box, then the out-of-flow boxes inside it. */
export function placeOutOfFlow(el: Node): void {
  const cb = containingBlock(el);
  // An inline box is a containing block for its absolutely positioned descendants; it is the
  // padding box of the fragments it generates (CSS 2.1 10.1).
  const inlineCb = cb !== null && display(cb) === P.D_INLINE && !isReplaced(cb) && findInlineBox(cb);
  let cbW: number;
  let cbH: number;
  // A grid child placed in a definite area takes that area as its containing block, which starts
  // inside the grid's padding box (CSS Grid 9.2).
  const gridArea = cb !== null && el.gridCbValid &&
    (display(cb) === P.D_GRID || display(cb) === P.D_INLINE_GRID ||
      display(cb) === P.D_GRID_LANES || display(cb) === P.D_INLINE_GRID_LANES);
  let aox = 0;
  let aoy = 0;
  if (cb === null) {
    // The initial containing block is the viewport.
    cbW = viewport.w;
    cbH = viewport.h;
  } else if (gridArea) {
    cbW = Math.max(0, el.gridCbW);
    cbH = Math.max(0, el.gridCbH);
    aox = el.gridCbX - borderLeft(cb);
    aoy = el.gridCbY - borderTop(cb);
  } else if (inlineCb) {
    cbW = Math.max(0, inlineBoxW);
    cbH = Math.max(0, inlineBoxH);
  } else {
    cbW = Math.max(0, cb.w - borderLeft(cb) - borderRight(cb));
    cbH = Math.max(0, cb.h - borderTop(cb) - borderBottom(cb));
  }
  // Offsets are from the containing block's padding box, which starts just inside its border. An
  // inline containing block's box is where its fragments were placed, not at an ancestor's x/y.
  const padX = cb === null || inlineCb ? 0 : borderLeft(cb);
  const padY = cb === null || inlineCb ? 0 : borderTop(cb);
  const coX = inlineCb ? chainOffset(el, inlineBoxContainer, true) - inlineBoxX : chainOffset(el, cb, true);
  const coY = inlineCb ? chainOffset(el, inlineBoxContainer, false) - inlineBoxY : chainOffset(el, cb, false);
  // A vertical containing block measures its flow in its own axes (CSS Writing Modes 3 §7.1): the
  // box would go one block step across from the block-start edge — the right one in a right-to-left
  // frame — at the inline start down the page. The static positions are recorded in those axes, so
  // the two swap over. The initial containing block is the viewport, which takes the page's axes.
  const cbEl = cb !== null ? cb : document.documentElement as Node;
  // Whether the containing block's own axes run down the page: a grid area's box is measured in page
  // space, but its axes still turn with the grid's writing mode (CSS Writing Modes 3 §7.1), which a
  // grid laid out in page space leaves off its `vtext` flag.
  const cbTurned = cb !== null
    ? !inlineCb && (gridArea ? isVerticalText(cbEl) : cb.vtext !== 0)
    : isVerticalText(cbEl);
  const turnedCb = cbTurned && !gridArea;
  const cbWm = usedWritingMode(cbEl);
  const cbRl = cbTurned && cbWm !== P.WM_VERTICAL_LR && cbWm !== P.WM_SIDEWAYS_LR;
  const blockPadStart = turnedCb ? (cbRl ? borderRight(cbEl) : borderLeft(cbEl)) : padX;
  // The inline axis runs down the page in a turned frame; whether it runs up it instead is what
  // mirrors the inline start onto the bottom edge, as a right-to-left line does in every vertical
  // mode and sideways-lr does with a left-to-right one (CSS Writing Modes 3 §7.1).
  const inlineTurned = turnedCb && inlineMirrored(cbEl);
  // How far the content box's inline start lies past the padding box's, on the side the line starts
  // from — the bottom one when the line runs up the page. A block-level box that takes the static
  // position starts at that content edge, so this is its distance from the inline start. It is the
  // containing block's used bottom padding as its own layout resolved it, which a `%` measures
  // against the inline size of the containing block's containing block; re-resolving it against the
  // containing block's height here would miss that basis. Its padding box's bottom edge is one
  // bottom border inside the border box, and the content box's bottom edge its bottom padding
  // above that.
  const startInlinePad = !inlineTurned || cb === null ? 0
    : Math.max(0, cbEl.h - borderBottom(cbEl) - cbEl.contentY - cbEl.contentH);
  // Where the box would go in the flow, from the containing block's padding box. An auto offset
  // takes that place, so an auto width has only the room from there to the block's end (CSS 2.1
  // 10.3.7), which a grid area can leave larger than the area itself.
  // The static position is a flow position, so it is read in the flow's axes: the box would have
  // gone one block step from the block-start edge, and the inline start down the page. The
  // specified offsets stay physical; only where the box would have gone swaps over.
  const staticBlock = el.staticY - blockPadStart;
  const staticRelX = el.staticX + coX - padX - aox;
  const staticRelY = turnedCb ? el.staticX - padY : el.staticY + coY - padY;
  const autoL = sizeUnit(el, P.P_MARGIN_LEFT) === P.U_AUTO;
  const autoR = sizeUnit(el, P.P_MARGIN_RIGHT) === P.U_AUTO;
  let ml = zeroIfNaN(len(el, P.P_MARGIN_LEFT, cbW));
  const mr = zeroIfNaN(len(el, P.P_MARGIN_RIGHT, cbW));
  const mt = zeroIfNaN(len(el, P.P_MARGIN_TOP, cbW));
  const mb = zeroIfNaN(len(el, P.P_MARGIN_BOTTOM, cbW));
  const left = len(el, P.P_LEFT, cbW);
  const right = len(el, P.P_RIGHT, cbW);
  // A percentage offset measures the containing block's padding box, however its height was
  // reached; an auto height is its used height by the time an out-of-flow box is placed.
  const top = len(el, P.P_TOP, cbH);
  const bottom = len(el, P.P_BOTTOM, cbH);
  const hasL = !Number.isNaN(left);
  const hasR = !Number.isNaN(right);
  const hasT = !Number.isNaN(top);
  const hasB = !Number.isNaN(bottom);
  // A stretch size is the inset-modified containing block's: a definite side keeps it, an `auto`
  // start side takes the box's static position, and an `auto` end side the padding edge — so the
  // box fills from where it would have gone to the block's end (CSS Sizing 4 §5, Position 3).
  const stretchW = sizeUnit(el, P.P_WIDTH) === P.U_STRETCH;
  const stretchH = sizeUnit(el, P.P_HEIGHT) === P.U_STRETCH;

  const replaced = isReplaced(el);
  // A box in a vertical containing block has its inline axis down the page and its block axis
  // across it (CSS Writing Modes 3 §7.1), so its inline size is its height and its block size its
  // width whatever its own writing mode. The insets and margins it is placed by stay physical:
  // `top` and `bottom` pin or measure the inline size, `left` and `right` the block size. A box
  // whose own writing mode runs down the page as well lays its content out in the frame's axes and
  // layoutBox takes the inline size first; a horizontal box in that containing block keeps the
  // page's axes, where the width comes first.
  // The self-alignment along each physical axis; `normal` keeps the stretch-fit sizing and the
  // inset-and-margin placement below. It follows the containing block's own axes, which a grid area
  // still has even though its box and its offsets are measured in page space.
  const alX = absSelfAlign(el, cbEl, true, cbTurned, cbRl, cbTurned && inlineMirrored(cbEl));
  const alY = absSelfAlign(el, cbEl, false, cbTurned, cbRl, cbTurned && inlineMirrored(cbEl));
  const fillX = absStretchFits(alX);
  const fillY = absStretchFits(alY);

  el.inVtext = turnedCb && isVerticalText(el) ? 1 : 0;
  if (turnedCb) {
    const vEl = el.inVtext !== 0;
    // The stretch flags are read off the physical properties themselves: in a turned frame the
    // inline size down the page is the box's height and the block size across it its width,
    // whatever the box's own writing mode or the frame a previous placement left it in.
    const inlineStretch = el.su[P.P_HEIGHT] === P.U_STRETCH;
    const blockStretch = el.su[P.P_WIDTH] === P.U_STRETCH;
    // Percentages resolve against the containing block's own axes: its inline size for margins
    // (CSS Box 3), its width for `left` and `right`, its height for `top` and `bottom`.
    const pml = zeroIfNaN(lenPhys(el, P.P_MARGIN_LEFT, cbH));
    const pmr = zeroIfNaN(lenPhys(el, P.P_MARGIN_RIGHT, cbH));
    const pmt = zeroIfNaN(lenPhys(el, P.P_MARGIN_TOP, cbH));
    const pmb = zeroIfNaN(lenPhys(el, P.P_MARGIN_BOTTOM, cbH));
    const pLeft = lenPhys(el, P.P_LEFT, cbW);
    const pRight = lenPhys(el, P.P_RIGHT, cbW);
    const pTop = lenPhys(el, P.P_TOP, cbH);
    const pBottom = lenPhys(el, P.P_BOTTOM, cbH);
    const hL = !Number.isNaN(pLeft);
    const hR = !Number.isNaN(pRight);
    const hT = !Number.isNaN(pTop);
    const hB = !Number.isNaN(pBottom);
    // The inline size — the height — is the one asked for, the one top and bottom pin, or the
    // content's: a vertical box takes the longest line it makes, a horizontal one its content's
    // height, which layoutBox measures when it is handed no size. `%` padding measures the
    // containing block's inline size, which runs down the page here, on every side (CSS Writing
    // Modes 3 §§7.2-7.3), so that is the basis the box model is measured against whether the box
    // turns with the frame or lays its content out across it.
    let inline = vEl ? specW(el, cbH) : specH(el, cbH, cbH);
    // A stretch inline size is the inset-modified containing block's, as it is in a horizontal
    // containing block: a definite inset keeps its space, and with both insets auto the fill runs
    // from the box's static position to the padding edge (CSS Sizing 4 §5, Position 3). A line
    // running up the page starts at the content edge past the start padding, which is the distance
    // the placement below uses.
    if (inlineStretch) {
      const startInline = hT ? pTop : hB ? 0
        : inlineTurned ? (el.wasInline ? el.staticFlow : startInlinePad) : staticRelY;
      // The inset-modified size is floored at zero before the margins come off it (CSS Position 3
      // §3.5.1), so crossed insets still leave a negative margin its room.
      inline = Math.max(0, Math.max(0, cbH - startInline - (hB ? pBottom : 0)) - pmt - pmb);
    }
    // Any other self-alignment leaves the box its fit-content size (CSS Position 3 §4.1).
    if (Number.isNaN(inline) && hT && hB && !replaced && fillY) inline = Math.max(0, cbH - pTop - pBottom - pmt - pmb);
    if (vEl && Number.isNaN(inline)) inline = maxContentWidth(el, cbW, cbH);
    if (!Number.isNaN(inline)) inline = vEl ? clampW(el, inline, cbH) : clampH(el, inline, cbH, cbH);
    // The block size — the width — is the one asked for, the one left and right pin, or, for a
    // horizontal box, the room they leave. A vertical box takes the stack of lines its content
    // makes, which layoutBox measures when it is handed no block size. A horizontal box states its
    // width against the containing block's width, which is its block axis, while the padding that
    // width is made of still measures the inline size: `specW` resolved both against the width, so
    // the padding it added is moved onto the inline basis here.
    let block: number;
    if (vEl) {
      // A stretch width fills the inset-modified block axis, net of the `%` margins that fill nets
      // out, which measure the containing block's inline size down the page (CSS Writing Modes 3
      // §§7.2-7.3) rather than the width they are taken off.
      block = blockStretch
        ? Math.max(0, orthoBlockAvail(el, cbW, staticBlock) - pml - pmr)
        : specH(el, cbH, cbW);
    } else {
      // An intrinsic width is measured here rather than through specW, which reads the padding off
      // the width basis: on the inline one it is already a border-box size with that padding in it.
      // A stretch width fills the block axis net of margins that measure the inline one, so it is
      // resolved here too rather than through specW's width-basis margins.
      const u = sizeUnit(el, P.P_WIDTH);
      const intrinsic = isIntrinsicSize(u);
      const own = intrinsic ? intrinsicBoxW(el, u, cbW, cbH, NaN, true)
        : u === P.U_STRETCH ? orthoStretchWidth(el, cbW, cbH, staticBlock)
        : specW(el, cbW);
      if (Number.isNaN(own) || intrinsic || el.sv[P.P_BOX_SIZING] === P.BS_BORDER || u === P.U_STRETCH) {
        block = own;
      } else block = own + padH(el, cbH) - padH(el, cbW);
    }
    if (Number.isNaN(block) && hL && hR && !replaced && fillX) {
      block = Math.max(0, cbW - pLeft - pRight - pml - pmr);
    } else if (Number.isNaN(block) && !vEl && !replaced) {
      const start = hL ? pLeft : hR ? 0 : staticBlock;
      const avail = Math.max(0, cbW - start - (hR ? pRight : 0) - pml - pmr);
      // Shrink-to-fit is `min(max(preferred minimum, available), preferred)` (CSS 2.1 10.3.7).
      const basis = Number.isNaN(inline) ? NaN : Math.max(0, inline - padV(el, cbH));
      // The box's own `%` padding measures the containing block's inline size, which runs down the
      // page here, so both intrinsic widths are measured on that basis (see clampOrthoWidth): the
      // height handed to the measurement is the containing block's, and the box's own content
      // height goes in as the size its children's `%` heights resolve against.
      const prefMin = contentMinWidth(el, cbW, false, cbH, basis, true, false, true);
      const pref = contentMaxWidth(el, cbW, cbH, basis, true, false, true);
      block = Math.max(prefMin, Math.min(pref, avail));
    }
    if (!Number.isNaN(block)) block = vEl ? clampH(el, block, cbH, cbW) : clampOrthoWidth(el, block, cbW, cbH);
    // layoutBox measures the containing block in the frame the box is laid out in: a turned box
    // hands it the inline size first, and a horizontal box in a turned frame the inline size as
    // well, since the padding it resolves measures that size. The second basis is the frame's
    // block axis, which is the containing block's width for a turned box and its height for a
    // horizontal one. A replaced box states its `%` width and min/max width across the page, on
    // that block axis, rather than on the inline size its padding still measures, so it is handed
    // that width basis explicitly (see layoutReplaced): the two sizes can be equal, in a square
    // containing block, and the box is still orthogonal.
    layoutBox(el, cbH, vEl ? cbW : cbH, vEl ? inline : block, vEl ? block : inline, false, undefined, undefined,
      !vEl && replaced ? cbW : undefined);
    // The box is back in the page's axes, so an auto block size is the width to clamp.
    if (Number.isNaN(block)) el.w = vEl ? clampH(el, el.w, cbH, cbW) : clampOrthoWidth(el, el.w, cbW, cbH);
    el.fixedViewport = el.sv[P.P_POSITION] === P.POS_FIXED && cb === null;
    placeInFrame(el, cbW, cbH, cbRl, inlineTurned, staticBlock, staticRelY, startInlinePad, padX, padY, coX, coY,
      scrolledOf(el, cb), alX, alY);
    return;
  }
  // A box whose top and bottom say how tall it is has a definite height already, and its content's
  // percentage heights resolve against it while its width is being measured.
  let h = specH(el, cbW, cbH);
  if (stretchH) {
    const startY = hasT ? top : hasB ? 0 : staticRelY;
    h = clampH(el, Math.max(0, cbH - startY - (hasB ? bottom : 0) - mt - mb), cbW, cbH);
  }
  // An intrinsic height keyword is a definite size of its own: the offsets don't pin it to the
  // containing block, they only leave it room to be measured in (CSS Sizing 3, Position 3).
  const intrinsicH = isIntrinsicSize(el.su[P.P_HEIGHT]);
  // Only `normal` and `stretch` fill the inset-modified height; any other self-alignment leaves
  // the box its fit-content height, aligned into that block below (CSS Position 3 §§4.1, 4.3).
  const pinned = Number.isNaN(h) && hasT && hasB && !replaced && !intrinsicH && fillY
    ? Math.max(0, cbH - top - bottom - mt - mb) : NaN;
  const contentH = Number.isNaN(pinned) ? NaN : Math.max(0, pinned - padV(el, cbW));
  const basisH = Number.isNaN(h) ? contentH : Math.max(0, h - padV(el, cbW));

  // Width: a specified width wins; otherwise the offsets pin it, or it shrinks to fit. A replaced
  // box has its intrinsic size when auto, so its offsets can over-constrain the equation and the
  // overflowing end is simply ignored (as CSS does for replaced elements).
  let w = specW(el, cbW);
  if (stretchW) {
    const startX = hasL ? left : hasR ? 0 : staticRelX;
    w = clampW(el, Math.max(0, cbW - startX - (hasR ? right : 0) - ml - mr), cbW);
  }
  const specWidth = !Number.isNaN(w);
  // A table's available size can't exceed its containing block's (css-tables-3, abspos): an offset
  // that reaches outside the block doesn't give the table room to be wider than the block is.
  const table = display(el) === P.D_TABLE;
  if (!specWidth && !replaced) {
    // A table with `width: auto` is shrink-to-fit whatever its offsets say: two offsets
    // over-constrain the equation and the one at the inline end is ignored (CSS 2.1 §17.5.2,
    // §10.3.7), which is what browsers do with `position: absolute; left: 1px; right: 1px`.
    if (hasL && hasR && !table && fillX) {
      const pinned = Math.max(0, cbW - left - right - ml - mr);
      w = clampW(el, pinned, cbW);
    } else {
      const start = hasL ? left : hasR ? 0 : staticRelX;
      let avail = (cbW - start - (hasR ? right : 0) - ml - mr);
      if (table && avail > cbW) avail = cbW;
      // Shrink-to-fit is `min(max(preferred minimum, available), preferred)` (CSS 2.1 10.3.7):
      // when less room is left than the content's minimum, the box keeps its minimum, not the room.
      const prefMin = contentMinWidth(el, cbW, false, basisH);
      const pref = maxContentWidth(el, cbW, NaN, basisH);
      w = clampW(el, Math.max(prefMin, Math.min(pref, Math.max(0, avail))), cbW);
    }
  } else if (specWidth) {
    w = clampW(el, w, cbW);
  }

  // Height: the same, with the contents deciding an auto height. A box with a preferred aspect
  // ratio takes an auto width from a definite height and an auto height from the width it ends up
  // with; when both would be definite, the offsets give way and only one offset of the pair counts.
  const ratio = !replaced && aspectRatio(el) > 0;
  // A height the box measured for itself counts as definite for the offsets' margin equation.
  const specHeight = !Number.isNaN(h) || intrinsicH;
  if (ratio && !(specWidth && specHeight)) {
    if (specHeight) {
      // The height is specified: the width follows the ratio, and the offsets over-constrain it.
      // The width is still no less than the box's automatic minimum, its content's min-content
      // width, while min-width is `auto` and the box doesn't scroll.
      w = clampW(el, aspectW(el, h, cbW), cbW);
      if (el.su[P.P_MIN_WIDTH] === P.U_AUTO && !clipsX(el)) {
        w = clampW(el, Math.max(w, contentMinWidth(el, cbW, false)), cbW);
      }
    } else if (!specWidth && !Number.isNaN(boundedRatioH(el, cbW, cbH))) {
      // A max-height bounds the height, and the ratio transfers that bound to the width, which
      // the offsets then over-constrain.
      h = boundedRatioH(el, cbW, cbH) as number;
      w = clampW(el, aspectW(el, h, cbW), cbW);
      if (el.su[P.P_MIN_WIDTH] === P.U_AUTO && !clipsX(el)) {
        w = clampW(el, Math.max(w, contentMinWidth(el, cbW, false)), cbW);
      }
    } else if (!specWidth && !(hasL && hasR) && hasT && hasB && !Number.isNaN(pinned)) {
      // Only the offsets give a definite size, and it is the height: the width follows the ratio.
      h = pinned;
      w = clampW(el, aspectW(el, h, cbW), cbW);
    } else {
      // The width is definite (specified, or pinned by both offsets, or shrunk to fit): the
      // height follows the ratio.
      h = NaN;
    }
  } else if (Number.isNaN(h) && !Number.isNaN(pinned)) {
    h = pinned;
  }

  layoutBox(el, cbW, cbH, w, Number.isNaN(h) ? NaN : fitHeight(el, h, cbW, cbH), false);
  // A fixed box with no transformed ancestor is anchored to the viewport: the page's scrolling
  // moves everything else past it, so painting never adds an ancestor's scroll offset.
  el.fixedViewport = el.sv[P.P_POSITION] === P.POS_FIXED && cb === null;

  // Horizontal position within the containing block's padding box.
  let x: number;
  if (hasL && hasR && (specWidth || !fillX) && (autoL || autoR)) {
    // Both offsets are fixed and the width doesn't fill between them: auto margins take the rest
    // (margin: auto centers; CSS Position 3 §4.2).
    const spare = cbW - left - right - el.w - (autoL ? 0 : ml) - (autoR ? 0 : mr);
    if (autoL && autoR) {
      ml = spare / 2;
      x = aox + left + ml;
    } else if (autoL) x = aox + left + spare;
    else x = aox + left + ml;
  } else if (hasL && hasR && (alX & SA_POS) !== SA_NORMAL) {
    // Otherwise justify-self (align-self in a vertical containing block) aligns the margin box in
    // the inset-modified containing block (CSS Position 3 §4.3).
    x = aox + absAlignedStart(alX, left, cbW - right, cbW, el.w + ml + mr) + ml;
  } else if (hasL) x = aox + left + ml;
  else if (hasR) x = aox + cbW - right - el.w - mr;
  // static position: where the box would have gone, which the block axis measures from the
  // block-start edge — the right one in a right-to-left frame. A box in a grid area goes there
  // relative to the area's own origin, which the offsets above already carry.
  else if (turnedCb) x = cbRl ? cbW - staticBlock - el.w - mr : staticBlock + ml;
  else x = el.staticX + coX - padX + ml;

  // Vertical position. With both offsets and a specified height, auto margins take the spare, which
  // is how `inset: 0; margin: auto` centers a box in its containing block (CSS 2.1 10.6.4).
  const autoT = sizeUnit(el, P.P_MARGIN_TOP) === P.U_AUTO;
  const autoB = sizeUnit(el, P.P_MARGIN_BOTTOM) === P.U_AUTO;
  let y: number;
  if (hasT && hasB && (specHeight || !fillY) && (autoT || autoB)) {
    const spare = cbH - top - bottom - el.h - (autoT ? 0 : mt) - (autoB ? 0 : mb);
    if (autoT && autoB) y = aoy + top + spare / 2;
    else if (autoT) y = aoy + top + spare;
    else y = aoy + top + mt;
  } else if (hasT && hasB && (alY & SA_POS) !== SA_NORMAL) {
    y = aoy + absAlignedStart(alY, top, cbH - bottom, cbH, el.h + mt + mb) + mt;
  } else if (hasT) y = aoy + top + mt;
  else if (hasB) y = aoy + cbH - bottom - el.h - mb;
  else y = staticRelY + mt;

  // A fixed box is anchored to the viewport: its local position ignores the scrolling of its
  // ancestors, and painting leaves that scrolling out too (see fixedViewport). One rooted in a
  // transformed ancestor is placed in that ancestor's own space and scrolls with it.
  let scrolled = 0;
  let scrolledX = 0;
  if (el.sv[P.P_POSITION] === P.POS_FIXED && cb !== null) {
    for (let a = el.parentElement; a !== null && a !== cb; a = a.parentElement) {
      scrolled += a.scrollY;
      scrolledX += a.scrollX;
    }
  }
  el.x = padX + x - coX + scrolledX;
  el.y = padY + y - coY + scrolled;

  growOverflow(el, cb, mr, mb);
  placeNestedOutOfFlow(el);
}

/**
 * An out-of-flow box is part of the scrollable overflow of every ancestor: its margin box can
 * reach past an ancestor's content box, which grows that ancestor's scrollWidth and scrollHeight.
 * A fixed box anchored to the viewport doesn't scroll with the page, so it adds nothing.
 */
function growOverflow(el: Node, cb: Node | null, mr: number, mb: number): void {
  if (el.sv[P.P_POSITION] === P.POS_FIXED && cb === null) return;
  let ox = el.x;
  let oy = el.y;
  let a = el.parentElement;
  while (a !== null) {
    const right = ox + el.w + mr;
    const bottom = oy + el.h + mb;
    if (right > a.naturalW) a.naturalW = right;
    if (bottom > a.naturalH) a.naturalH = bottom;
    ox += a.x;
    oy += a.y;
    a = a.parentElement;
  }
}

/**
 * A transformed box draws past its layout box, and that reach is part of the scrollable overflow
 * of every ancestor (CSS Overflow 3): the corners it paints at grow its ancestors' natural size,
 * the same way an out-of-flow box's margin box does. Only the affine path is taken here; a box a
 * perspective projects keeps to its layout box for scrolling.
 *
 * The walk is bottom up and linear: each box hands its parent the reach its subtree paints in the
 * parent's own coordinates, with its own transform applied, and every box grows itself once from
 * what its children hand it. A clipping box hands on its own edge instead (what it hides cannot
 * paint outside it), a box anchored to the viewport hands on nothing, and an out-of-flow box hands
 * its reach to its containing block rather than to the boxes between.
 */
export function growTransformedOverflow(page: Node): void {
  takeBackTransformGrowth(page);
  // Reaches on their way to a containing block further up: the boxes between are not in the
  // out-of-flow box's chain, so they neither clip it nor grow by it.
  const pending = new Map<Node, number[]>();
  const route = (cb: Node | null, r: number[]): void => {
    const at = pending.get(cb === null ? page : cb);
    if (at === undefined) pending.set(cb === null ? page : cb, r.slice());
    else {
      // The entry holds the page maxima and the box, as the walk returns them: merge both.
      if (r[0] > at[0]) at[0] = r[0];
      if (r[1] > at[1]) at[1] = r[1];
      if (r[2] < at[2]) at[2] = r[2];
      if (r[3] < at[3]) at[3] = r[3];
      if (r[4] > at[4]) at[4] = r[4];
      if (r[5] > at[5]) at[5] = r[5];
    }
  };
  // Each box hands its parent two things: the right and bottom edges every box in its subtree
  // paints at, each through the transforms above it (exact: every box is transformed on its own),
  // and the bounding box of the subtree in the parent's coordinates, for the parent's own scroll
  // extents when the parent carries a transform of its own.
  // One frame of the walk, with what its box hands its parent and where in its children it is.
  interface WalkFrame {
    el: Node;
    m: Matrix | null;
    ex: number;
    ey: number;
    kids: Node[];
    at: number;
    pageX: number;
    pageY: number;
    box: number[];
    // The child being walked: its origin, and the matrix it paints through.
    cx: number;
    cy: number;
    total: Matrix | null;
  }
  // The walk is an explicit stack rather than a recursion, so a page that nests boxes deeply (a
  // chain of a thousand translated boxes is a page anyone can write) lays out without growing
  // the thread's own stack past its limit.
  const stack: WalkFrame[] = [];
  const begin = (el: Node, m: Matrix | null, ex: number, ey: number): WalkFrame => ({
    el, m, ex, ey, kids: allChildren(el), at: 0, pageX: -Infinity, pageY: -Infinity,
    box: [Infinity, Infinity, -Infinity, -Infinity], cx: 0, cy: 0, total: null,
  });
  const finish = (f: WalkFrame): number[] => {
    const { el, m, ex, ey, box } = f;
    let pageX = f.pageX;
    let pageY = f.pageY;
    const arrived = pending.get(el);
    if (arrived !== undefined) {
      pending.delete(el);
      if (arrived[0] > pageX) pageX = arrived[0];
      if (arrived[1] > pageY) pageY = arrived[1];
      unionInto(box, arrived);
    }
    // The box's own scroll extents take in what its subtree paints (CSS Overflow 3). A box with a
    // transform of its own measures the subtree in its own coordinates, so the transform it
    // carries is not part of its own scroll range.
    if (hasTransform(el) || m !== null) growReach(el, box[2], box[3], ex, ey);
    else growReach(el, pageX, pageY, ex, ey);
    // Content a clipping box hides cannot paint outside it: the boxes above see the box's edge.
    const clipX = clipsForOverflow(el, true);
    const clipY = clipsForOverflow(el, false);
    if (clipX) {
      box[0] = ex;
      box[2] = ex + el.w;
    } else {
      if (ex < box[0]) box[0] = ex;
      if (ex + el.w > box[2]) box[2] = ex + el.w;
    }
    if (clipY) {
      box[1] = ey;
      box[3] = ey + el.h;
    } else {
      if (ey < box[1]) box[1] = ey;
      if (ey + el.h > box[3]) box[3] = ey + el.h;
    }
    // The box itself is painted, and the boxes above it see it through the transforms above.
    let ownX = ex + el.w;
    let ownY = ey + el.h;
    if (m !== null) {
      const r = transformBox(m, ex, ey, ex + el.w, ey + el.h);
      ownX = r[2];
      ownY = r[3];
    }
    if (clipX) pageX = ownX;
    else if (ownX > pageX) pageX = ownX;
    if (clipY) pageY = ownY;
    else if (ownY > pageY) pageY = ownY;
    const own = hasTransform(el) ? pageMatrix(el, ex, ey) : null;
    const out = own === null ? box : transformBox(own, box[0], box[1], box[2], box[3]);
    return [pageX, pageY, out[0], out[1], out[2], out[3]];
  };
  stack.push(begin(page, null, page.x, page.y));
  while (stack.length > 0) {
    const f = stack[stack.length - 1];
    if (f.at < f.kids.length) {
      const c = f.kids[f.at++];
      if (display(c) === P.D_NONE) continue;
      const cx = f.ex + c.x;
      const cy = f.ey + c.y;
      const own = hasTransform(c) ? pageMatrix(c, cx, cy) : null;
      // The ancestors' transforms carry the box too: a translation inside a translated box
      // paints at the sum of the two, so the reach is the composed matrix, outermost last.
      const total = own === null ? f.m : f.m === null ? own : mul(own, f.m);
      f.cx = cx;
      f.cy = cy;
      f.total = total;
      stack.push(begin(c, total, cx, cy));
      continue;
    }
    const under = finish(f);
    stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    if (parent === null) continue;
    const c = f.el;
    if (under[0] === -Infinity && under[1] === -Infinity && under[4] === -Infinity) continue;
    // A fixed box anchored to the viewport scrolls with nothing: nothing it paints reaches a
    // box outside it. A transform, filter or container above it anchors it instead, and then
    // it moves with the page and does pass its reach on.
    if (isOutOfFlow(c) && c.sv[P.P_POSITION] === P.POS_FIXED && containingBlock(c) === null) continue;
    // An out-of-flow box belongs to its containing block's scroll extents, not to the boxes
    // between the two.
    const cb = isOutOfFlow(c) ? containingBlock(c) : parent.el;
    if (cb !== parent.el) {
      route(cb, under);
      continue;
    }
    if (under[0] > parent.pageX) parent.pageX = under[0];
    if (under[1] > parent.pageY) parent.pageY = under[1];
    unionInto(parent.box, under);
  }
}

/** Adds the box in `r`'s last four entries (or a child's `box`) to `into`. */
function unionInto(into: number[], r: number[]): void {
  if (r[2] < into[0]) into[0] = r[2];
  if (r[3] < into[1]) into[1] = r[3];
  if (r[4] > into[2]) into[2] = r[4];
  if (r[5] > into[3]) into[3] = r[5];
}

/** The bounding box a box from (x0, y0) to (x1, y1) paints at, through `m`. */
function transformBox(m: Matrix, x0: number, y0: number, x1: number, y1: number): number[] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [lx, ly] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) {
    const tx = m.a * lx + m.c * ly + m.e;
    const ty = m.b * lx + m.d * ly + m.f;
    if (tx < minX) minX = tx;
    if (ty < minY) minY = ty;
    if (tx > maxX) maxX = tx;
    if (ty > maxY) maxY = ty;
  }
  return [minX, minY, maxX, maxY];
}

/**
 * Undoes what the last pass added to the scroll extents. A box whose layout was reused still
 * carries it, and a translation that shrank since must not leave the larger extent behind.
 */
function takeBackTransformGrowth(root: Node): void {
  // An explicit stack, as the reach walk uses: a deeply nested page must not grow the thread's
  // own stack to the depth of its boxes (see growTransformedOverflow).
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const el = stack.pop() as Node;
    if (el.tW !== 0) {
      el.naturalW -= el.tW;
      el.tW = 0;
    }
    if (el.tH !== 0) {
      el.naturalH -= el.tH;
      el.tH = 0;
    }
    const kids = allChildren(el);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
}

/**
 * Whether a box clips what it holds on an axis, as the page's scroll extents see it. The body's
 * own overflow is the viewport's when the root's is visible (CSS Overflow 3): the body itself
 * then holds nothing back, and the page's scroll range is the one that grows.
 */
function clipsForOverflow(el: Node, x: boolean): boolean {
  // document.body is a getter that walks the root's children and compares tag and namespace
  // strings, and this runs twice for every box a page level walk visits. Only a box whose own
  // name says it is a body or a frameset can be that element, so the rest never ask.
  if (el.localName === "body" || el.localName === "frameset") {
    const root = document.documentElement;
    if (el === document.body && el.parentElement === root && (x ? !clipsX(root) : !clipsY(root))) return false;
  }
  return x ? clipsX(el) : clipsY(el);
}

/**
 * Grows a box by the reach its subtree paints, given as right and bottom edges in page
 * coordinates: `ox`/`oy` are the box's own position there. What it adds is remembered, so the
 * next pass can take it back before it measures again.
 */
function growReach(a: Node, maxX: number, maxY: number, ox: number, oy: number): void {
  // A box that a transform leaves entirely before an ancestor's start edge is in the
  // unreachable part of its overflow and grows nothing there (CSS Overflow 3).
  if (maxX - ox > 0.01 && maxX - ox > a.naturalW) {
    a.tW += maxX - ox - a.naturalW;
    a.naturalW = maxX - ox;
  }
  if (maxY - oy > 0.01) {
    // naturalH is the box's own block extent, border box and all, so the bottom border the
    // content reaches over is part of it.
    const bottom = maxY - oy + borderBottom(a);
    if (bottom > a.naturalH) {
      a.tH += bottom - a.naturalH;
      a.naturalH = bottom;
    }
  }
}

/** The scrolling of the ancestors above a fixed box, which its own position leaves out. */
function scrolledOf(el: Node, cb: Node | null): number[] {
  let scrolled = 0;
  let scrolledX = 0;
  if (el.sv[P.P_POSITION] === P.POS_FIXED && cb !== null) {
    for (let a = el.parentElement; a !== null && a !== cb; a = a.parentElement) {
      scrolled += a.scrollY;
      scrolledX += a.scrollX;
    }
  }
  return [scrolledX, scrolled];
}

/**
 * Places an out-of-flow box inside a vertical containing block: the block axis runs across the
 * page from the block-start edge and the inline axis down it. The box's physical offsets and
 * margins decide where it goes on each, as they do in a horizontal containing block, except that
 * the block-start inset is the side a right-to-left frame starts from and a right-to-left inline
 * direction runs up from the bottom, which moves the inline start to the bottom edge as well.
 */
function placeInFrame(el: Node, cbW: number, cbH: number, rl: boolean, rtlInline: boolean, staticBlock: number,
  staticInline: number, startPad: number, padX: number, padY: number, coX: number, coY: number,
  scrolled: number[], alX: number, alY: number): void {
  // Percentage margins measure the containing block's inline size, which runs down the page here.
  const ml = zeroIfNaN(lenPhys(el, P.P_MARGIN_LEFT, cbH));
  const mr = zeroIfNaN(lenPhys(el, P.P_MARGIN_RIGHT, cbH));
  const mt = zeroIfNaN(lenPhys(el, P.P_MARGIN_TOP, cbH));
  const mb = zeroIfNaN(lenPhys(el, P.P_MARGIN_BOTTOM, cbH));
  const left = lenPhys(el, P.P_LEFT, cbW);
  const right = lenPhys(el, P.P_RIGHT, cbW);
  const top = lenPhys(el, P.P_TOP, cbH);
  const bottom = lenPhys(el, P.P_BOTTOM, cbH);
  const hasL = !Number.isNaN(left);
  const hasR = !Number.isNaN(right);
  const hasT = !Number.isNaN(top);
  const hasB = !Number.isNaN(bottom);
  // The margins are physical here, whatever frame the box was laid out in, so their units are read
  // from the properties themselves rather than through the frame's axes.
  const autoL = el.su[P.P_MARGIN_LEFT] === P.U_AUTO;
  const autoR = el.su[P.P_MARGIN_RIGHT] === P.U_AUTO;
  const autoT = el.su[P.P_MARGIN_TOP] === P.U_AUTO;
  const autoB = el.su[P.P_MARGIN_BOTTOM] === P.U_AUTO;
  // The block axis: the box's width and its left and right offsets. The offsets are physical, so
  // only the static position comes from the flow, which runs away from the block-start edge — the
  // right one in a right-to-left frame. An over-constrained axis keeps that start inset, which is
  // `right` there and `left` in a left-to-right frame (CSS2.1 10.6.4, mapped by Writing Modes §7.1).
  let block: number;
  if (hasL && hasR && (alX & SA_POS) !== SA_NORMAL && !autoL && !autoR) {
    // align-self aligns the margin box across the inset-modified containing block (CSS Position 3
    // §4.3), with the block-start edge of the frame as its start.
    block = absAlignedStart(alX, left, cbW - right, cbW, el.w + ml + mr) + ml;
  } else if (hasL && hasR && !Number.isNaN(el.w)) {
    const spare = cbW - left - right - el.w - (autoL ? 0 : ml) - (autoR ? 0 : mr);
    if (autoL && autoR) block = left + spare / 2;
    else if (autoL) block = left + spare;
    else if (autoR) block = left + ml;
    else block = rl ? cbW - right - el.w - mr : left + ml;
  } else if (hasL) block = left + ml;
  else if (hasR) block = cbW - right - el.w - mr;
  else block = rl ? cbW - staticBlock - el.w - mr : staticBlock + ml;
  // The inline axis: its height and its top and bottom offsets. A right-to-left inline direction
  // runs from the bottom up, so the inline start is the bottom edge: a block-level box that takes
  // the static position starts at the content edge past the start padding, a box that follows the
  // text sits above it mirrored by its own inline extent. An over-constrained axis keeps the start
  // inset, which is `top` for a left-to-right line and `bottom` for a right-to-left one
  // (CSS2.1 10.3.7, §7.1).
  const mirrored = rtlInline;
  const startInline = mirrored
    ? cbH - (el.wasInline ? el.staticFlow : startPad) - el.h - mb
    : staticInline + mt;
  let inline: number;
  if (hasT && hasB && (alY & SA_POS) !== SA_NORMAL && !autoT && !autoB) {
    // justify-self aligns it down the inset-modified containing block (CSS Position 3 §4.3).
    inline = absAlignedStart(alY, top, cbH - bottom, cbH, el.h + mt + mb) + mt;
  } else if (hasT && hasB && !Number.isNaN(el.h)) {
    const spare = cbH - top - bottom - el.h - (autoT ? 0 : mt) - (autoB ? 0 : mb);
    // Two auto margins take an equal share of what the box leaves, unless that is negative: then
    // the inline-start margin stays zero and the inline-end one takes the deficit (CSS2.1 10.3.7),
    // so the box keeps `top` on a line running down the page and starts `top` plus the deficit in
    // from it on a line running up.
    if (autoT && autoB) inline = spare >= 0 ? top + spare / 2 : mirrored ? top + spare : top;
    else if (autoT) inline = top + spare;
    else if (autoB) inline = top + mt;
    else inline = mirrored ? cbH - bottom - el.h - mb : top + mt;
  } else if (hasT) inline = top + mt;
  else if (hasB) inline = cbH - bottom - el.h - mb;
  else inline = startInline;
  el.x = padX + block - coX + scrolled[0];
  el.y = padY + inline - coY + scrolled[1];
  growOverflow(el, containingBlock(el), mr, mb);
  placeNestedOutOfFlow(el);
}

/** Positions the out-of-flow boxes inside a subtree that has already been laid out. */
export function placeNestedOutOfFlow(root: Node): void {
  // Deep pages place their boxes walk by walk, not call by call: the children go on an explicit
  // stack, in order.
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const el = stack.pop() as Node;
    const kids = boxKids(el);
    for (let i = kids.length - 1; i >= 0; i--) {
      const c = kids[i];
      if (display(c) === P.D_NONE) continue;
      if (isOutOfFlow(c)) placeOutOfFlow(c);
      else stack.push(c);
    }
  }
}
