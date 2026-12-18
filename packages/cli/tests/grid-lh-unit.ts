// The lh unit in grid track sizes: it is the computed line height of the element the track belongs
// to, with `normal` converted to an absolute length from the font's metrics (CSS Values 4
// §6.1.1). Grid track lengths compute to absolute lengths while percentages stay relative
// (CSS Grid 1 §7.2), so an inherited track does not use the child's line height.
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
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; font-family: sans-serif; }
.g { display: grid; grid-auto-rows: 10px; width: 400px; }
.g > div { height: 10px; }
/* A: line-height: normal, whose line height comes from the font's own metrics */
.a { font-size: 20px; line-height: normal; grid-template-columns: 1lh 2lh; }
/* B: a number line height, which multiplies this box's font size: 1lh is 15px here */
.b { font-size: 10px; line-height: 1.5; grid-template-columns: 3lh 1lh; }
/* C: a px line height */
.c { font-size: 16px; line-height: 24px; grid-template-columns: 2lh 6px 1lh; }
/* D: the number inherits, and the font size it meets on this box is the one that applies */
.p { font-size: 10px; line-height: 1.5; }
.d { font-size: 20px; grid-template-columns: 2lh; }
/* E: an lh row track */
.e { font-size: 10px; line-height: 1.5; grid-template-rows: 3lh; }
/* F: lh in both sides of a minmax(), whose minimum is the larger one */
.m { font-size: 10px; line-height: 1.5; grid-template-columns: minmax(2lh, 1lh); }
/* G: one line of text at the font size and line height grid A asks for */
.f { font-size: 20px; line-height: normal; }
/* H: an lh inside a calc(), which is the computed line height there too: 1lh + 5px */
.n { font-size: 10px; line-height: 1.5; grid-template-columns: minmax(calc(1lh + 5px), 0px); }
/* I: the same bound under a normal line height, which only the font knows */
.o { font-size: 20px; line-height: normal; grid-template-columns: minmax(calc(1lh + 5px), 0px); }
.track-parent { line-height: 20px; width: 200px;
  grid-template-columns: [start] minmax(calc(1lh + 5px), 0px) 1lh minmax(calc(1lh + 10%), 0px) [end]; }
.track-child { line-height: 40px; width: 100px; grid-template-columns: inherit; }
</style></head><body>
<div class="g a" id="a"><div style="background: #ff0000"></div><div style="background: #00c000"></div></div>
<div class="g b" id="b"><div style="background: #0000ff"></div><div style="background: #0000a0"></div></div>
<div class="g c" id="c"><div style="background: #ff8800"></div><div style="background: #888888"></div><div style="background: #0088ff"></div></div>
<div class="p"><div class="g d" id="d"><div style="background: #800080"></div></div></div>
<div class="g e" id="e"><div style="background: #008080"></div></div>
<div class="g m" id="m"><div style="background: #806000"></div></div>
<div class="f" id="f">x</div>
<div class="g n" id="n"><div style="background: #400040"></div></div>
<div class="g o" id="o"><div style="background: #004040"></div></div>
<div class="track-parent" id="track-parent"><div class="g track-child" id="track-child">
  <div></div><div></div><div></div>
