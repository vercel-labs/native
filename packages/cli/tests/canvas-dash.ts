// Canvas 2D line dash: the state (setLineDash, getLineDash, lineDashOffset, validation, save and
// restore) and the painted strokes, read back from the bitmap and checked in the page's snapshot
// at 2x. The rows are Chrome 158's for the same page: two 1 px dashed lines with a 3-on, 3-off
// pattern, the second shifted by 3 px, then the same pattern on a 4 px pen and an odd pattern with
// a phase on a 3 px pen.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=100"><style>
body { margin: 0; background: #ffffff; }
canvas { position: absolute; left: 0; top: 0; }
</style></head><body>
<canvas id="c" width="200" height="100"></canvas>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const canvas = document.getElementById("c") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const at = (x: number, y: number): string => {
  const d = ctx.getImageData(x, y, 1, 1).data;
  return d[0] + "," + d[1] + "," + d[2] + "," + d[3];
};

ctx.strokeStyle = "#141414";
ctx.lineWidth = 1;

// The reported page: two 1 px dashed lines, the second shifted by lineDashOffset.
ctx.setLineDash([3, 3]);
ctx.beginPath();
ctx.moveTo(10, 20.5);
ctx.lineTo(190, 20.5);
ctx.stroke();
ctx.lineDashOffset = 3;
ctx.beginPath();
ctx.moveTo(10, 40.5);
ctx.lineTo(190, 40.5);
ctx.stroke();
console.log("offset " + ctx.lineDashOffset);

// An all-zero list is kept as given and strokes solid, and an empty list is solid too.
ctx.setLineDash([2, 2]);
ctx.setLineDash([0, 0]);
ctx.beginPath();
ctx.moveTo(10, 10.5);
ctx.lineTo(23, 10.5);
ctx.stroke();
ctx.setLineDash([]);
ctx.beginPath();
ctx.moveTo(10, 5.5);
ctx.lineTo(23, 5.5);
ctx.stroke();
ctx.beginPath();
ctx.moveTo(10, 50.5);
ctx.lineTo(30, 50.5);
ctx.stroke();

// The state: the pattern reads back doubled; negative, non-finite and all-zero lists follow the
// standard, and save()/restore() carry the pattern and phase.
ctx.setLineDash([3, 3]);
console.log("dash " + JSON.stringify(ctx.getLineDash()));
ctx.setLineDash([5]);
console.log("odd " + JSON.stringify(ctx.getLineDash()));
ctx.setLineDash([2, 2]);
ctx.setLineDash([1, -1]);
console.log("negative " + JSON.stringify(ctx.getLineDash()));
ctx.setLineDash([Infinity, 1]);
console.log("infinite " + JSON.stringify(ctx.getLineDash()));
ctx.setLineDash([0, 0]);
console.log("zero " + JSON.stringify(ctx.getLineDash()));
let nullError = "false";
try { ctx.setLineDash(null); } catch (e) { nullError = String(e instanceof TypeError); }
console.log("null " + nullError);
let numberError = "false";
try { ctx.setLineDash(5); } catch (e) { numberError = String(e instanceof TypeError); }
console.log("number " + numberError);
ctx.setLineDash([3, 3]);
ctx.lineDashOffset = 3;
ctx.save();
ctx.setLineDash([1, 1]);
ctx.lineDashOffset = 0;
ctx.restore();
console.log("restore " + JSON.stringify(ctx.getLineDash()) + " " + ctx.lineDashOffset);

// The rows: 3 on at x 10..12, off 13..15, on 16..18; the offset line starts off.
const dark = (x: number, y: number): boolean => at(x, y) === "20,20,20,255";
const clear = (x: number, y: number): boolean => at(x, y) === "0,0,0,0";
console.log("row dash " + (dark(10, 20) && dark(11, 20) && dark(12, 20) &&
  clear(13, 20) && clear(14, 20) && clear(15, 20) && dark(16, 20) && dark(17, 20) && dark(18, 20)));
console.log("row offset " + (clear(10, 40) && clear(11, 40) && clear(12, 40) &&
  dark(13, 40) && dark(14, 40) && dark(15, 40) && clear(16, 40) && clear(17, 40) && clear(18, 40)));

// An empty list strokes solid again.
ctx.setLineDash([]);
ctx.beginPath();
ctx.moveTo(10, 50.5);
ctx.lineTo(30, 50.5);
ctx.stroke();
console.log("solid " + (dark(10, 50) && dark(15, 50) && dark(25, 50)));
// A butt cap ends at x = 23, so the last whole pixel the line covers is 22.
const rowZero = dark(10, 10) && dark(15, 10) && dark(22, 10);
console.log("row zero " + rowZero + " [" + at(10, 10) + " " + at(22, 10) + " " + at(10, 11) + " " + at(10, 9) + "]");

// A dash is a length in canvas px whatever the pen's width: the 3-on, 3-off pattern keeps its
// runs on a 4 px line, as it does on the 1 px one above.
ctx.setLineDash([3, 3]);
ctx.lineDashOffset = 0;
ctx.lineWidth = 4;
ctx.beginPath();
ctx.moveTo(10, 60.5);
ctx.lineTo(30, 60.5);
ctx.stroke();
console.log("row wide " + (dark(10, 60) && dark(11, 60) && dark(12, 60) &&
  clear(13, 60) && clear(14, 60) && clear(15, 60) && dark(16, 60) && dark(17, 60) && dark(18, 60)));
// An odd pattern repeats; with a 3 px pen and the phase 1 px in, the runs are 2 on, 1 off, 2 on,
// 3 off, 1 on, 2 off, ... from x 10.
ctx.setLineDash([3, 1, 2]);
ctx.lineDashOffset = 1;
ctx.lineWidth = 3;
ctx.beginPath();
ctx.moveTo(10, 80.5);
ctx.lineTo(40, 80.5);
ctx.stroke();
console.log("row odd " + (dark(10, 80) && dark(11, 80) && clear(12, 80) &&
  dark(13, 80) && dark(14, 80) && clear(15, 80) && clear(16, 80) && clear(17, 80) &&
  dark(18, 80) && clear(19, 80) && clear(20, 80)));
`;

const EXPECTED = [
  "offset 3",
  "dash [3,3]",
  "odd [5,5]",
  "negative [2,2]",
  "infinite [2,2]",
  "zero [0,0]",
  "null true",
  "number true",
  "restore [3,3] 3",
  "row dash true",
  "row offset true",
  "solid true",
  "row zero true [20,20,20,255 20,20,20,255 0,0,0,0 0,0,0,0]",
  "row wide true",
  "row odd true",
];

const dir = mkdtempSync(join(tmpdir(), "native-canvas-dash-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
const img: Image = decodePng(png);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}: ${JSON.stringify(got)}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

/** The red channel at CSS coordinates (cx, cy): the snapshot is 2 device px per CSS px, so a
 *  1 px line covers two device rows at a fraction of its ink, and a dash is ink against paper. */
function red(cx: number, cy: number): number {
  const o = (cy * 2 * img.w + cx * 2) * 4;
  return img.rgba[o];
}
const ink = (v: number): boolean => v < 200;
const paper = (v: number): boolean => v > 240;
check("the dashes reach the page at 2x", ink(red(11, 20)) && paper(red(14, 20)) && ink(red(17, 20)),
  `got ${red(11, 20)}, ${red(14, 20)}, ${red(17, 20)}`);
check("the offset shifts the second line on the page", paper(red(11, 40)) && ink(red(14, 40)) &&
  paper(red(17, 40)), `got ${red(11, 40)}, ${red(14, 40)}, ${red(17, 40)}`);
check("a cleared dash strokes solid", ink(red(15, 50)), `got ${red(15, 50)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
