// A moving ribbon of canvas pictures beside a timecode that changes every frame: the ribbon moves
// and something else paints, so each frame is damage-limited and the GPU scene draws the damaged
// rectangles into the retained picture. The window that leaves has to be the one a full repaint
// paints — the pictures must come from their kept textures, not be redrawn, and the timecode's
// own change must land in the same frame.
// Skipped unless NATIVE_WINDOW_TESTS=1 (it needs a logged-in macOS display) and on other systems.
//   NATIVE_WINDOW_TESTS=1 node tests/suite.ts gpu-damage-ribbon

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
const SIZES = [150, 118, 92, 72, 56, 44, 34];
const STEP = 10;
const FRAMES = 13;
const dir = mkdtempSync(join(tmpdir(), "native-gpu-damage-ribbon-"));

const frames = Array.from({ length: FRAMES }, (_, i) =>
  `  <div class="frame" id="frame-${i}"><canvas id="thumb-${i}" width="300" height="168"></canvas><u id="stamp-${i}">00:0${i % 10}</u></div>`,
).join("\n");
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: #161617;
  font-family: ui-monospace, monospace; }
/* The ribbon: a band of pictures, largest at the centre, sliding through an overflow clip. */
.band { position: absolute; top: 40px; left: 0; right: 0; height: 100px; overflow: hidden;
  background: #131314; }
.frame { position: absolute; top: 8px; left: 380px; width: 150px; height: 84px; overflow: hidden;
  outline: 1px solid #2e2e31; }
.frame canvas { display: block; width: 150px; height: 84px; }
.frame u { position: absolute; bottom: 3px; left: 5px; color: #fff; font-size: 8.5px;
  text-decoration: none; }
#timecode { position: absolute; top: 190px; left: 24px; color: #f1f1f3; font-size: 30px; }
</style></head><body>
<div class="band" id="band">
${frames}
</div>
<div id="timecode">00:00</div>
<script type="module" src="app.ts"></script>
</body></html>`);
// Twenty frames of the ribbon sliding and the timecode ticking, then both hold: the last damaged
// frame is the one both runs are captured at.
writeFileSync(join(dir, "app.ts"), `const SIZES = ${JSON.stringify(SIZES)};
const nodes: HTMLElement[] = [];
const stamps: HTMLElement[] = [];
const holds: number[] = [];
const timecode = document.getElementById("timecode")!;
for (let i = 0; i < ${FRAMES}; i++) {
  nodes.push(document.getElementById("frame-" + String(i))!);
  stamps.push(document.getElementById("stamp-" + String(i))!);
  holds.push(-100000);
  const ctx = (document.getElementById("thumb-" + String(i)) as HTMLCanvasElement).getContext("2d")!;
  const grad = ctx.createLinearGradient(0, 0, 300, 168);
  grad.addColorStop(0, ["#2b3a4a", "#3a2b3a", "#243a33", "#3a3524", "#2a2a3a"][i % 5]);
  grad.addColorStop(1, "#0d0d0e");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 300, 168);
  ctx.fillStyle = "rgba(255,255,255,0.14)";
  for (let k = 0; k < 6; k++) ctx.fillRect(20 + k * 44, 92 - k * 9, 26, 50 + k * 9);
}
function width(d: number): number {
  const a = Math.min(Math.floor(d), SIZES.length - 2);
  return SIZES[a] + (SIZES[a + 1] - SIZES[a]) * Math.min(1, d - a);
}
function offset(d: number): number {
  let o = 0;
  const whole = Math.min(Math.floor(d), SIZES.length - 2);
  for (let i = 0; i < whole; i++) o += SIZES[i] / 2 + SIZES[i + 1] / 2 + 9;
  return o + (SIZES[whole] / 2 + SIZES[whole + 1] / 2 + 9) * Math.min(1, d - whole);
}
let k = 0;
function tick(): void {
  k++;
  const moving = k <= 20;
  const x = moving ? 130 + k * 8 : 290;
  const position = x / ${STEP};
  const nearest = Math.round(position);
  for (let j = -6; j <= 6; j++) {
    const index = nearest + j;
    const slot = ((index % ${FRAMES}) + ${FRAMES}) % ${FRAMES};
    if (holds[slot] !== index) {
      holds[slot] = index;
      stamps[slot].textContent = "00:" + String(((index % 60) + 60) % 60).padStart(2, "0");
    }
    const d = Math.abs(index - position);
    const scale = width(d) / 150;
    const shift = (index - position < 0 ? -1 : 1) * offset(d);
    nodes[slot].style.transform = "translateX(" + shift.toFixed(2) + "px) scale(" + scale.toFixed(4) + ")";
    nodes[slot].style.opacity = String(Math.max(0, Math.min(1, 1 - d * 0.14)));
    nodes[slot].style.zIndex = String(20 - Math.round(d));
  }
  timecode.textContent = "00:" + String(k).padStart(2, "0");
  if (moving) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`);
const exe = join(dir, "app");
const b0 = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b0.status !== 0) {
  console.error(b0.stderr);
  process.exit(1);
}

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

const damaged = capture("damaged", {
  NATIVE_GPU_RASTER: "1", NATIVE_GPU_DAMAGE: "1", NATIVE_COMPOSITOR_STATS: "1",
  NATIVE_WINDOW_ID: "1",
});
const whole = capture("whole", {
  NATIVE_GPU_RASTER: "1", NATIVE_DAMAGE: "0", NATIVE_COMPOSITOR_STATS: "1",
  NATIVE_WINDOW_ID: "1",
});
const gpuPatches = [...damaged.log.matchAll(/native: composite damage gpu /g)].length;
const cpuPatches = [...damaged.log.matchAll(/native: composite damage region=/g)].length;
console.log(`# dir ${dir}`);
ok("the damaged frames went through the GPU scene", gpuPatches > 0,
  `${gpuPatches} GPU patches, ${cpuPatches} CPU patches`);

const a = decodePng(damaged.png);
const b = decodePng(whole.png);
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
if (a.w === b.w && a.h === b.h) {
  let differing = 0;
  let max = 0;
  let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (let y = 0; y < a.h; y++) {
    for (let x = 0; x < a.w; x++) {
      const i = (y * a.w + x) * 4;
      let delta = 0;
      for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(a.rgba[i + c] - b.rgba[i + c]));
      if (delta > 0) {
        differing++;
        if (delta > max) max = delta;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
  }
  console.log(`# ribbon: differing=${differing} max=${max}/255 box=${x0},${y0}..${x1},${y1}`);
  // A damaged frame is patched into the retained picture, which is premultiplied and rounded when
  // the patch is composited; a full repaint writes the same content directly. The two agree to
  // within one 8-bit level, and anything larger is content the patch dropped or moved.
  ok("the damaged frame is the full repaint within a rounding step", max <= 1,
    `${differing} pixels differ, max ${max}/255`);
  // A guard against a blank page: the pictures are many colours and the timecode is bright.
  const seen = new Set<number>();
  let bright = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    seen.add((a.rgba[i] << 16) | (a.rgba[i + 1] << 8) | a.rgba[i + 2]);
    if (a.rgba[i] > 220 && a.rgba[i + 1] > 220 && a.rgba[i + 2] > 220) bright++;
  }
  ok("the page painted the pictures and the timecode", seen.size > 40 && bright > 100,
    `${seen.size} colours, ${bright} bright pixels`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
