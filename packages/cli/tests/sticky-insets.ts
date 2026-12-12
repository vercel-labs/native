// Sticky insets (CSS Positioned Layout 3 §3.1, §3.4): percentages resolve against the scrollport,
// an auto inset counts as zero when sizing the sticky view rectangle, and when that rectangle is
// smaller than the box the inset that yields is the end one in the containing block's writing mode
// and direction.
//   node tests/sticky-insets.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Every horizontal case: a 100px-wide scrollport scrolled 200px into a 400px containing block, with
// an 80px box 320px from the containing block's left and both insets 30px, so the view rectangle is
// 40px too small and one inset has to give. Every vertical case is the same on the other axis.
const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; }
body { font: 16px/1 monospace; }
.hs { overflow: hidden; width: 100px; height: 60px; }
.hs > div { width: 400px; height: 50px; }
.hs .s { position: sticky; left: 30px; right: 30px; width: 80px; height: 20px; margin-left: 320px;
  background: #0000ff; }
.vs { overflow: hidden; width: 60px; height: 100px; display: inline-block; vertical-align: top; }
.vs > div { display: flow-root; width: 50px; height: 400px; }
.vs .s { position: sticky; top: 30px; bottom: 30px; width: 20px; height: 80px; margin-top: 320px;
  background: #0000ff; }
.rtl { direction: rtl; }
.vrl { writing-mode: vertical-rl; }
.vlr { writing-mode: vertical-lr; }
.slr { writing-mode: sideways-lr; }
/* A percentage inset measures the 200px scrollport, not the 1000px containing block. */
#pc { overflow: hidden; width: 60px; height: 200px; }
#pc > div { height: 1000px; }
#pcs { position: sticky; top: 10%; height: 20px; background: #00ff00; }
/* top: auto; bottom: 70px on an 80px box in a 100px scrollport: the auto top counts as zero, so
   the bottom inset shrinks to 20px, which already holds the box where it is. */
#au { overflow: hidden; width: 60px; height: 100px; }
#au > div { display: flow-root; height: 500px; }
#aus { position: sticky; bottom: 70px; height: 80px; margin-top: 100px; background: #ff0000; }
#out { position: fixed; right: 0; bottom: 0; background: #ffffff; white-space: pre; }
</style></head><body>
<div class="hs" id="hltr"><div><div class="s"></div></div></div>
<div class="hs" id="hrtl"><div class="rtl"><div class="s"></div></div></div>
<div class="hs" id="hvrl"><div class="vrl"><div class="s"></div></div></div>
<div class="hs" id="hvlr"><div class="vlr"><div class="s"></div></div></div>
<div class="vs" id="vhtb"><div><div class="s"></div></div></div><div class="vs" id="vvrl"><div class="vrl"><div class="s"></div></div></div><div class="vs" id="vvrlrtl"><div class="vrl rtl"><div class="s"></div></div></div><div class="vs" id="vslr"><div class="slr"><div class="s"></div></div></div>
<div id="pc"><div><div id="pcs"></div></div></div>
<div id="au"><div><div id="aus"></div></div></div>
<div id="out">x</div>
<script>
const H = ["hltr", "hrtl", "hvrl", "hvlr"];
const V = ["vhtb", "vvrl", "vvrlrtl", "vslr"];
const out = document.getElementById("out");
const rel = (id: string, horizontal: boolean): number => {
  const sc = document.getElementById(id);
  const s = sc.firstElementChild.firstElementChild;
  const a = sc.getBoundingClientRect();
  const b = s.getBoundingClientRect();
  return Math.round(horizontal ? b.left - a.left : b.top - a.top);
};
out.addEventListener("click", () => {
  for (const id of H) document.getElementById(id).scrollLeft = 200;
  for (const id of V) document.getElementById(id).scrollTop = 200;
  document.getElementById("pc").scrollTop = 100;
  document.getElementById("au").scrollTop = 100;
  out.textContent = H.map((id) => rel(id, true)).join(" ") + " | " +
    V.map((id) => rel(id, false)).join(" ") + " | " + rel("pc", false) + " " + rel("au", false);
});
</script>
</body></html>`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-sticky-insets-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const run = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "click #out | print #out", NATIVE_SNAPSHOT: join(dir, "out.png") },
});
if (run.status !== 0) throw new Error(`render failed\n${run.stderr}`);
const got = (run.stdout.split("\n")[0] ?? "").split(" | ");
// Each box's offset from its scrollport's start edge. Where the left (top) inset holds, the box
// sits 30px in; where the right (bottom) one holds, its far edge sits 30px from the far side, -10.
const want = [
  // Horizontal: the end side is the right in ltr and vertical-lr, the left in rtl and vertical-rl.
  ["horizontal ltr / rtl / vertical-rl / vertical-lr", "30 -10 -10 30"],
  // Vertical: the end side is the bottom, except in a vertical box whose lines run upward —
  // vertical-rl in rtl and sideways-lr in ltr — where it is the top.
  ["vertical horizontal-tb / vertical-rl / vertical-rl rtl / sideways-lr", "30 30 -10 -10"],
  // top: 10% is 20px of the scrollport; the auto top lets bottom: 70px shrink to 20px.
  ["percentage of scrollport / auto counts as zero", "20 0"],
];
check("print sections", got.length === want.length, `got ${JSON.stringify(run.stdout)}`);
for (let i = 0; i < want.length; i++) {
  check(want[i][0], got[i] === want[i][1], `got ${JSON.stringify(got[i])}, want ${JSON.stringify(want[i][1])}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
