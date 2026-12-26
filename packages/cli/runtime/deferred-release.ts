// The host's ids for the pictures a page sets at run time (a decode, an SVG's bitmap) are given
// back when nothing shows them any more (see releaseIfUnowned in images.ts). A frame that drew one
// keeps its id in the display list the host replays, and in the ranges the next frame may replay
// from that list, so handing the id back at once would let the next picture take it and draw in the
// old one's place — an eviction during painting would recycle a background's decode into a later
// image. A release therefore waits until a full paint has recorded over the list that named it: it
// is queued here with the paint that queued it, and runs once a later full paint has presented.

import { noteUnknown } from "./retained.ts";

/** A queued release, and the paint that queued it. */
interface Release {
  run: () => void;
  paint: number;
}

let pending: Release[] = [];

/** The full paint being recorded: moved when one starts, so a release queued in it waits. */
let paint = 0;

/** How many releases are waiting: what a test reads. */
export function pendingReleases(): number {
  return pending.length;
}

/**
 * Queues `run` for after a later full paint: the list the host replays then holds no command that
 * names the resource. The frame that queues the release is stamped so it is recorded whole, since a
 * range replayed from the list it recorded would keep naming the resource.
 */
export function releaseLater(run: () => void): void {
  pending.push({ run, paint });
  noteUnknown();
}

/** A full paint is starting: the paint a release queued from here on belongs to. */
export function beginReleasePaint(): void {
  paint++;
}

/**
 * A full paint has presented, and its list replaced the one the host replayed: the releases queued
 * before it may go. One queued in this paint waits, since this paint's list is what the host holds.
 */
export function flushReleases(): void {
  if (pending.length === 0) return;
  const held: Release[] = [];
  for (const release of pending) {
    if (release.paint >= paint) held.push(release);
    else release.run();
  }
  pending = held;
}
