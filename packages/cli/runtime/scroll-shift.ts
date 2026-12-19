// A positioned box painted outside a scroll container's content transform can replay the range it
// recorded under a translate when a scroll moved it: the pixels it painted are the pixels the new
// offset shows, a whole shift away. Two things a paint meets stop that from being true, and the
// counters here say when it met them: a box it culled is one the range holds no pixels for, and a
// box placed against the viewport (fixed, sticky, a fixed background) stays where the scroll puts
// it while a translate would carry it along. A record taken between two readings of the counters
// with neither of them moving is the one a later paint may move as a whole.

/** Boxes the paint culled, and boxes it painted against the viewport instead of the page. */
export const scrollShift = { culls: 0, unsafe: 0 };

/** The paint left a box or a line out: the range around it has no pixels for it. */
export function noteCullEvent(): void {
  scrollShift.culls++;
}

/** The paint placed a box against the viewport, where a scroll holds it still: no translate of the
 *  box around it puts it where a walk would. */
export function noteShiftUnsafe(): void {
  scrollShift.unsafe++;
}
