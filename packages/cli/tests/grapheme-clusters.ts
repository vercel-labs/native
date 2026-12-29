// Extended grapheme cluster boundaries (UAX #29), which `text-overflow: ellipsis` cuts text at:
// "character" there is a grapheme cluster, so the cut never splits a flag, an emoji and its skin
// tone modifier, an emoji ZWJ sequence, or an Indic conjunct (CSS Overflow 3, 5.1).
//   node tests/grapheme-clusters.ts

import { fitClusters, graphemeBoundaries } from "../runtime/layout/grapheme.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** The clusters of `text`, as the strings between neighbouring boundaries. */
function clusters(text: string): string[] {
  const b = graphemeBoundaries(text);
  const out: string[] = [];
  for (let i = 0; i + 1 < b.length; i++) out.push(text.slice(b[i], b[i + 1]));
  return out;
}

function expectClusters(name: string, text: string, want: string[]): void {
  const got = clusters(text);
  check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`);
}

const JP = "\u{1F1EF}\u{1F1F5}";
const US = "\u{1F1FA}\u{1F1F8}";
const THUMB_MEDIUM = "\u{1F44D}\u{1F3FD}";
const FAMILY = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
// क्ष (ka, virama, ssa): one conjunct, joined by the virama (GB9c).
const KSSA = "\u0915\u094D\u0937";

expectClusters("a flag is one cluster, and two flags are two", `a${JP}${US}b`, ["a", JP, US, "b"]);
expectClusters("an odd regional indicator pairs from the start", `${JP}\u{1F1EF}`, [JP, "\u{1F1EF}"]);
expectClusters("an emoji and its skin tone modifier are one cluster", `${THUMB_MEDIUM}${THUMB_MEDIUM}x`,
  [THUMB_MEDIUM, THUMB_MEDIUM, "x"]);
expectClusters("an emoji ZWJ sequence is one cluster", `${FAMILY}a`, [FAMILY, "a"]);
expectClusters("an Indic conjunct is one cluster", `${KSSA}\u0924\u094D\u0930`, [KSSA, "\u0924\u094D\u0930"]);
expectClusters("a conjunct keeps its vowel sign", `${KSSA}\u093F\u0915`, [`${KSSA}\u093F`, "\u0915"]);
expectClusters("combining marks stay with their base", "e\u0301a\u0308", ["e\u0301", "a\u0308"]);
expectClusters("CR LF is one cluster", "a\r\nb", ["a", "\r\n", "b"]);
expectClusters("a Hangul syllable built from jamo is one cluster", "\u1100\u1161\u11A8\uAC00", ["\u1100\u1161\u11A8", "\uAC00"]);
expectClusters("a keycap sequence is one cluster", "1\uFE0F\u20E3", ["1\uFE0F\u20E3"]);
check("the empty string has only its start", JSON.stringify(graphemeBoundaries("")) === "[0]");

// The cut an ellipsis makes keeps whole clusters, from the logical start of a run or, for a run
// whose visual start holds its logical end (right-to-left text in a left-to-right line, say), from
// its logical end. Each code point is one unit wide here, so a cluster is as wide as its parts.
const units = (part: string): number => [...part].length;
const cut = (text: string, room: number, fromStart: boolean): string => {
  const [a, b] = fitClusters(text, room, fromStart, units);
  return text.slice(a, b);
};
check("a cut never splits a flag", cut(`ab${JP}${US}`, 3, true) === "ab", `kept ${JSON.stringify(cut(`ab${JP}${US}`, 3, true))}`);
check("a cut keeps a flag that fits whole", cut(`ab${JP}${US}`, 4, true) === `ab${JP}`);
check("a cut never splits an emoji from its skin tone", cut(`x${THUMB_MEDIUM}y`, 2, true) === "x");
check("a cut from the end never splits an emoji from its skin tone", cut(`x${THUMB_MEDIUM}y`, 2, false) === "y");
check("a cut from the end keeps a skin-toned emoji that fits", cut(`x${THUMB_MEDIUM}y`, 3, false) === `${THUMB_MEDIUM}y`);
check("a cut never splits an Indic conjunct", cut(`\u0905${KSSA}\u0905`, 3, true) === "\u0905");
check("a cut from the end never splits an Indic conjunct", cut(`\u0905${KSSA}\u0905`, 3, false) === "\u0905");
check("a cut from the end keeps the conjunct that fits", cut(`\u0905${KSSA}\u0905`, 4, false) === `${KSSA}\u0905`);
check("a cut with no room keeps nothing", cut("abc", 0, true) === "" && cut("abc", 0, false) === "");
check("a cut with room for everything keeps everything", cut("abc", 9, false) === "abc");

// Node's own segmenter implements the same annex: random strings over the properties the rules
// tell apart must split the same way.
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const POOL = [0x61, 0x0d, 0x0a, 0x01, 0x0301, 0x200d, 0xfe0f, 0x1f1ef, 0x1f1f5, 0x1f44d, 0x1f3fd, 0x2764,
  0x0915, 0x094d, 0x0937, 0x093f, 0x0903, 0x0995, 0x09cd, 0x0600, 0x1100, 0x1161, 0x11a8, 0xac00,
  0xac01, 0x05d0, 0x05b8, 0x0e33, 0xe0061];
let seed = 12345;
const random = (): number => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x80000000;
};
let mismatch = "";
for (let k = 0; k < 4000 && mismatch === ""; k++) {
  let s = "";
  const n = 1 + Math.floor(random() * 8);
  for (let j = 0; j < n; j++) s += String.fromCodePoint(POOL[Math.floor(random() * POOL.length)]);
  const want = [...segmenter.segment(s)].map((x) => x.index);
  want.push(s.length);
  if (JSON.stringify(graphemeBoundaries(s)) !== JSON.stringify(want)) {
    mismatch = [...s].map((c) => (c.codePointAt(0) as number).toString(16)).join(" ");
  }
}
check("boundaries agree with Intl.Segmenter", mismatch === "", `first mismatch: ${mismatch}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
