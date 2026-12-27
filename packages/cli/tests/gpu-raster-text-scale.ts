// Text under an axis-aligned, non-uniform scale: the layout's font-width emulation scales a text
// run on one axis, and Halo's lyric layers reach the rasterizer that way. The glyphs are placed
// in local units and stretched through the chunk's transform, so the run lowers on the GPU
// instead of falling back to one CoreGraphics raster per frame.
//   npm test
//
// The replay stretches the glyph outlines; the GPU stretches a glyph raster, so the pictures are
// compared on the glyph budget (mean over the page), not pixel for pixel.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

function diffRegion(a: Image, b: Image, x: number, y: number, w: number, h: number): { max: number; mean: number } {
  let max = 0, sum = 0;
  for (let py = y; py < y + h && py < a.h; py++) {
    for (let px = x; px < x + w && px < a.w; px++) {
      const o = (py * a.w + px) * 4;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(a.rgba[o + c] - b.rgba[o + c]);
        sum += d;
        if (d > max) max = d;
      }
    }
  }
  return { max, mean: sum / (3 * w * h) };
}

function diff(a: Image, b: Image): { size: boolean; differing: number; max: number; mean: number } {
  if (a.w !== b.w || a.h !== b.h) return { size: false, differing: a.w * a.h, max: 255, mean: 255 };
  let differing = 0, max = 0, sum = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    let differs = false;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      if (d > 0) differs = true;
      sum += d;
      if (d > max) max = d;
    }
    if (differs) differing++;
  }
  return { size: true, differing, max, mean: sum / (3 * a.w * a.h) };
}

const W = 320, H = 320;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#clip { position: absolute; left: 10px; top: 10px; width: 300px; height: 120px; overflow: hidden; }
#run { position: absolute; left: 10px; top: 30px; width: 700px;
  font: 24px Helvetica; color: #111827; white-space: nowrap;
  transform: scaleX(0.414); transform-origin: 0 50%; }
/* The lyric highlight: a gradient in a rounded clip under the same stretched run. */
#hl { position: absolute; left: 10px; top: 100px; width: 260px; height: 40px;
  border-radius: 8px; overflow: hidden; transform: scaleX(0.414); transform-origin: 0 50%;
  background-image: linear-gradient(90deg, #1d4ed8, #dc2626 40%, transparent 90%); }
/* A diagonal gradient under the same unequal scale: the replay paints the chunk's raster and
   squeezes it, which no pair of gradient endpoints can express, so the chunk stays on the replay
   and the two paths agree exactly. */
#rg { position: absolute; left: 10px; top: 150px; width: 260px; height: 50px;
  border-radius: 10px; overflow: hidden; transform: scaleX(0.414); transform-origin: 0 50%;
  background-image: linear-gradient(135deg, #059669, #065f46 70%, #ecfdf5); }
/* A run under a uniform scale that is not the display's own (2x here): the delta map the glyphs
   take equals the display transform, which must not alias the transform slot the glyph shader
   reads as "no transform". */
#big { position: absolute; left: 10px; top: 220px; font: 20px Helvetica; color: #111827;
  white-space: nowrap; transform: scale(2); transform-origin: 0 0; }
</style></head><body>
<div id="clip"><div id="run">Halo lyrics, stretched text</div></div>
<div id="hl"></div><div id="rg"></div><div id="big">Scale two</div>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-gpu-text-scale-"));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));

function shot(name: string, gpu: boolean): { image: Image; log: string } {
  const png = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
  } });
  if (r.status !== 0) {
    console.error(`${name} did not render\n${r.stderr}`);
    process.exit(1);
  }
  return { image: decodePng(png), log: `${r.stdout}${r.stderr}` };
}

const off = shot("off", false);
const on = shot("on", true);
const d = diff(off.image, on.image);
let rasters = 0;
for (const m of on.log.matchAll(/gpu_raster_scene: fallbacks=\d+ rasters=(\d+)/g)) {
  rasters = Math.max(rasters, Number(m[1]));
}
console.log(`# scaled text: differing=${d.differing} max=${d.max} mean=${d.mean.toFixed(3)} rasters=${rasters}`);
ok("the stretched run lowers on the GPU", rasters <= 1, `${rasters} rasters`);
ok("the stretched run paints on both paths", d.differing > 0, "no pixel differs");
ok("the stretched text stays within the glyph budget", d.size && d.mean <= 1.2,
   `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
// The linear gradients and their rounded clips are exact under an axis-aligned scale; the page
// max above belongs to glyph edges, so the highlights are compared in their own regions.
const hl = diffRegion(off.image, on.image, 20, 200, 520, 80);
const rg = diffRegion(off.image, on.image, 20, 300, 520, 100);
console.log(`# highlights: linear max=${hl.max} mean=${hl.mean.toFixed(3)}, second max=${rg.max} mean=${rg.mean.toFixed(3)}`);
ok("the stretched linear gradients match the replay", hl.max <= 16,
   `max ${hl.max}`);
// The diagonal one replays: exactly the pixels the CPU path paints, and the one raster the
// frame pays is that chunk.
ok("a diagonal gradient under an unequal scale stays on the replay", rg.max === 0, `max ${rg.max}`);
ok("only the diagonal gradient's chunk needs a raster", rasters === 1, `${rasters} rasters`);

// The run under scale(2): its ink must span what the replay's does, twice its unscaled width.
function inkBox(img: Image, x: number, y: number, w: number, h: number): [number, number, number, number] {
  let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (let py = y; py < Math.min(y + h, img.h); py++) {
    for (let px = x; px < Math.min(x + w, img.w); px++) {
      const o = (py * img.w + px) * 4;
      if (img.rgba[o] < 128 && img.rgba[o + 1] < 128 && img.rgba[o + 2] < 128) {
        if (px < x0) x0 = px; if (py < y0) y0 = py;
        if (px > x1) x1 = px; if (py > y1) y1 = py;
      }
    }
  }
  return [x0, y0, x1, y1];
}
const bigOff = inkBox(off.image, 0, 420, 640, 220);
const bigOn = inkBox(on.image, 0, 420, 640, 220);
console.log(`# scale(2) ink: replay ${bigOff.join(",")} gpu ${bigOn.join(",")}`);
ok("a scaled run keeps its scale on the GPU",
   bigOff[2] > bigOff[0] && bigOn[2] > bigOn[0] &&
   Math.abs((bigOn[2] - bigOn[0]) - (bigOff[2] - bigOff[0])) <= 6,
   `replay ${bigOff[2] - bigOff[0]}px wide, gpu ${bigOn[2] - bigOn[0]}px`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
