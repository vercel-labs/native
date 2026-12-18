// The text a decorating box decorates on each line of a block, gathered for the automatic
// position and thickness of its lines (CSS Text Decoration 4 §2.4, §2.5). Kept free of the host so
// the work it does can be counted on its own: one pass over a block's fragments buckets them by
// line, and each line then measures only its own fragments, so a long wrapped paragraph costs
// what it holds rather than its line count times what it holds.

import type { Node } from "./dom.ts";

/** The automatic underline offset for a font size: just below the baseline, clear of descenders. */
export function autoUnderlineOffset(size: number): number {
  return Math.max(1, size * 0.09);
}

/**
 * The automatic thickness for a font size: 1/16 em. CSS Text Decoration 4 §2.4.1 leaves it to the
 * UA and asks it to use the font's own preferred width where the font names one.
 */
export function autoThickness(size: number): number {
  return size / 16;
}

/**
 * The text one decorating box decorates on a line, as its decorations need it: the runs' ideal
 * offsets and automatic thicknesses summed for an average, and the highest edge among them. CSS
 * Text Decoration 4 §2.5 works a line's position and thickness out from all the text the
 * decorating box decorates on that line, so a paragraph in a smaller font inside a larger block
 * takes the paragraph's underline, not the block's.
 */
export interface DecoText {
  n: number;
  offset: number;
  thickness: number;
  ascent: number;
}

/**
 * A block's fragment indices grouped by the line they sit on, in document order, from one pass
 * over `fragLine`. A fragment on no line (a negative line) is in no group.
 */
export function fragmentsByLine(fragLine: readonly number[]): number[][] {
  const out: number[][] = [];
  const n = fragLine.length;
  for (let i = 0; i < n; i++) {
    const ln = fragLine[i];
    if (!(ln >= 0)) continue;
    while (out.length <= ln) out.push([]);
    out[ln].push(i);
  }
  return out;
}

/** What a run of text adds to the averages: its font size and its ascent. */
export interface RunMetrics {
  size: number;
  ascent: number;
}

/**
 * Each decorating box's decorated text on one line, keyed by the box: `frags` is the line's own
 * fragments, `measure` answers a fragment's metrics or null for one that adds nothing (not text,
 * hidden, or zero-sized), and `boxes` visits the boxes that decorate a fragment.
 */
export function collectDecorationText(frags: readonly number[], measure: (i: number) => RunMetrics | null,
  boxes: (i: number, visit: (box: Node) => void) => void): Map<Node, DecoText> {
  const out = new Map<Node, DecoText>();
  for (const i of frags) {
    const m = measure(i);
    if (m === null) continue;
    const offset = autoUnderlineOffset(m.size);
    const thickness = autoThickness(m.size);
    boxes(i, (box) => {
      const t = out.get(box);
      if (t === undefined) {
        out.set(box, { n: 1, offset, thickness, ascent: m.ascent });
        return;
      }
      t.n++;
      t.offset += offset;
      t.thickness += thickness;
      if (m.ascent > t.ascent) t.ascent = m.ascent;
    });
  }
  return out;
}
