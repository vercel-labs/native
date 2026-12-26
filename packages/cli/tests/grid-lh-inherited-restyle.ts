// The lh unit in grid track sizes is an inherited length: a track size in lh computes to px when
// the element is styled, and the line height it took its length from is a value the element
// inherits. So a line-height (or font-size) moved on an ancestor has to compute the descendants
// whose tracks hold an lh again, or their tracks keep the px length of the old line.
//   npm test
//
// The page is rendered twice, once with the inherited-only fast path (its default) and once with
// it off (NATIVE_INHERITED_ONLY=0), and the two snapshots have to agree pixel for pixel: the fast
// path may change how much work a frame does, never what it draws.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const W = 400, H = 300;
// #wrap writes the line height the descendants' tracks resolve against. #own keeps its tracks
// whatever the ancestor says, since it declares a line height of its own. #deep sits two boxes
// below #wrap, so reaching it takes the walk through boxes that declare nothing.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#wrap { font-size: 10px; line-height: 1.5; }
.g { position: absolute; left: 0; width: ${W}px; display: grid; grid-auto-rows: 10px; }
.g > div { height: 10px; }
/* 1lh and 2lh: 15px and 30px while the line is 1.5 x 10px. */
#kids { top: 0; grid-template-columns: 1lh 2lh; }
#calc { top: 20px; grid-template-columns: minmax(calc(1lh + 5px), 0px); }
/* A row track in lh sizes the grid itself, and the box in it fills the row. */
#rows { top: 40px; grid-template-rows: 3lh; }
#rows > div { height: auto; }
#deep { top: 180px; grid-template-columns: 1lh 2lh; }
/* Its own line height: 30px, so 1lh stays 30px whatever the ancestor says. */
#own { top: 200px; line-height: 30px; grid-template-columns: 1lh 2lh; }
</style></head><body>
<div id="wrap">
  <div class="g" id="kids"><div style="background: #ff0000"></div><div style="background: #00c000"></div></div>
  <div class="g" id="calc"><div style="background: #0000ff"></div></div>
  <div class="g" id="rows"><div style="background: #ff8800"></div></div>
  <div><div><div class="g" id="deep"><div style="background: #800080"></div><div style="background: #008080"></div></div></div></div>
  <div class="g" id="own"><div style="background: #806000"></div><div style="background: #400040"></div></div>
</div>
<script>
window.addEventListener("load", function () {
  var el = function (id) { return document.getElementById(id); };
  var w = function (id, i) { return Math.round(el(id).children[i].getBoundingClientRect().width); };
  var h = function (id) { return Math.round(el(id).getBoundingClientRect().height); };
  // The track widths the page settles at, in the order the reads ask for them.
  var log = function (label) {
    el("kids").offsetTop;
    console.log(label + " " + w("kids", 0) + " " + w("kids", 1) + " " + w("calc", 0) + " " +
      w("deep", 0) + " " + w("deep", 1) + " " + h("rows") + " " + w("own", 0) + " " + w("own", 1));
  };
  log("initial");
  // A number line height on the ancestor: 2 x 10px, so 1lh is 20px.
  el("wrap").style.lineHeight = "2";
  log("line height");
  // A larger font under the same number: 2 x 20px, so 1lh is 40px.
  el("wrap").style.fontSize = "20px";
  log("font size");
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-grid-lh-inherited-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

/** Renders the page after the frame the ancestor's write lands in, and returns its snapshot. */
function run(name: string, fast: boolean): { image: Image | null; out: string } {
  const png = join(dir, `${name}.png`);
  const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame 2" };
  if (!fast) env.NATIVE_INHERITED_ONLY = "0";
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  const out = `${r.stdout}${r.stderr}`;
  return { image: r.status === 0 ? decodePng(png) : null, out };
}

const fast = run("fast", true);
if (fast.image === null) throw new Error(`render failed\n${fast.out.split("\n").slice(-6).join("\n")}`);
const slow = run("slow", false);
check("the full-pass page renders", slow.image !== null, slow.out.split("\n").slice(-6).join("\n"));

/** The numbers one logged line printed after its label. */
function nums(out: string, label: string): number[] {
  const line = out.split("\n").find((l) => l.startsWith(`${label} `));
  return line === undefined ? [] : line.slice(label.length + 1).split(" ").map(Number);
}

// The initial line is 1.5 x 10px, so 1lh is 15px, 2lh 30px, calc(1lh + 5px) 20px and 3lh 45px.
check("the initial tracks resolve lh against the inherited line height",
  nums(fast.out, "initial").join(" ") === "15 30 20 15 30 45 30 60",
  `got ${nums(fast.out, "initial").join(" ")}`);

// A number line height on the ancestor: the number is the same one the grids inherit, and their
// font size is still 10px, so 1lh is 20px. The tracks keep their old px lengths if the inherited
// change never reaches the grids.
check("a line height moved on an ancestor recomputes an lh track below it",
  nums(fast.out, "line height").join(" ") === "20 40 25 20 40 60 30 60",
  `got ${nums(fast.out, "line height").join(" ")}`);

// The same number line height under a font size of 20px: 1lh is 40px, and the two boxes deep in
// the page follow it as well.
check("a font size moved on an ancestor recomputes it too",
  nums(fast.out, "font size").join(" ") === "40 80 45 40 80 120 30 60",
  `got ${nums(fast.out, "font size").join(" ")}`);

// The tracks are drawn where those lengths say: the first 1lh track is 40px wide now, the 2lh one
// 80px, and both are red then green.
const img = fast.image;
const S = img.w / W;
const at = (x: number, y: number): string => {
  const o = (Math.round(y * S) * img.w + Math.round(x * S)) * 4;
  return `${img.rgba[o]},${img.rgba[o + 1]},${img.rgba[o + 2]}`;
};
const RED = "255,0,0", GREEN = "0,192,0", WHITE = "255,255,255", BLUE = "0,0,255", ORANGE = "255,136,0";
check("the first lh track is drawn at its recomputed width",
  at(20, 5) === RED && at(60, 5) === GREEN && at(130, 5) === WHITE,
  `got ${at(20, 5)} / ${at(60, 5)} / ${at(130, 5)}`);
check("and so is a calculated lh track", at(10, 25) === BLUE && at(30, 25) === BLUE && at(60, 25) === WHITE,
  `got ${at(10, 25)} / ${at(30, 25)} / ${at(60, 25)}`);
check("a row track in lh follows the line height too", at(10, 100) === ORANGE && at(10, 170) === WHITE,
  `got ${at(10, 100)} / ${at(10, 170)}`);

if (slow.image !== null) {
  const a = img, c = slow.image;
  let differing = 0;
  if (a.w !== c.w || a.h !== c.h) differing = a.w * a.h;
  else {
    for (let i = 0; i < a.rgba.length; i += 4) {
      if (a.rgba[i] !== c.rgba[i] || a.rgba[i + 1] !== c.rgba[i + 1] || a.rgba[i + 2] !== c.rgba[i + 2]) differing++;
    }
  }
  check("the inherited fast path draws what the full pass draws", differing === 0,
    `${differing} pixels differ`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
