// Geometry queries: offset parents, offsets, viewport positions, scrolling into view, caret hit testing.

import * as P from "../../shared/props.ts";
import { Node, Element, HTMLInputElement, document, geometry, boxKids, rtlScrollsX, rtlScrollsY } from "../dom.ts";
import { fontKey } from "../style.ts";
import { inputAlignShift } from "./text.ts";
import { len, measure, viewport, display, zeroIfNaN } from "./box-model.ts";
import { isScrollContainer } from "./flex.ts";
import { stickyShift } from "./sticky.ts";

/** The namespace every HTML element lives in, for the tag-name tests CSSOM View asks for. */
const HTML_NS = "http://www.w3.org/1999/xhtml";

/** Whether the box is generated at all: a box with no display of its own, or inside one, isn't. */
function unrendered(el: Node): boolean {
  for (let e: Node | null = el; e !== null; e = e.parentElement) {
    if (display(e) === P.D_NONE) return true;
  }
  return false;
}

/**
 * Whether the node is one of the HTML elements CSSOM View 7.1 names as an offset parent of a
 * static box: a table, a cell, or a cell's heading. The tag decides, not the computed display, so
 * a `div` laid out as a table or a cell is not one, and a `table` displayed as a block still is.
 */
function isTableOrCell(a: Node): boolean {
  if (!(a instanceof Element) || a.namespaceURI !== HTML_NS) return false;
  const name = a.localName;
  return name === "table" || name === "td" || name === "th";
}

/** The nearest positioned ancestor, the body of a static in-flow box, or null. */
export function offsetParent(el: Node): Node | null {
  // A fixed box's offsets are measured from the initial containing block, and a box that isn't
  // generated has no offset parent at all (CSSOM View, 7.1).
  if (el.sv[P.P_POSITION] === P.POS_FIXED) return null;
  if (unrendered(el)) return null;
  const body = document.body as Node | null;
  // The body is where the walk ends: the body itself has no offset parent, and a static in-flow
  // box under it is measured from the body's frame rather than running on to the root.
  if (body === null || el === body) return null;
  // A table or a cell is an offset parent of its own only for a static box: a positioned box
  // inside a cell measures from its positioned ancestor, or from the body, with the cell and the
  // table stepping out of the way (CSSOM View, 7.1).
  const inFlow = el.sv[P.P_POSITION] === P.POS_STATIC;
  let a = el.parentElement;
  while (a !== null) {
    if (a.sv[P.P_POSITION] !== P.POS_STATIC) return a;
    if (a === body) return a;
    if (inFlow && isTableOrCell(a)) return a;
    a = a.parentElement;
  }
  return null;
}

/** offsetLeft/offsetTop: the border-box edge relative to the offsetParent's padding edge. */
function offsetFrom(el: Node, horizontal: boolean): number {
  const op = offsetParent(el);
  const body = document.body as Node | null;
  // A static body is the offset parent of a static in-flow box, but offsets are measured from the
  // initial containing block origin, so a body margin shows up in offsetTop and offsetLeft. A
  // positioned body is an offset parent like any other, so the walk ends at its box and its own
  // border comes off with the border of every other offset parent (CSSOM View, 7.1).
  const staticBody = op !== null && op === body && op.sv[P.P_POSITION] === P.POS_STATIC;
  const stop = staticBody ? null : op;
  let v = 0;
  let e: Node | null = el;
  while (e !== null && e !== stop) {
    v += horizontal ? e.x + stickyShift(e, true) : e.y + stickyShift(e, false);
    e = e.parentElement;
  }
  // Each axis leaves out the offsetParent's own border on that axis, so offsetLeft subtracts the
  // left border and offsetTop the top one (as clientLeft/clientTop do for an LTR box).
  return stop instanceof Element ? v - (horizontal ? stop.borderLeftWidth : stop.borderTopWidth) : v;
}

export function offsetLeft(el: Node): number {
  return offsetFrom(el, true);
}

export function offsetTop(el: Node): number {
  return offsetFrom(el, false);
}

/**
 * The element accessors read the offset queries through the dom module, which can't import this
 * one. This module may run while dom.ts is still initializing, since the two import each other
 * through the layout modules, so the app calls this once every module is up, before its first
 * frame; until then the dom module answers with the static walk and zero offsets.
 */
