// A turned box stays on the GPU: a rotation with a uniform scale is a matrix the quads and the
// shaders carry, so the frame is drawn by the GPU rasterizer and matches the replay everywhere
// except the antialiased edges the two rasterisers round differently.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU raster path is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const W = 300, H = 220;
// A slab turned 45 degrees, with a border and rounded corners, over a plain page.
const SLAB = { x: 100, y: 50, w: 100, h: 60 };
const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-rotated-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #f7f8fa; }
#slab { position: absolute; left: ${SLAB.x}px; top: ${SLAB.y}px; width: ${SLAB.w}px; height: ${SLAB.h}px;
  box-sizing: border-box; background: #3366cc; border: 6px solid #224466; border-radius: 14px;
  transform: rotate(45deg); transform-origin: 50% 50%; will-change: transform; }
#inner { position: absolute; left: 18px; top: 12px; width: 40px; height: 24px; background: #88aacc; }
</style></head><body>
<div id="slab"><div id="inner"></div></div>
</body></html>`);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function shot(name: string, gpu: boolean): { rgba: Uint8Array; w: number; h: number; stderr: string } {
  const png = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
  } });
  if (r.status !== 0) {
    console.error(`${name} did not render\n${r.stderr}`);
    process.exit(1);
  }
  const img = decodePng(png);
  return { rgba: img.rgba, w: img.w, h: img.h, stderr: `${r.stdout}${r.stderr}` };
}

const replay = shot("replay", false);
const gpu = shot("gpu", true);
ok("both pictures have the same size", replay.w === gpu.w && replay.h === gpu.h,
  `${replay.w}x${replay.h} vs ${gpu.w}x${gpu.h}`);
const scale = replay.w / W;

// The turned slab's device-space bounds: its half-extents are (w+h)/2/√2 along each axis.
const half = (SLAB.w + SLAB.h) / 2 / Math.SQRT2;
const cx = (SLAB.x + SLAB.w / 2) * scale;
const cy = (SLAB.y + SLAB.h / 2) * scale;
const ax0 = Math.floor(cx - half * scale) - 2, ax1 = Math.ceil(cx + half * scale) + 2;
const ay0 = Math.floor(cy - half * scale) - 2, ay1 = Math.ceil(cy + half * scale) + 2;

// The two rasterisers can round a boundary differently by a pixel or two, so a difference is
// allowed only near a boundary in the replay: the page around the slab, the slab's outline, the
// border's inner side, the child box's edges. Everything inside those bands is flat, and must be
// identical: the two rasterisers only disagree about the edge pixels.
const bound = (img: { rgba: Uint8Array; w: number; h: number }, x: number, y: number, nx: number, ny: number): number => {
  const o = (y * img.w + x) * 4, n = (ny * img.w + nx) * 4;
  return Math.max(Math.abs(img.rgba[o] - img.rgba[n]), Math.abs(img.rgba[o + 1] - img.rgba[n + 1]),
    Math.abs(img.rgba[o + 2] - img.rgba[n + 2]));
};
const EDGE = 20;
const band = Math.max(3, Math.round(4 * scale));
// An integral image of the replay's boundaries, so "a boundary within `band`" is one lookup.
const w = replay.w, h = replay.h;
const sum = new Int32Array((w + 1) * (h + 1));
let edgePixels = 0;
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    let e = 0;
    if (x + 1 < w && bound(replay, x, y, x + 1, y) > EDGE) e = 1;
    if (!e && y + 1 < h && bound(replay, x, y, x, y + 1) > EDGE) e = 1;
    edgePixels += e;
    sum[(y + 1) * (w + 1) + (x + 1)] = e + sum[y * (w + 1) + (x + 1)] + sum[(y + 1) * (w + 1) + x] - sum[y * (w + 1) + x];
  }
}
const nearEdge = (x: number, y: number): boolean => {
  const x0 = Math.max(0, x - band), y0 = Math.max(0, y - band);
  const x1 = Math.min(w - 1, x + band), y1 = Math.min(h - 1, y + band);
  const box = sum[(y1 + 1) * (w + 1) + (x1 + 1)] - sum[y0 * (w + 1) + (x1 + 1)] - sum[(y1 + 1) * (w + 1) + x0] + sum[y0 * (w + 1) + x0];
  return box > 0;
};
let outside = 0;
let insideDiffer = 0;
let offEdge = 0;
let insideMax = 0;
let insideSum = 0;
let insideArea = 0;
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    const d = Math.max(
      Math.abs(replay.rgba[o] - gpu.rgba[o]),
      Math.abs(replay.rgba[o + 1] - gpu.rgba[o + 1]),
      Math.abs(replay.rgba[o + 2] - gpu.rgba[o + 2]),
    );
    const inside = x >= ax0 && x <= ax1 && y >= ay0 && y <= ay1;
    if (!inside) {
      if (d > 0) outside++;
    } else {
      insideArea++;
      insideSum += d;
      if (d === 0) continue;
      insideDiffer++;
      if (d > insideMax) insideMax = d;
      if (!nearEdge(x, y)) offEdge++;
    }
  }
}
ok("nothing outside the turned slab differs", outside === 0, `${outside} pixels (in ${dir})`);
ok("the replay's boundaries cover the differences", edgePixels > 0, `${edgePixels} edge pixels`);
ok("every difference is a boundary's", offEdge === 0 && insideSum / Math.max(1, insideArea) <= 1.5,
  `${insideDiffer} differing pixels near a boundary, ${offEdge} in flat areas, max ${insideMax}, mean ${(insideSum / Math.max(1, insideArea)).toFixed(3)} (in ${dir})`);

const drawn = /gpu_raster: draws=(\d+)/.exec(gpu.stderr);
const declined = gpu.stderr.split("\n").filter((l) => l.includes("gpu_raster_decline: transform"));
ok("the GPU rasterizer drew the turned slab", drawn !== null && Number(drawn[1]) > 0,
  drawn === null ? "no raster stats" : `${drawn[1]} draws`);
ok("no chunk declined for its rotation", declined.length === 0, declined.slice(0, 2).join(" | "));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
