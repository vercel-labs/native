// scrollend: the event a scroller fires once its position has stopped moving.
//
// A gesture ends when the box stops moving, so it waits out a short settle; a scripted scroll ends
// when its task does, so each one reports in the next task, as Chrome does; and a smooth journey
// reports once, when the animation lands (or is interrupted).

import { Element, Event, document, dispatch, trusted } from "../dom.ts";
import { dispatchWindow } from "../window.ts";
import { clearTimeout, setTimeout } from "./timers.ts";

/** How long a gesture has to stay still before its scroll is over, as Chrome settles it. */
export const GESTURE_MS = 100;

/** The settle timers of the scrollers that moved and haven't settled yet. */
const settling = new Map<Element, number>();
/** The boxes a smooth journey is moving: their scrollend waits for the journey to end. */
const journeys = new Set<Element>();

/**
 * Notes that `el` scrolled. A scripted scroll settles at the end of its task (0), so four scrolls
 * in four tasks report four times; a gesture settles once the wheel stops (`GESTURE_MS`); and a
 * box on a smooth journey reports when the journey ends, so nothing arms here meanwhile.
 */
export function noteScrollEnd(el: Element, settleMs: number = 0): void {
  if (journeys.has(el)) return;
  const was = settling.get(el);
  if (was !== undefined) clearTimeout(was);
  const timer = setTimeout(() => {
    settling.delete(el);
    fire(el);
  }, settleMs);
  settling.set(el, timer);
}

/** A smooth journey starts for `el`: its scrollend waits for the journey. */
export function holdScrollEnd(el: Element): void {
  const was = settling.get(el);
  if (was !== undefined) {
    clearTimeout(was);
    settling.delete(el);
  }
  journeys.add(el);
}

/** The journey ended, or a wheel or a script stopped it: the box fires the one scrollend it owes. */
export function releaseScrollEnd(el: Element): void {
  if (!journeys.delete(el)) return;
  noteScrollEnd(el, 0);
}

function fire(el: Element): void {
  // A box that left the page has nothing left to tell.
  if (el !== document.documentElement && !el.isConnected) return;
  const ev = trusted(new Event("scrollend"));
  if (el === document.documentElement) {
    dispatch(ev, document);
    dispatchWindow(ev);
  } else {
    dispatch(ev, el);
  }
}