</div></div>
<script>
window.addEventListener("load", () => {
  const el = (id) => document.getElementById(id);
  const box = (id) => el(id).getBoundingClientRect();
  const kid = (id, i) => el(id).children[i].getBoundingClientRect();
  const round = Math.round;
  console.log("normal " + round(kid("a", 0).width) + " " + round(kid("a", 1).width));
  console.log("line " + round(box("f").height));
  console.log("number " + round(kid("b", 0).width) + " " + round(kid("b", 1).width));
  console.log("px " + round(kid("c", 0).width) + " " + round(kid("c", 1).width) + " " +
    round(kid("c", 2).width));
  console.log("inherit " + round(kid("d", 0).width));
  console.log("row " + round(box("e").height));
  console.log("minmax " + round(kid("m", 0).width));
  console.log("calc number " + round(kid("n", 0).width));
  console.log("calc normal " + round(kid("o", 0).width));
  const trackWidths = () => round(kid("track-child", 0).width) + " " +
    round(kid("track-child", 1).width) + " " + round(kid("track-child", 2).width);
  console.log("inherited tracks " + trackWidths());
  el("track-parent").style.lineHeight = "30px";
  console.log("restyled tracks " + trackWidths());
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-grid-lh-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const buildLog = `${b.stdout}${b.stderr}`;
const refused = buildLog.split("\n").find((line) => line.includes("grid-template"));
check("lh track sizes compile without a warning", refused === undefined, refused ?? "");

const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const out = `${r.stdout}${r.stderr}`;

/** The numbers one logged line printed after its label. */
function nums(label: string): number[] {
  const line = out.split("\n").find((l) => l.startsWith(`${label} `));
  return line === undefined ? [] : line.slice(label.length + 1).split(" ").map(Number);
}

const img = decodePng(png);
const S = img.w / 400;
/** The colour at a CSS position of the page, as "r,g,b". */
const at = (x: number, y: number): string => {
  const o = (Math.round(y * S) * img.w + Math.round(x * S)) * 4;
  return `${img.rgba[o]},${img.rgba[o + 1]},${img.rgba[o + 2]}`;
};

  // A: one lh is the line height of the same font and font size, which `normal` takes from the font,
  // and two lh are twice it. A track that resolved to no line at all would have no width.
  const [a1 = -1, a2 = -1] = nums("normal");
  const [line = -1] = nums("line");
  check("one lh of line-height: normal takes the height of a line",
    a1 > 0 && Math.abs(a1 - line) <= 1, `got ${a1} for a ${line}px line`);
  check("and two lh take twice that line", a1 > 0 && Math.abs(a2 - 2 * a1) <= 2, `got ${a1} and ${a2}`);

  // B: a number line height is that many font sizes: 1.5 x 10px, times the number of lh.
  const [b1 = -1, b2 = -1] = nums("number");
  check("3lh of a 1.5 line height on a 10px font is 45px", b1 === 45, `got ${b1}`);
  check("and 1lh of it is 15px", b2 === 15, `got ${b2}`);
  const BLUE = "0,0,255", DARK_BLUE = "0,0,160", WHITE = "255,255,255";
  check("the tracks start and end where those lengths say",
    at(44, 15) === BLUE && at(46, 15) === DARK_BLUE && at(61, 15) === WHITE,
    `got ${at(44, 15)} / ${at(46, 15)} / ${at(61, 15)}`);

  // C: a px line height, which needs no font metrics at all.
  const [c1 = -1, c2 = -1, c3 = -1] = nums("px");
  check("2lh of a 24px line height is 48px, next to a fixed track", c1 === 48 && c2 === 6, `got ${c1} and ${c2}`);
  check("and 1lh of it is 24px", c3 === 24, `got ${c3}`);

  // D: the number inherits and this box's 20px font size multiplies it, not the parent's 10px.
  const [d1 = -1] = nums("inherit");
  check("an inherited number line height meets the font size of the box with the track",
    d1 === 60, `got ${d1}`);

  // E: a row track of lh sizes the row, and the grid with it.
  const [e1 = -1] = nums("row");
  check("a 3lh row of a 1.5 line height on a 10px font is 45px tall", e1 === 45, `got ${e1}`);

  // F: both sides of a minmax() take lh, and the larger minimum is the track's size.
  const [m1 = -1] = nums("minmax");
  check("minmax(2lh, 1lh) is 30px, so the minimum holds", m1 === 30, `got ${m1}`);

  // H: a mixed-unit bound, whose lh is the computed line height inside a calc() as well: under a
  // 1.5 line height on a 10px font one lh is 15px, so the minimum is 20px.
  const [n1 = -1] = nums("calc number");
  check("calc(1lh + 5px) under a 1.5 line height on a 10px font is 20px", n1 === 20, `got ${n1}`);

  // I: the same bound under line-height: normal, whose line height only the font knows, so the
  // minimum is that line plus the 5px.
  const [o1 = -1] = nums("calc normal");
  check("calc(1lh + 5px) of line-height: normal adds 5px to the line",
    o1 > 0 && Math.abs(o1 - (line + 5)) <= 1, `got ${o1} for a ${line}px line`);

const [calcTrack = -1, bareTrack = -1, percentTrack = -1] = nums("inherited tracks");
check("inherited columns resolve bare and calculated lh against the parent",
  calcTrack === 25 && bareTrack === 20, `got ${calcTrack}px and ${bareTrack}px`);
check("an inherited calculation resolves its percentage against the child's 100px grid",
  percentTrack === 30, `got ${percentTrack}px`);
check("changing the parent's line height recomputes the inherited columns",
  nums("restyled tracks").join(" ") === "35 30 40", `got ${nums("restyled tracks").join(" ")}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
