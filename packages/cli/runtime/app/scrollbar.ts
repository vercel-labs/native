// The scroll containers whose overlay scrollbar is showing, and when each last moved, so the
// loop can fade the bars out. It lives in a module of its own because both the wheel's scrolling
// and a script's smooth scroll note the same containers.

import type { Node } from "../dom.ts";

export const scrolling = { active: [] as Node[] };

/** Notes that `el` just scrolled: its bar shows now, and fades a while after it stops. */
export function noteScroll(el: Node): void {
  el.lastScroll = Date.now();
  if (scrolling.active.indexOf(el) < 0) scrolling.active.push(el);
}

/**
 * The wall-clock time a frame decides scrollbar visibility by, read once per frame: the loop's fade
 * check, and every recording the frame makes (a damage-verify pass records the page twice), see
 * the same instant, so a bar can't fade between them. `fresh` marks a reading the fade check took
 * for the frame that follows it.
 */
export const scrollbarClock = { now: 0, fresh: false };

/** Reads the wall clock for this frame's scrollbars. */
export function readScrollbarClock(): void {
  scrollbarClock.now = Date.now();
  scrollbarClock.fresh = true;
}

/** Starts a frame: it keeps the fade check's reading when one was taken for it, else reads now. */
export function beginScrollbarFrame(): void {
  if (!scrollbarClock.fresh) scrollbarClock.now = Date.now();
  scrollbarClock.fresh = false;
}

/** The instant this frame's scrollbars are drawn for (the wall clock before any frame ran). */
export function scrollbarNow(): number {
  return scrollbarClock.now > 0 ? scrollbarClock.now : Date.now();
}
