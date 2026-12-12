// Multi-column layout: a set count splits the content into that many columns, columns balance
// when the height is auto, fill in order when it is not, and a spanning child takes the width.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body { margin: 0; background: #ffffff; font: 10px/1 sans-serif; }
#m0 { columns: 2; column-gap: 0; width: 200px; height: 100px; column-fill: auto; }
#m0 > div { font-size: 0; }
#m0 #g1 { background: #0000ff; border: 5px solid #ff0000; }
#m0 #g1 > div { height: 50px; }
#m1 { columns: 3; column-gap: 10px; width: 320px; }
#m1 > div { height: 40px; font-size: 0; }
#m2 { columns: 2; column-gap: 10px; width: 200px; height: 100px; column-fill: auto;
      column-rule: 2px solid #ff0000; margin-top: 20px; }
#m2 > div { height: 60px; font-size: 0; }
#m3 { columns: 2; column-gap: 10px; width: 200px; margin-top: 20px; }
#m3 > div { height: 60px; font-size: 0; }
#m3 #s3 { column-span: all; height: 10px; background: #000000; }
#m4 { columns: 2; column-gap: 0; width: 200px; height: 150px; column-fill: auto; margin-top: 20px; }
#m4 > div { height: 50px; font-size: 0; }
#m4 #d3 { break-before: column; }
#m5 { columns: 2; column-gap: 0; width: 200px; height: 150px; column-fill: auto; margin-top: 20px; }
#m5 > div { height: 50px; font-size: 0; }
#m5 #e4 { break-before: avoid; }
#m6 { columns: 2; column-gap: 0; width: 200px; height: 100px; column-fill: auto; margin-top: 20px; }
#m6 > div { height: 50px; margin-bottom: 20px; font-size: 0; }
#m6 #f2 { margin-top: 20px; }
#m7 { columns: 2; column-height: 25px; column-wrap: wrap; column-gap: 0; width: 200px; margin-top: 20px; }
#m7 > div { height: 60px; font-size: 0; background: #0000ff; }
#m8 { columns: 2; column-gap: 0; width: 200px; margin-top: 20px; }
#m8 #s8 { column-span: all; height: 10px; margin: 5% 10%; background: #0000ff; }
#m9 { columns: 2; column-gap: 0; width: 200px; margin-top: 20px; }
#m9 #s9 { column-span: all; width: 100px; height: 10px; margin: 0 auto; background: #00ff00; }
#m10 { columns: 2; column-gap: 0; width: 200px; height: 100px; column-fill: auto; margin-top: 20px; }
#m10 > div { height: 20px; font-size: 0; }
#m10 #q10 { margin-left: 10%; background: #ffff00; }
#m11, #m12 { columns: 2; column-gap: 0; width: 200px; margin-top: 20px; }
#m11 > div, #m12 > div { column-span: all; height: 10px; font-size: 0; background: #0000ff; }
#m11 #t11a { margin-bottom: 20px; } #m11 #t11b { margin-top: 30px; }
#m12 #t12a { margin-bottom: -20px; } #m12 #t12b { margin-top: 30px; }
#m13, #m14 { columns: 2; column-gap: 0; width: 200px; margin-top: 20px; }
#m13 > div, #m14 > div { height: 20px; font-size: 0; background: #ff0000; }
#m13 #u13, #m14 #u14 { column-span: all; height: 40px; margin-bottom: -10px; background: #0000ff; }
#m15, #m16, #m17 { columns: 2; column-gap: 0; width: 200px; margin-top: 20px; }
#m15 > div, #m16 > div, #m17 > div { column-span: all; height: 10px; }
#m15 #a15 { margin-bottom: 10px; }
#m15 #b15 { height: 0; margin: 20px 0 30px; }
#m15 #c15 { margin-top: 40px; }
#m16 { direction: rtl; }
#m16 #s16 { direction: ltr; width: 300px; margin: 0 auto; }
#m17 { column-fill: auto; }
#m17 #a17 { margin-bottom: 30px; }
#m17 #b17 { height: 0; margin: -20px 0 25px; }
#m17 #c17 { column-span: none; margin-top: 15px; }
.c1 { background: #ff0000; } .c2 { background: #00ff00; } .c3 { background: #0000ff; } .c4 { background: #ffff00; }
</style></head><body>
<div id="m0"><div id="g1"><div id="g1a"></div><div id="g1b"></div></div></div>
<div id="m7"><div id="n7"></div></div>
<div id="m1"><div id="a1" class="c1"></div><div id="a2" class="c2"></div><div id="a3" class="c3"></div><div id="a4" class="c4"></div></div>
<div id="m2"><div id="b1" class="c1"></div><div id="b2" class="c2"></div></div>
<div id="m3"><div id="c1" class="c1"></div><div id="s3"></div><div id="c2" class="c2"></div></div>
<div id="m4"><div id="d1"></div><div id="d2"></div><div id="d3"></div><div id="d4"></div></div>
<div id="m5"><div id="e1"></div><div id="e2"></div><div id="e3"></div><div id="e4"></div></div>
<div id="m6"><div id="f1"></div><div id="f2"></div></div>
<div id="m8"><div id="s8"></div></div>
<div id="m9"><div id="s9"></div></div>
<div id="m10"><div id="q10"></div></div>
<div id="m11"><div id="t11a"></div><div id="t11b"></div></div>
<div id="m12"><div id="t12a"></div><div id="t12b"></div></div>
<div id="m13"><div id="u13"></div><div id="v13a"></div><div id="v13b"></div></div>
<div id="m14"><div id="u14"></div></div>
<div id="m15"><div id="a15"></div><div id="b15"></div><div id="c15"></div></div>
<div id="m16"><div id="s16"></div></div>
<div id="m17"><div id="a17"></div><div id="b17"></div><div id="c17"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
window.addEventListener("load", () => {
  const rects = [];
  for (const id of ["m0", "g1", "g1a", "g1b",
                    "m1", "a1", "a2", "a3", "a4", "m2", "b1", "b2", "m3", "c1", "s3", "c2",
                    "m4", "d1", "d2", "d3", "d4", "m5", "e1", "e2", "e3", "e4", "m6", "f1", "f2",
                    "m7", "n7", "m8", "s8", "m9", "s9", "m10", "q10",
                    "m11", "t11a", "t11b", "m12", "t12a", "t12b",
                    "m13", "u13", "v13a", "v13b", "m14", "u14",
                    "m15", "a15", "b15", "c15", "m16", "s16", "m17", "a17", "b17", "c17"]) {
    const r = document.getElementById(id)!.getBoundingClientRect();
    rects.push([id, Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]);
  }
  console.log("rects=" + JSON.stringify(rects));
});
`;

const dir = mkdtempSync(join(tmpdir(), "native-multicol-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
check("multicol compiles without a warning", !/column-count|column-width|columns|column-fill|column-span|column-rule/.test(b.stdout + b.stderr), b.stderr);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const img = decodePng(png);
const out = `${r.stdout}${r.stderr}`;
const line = out.split("\n").find((l) => l.startsWith("rects="));
const rects: Record<string, number[]> = {};
if (line !== undefined) for (const e of JSON.parse(line.slice(6)) as [string, number, number, number, number][]) {
  rects[e[0]] = [e[1], e[2], e[3], e[4]];
}
const colorAt = (x: number, y: number): string => {
  const o = (Math.round(y * 2) * img.w + Math.round(x * 2)) * 4;
  return `${img.rgba[o]},${img.rgba[o + 1]},${img.rgba[o + 2]}`;
};

const near = (a: number | undefined, b: number): boolean => a !== undefined && Math.abs(a - b) <= 1;
// A box taller than its column keeps its content in order across the columns it reaches, and the
// pieces that hold its top and bottom edges are the ones that draw its top and bottom borders.
check("a split box paints its background in every column it reaches",
  colorAt(50, 20) === "0,0,255" && colorAt(150, 20) === "0,0,255",
  `${colorAt(50, 20)} / ${colorAt(150, 20)}`);
check("a split box draws its top border in the first column only",
  colorAt(50, 3) === "255,0,0" && colorAt(150, 3) === "0,0,255",
  `${colorAt(50, 3)} / ${colorAt(150, 3)}`);
check("a split box draws its bottom border in the last column only",
  colorAt(150, 52) === "255,0,0" && colorAt(50, 52) === "0,0,255",
  `${colorAt(150, 52)} / ${colorAt(50, 52)}`);
check("the boxes past a split carry on at the top of the next column",
  near(rects.g1a?.[0], 5) && near(rects.g1a?.[1], 5) && near(rects.g1b?.[0], 105) && near(rects.g1b?.[1], 0),
  JSON.stringify([rects.g1, rects.g1a, rects.g1b]));
const m1t = rects.m1?.[1];
check("three columns of a 320px box are 100px wide", near(rects.a1?.[2], 100), JSON.stringify(rects.a1));
check("the columns balance: two items each",
  m1t !== undefined && near(rects.a2?.[1], m1t + 40) && near(rects.a3?.[0], 110) && near(rects.a3?.[1], m1t),
  JSON.stringify([rects.m1, rects.a1, rects.a2, rects.a3]));
check("the box is as tall as its balanced columns", near(rects.m1?.[3], 80), JSON.stringify(rects.m1));
check("a definite height fills the columns in order", near(rects.b1?.[0], 0) && near(rects.b2?.[0], 105),
  JSON.stringify([rects.b1, rects.b2]));
const m2t = rects.m2?.[1];
check("the column rule sits in the gutter",
  colorAt(99, (m2t ?? 0) + 30) === "255,0,0" && colorAt(96, (m2t ?? 0) + 30) === "255,255,255",
  `${colorAt(96, (m2t ?? 0) + 30)} / ${colorAt(99, (m2t ?? 0) + 30)}`);
const m3t = rects.m3?.[1];
check("a spanning child takes the whole width",
  m3t !== undefined && near(rects.s3?.[2], 200) && near(rects.s3?.[1], m3t + 30),
  JSON.stringify([rects.s3, rects.m3]));
check("content after a spanner starts below it", m3t !== undefined && near(rects.c2?.[1], m3t + 40),
  JSON.stringify(rects.c2));
const mt4 = rects.m4?.[1];
check("break-before: column starts the next column",
  mt4 !== undefined && near(rects.d3?.[0], (rects.m4?.[0] ?? 0) + 100) && near(rects.d3?.[1], mt4) &&
  near(rects.d1?.[1], mt4) && near(rects.d4?.[1], mt4 + 50),
  JSON.stringify([rects.m4, rects.d1, rects.d2, rects.d3, rects.d4]));
const mt5 = rects.m5?.[1];
check("an avoided break moves the boxes above it to the next column",
  mt5 !== undefined && near(rects.e3?.[0], (rects.m5?.[0] ?? 0) + 100) && near(rects.e3?.[1], mt5) &&
  near(rects.e1?.[1], mt5) && near(rects.e4?.[1], mt5 + 50),
  JSON.stringify([rects.m5, rects.e1, rects.e2, rects.e3, rects.e4]));
const mt6 = rects.m6?.[1];
check("margins at a column break are truncated",
  mt6 !== undefined && near(rects.f2?.[0], (rects.m6?.[0] ?? 0) + 100) && near(rects.f2?.[1], mt6),
  JSON.stringify([rects.m6, rects.f1, rects.f2]));

const mt7 = rects.m7?.[1];
const c7 = mt7 === undefined ? ["-", "-", "-", "-"]
  : [colorAt(5, mt7 + 5), colorAt(150, mt7 + 5), colorAt(5, mt7 + 30), colorAt(150, mt7 + 37)];
// A column height of 25 with a row gap of one em (10px): the content fills the first row of two
// columns, the 10px left over balances across the second row, which starts a row gap lower.
check("columns of a column height wrap into rows a row gap apart",
  mt7 !== undefined && near(rects.m7?.[3], 60) &&
  c7[0] === "0,0,255" && c7[1] === "0,0,255" && c7[2] === "255,255,255" && c7[3] === "0,0,255",
  `${c7.join(" / ")} ${JSON.stringify([rects.m7, rects.n7])}`);

// A spanner is laid out across the columns, so its containing block is the box's content box: a
// `5% 10%` margin measures 10px above and below and 20px on each side of a 200px box, not of the
// 100px column it would sit in. The box holds the whole spanner, its bottom margin included.
const mt8 = rects.m8?.[1];
check("a spanner's percentage margins resolve against the box, not a column",
  mt8 !== undefined && near(rects.s8?.[0], (rects.m8?.[0] ?? 0) + 20) && near(rects.s8?.[1], mt8 + 10) &&
  near(rects.s8?.[2], 160),
  JSON.stringify([rects.m8, rects.s8]));
check("the box is as tall as the spanner and the bottom margin after it",
  near(rects.m8?.[3], 30), JSON.stringify(rects.m8));
// An auto horizontal margin takes the room the spanner leaves, so `margin: 0 auto` centres it.
const mt9 = rects.m9?.[1];
check("auto margins centre a spanner across the columns",
  mt9 !== undefined && near(rects.s9?.[0], (rects.m9?.[0] ?? 0) + 50) && near(rects.s9?.[1], mt9),
  JSON.stringify([rects.m9, rects.s9]));
// A child that stays inside a column measures its `%` margins against that column.
const mt10 = rects.m10?.[1];
check("a child inside a column resolves its percentage margins against the column",
  mt10 !== undefined && near(rects.q10?.[0], (rects.m10?.[0] ?? 0) + 10) && near(rects.q10?.[1], mt10) &&
  near(rects.q10?.[2], 90),
  JSON.stringify([rects.m10, rects.q10]));

// Two spanners in a row are adjoining block boxes, so the first one's bottom margin collapses with
// the second one's top margin: the largest positive margin plus the most negative one.
const gap = (a: string, b: string): number | undefined =>
  rects[a] === undefined || rects[b] === undefined ? undefined : rects[b][1] - (rects[a][1] + rects[a][3]);
check("adjacent spanners collapse their positive margins",
  near(gap("t11a", "t11b"), 30) && near(rects.m11?.[3], 50),
  JSON.stringify([rects.m11, rects.t11a, rects.t11b]));
check("adjacent spanners collapse a negative margin with a positive one",
  near(gap("t12a", "t12b"), 10) && near(rects.m12?.[3], 30),
  JSON.stringify([rects.m12, rects.t12a, rects.t12b]));

// A negative bottom margin moves the spanner's bottom margin edge above its border box, and the
// flow goes on from that edge: the columns below a 40px spanner with `margin-bottom: -10px` start
// 30px under its top, and an auto height ends there when nothing follows.
const mt13 = rects.m13?.[1];
check("columns below a spanner start at its negative bottom margin edge",
  mt13 !== undefined && near(rects.u13?.[1], mt13) && near(rects.v13a?.[1], mt13 + 30) &&
  near(rects.v13b?.[1], mt13 + 30) && near(rects.m13?.[3], 50),
  JSON.stringify([rects.m13, rects.u13, rects.v13a, rects.v13b]));
const mt14 = rects.m14?.[1];
check("an auto-height box ends at a trailing spanner's negative bottom margin edge",
  mt14 !== undefined && near(rects.u14?.[1], mt14) && near(rects.u14?.[3], 40) && near(rects.m14?.[3], 30),
  JSON.stringify([rects.m14, rects.u14]));

// The empty spanner is positioned by the margins above it, but all four adjoining margins
// collapse into one group for the next spanner (CSS 2.1 §8.3.1).
check("adjoining margins collapse through an empty spanner",
  near(gap("a15", "b15"), 20) && near(gap("a15", "c15"), 40) && near(rects.m15?.[3], 60),
  JSON.stringify([rects.m15, rects.a15, rects.b15, rects.c15]));
check("an overwide spanner keeps its right edge in an RTL containing block",
  near(rects.s16?.[0], (rects.m16?.[0] ?? 0) - 100) && near(rects.s16?.[2], 300),
  JSON.stringify([rects.m16, rects.s16]));
check("a column run starts after the collapsed margin and keeps its own top margin",
  near(gap("a17", "c17"), 30 - 20 + 15) && near(rects.m17?.[3], 45),
  JSON.stringify([rects.m17, rects.a17, rects.b17, rects.c17]));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
