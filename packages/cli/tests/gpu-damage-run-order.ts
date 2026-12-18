// Paint order inside one chunk: a damaged run the scene cannot lower is rastered by the host and
// must stay under the runs that follow it, exactly as it was painted first on a full frame. A
// fallback appended after a later run's GPU draws paints over it.
//
// The page is one box whose own commands are a gradient background and a border, damaged by an
// outline colour that changes for a few frames. NATIVE_GPU_RASTER_FAIL_RANGE=each holds the
// gradient run on the fallback every frame, so the border that follows it must still be drawn on
// top. The window the patch leaves is compared with a full repaint.
// Skipped unless NATIVE_WINDOW_TESTS=1 (it needs a logged-in macOS display) and on other systems.
//   NATIVE_WINDOW_TESTS=1 node tests/suite.ts gpu-damage-run-order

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
const CARD = { x: 120, y: 120, w: 200, h: 120 };
const BORDER = 20;
const TOP = { x: 140, y: 140, w: 40, h: 40 };
const dir = mkdtempSync(join(tmpdir(), "native-gpu-damage-run-order-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: #f7f6f3; }
/* One opacity group over several boxes: the walk cannot split it, so the group is one chunk and
   the damage build cuts it into runs. The card's gradient is held on the fallback by the seam;
   the box on top of it is the run after it that the GPU draws. The far box misses the damage, so
   the runs split between them. */
#group { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px; opacity: 0.999; }
#far { position: absolute; left: 700px; top: 20px; width: 40px; height: 40px; background: #0000ff; }
#card { position: absolute; left: ${CARD.x}px; top: ${CARD.y}px; width: ${CARD.w}px;
  height: ${CARD.h}px; border: ${BORDER}px solid #00c000;
  background: linear-gradient(#ff2020, #2020ff); }
#top { position: absolute; left: ${TOP.x}px; top: ${TOP.y}px; width: ${TOP.w}px;
  height: ${TOP.h}px; background: #ffd000; }
</style></head><body>
<div id="group">
  <div id="far"></div>
  <div id="card"></div>
  <div id="top"></div>
</div>
<script type="module" src="app.ts"></script>
</body></html>`);
// Nine frames of the small box changing colour on top of the card, then its final colour: the
// last damaged frame is the one both runs are captured at.
writeFileSync(join(dir, "app.ts"), `const top = document.getElementById("top")!;
let k = 0;
function tick(): void {
  k++;
  if (k < 10) {
    top.style.backgroundColor = k % 2 === 0 ? "#ffd000" : "#ffe066";
    requestAnimationFrame(tick);
    return;
  }
  top.style.backgroundColor = "#ffd000";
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
  NATIVE_GPU_RASTER: "1", NATIVE_GPU_DAMAGE: "1", NATIVE_GPU_RASTER_FAIL_RANGE: "each",
  NATIVE_COMPOSITOR_STATS: "1", NATIVE_WINDOW_ID: "1",
});
const whole = capture("whole", {
  NATIVE_GPU_RASTER: "1", NATIVE_DAMAGE: "0", NATIVE_GPU_RASTER_FAIL_RANGE: "each",
  NATIVE_COMPOSITOR_STATS: "1", NATIVE_WINDOW_ID: "1",
});
console.log(`# dir ${dir}`);
const gpuPatches = [...damaged.log.matchAll(/native: composite damage gpu /g)].length;
const cpuPatches = [...damaged.log.matchAll(/native: composite damage region=/g)].length;
ok("the damaged frames went through the GPU scene", gpuPatches > 0,
  `${gpuPatches} GPU patches, ${cpuPatches} CPU patches`);

const a = decodePng(damaged.png);
const b = decodePng(whole.png);
ok("both pictures have the same size", a.w === b.w && a.h === b.h,
  `${a.w}x${a.h} vs ${b.w}x${b.h}`);
if (a.w === b.w && a.h === b.h) {
  let differing = 0;
  let max = 0;
  const bad: string[] = [];
  for (let y = 0; y < a.h; y++) {
    for (let x = 0; x < a.w; x++) {
      const i = (y * a.w + x) * 4;
      let delta = 0;
      for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(a.rgba[i + c] - b.rgba[i + c]));
      if (delta > 0) {
        differing++;
        if (delta > max) max = delta;
        if (bad.length < 4) bad.push(`${x},${y}`);
      }
    }
  }
  console.log(`# run order: differing=${differing} max=${max}/255`);
  // A guard against a blank page: the box the fallback must stay under is yellow.
  let yellow = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    if (a.rgba[i] > 220 && a.rgba[i + 1] > 180 && a.rgba[i + 2] < 60) yellow++;
  }
  ok("the page painted the box on the card", yellow > 400, `${yellow} box pixels`);
  ok("the damaged frame keeps the border over the fallback", differing === 0,
    `${differing} pixels differ, first at ${bad.join(" ")}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
