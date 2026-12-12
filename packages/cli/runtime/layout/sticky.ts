// Sticky positioning: a box that stays in the flow but shifts inside its nearest scrollport to
// hold its insets, for as long as its containing block is around it to hold it back.

import * as P from "../../shared/props.ts";
import { Node, document } from "../dom.ts";
import { setStickyShiftHook } from "../sticky-hook.ts";
import { isRtl, usedWritingMode } from "../style.ts";
import { display, lenPhys } from "./box-model.ts";
import { isScrollContainer } from "./flex.ts";

/**
 * The scroller a sticky box sticks to — its nearest scrolling ancestor, or the root element, whose
 * scroll moves the whole page — and whether the page's own scroll is kept out of the box because a
 * fixed ancestor anchors it to the viewport. Inside such an ancestor the viewport is still the
 * scrollport, but the box doesn't move when the page rolls, so its insets hold it where it is.
 */
function scrollerOf(el: Node): [Node | null, boolean] {
  for (let a = el.parentElement; a !== null; a = a.parentElement) {
    if (a === document.documentElement) return [a, false];
    if (isScrollContainer(a)) return [a, false];
    if (a.fixedViewport) return [document.documentElement, true];
  }
  return [null, false];
}

/** The box that constrains a sticky box: its nearest block container ancestor's content box. */
function containingBox(el: Node): Node | null {
  for (let a = el.parentElement; a !== null; a = a.parentElement) {
    const d = display(a);
    if (d !== P.D_INLINE && d !== P.D_NONE) return a;
  }
  return null;
}

/**
 * `from`'s border-box position in `stop`'s content coordinates — the coordinates the scroller's
 * children are laid out in, before its scroll — or null when `from` isn't inside `stop`.
 */
function offsetIn(from: Node, stop: Node, horizontal: boolean): number | null {
  let v = 0;
  let a: Node | null = from;
  while (a !== null) {
    if (a === stop) return v;
    v += horizontal ? a.x : a.y;
    a = a.parentElement;
  }
  return null;
}

/**
 * Whether the end side of a physical axis, in the writing mode and direction of the box `cb`, is the
 * physical left (or top) one (CSS Writing Modes 4 §6). Horizontally that is the inline end of a
 * right-to-left horizontal box and the block end of a right-to-left block flow; vertically it is the
 * inline end of a vertical box whose lines run upward.
 */
function endIsPhysicalStart(cb: Node, horizontal: boolean): boolean {
  const wm = usedWritingMode(cb);
  const rtl = isRtl(cb);
  if (horizontal) {
    if (wm === P.WM_HORIZONTAL_TB) return rtl;
    return wm === P.WM_VERTICAL_RL || wm === P.WM_SIDEWAYS_RL;
  }
  if (wm === P.WM_HORIZONTAL_TB) return false;
  // sideways-lr runs its lines bottom to top, so its inline end is the top in left-to-right text.
  return wm === P.WM_SIDEWAYS_LR ? !rtl : rtl;
}

/**
 * How far a sticky box shifts on one axis, given where its scroll container is scrolled to now.
 * The box is held inside its sticky view rectangle — the scrollport inset by the box's own insets —
 * and shifted only as far as its containing block lets it (CSS Positioned Layout 3 §3.4). The shift
 * is worked out on every read rather than stored, since scrolling doesn't lay the page out again.
 */
export function stickyShift(el: Node, horizontal: boolean): number {
  if (el.sv[P.P_POSITION] !== P.POS_STICKY) return 0;
  const startP = horizontal ? P.P_LEFT : P.P_TOP;
  const endP = horizontal ? P.P_RIGHT : P.P_BOTTOM;
  const startAuto = el.su[startP] === P.U_AUTO;
  const endAuto = el.su[endP] === P.U_AUTO;
  if (startAuto && endAuto) return 0;
  const [sc, anchored] = scrollerOf(el);
  if (sc === null) return 0;

  // The box's own place, and the scrollport it sticks to, in the scroller's coordinates: the
  // scroller's padding box, which starts inside the scroller's border and travels with the content
  // as it scrolls (CSS Overflow 3 §3, CSSOM View §7).
  const pos = offsetIn(el, sc, horizontal) ?? 0;
  // A viewport-anchored box ignores the page's own scroll; otherwise the scroller moves the box.
  const scroll = anchored ? 0 : horizontal ? sc.scrollX : sc.scrollY;
  const scroller = sc as unknown as {
    clientWidth: number;
    clientHeight: number;
    clientLeft: number;
    clientTop: number;
    scrollWidth: number;
    scrollHeight: number;
  };
  const portSize = horizontal ? scroller.clientWidth : scroller.clientHeight;
  // The root element's border box starts where the viewport does; any other scroller's padding box
  // sits inside its border.
  const portOrigin = sc === document.documentElement ? 0
    : horizontal ? scroller.clientLeft : scroller.clientTop;
  const portStart = portOrigin + scroll;
  const portEnd = portStart + portSize;
  const size = horizontal ? el.w : el.h;

  // The box's containing block: its content box holds the box back.
  let cb = containingBox(el);
  let cbPos = cb === null ? null : offsetIn(cb, sc, horizontal);
  if (cb === null || cbPos === null) {
    cb = sc;
    cbPos = 0;
  }
  // Percentages of a sticky box's insets resolve against its scrollport (CSS Positioned Layout 3
  // §3.1), and an auto inset counts as zero when sizing the sticky view rectangle (§3.4). The
  // insets are read on the physical sides they name: the shift is worked out in page coordinates.
  let start = startAuto ? 0 : lenPhys(el, startP, portSize);
  let end = endAuto ? 0 : lenPhys(el, endP, portSize);

  // Where the containing block starts, and how far it reaches, in the scroller's coordinates. Its
  // content box scrolls with the content, so a box held to it moves with the content too; when the
  // containing block is the scroller itself the constraint is instead the scroller's scrollable
  // overflow region — the content's own extent, which stays put as the content scrolls (CSS
  // Positioned Layout 3 §3.4, CSS Overflow 3 §3.1).
  const isScroller = cb === sc;
  const cbStart = isScroller ? portOrigin : cbPos + (horizontal ? cb.contentX : cb.contentY);
  const cbSize = isScroller ? (horizontal ? scroller.scrollWidth : scroller.scrollHeight)
    : horizontal ? cb.contentW : cb.contentH;

  // When the sticky view rectangle is smaller than the box, its end-edge inset — end in the
  // containing block's writing mode — shrinks, possibly below zero, until the rectangle is as big as
  // the box (CSS Positioned Layout 3 §3.4).
  const short = size - (portSize - start - end);
  if (short > 0) {
    if (endIsPhysicalStart(cb, horizontal)) start -= short;
    else end -= short;
  }

  // Each non-auto inset holds its own side of the view rectangle, and the box stays nearest its
  // place in the flow that holds both.
  let d = 0;
  if (!startAuto) d = Math.max(0, portStart + start - pos);
  if (!endAuto) d = Math.min(d, portEnd - end - size - pos);
  // The box can't be pushed out of its containing block: a shift down stops at the block's end
  // edge, a shift up at its start edge. A box whose static position is already outside the block
  // stays where it is — its insets don't drag it in.
  if (d > 0) return Math.min(d, Math.max(0, cbStart + cbSize - (pos + size)));
  if (d < 0) return Math.max(d, Math.min(0, cbStart - pos));
  return 0;
}

// The DOM reports a box's viewport position itself, and can't import the layout for it.
setStickyShiftHook(stickyShift);
