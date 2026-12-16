// The SVG text measurements `Element.getComputedTextLength()` and `getNumberOfChars()` need. The
// methods live on Element (the runtime builds SVG nodes as ordinary elements, as it does for a
// path's geometry), and the layout they measure is the SVG painter's, which imports the DOM: the
// painter registers its measurement here instead, so neither module imports the other.

import type { Element } from "./dom.ts";

/** The advance width of an element's text in user units, as Chrome's getComputedTextLength. */
export let svgComputedTextLengthHook: ((el: Element) => number) | null = null;

/** How many characters an element's text holds, as Chrome's getNumberOfChars. */
export let svgNumberOfCharsHook: ((el: Element) => number) | null = null;

/** What the SVG painter calls once, with its measurements. */
export function setSvgTextHooks(length: (el: Element) => number, chars: (el: Element) => number): void {
  svgComputedTextLengthHook = length;
  svgNumberOfCharsHook = chars;
}
