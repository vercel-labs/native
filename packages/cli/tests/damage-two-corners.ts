// Two boxes changing at the same time in opposite corners of the window. A damaged frame patches
// the rectangles the frame damaged — each on its own — not the box around all of them: the box
// around two corners is the whole window, and rastering it on the CPU every frame is what made a
// page that animates two small regions cost a full-frame repaint.
//
// The page animates both boxes for a few frames and then writes their final, static values, so the
// window a patch leaves can be compared pixel for pixel with the window NATIVE_DAMAGE=0 paints.
// Skipped unless NATIVE_WINDOW_TESTS=1 (it needs a logged-in macOS display) and on other systems.
//   NATIVE_WINDOW_TESTS=1 node tests/suite.ts damage-two-corners

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

if (process.platform !== "darwin" || process.env.NATIVE_WINDOW_TESTS !== "1") {
  console.log("ok   skipped: the window capture needs macOS and NATIVE_WINDOW_TESTS=1");
  console.log("\nall passed");
  process.exit(0);
}

const W = 900, H = 600;
const MARK = { x: 8, y: 8, w: 40, h: 40 };
// The two boxes: one at the top left, one at the bottom right, far enough apart that the box around
// their damage is the whole window.
const A = { x: 60, y: 60, w: 80, h: 80 };
const B = { x: 760, y: 460, w: 80, h: 80 };
const dir = mkdtempSync(join(tmpdir(), "native-damage-two-corners-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: #f7f6f3; }
#mark { position: absolute; left: ${MARK.x}px; top: ${MARK.y}px; width: ${MARK.w}px;
  height: ${MARK.h}px; background: #ff00ff; }
#a { position: absolute; left: ${A.x}px; top: ${A.y}px; width: ${A.w}px; height: ${A.h}px;
  background: #ff0000; }
#b { position: absolute; left: ${B.x}px; top: ${B.y}px; width: ${B.w}px; height: ${B.h}px;
  background: #0000ff; transform: translateX(-40px); }
</style></head><body>
<div id="mark"></div>
<div id="a"></div>
<div id="b"></div>
<script type="module" src="app.ts"></script>
</body></html>`);
// Ten frames of both boxes moving, then their final values and no more frames: the last damaged
// frame is the one that leaves the pixels both runs are captured at.
writeFileSync(join(dir, "app.ts"), `const a = document.getElementById("a")!;
const b = document.getElementById("b")!;
let k = 0;
function tick(): void {
  k++;
  if (k < 10) {
    a.style.backgroundColor = k % 2 === 0 ? "#ff8800" : "#ff0000";
    b.style.transform = "translateX(" + String(-40 + k * 3) + "px)";
    requestAnimationFrame(tick);
    return;
  }
  a.style.backgroundColor = "#00aa00";
  b.style.transform = "translateX(0px)";
}
requestAnimationFrame(tick);
`);
const exe = join(dir, "app");
const b0 = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b0.status !== 0) {
  console.error(b0.stderr);
  process.exit(1);
}

/** Runs the page, captures its window once it has settled on the final frame, returns both. */
function capture(tag: string, env: Record<string, string>): { png: string; log: string } {
  const png = join(dir, `${tag}.png`);
  const log = join(dir, `${tag}.log`);
  const script = `"${exe}" > "${log}" 2>&1 & pid=$!; ` +
    `for i in $(seq 1 100); do grep -q "native: window id " "${log}" && break; sleep 0.1; done; ` +
    `sleep 6; ` +
    `id=$(sed -n 's/^native: window id //p' "${log}" | tail -1); ` +
    `screencapture -x -o -l"$id" "${png}"; ` +
    `kill $pid; wait $pid 2>/dev/null`;
  spawnSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env } });
  return { png, log: readFileSync(log, "utf8") };
}

const on = capture("on", {
  NATIVE_COMPOSITOR_STATS: "1", NATIVE_DAMAGE_STATS: "1", NATIVE_FRAME_TIMES: "1",
  NATIVE_WINDOW_ID: "1",
});
const off = capture("off", { NATIVE_COMPOSITOR_STATS: "1", NATIVE_DAMAGE: "0", NATIVE_WINDOW_ID: "1" });
// The same page on the GPU raster path: the damaged frames have to be drawn by the scene builder
// into the picture (a line of their own), not rastered on the CPU and uploaded.
const gpu = capture("gpu", {
  NATIVE_GPU_RASTER: "1", NATIVE_GPU_DAMAGE: "1", NATIVE_COMPOSITOR_STATS: "1",
  NATIVE_DAMAGE_STATS: "1", NATIVE_FRAME_TIMES: "1", NATIVE_WINDOW_ID: "1",
});
const gpuFull = capture("gpu-full", {
  NATIVE_GPU_RASTER: "1", NATIVE_COMPOSITOR_STATS: "1", NATIVE_DAMAGE: "0",
  NATIVE_WINDOW_ID: "1",
});
const gpuPatches = [...gpu.log.matchAll(/native: composite damage gpu /g)].length;
const cpuPatches = [...gpu.log.matchAll(/native: composite damage region=/g)].length;
ok("a damage-limited frame goes through the GPU scene builder", gpuPatches > 0,
  `${gpuPatches} GPU patches, ${cpuPatches} CPU patches`);

const regions: { x: number; y: number; w: number; h: number }[] = [];
for (const m of on.log.matchAll(/native: composite damage region=(\d+),(\d+) (\d+)x(\d+)/g)) {
  regions.push({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) });
}
const damaged = [...on.log.matchAll(/native: damage limited=1 /g)].length;
console.log(`# patches: ${regions.length} over ${damaged} damaged frames`);
ok("the damaged frames were patched", regions.length > 0, `${regions.length} patches`);
// Both corners changed on every animated frame, so each damaged frame is two patches and each
// patch is one corner: the largest one is a corner grown by the painter's slack, nowhere near the
// window (900x600 at the display scale) the box around both corners would be.
const windowArea = W * H * 4; // the capture scale is 2 device pixels per CSS px
ok("each damaged rectangle is patched on its own",
  regions.length > 0 && regions.every((r) => r.w * r.h < windowArea * 0.15),
  regions.map((r) => `${r.w}x${r.h}`).join(","));
// Two corners changed together, so a patched frame holds a patch at each end of the window; one
// region that starts at the same place every time is the box around both of them.
ok("the patches are the corners, not one box around them",
  new Set(regions.map((r) => `${r.x},${r.y}`)).size >= 2,
  `${new Set(regions.map((r) => `${r.x},${r.y}`)).size} distinct regions over ${regions.length} patches`);

type Img = { w: number; h: number; rgba: Uint8Array };
/** The marker's top-left in the capture, and the capture scale it implies (the marker is 40px). */
function anchor(img: Img): { x: number; y: number; scale: number } | null {
  for (let y = 0; y + 4 < img.h; y++) {
    for (let x = 0; x + 4 < img.w; x++) {
      const i = (y * img.w + x) * 4;
      if (img.rgba[i] > 200 && img.rgba[i + 2] > 200 && img.rgba[i + 1] < 60) {
        let n = 0;
        while (x + n < img.w) {
          const j = (y * img.w + x + n) * 4;
          if (!(img.rgba[j] > 200 && img.rgba[j + 2] > 200 && img.rgba[j + 1] < 60)) break;
          n++;
        }
        if (n >= 30) return { x, y, scale: n / MARK.w };
      }
    }
  }
  return null;
}

const shots: { tag: string; img: Img; at: { x: number; y: number; scale: number } }[] = [];
for (const { tag, png } of [{ tag: "on", png: on.png }, { tag: "off", png: off.png },
                            { tag: "gpu", png: gpu.png }, { tag: "gpu-full", png: gpuFull.png }]) {
  const img = decodePng(png);
  const at = anchor(img);
  ok(`the ${tag} capture holds the page's marker`, at !== null,
    at === null ? "not found" : `marker at ${at.x},${at.y} scale ${at.scale}`);
  if (at !== null) shots.push({ tag, img, at });
}
const byTag = new Map(shots.map((shot) => [shot.tag, shot]));
for (const [a, b] of [["on", "off"], ["gpu", "gpu-full"]] as const) {
  const patched = byTag.get(a), full = byTag.get(b);
  if (patched === undefined || full === undefined) continue;
  for (const box of [A, B]) {
    const edge = Math.round(6 * patched.at.scale);
    let differing = 0, compared = 0, worst = 0;
    for (let y = Math.round(box.y * patched.at.scale) + edge;
         y < Math.round((box.y + box.h) * patched.at.scale) - edge; y++) {
      for (let x = Math.round(box.x * patched.at.scale) + edge;
           x < Math.round((box.x + box.w) * patched.at.scale) - edge; x++) {
        const ax = patched.at.x + x, ay = patched.at.y + y;
        const bx = full.at.x + Math.round(x * (full.at.scale / patched.at.scale));
        const by = full.at.y + Math.round(y * (full.at.scale / patched.at.scale));
        if (ax < 0 || ay < 0 || ax >= patched.img.w || ay >= patched.img.h) continue;
        if (bx < 0 || by < 0 || bx >= full.img.w || by >= full.img.h) continue;
        const i = (ay * patched.img.w + ax) * 4, j = (by * full.img.w + bx) * 4;
        let d = 0;
        for (let k = 0; k < 4; k++) d = Math.max(d, Math.abs(patched.img.rgba[i + k] - full.img.rgba[j + k]));
        if (d > worst) worst = d;
        compared++;
        if (d > 0) differing++;
      }
    }
    ok(`the ${patched.tag} box at ${box.x},${box.y} is the full repaint, channel for channel`,
      compared > 0 && differing === 0,
      `${differing} of ${compared} pixels differ (worst ${worst})`);
  }
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
