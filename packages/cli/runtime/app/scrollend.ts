// scrollend: the event a scroller fires once its position has stopped moving.
//
// Nothing in the page knows a smooth scroll or a wheel gesture has ended, so each scroll arms a
// short settle timer for the box that moved; when it runs out with no further scroll, the box
// fires `scrollend` (a viewport scroll fires it on the document and the window, as `scroll` does).

import { Element, Event, document, dispatch, trusted } from "../dom.ts";
import { dispatchWindow } from "../window.ts";
import { clearTimeout, setTimeout } from "./timers.ts";

/** How long a scroller has to stay still before its scroll is over, as Chrome settles it. */
const SETTLE_MS = 100;

/** The settle timers of the scrollers that moved and haven't settled yet. */
const settling = new Map<Element, number>();

/** Notes that `el` scrolled now: its scrollend waits for it to stop moving. */
export function noteScrollEnd(el: Element): void {
  const was = settling.get(el);
  if (was !== undefined) clearTimeout(was);
  const timer = setTimeout(() => {
    settling.delete(el);
    // A box that left the page has nothing left to tell.
    if (el !== document.documentElement && !el.isConnected) return;
    const ev = trusted(new Event("scrollend"));
    if (el === document.documentElement) {
      dispatch(ev, document);
      dispatchWindow(ev);
    } else {
      dispatch(ev, el);
    }
  }, SETTLE_MS);
  settling.set(el, timer);
}
