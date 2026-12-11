// A blurred box shadow on a rotated box: the shadow shader maps each device pixel back to the
// box's local space with the scene transform's inverse. The inverse is packed column-major, like
// every other inverse the shaders read; reading it row-major turns the map inside out, and a
// rotated shadow then lands on the wrong side of its box. The two rasterisers' blur profiles
// differ, so this compares 8x8 block averages (a displaced or inverted shadow changes whole
// blocks), not per-pixel values.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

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

const W = 260, H = 220;
const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-rotated-shadow-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#slab { position: absolute; left: 90px; top: 80px; width: 90px; height: 50px;
  background: #3366cc; border-radius: 6px;
  box-shadow: 0 0 18px 7px rgba(10, 20, 30, 0.55);
  transform: rotate(30deg); transform-origin: 50% 50%; will-change: transform; }
</style></head><body>
<div id="slab"></div>
</body></html>`);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function shot(name: string, gpu: boolean): Image {
  const png = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
  } });
  if (r.status !== 0) {
    console.error(`${name} did not render\n${r.stderr}`);
    process.exit(1);
  }
  return decodePng(png);
}

// Mean channel difference over 8x8 device-pixel blocks.
function blocks(a: Image, b: Image): { max: number; mean: number } {
  let max = 0, sum = 0, n = 0;
  for (let by = 0; by + 8 <= a.h; by += 8) {
    for (let bx = 0; bx + 8 <= a.w; bx += 8) {
      let s = 0;
      for (let y = by; y < by + 8; y++) {
        for (let x = bx; x < bx + 8; x++) {
          const o = (y * a.w + x) * 4;
          s += Math.abs(a.rgba[o] - b.rgba[o]) + Math.abs(a.rgba[o + 1] - b.rgba[o + 1]) +
               Math.abs(a.rgba[o + 2] - b.rgba[o + 2]);
        }
      }
      const m = s / (8 * 8 * 3);
      if (m > max) max = m;
      sum += m;
      n++;
    }
  }
  return { max, mean: n > 0 ? sum / n : 99 };
}

const replay = shot("replay", false);
const gpu = shot("gpu", true);
ok("both pictures have the same size", replay.w === gpu.w && replay.h === gpu.h,
  `${replay.w}x${replay.h} vs ${gpu.w}x${gpu.h}`);
const d = blocks(replay, gpu);
console.log(`# rotated shadow: block max=${d.max.toFixed(2)} mean=${d.mean.toFixed(2)}`);
ok("the rotated shadow lands where the replay's does", d.max <= 10 && d.mean <= 3,
  `block max ${d.max.toFixed(2)}/255, mean ${d.mean.toFixed(2)} (in ${dir})`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
