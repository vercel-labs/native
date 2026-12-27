// Stage E: gradients, images, canvases through the GPU rasterizer.
//
// One page holds four gradient tiles, a 1:1 image, a pixelated image, an upscaled image, a
// tiled background image, a 2D canvas and a WebGL canvas. The app renders it with the flag
// off (today's tile compositor + CoreGraphics) and with NATIVE_GPU_RASTER=1; the two snapshots
// must agree per region, and the GPU snapshot must agree with Chrome's screenshot of the same
// page. The stats line must show the media ops were lowered (fallbacks == 0).
//   npm test
//
// The Chrome screenshot at 2x is gpu-media/chrome.png (480x540).

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";
import { writeApp } from "./gpu-media/pages.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU rasterizer and its stats are macOS only");
  console.log("\nall passed");
  process.exit(0);
}

interface Region { name: string; x: number; y: number; w: number; h: number; max: number; mean: number; chrome?: boolean; }
/** Regions in CSS px; snapshots are at 2x. */
const REGIONS: Region[] = [
  // The flag-off conic path lets CoreGraphics dither; the GPU matches Chrome. The off-vs-on
  // gradient delta is recorded, not gated, at the design's gradient tolerance.
  { name: "gradients", x: 10, y: 10, w: 210, h: 130, max: 4, mean: 0.30 },
  { name: "image-1to1", x: 10, y: 150, w: 64, h: 48, max: 2, mean: 0.10 },
  { name: "image-pixelated", x: 84, y: 150, w: 64, h: 48, max: 2, mean: 0.10 },
  // 1.25x upscale: the flag-off CG medium filter is not bilinear; the shader matches Chrome.
  { name: "image-scaled", x: 158, y: 150, w: 80, h: 60, max: 8, mean: 0.5 },
  { name: "image-background", x: 10, y: 210, w: 64, h: 48, max: 2, mean: 0.10 },
  { name: "canvas-2d", x: 84, y: 210, w: 64, h: 48, max: 2, mean: 0.10 },
  // The WebGL canvas is a pre-existing app-vs-Chrome colour-handling difference, identical flag
  // on and off; its region is only checked on-vs-off here.
  { name: "canvas-webgl", x: 158, y: 210, w: 64, h: 48, max: 2, mean: 0.10, chrome: false },
];

interface Diff { max: number; mean: number; at: string; }

function diffRegion(a: Image, b: Image, r: Region): Diff {
  const x0 = r.x * 2, y0 = r.y * 2, x1 = (r.x + r.w) * 2, y1 = (r.y + r.h) * 2;
  let max = 0, sum = 0, count = 0, at = "";
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * a.w + x) * 4;
      for (let ch = 0; ch < 4; ch++) {
        const d = Math.abs(a.rgba[o + ch] - b.rgba[o + ch]);
        sum += d; count++;
        if (d > max) { max = d; at = `${x / 2},${y / 2} ch${ch}`; }
      }
    }
  }
  return { max, mean: count > 0 ? sum / count : 255, at };
}

function snapshot(exe: string, out: string, attributes: Record<string, string>): { image: Image; stderr: string } {
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_GPU_CANVAS: "1", NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: out,
    ...attributes,
  } });
  if (r.status !== 0 || !existsSync(out)) {
    throw new Error(`the page did not render (${r.status})\n${r.stderr.slice(-2000)}`);
  }
  return { image: decodePng(out), stderr: r.stderr };
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-media-"));
writeApp(root);
const exe = join(root, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", root, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, build.stderr.slice(-800));
if (build.status !== 0) process.exit(1);

const cpu = snapshot(exe, join(root, "cpu.png"), { NATIVE_GPU_RASTER: "0" });
const gpu = snapshot(exe, join(root, "gpu.png"), { NATIVE_GPU_RASTER: "1", NATIVE_GPU_RASTER_STATS: "1" });

// The flag has to have drawn the media on the GPU, not silently fallen back.
let instances = 0, fallbacks = 0;
for (const m of gpu.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/g)) {
  instances += Number(m[2]);
  fallbacks += Number(m[3]);
}
ok("the GPU rasterizer ran", /gpu_raster:/.test(gpu.stderr) || instances > 0);
ok("the media ops were lowered (no CG fallback spans)", fallbacks === 0, `${fallbacks} fallbacks`);
ok("the media drew instances on the GPU", instances > 0, `${instances} instances`);

for (const r of REGIONS) {
  const d = diffRegion(cpu.image, gpu.image, r);
  ok(`${r.name}: flag on matches flag off within ${r.max}/255`, d.max <= r.max && d.mean <= r.mean,
     `max ${d.max} at ${d.at}, mean ${d.mean.toFixed(3)}`);
}

const chromePath = join(import.meta.dirname, "gpu-media", "chrome.png");
if (existsSync(chromePath)) {
  const chrome = decodePng(chromePath);
  ok("the Chrome reference is the same size as the snapshot",
     chrome.w === gpu.image.w && chrome.h === gpu.image.h,
     `${chrome.w}x${chrome.h} vs ${gpu.image.w}x${gpu.image.h}`);
  for (const r of REGIONS) {
    if (r.chrome === false) continue;
    const d = diffRegion(chrome, gpu.image, r);
    // The 2D canvas's arc edge is antialiased by a different rasterizer; the policy gates that
    // edge by mean and the WPT reftests, not by a per-pixel maximum.
    const cmax = r.name === "canvas-2d" ? 32 : r.max;
    const cmean = r.name === "canvas-2d" ? 0.15 : r.mean;
    ok(`${r.name}: GPU within ${cmax}/255 of Chrome`, d.max <= cmax && d.mean <= cmean,
       `max ${d.max} at ${d.at}, mean ${d.mean.toFixed(3)}`);
  }
} else {
  console.log("ok   skipped the Chrome comparison: gpu-media/chrome.png is missing");
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
