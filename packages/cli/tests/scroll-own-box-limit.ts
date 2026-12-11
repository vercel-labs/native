// An own-space layer whose box runs past the coordinates a raster region can name still draws the
// band the frame shows: the clipped whole-box region is not taken for the whole box, the visible
// band is rastered instead (and the fill path makes what a later scroll exposes). The composited
// picture must equal the flat replay.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-scroll-own-limit-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=340, height=240">
<style>
html, body { margin: 0; width: 340px; height: 240px; background: #ffffff; overflow: hidden; }
#sc { position: absolute; left: 10px; top: 10px; width: 300px; height: 200px; overflow: auto; }
/* A layer scaled far past the raster region's coordinate bound: its whole box is wider and taller
   than the region can name, while the frame shows a band near the scrollport's origin. */
#layer { width: 100px; height: 4000px; will-change: transform; transform: scale(50);
  transform-origin: 0 0;
  background: repeating-linear-gradient(0deg, #3d3bf3 0 40px, #ff6a3d 40px 80px); }
</style></head><body>
<div id="sc"><div id="layer"></div></div>
<script type="module">
const sc = document.getElementById("sc")!;
let frame = 0;
function tick(): void {
  if (frame === 1) sc.scrollTop = 300;
  frame++;
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
</script></body></html>`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const steps = "frame 0 | frame 16 | frame 32";
const flat = join(dir, "flat.png");
const live = join(dir, "live.png");
function run(extra: Record<string, string>): void {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, ...extra } });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
}
run({ NATIVE_COMPOSITOR_LIVE: "1", NATIVE_COMPOSITOR_STATS: "1", NATIVE_DAMAGE: "0",
      NATIVE_STEPS: `${steps} | snapshotcomposited ${live}` });
run({ NATIVE_DAMAGE: "0", NATIVE_STEPS: steps, NATIVE_SNAPSHOT: flat });
if (!existsSync(flat) || !existsSync(live)) {
  ok("both runs wrote their picture", false);
  process.exit(1);
}
const a = decodePng(flat);
const b = decodePng(live);
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differing = 0;
let firstAt = "";
const n = Math.min(a.rgba.length, b.rgba.length);
for (let i = 0; i < n; i += 4) {
  const d = Math.max(
    Math.abs(a.rgba[i] - b.rgba[i]), Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
    Math.abs(a.rgba[i + 2] - b.rgba[i + 2]), Math.abs(a.rgba[i + 3] - b.rgba[i + 3]));
  if (d > 1) {
    differing++;
    if (firstAt === "") firstAt = `${(i / 4) % a.w},${Math.floor(i / 4 / a.w)}`;
  }
}
ok("a huge scaled layer's visible band is drawn", differing === 0,
  differing === 0 ? "" : `${differing} pixels differ, first at ${firstAt}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
