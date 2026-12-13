// The text a decorating box decorates on each line is gathered from that line's own fragments:
// one pass buckets a block's fragments by line, and each line measures only its bucket, so a long
// wrapped paragraph costs work in proportion to its fragments, not lines times fragments. The
// metrics they average are those CSS Text Decoration 4 §2.4 and §2.5 work out from the decorated
// text on a line.
//   node tests/suite.ts decoration-metrics-scaling

import { autoThickness, autoUnderlineOffset, collectDecorationText, fragmentsByLine } from "../runtime/decoration-metrics.ts";
import type { Node } from "../runtime/dom.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** A fragment line table that counts how often it is read. */
function countedLines(lines: number[]): { table: number[]; reads: () => number } {
  let n = 0;
  const table = new Proxy(lines, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) n++;
      return Reflect.get(target, key, receiver);
    },
  });
  return { table, reads: () => n };
}

/** A wrapped paragraph: `lines` lines of `perLine` fragments, with an empty fragment on no line. */
function paragraph(lines: number, perLine: number): number[] {
  const out: number[] = [];
  for (let l = 0; l < lines; l++) {
    for (let k = 0; k < perLine; k++) out.push(l);
    if (l % 7 === 0) out.push(-1);
  }
  return out;
}

/**
 * Gathers every line's metrics the way a paint of the whole block does, counting the fragments
 * measured and the reads of the line table.
 */
function measureBlock(lines: number, perLine: number): { measured: number; reads: number; frags: number } {
  const counted = countedLines(paragraph(lines, perLine));
  const box = {} as Node;
  let measured = 0;
  const buckets = fragmentsByLine(counted.table);
  for (let line = 0; line < lines; line++) {
    collectDecorationText(buckets[line] ?? [], () => {
      measured++;
      return { size: 16, ascent: 12 };
    }, (_i, visit) => visit(box));
  }
  return { measured, reads: counted.reads(), frags: counted.table.length };
}

// The work grows with the paragraph: ten times the lines measure ten times the fragments and read
// the line table ten times as often, where a scan of the whole block per line would grow a
// hundredfold.
const small = measureBlock(200, 6);
const large = measureBlock(2000, 6);
check("each fragment is measured once across the block's lines", small.measured === 200 * 6 && large.measured === 2000 * 6,
  `${small.measured}, ${large.measured}`);
check("the line table is read once per fragment", small.reads === small.frags && large.reads === large.frags,
  `${small.reads}/${small.frags}, ${large.reads}/${large.frags}`);
check("ten times the lines cost ten times the work", large.reads / small.reads < 11,
  `${small.reads} reads, then ${large.reads}`);

// The buckets hold each line's fragments in document order, and none for a fragment on no line.
const buckets = fragmentsByLine([0, 0, -1, 1, 3, 1, -1]);
check("fragments are bucketed by line in order", JSON.stringify(buckets) === "[[0,1],[3,5],[],[4]]", JSON.stringify(buckets));

// One line's averages: two 16px runs and a 32px one under the same box, and a run the measure
// leaves out (hidden, or not text) adding nothing.
const outer = {} as Node;
const inner = {} as Node;
const sizes = [16, 32, 16, 99];
const ascents = [12, 24, 12, 80];
const got = collectDecorationText([0, 1, 2, 3], (i) => (i === 3 ? null : { size: sizes[i], ascent: ascents[i] }),
  (i, visit) => {
    if (i === 1) visit(inner);
    visit(outer);
  });
const o = got.get(outer);
const n = got.get(inner);
check("a box averages the text it decorates on the line",
  o !== undefined && o.n === 3 && Math.abs(o.thickness / o.n - (autoThickness(16) * 2 + autoThickness(32)) / 3) < 1e-9 &&
  Math.abs(o.offset / o.n - (autoUnderlineOffset(16) * 2 + autoUnderlineOffset(32)) / 3) < 1e-9 && o.ascent === 24,
  JSON.stringify(o));
check("an inner box measures only its own text", n !== undefined && n.n === 1 && n.ascent === 24, JSON.stringify(n));

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall decoration metrics scaling checks passed");
