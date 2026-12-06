// Retained display lists: a box whose own painting and subtree have not changed since the list it
// recorded a range in appends that range again instead of walking its subtree.
//
// Every change that can move a box's commands names the box (stampDirty, or stampSubtree when
// descendants can see it too) at the time it is made; a change that can't be pinned to a box
// (a page-wide restyle, a full layout, a selection or a highlight moving) says so with
// noteUnknown. A box is replayed only when the list the host still holds is the one it recorded
// its range in, nothing in it or above it has changed since, and nothing about its place, its size,
// its opacity or the scroll it sits in moved.

import type { Node } from "./dom.ts";

/** NATIVE_RETAIN=0 paints every frame whole, for a comparison run or a fallback. */
export const retainEnabled = {
  on: process.env.NATIVE_RETAIN === undefined || process.env.NATIVE_RETAIN === "" || process.env.NATIVE_RETAIN !== "0",
};

/** The frame clock and the frame's retained-list bookkeeping. */
export const retained = {
  /** The frame number; moved once per frame, before style or layout can stamp with it. */
  frame: 0,
  /** A change since the last full paint that no box names: the page has to be recorded again. */
  unknown: false,
  /** The frame number of the last full paint the host presented, or -1 before the first one. */
  presentedFrame: -1,
  /** The paint that list belongs to, so two presents in one frame stay apart. */
  presentedEpoch: 0,
  /** The paint counter, moved by every full paint that records ranges. */
  epoch: 0,
  /** Whether the full paint in progress may append recorded ranges instead of walking. */
  allowSkip: false,
  /** Whether the paint in progress records ranges: a full paint does, a damaged one doesn't. */
  allowRecord: false,
  /** The next full paint walks every box, whatever the stamps say (a snapshot asks for that). */
  walkOnce: false,
  /** How many boxes the frame replayed, and how many commands it appended for them. */
  replays: 0,
  replayCmds: 0,
  /** How many ranges the frame recorded. */
  records: 0,
  /** Commands the paint walk emitted that a recorded range can't hold (they name a layer, a
   *  canvas or an edit a later frame makes in place). */
  specials: 0,
  /** The frame a subtree stamp was last made in, or -1: when it predates the presented list no
   *  box above a replayed one can hold a newer stamp. */
  subtreeStampFrame: -1,
};

/** Starts a frame: the clock moves before anything can change or paint. */
export function nextFrame(): void {
  retained.frame++;
  retained.replays = 0;
  retained.replayCmds = 0;
  retained.records = 0;
}

/** A box whose own painting may have changed: it, and every ancestor whose range holds it, is
 *  recorded again. Stops at an ancestor already stamped this frame, whose own ancestors are too. */
export function stampDirty(node: Node): void {
  const f = retained.frame;
  let n: Node | null = node;
  while (n !== null && n.dirtyAt < f) {
    n.dirtyAt = f;
    n = n.parentNode;
  }
}

/** A box whose descendants may have changed as well (an inherited value, a moved child): every box
 *  below it records again too, through the subtree stamp the walk carries down. */
export function stampSubtree(node: Node): void {
  node.subtreeDirtyAt = retained.frame;
  retained.subtreeStampFrame = retained.frame;
  stampDirty(node);
}

/** A change this frame that no box names: no range can be replayed until a full paint has
 *  recorded the whole page again. */
export function noteUnknown(): void {
  retained.unknown = true;
}

/** A command that a recorded range can't hold: it names a layer cleared each frame, a canvas the
 *  host samples, or a value a later frame edits in place. */
export function noteSpecial(): void {
  retained.specials++;
}

/** Called at the start of a full paint: decides whether clean ranges may be replayed. */
export function beginFullPaint(): void {
  retained.epoch++;
  retained.allowRecord = retainEnabled.on;
  retained.allowSkip = retainEnabled.on && retained.presentedFrame >= 0 && !retained.unknown && !retained.walkOnce;
  retained.walkOnce = false;
  retained.unknown = false;
}

/** Called when a full paint presents: the list it recorded becomes the replay source. */
export function endFullPaint(): void {
  retained.allowRecord = false;
  retained.presentedFrame = retained.frame;
  retained.presentedEpoch = retained.epoch;
}

/** Called when a paint records only damaged regions: its list is not a replay source, and nothing
 *  in this paint may be skipped. */
export function damagedPaint(): void {
  retained.allowRecord = false;
  retained.allowSkip = false;
}

/** Called for the damage verification's own whole-page pass, which is not the frame's list. */
export function referencePaint(): void {
  retained.allowRecord = false;
  retained.allowSkip = false;
}

/** The next full paint walks every box: a snapshot asks for the page exactly as it stands. */
export function walkWholePage(): void {
  retained.walkOnce = true;
}