export function installGeometryQueries(): void {
  geometry.offsetParent = offsetParent;
  geometry.offsetLeft = offsetLeft;
  geometry.offsetTop = offsetTop;
}

/** The element's border-box origin in viewport coordinates (after scrolling). */
export function absolutePosition(el: Node): number[] {
  let x = 0;
  let y = 0;
  let e: Node | null = el;
  // The page scrolling moves the box unless it sits in a viewport-anchored fixed box, so the
  // scrolls at and above that box are left out (see fixedViewport).
  let anchored = false;
  while (e !== null) {
    x += e.x + stickyShift(e, true);
    y += e.y + stickyShift(e, false);
    if (e.fixedViewport) anchored = true;
    const p: Node | null = e.parentElement;
    if (p !== null && !anchored) {
      y -= p.scrollY;
      x -= p.scrollX;
    }
    e = p;
  }
  return [x, y];
}

/**
 * Scrolls every scroll container between `el` and the viewport so the box shows, starting with
 * the nearest. `block` and `inline` name the edge to line up with the scrollport — `start`,
 * `center` or `end` — or `nearest`, which moves only as far as the box has to. `behavior` is the
 * DOM's word for a jump or a journey, and `auto` follows each container's scroll-behavior.
 */
export function scrollIntoView(el: Node, block: string, inline: string, behavior: string): void {
  let inner: Node = el;
  for (;;) {
    let box: Element | null = inner.parentElement;
    while (box !== null && box !== document.documentElement && !isScrollContainer(box)) box = box.parentElement;
    // With no scroll container around it, the page's own scrolling brings the box into view.
    if (box === null) box = document.documentElement;
    // The box's edges relative to the container's padding-box top and left, in unscrolled
    // content coordinates.
    let top = 0;
    let left = 0;
    let e: Node | null = inner;
    while (e !== null && e !== box) {
      top += e.y;
      left += e.x;
      const p: Node | null = e.parentElement;
      if (p !== null && p !== box) {
        top -= p.scrollY;
        left -= p.scrollX;
      }
      e = p;
    }
    // The document element is the viewport's own scroller: its box and the viewport share an
    // origin, so a line-up of it against itself has no border or client offset to cross, and
    // moving the view to bring it "into view" would scroll the element inside itself. The other
    // edges still line it up with the viewport, as a scroll into view of the root element asks.
    if (inner === box) {
      top = 0;
      left = 0;
    } else {
      top -= box.borderWidth;
      left -= box.clientLeft;
    }
    // The box's scroll margin and the container's scroll padding both keep the box that far from
    // the scrollport's edge, so they widen the box the alignment sees (CSS Scroll Snap 4, 5.1).
    const vt = box.clientHeight;
    const vl = box.clientWidth;
    const mt = insetPx(inner, P.P_SCROLL_MARGIN_TOP, vt);
    const mb = insetPx(inner, P.P_SCROLL_MARGIN_BOTTOM, vt);
    const ml = insetPx(inner, P.P_SCROLL_MARGIN_LEFT, vl);
    const mr = insetPx(inner, P.P_SCROLL_MARGIN_RIGHT, vl);
    const padT = insetPx(box, P.P_SCROLL_PADDING_TOP, vt);
    const padB = insetPx(box, P.P_SCROLL_PADDING_BOTTOM, vt);
    const padL = insetPx(box, P.P_SCROLL_PADDING_LEFT, vl);
    const padR = insetPx(box, P.P_SCROLL_PADDING_RIGHT, vl);
    // In a right-to-left box the inline axis runs leftward: its start edge is the right one, so
    // the physical alignment is the mirror of what the edge names.
    const rtl = box.sv[P.P_DIRECTION] === P.DIR_RTL && box.sv[P.P_WRITING_MODE] === P.WM_HORIZONTAL_TB;
    const inlineEdge = rtl ? (inline === "start" ? "end" : inline === "end" ? "start" : inline) : inline;
    const x = alignTarget(inlineEdge, left - ml - padL, inner.w + ml + mr + padL + padR, vl, box.scrollX);
    const y = alignTarget(block, top - mt - padT, inner.h + mt + mb + padT + padB, vt, box.scrollY);
    // The runtime scrolls a script's scroll, so a container whose scroll-behavior travels carries
    // this one with it, and a test's animation frames drive it.
    box.scriptScrollTo(x, y, behavior);
    if (box === document.documentElement) return;
    inner = box;
  }
}

/** A scroll inset on one axis in px: a percentage resolves against the scrollport it applies to. */
function insetPx(el: Node, p: number, base: number): number {
  return zeroIfNaN(len(el, p, base));
}

/**
 * The offset that lines a box of `size` at `start` up with a scrollport of `view` as `edge` asks.
 *
 * `nearest` moves no further than it has to, and picks the edge of the box closest to the
 * scrollport: a box already inside the scrollport stays put, one that covers the scrollport whole
 * leaves the view where it is, a box shorter than the scrollport lines the edge it runs past up
 * with that edge, and one longer than the scrollport lines its start edge up once that edge is the
 * one past the scrollport's start, and its end edge up otherwise (CSSOM View 6.1).
 */
function alignTarget(edge: string, start: number, size: number, view: number, current: number): number {
  if (edge === "center") return start - (view - size) / 2;
  if (edge === "end") return start + size - view;
  if (edge === "start") return start;
  const end = start + size;
  const limit = current + view;
  // Both edges outside the scrollport, each on its own side: the box covers the scrollport, so no
  // edge of it is the near one and the view stays where it is.
  if (start < current && end > limit) return current;
  // The start edge is the one past the scrollport, and the box is no longer than the scrollport:
  // bringing that edge up brings the whole box in.
  if (start < current && size <= view) return start;
  // The box runs past the scrollport's end and is at least as long as the scrollport: its start
  // edge is the nearest one the view can line up.
  if (end > limit && size >= view) return start;
  // Otherwise the end edge is the near one: the box is before the scrollport whole, or it runs
  // past the scrollport's end and fits inside it.
  if (start < current || end > limit) return end - view;
  return current;
}

/** The caret index in an input nearest to viewport x. */
export function inputIndexAt(input: HTMLInputElement, viewportX: number): number {
  const text = input.displayText;
  const local = viewportX - absolutePosition(input)[0] - input.contentX - inputAlignShift(input, text) +
    input.scrollX;
  const size = input.sv[P.P_FONT_SIZE];
  const weight = fontKey(input);
  let best = 0;
  let bestDist = Math.abs(local);
  for (let i = 1; i <= text.length; i++) {
    const d = Math.abs(measure(text.slice(0, i), size, weight) - local);
    if (d < bestDist) {
      best = i;
      bestDist = d;
    }
  }
  return best;
}

/** Clamps scroll offsets once final sizes are known (intermediate flex passes would reset them). */
export function clampScroll(root: Node): void {
  // An explicit stack: a deeply nested page clamps its boxes walk by walk, not call by call.
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const el = stack.pop() as Node;
    clampScrollOf(el);
    const kids = boxKids(el);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
}

/** Clamps one box's scroll offsets to what its layout lets it scroll (see clampScroll). */
export function clampScrollOf(el: Node): void {
  // The root scrolls the viewport, which is the viewport's size however tall or wide the page is.
  if (el === (document.documentElement as Node)) {
    const e = el as Element;
    el.scrollY = Math.max(0, Math.min(el.scrollY, e.scrollHeight - e.clientHeight));
    el.scrollX = Math.max(0, Math.min(el.scrollX, e.scrollWidth - e.clientWidth));
  } else if (isScrollContainer(el)) {
    el.scrollY = Math.max(0, Math.min(el.scrollY, el.naturalH - el.h));
    // The same reach scrollWidth reports: content past the content box, not past the box itself.
    const over = el.naturalW - el.contentX - el.contentW;
    // A right-to-left box starts at its right edge, which is its start edge: an unscrolled one
    // shows the end of its contents, as a browser's does. A vertical box with an rtl inline axis
    // starts at its bottom edge the same way.
    if (!el.scrollStarted && over > 0) {
      el.scrollStarted = true;
      if (rtlScrollsX(el as Element)) el.scrollX = over;
    }
    const down = el.naturalH - el.h;
    if (!el.scrollStartedY && down > 0) {
      el.scrollStartedY = true;
      if (rtlScrollsY(el as Element)) el.scrollY = down;
    }
    el.scrollX = Math.max(0, Math.min(el.scrollX, over > 0 ? over : 0));
  } else {
    el.scrollY = 0;
    // An input's scrollX is the text scrolled inside the field, which the caret keeps in view.
    if (!(el instanceof HTMLInputElement)) el.scrollX = 0;
  }
}
