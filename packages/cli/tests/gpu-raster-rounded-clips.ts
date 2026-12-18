// A rounded clip cuts every primitive in the chunk on the GPU: a gradient card, an image with a
// 50% radius, nested rounded clips and per-corner radii all stay in the GPU scene instead of
// falling back to CoreGraphics.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng, encodePng } from "./png.ts";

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

const W = 360, H = 300;
const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-rounded-clips-"));
// A striped image for the round avatar: the clip cuts its corners, not its colour.
writeFileSync(join(dir, "stripes.png"), encodePng(48, 48, (x, y) =>
  ((x >> 3) + (y >> 3)) % 2 === 0 ? [51, 102, 204, 255] : [204, 102, 51, 255]));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #f7f8fa;
  font: 13px/1.4 sans-serif; }
/* A gallery card: gradient thumbnail, border, text, all inside one rounded clip. */
#card { position: absolute; left: 20px; top: 20px; width: 200px; height: 140px; box-sizing: border-box;
  border: 1px solid #224466; border-radius: 12px; overflow: hidden;
  background-image: linear-gradient(135deg, #3366cc, #cc6633); }
#card .title { position: absolute; left: 10px; top: 10px; color: #ffffff; }
/* Halo's album art: an image held to a circle by a 50% radius. */
#art { position: absolute; left: 240px; top: 20px; width: 96px; height: 96px; border-radius: 50%;
  overflow: hidden; }
#art img { width: 96px; height: 96px; }
/* A rounded box inside a rounded ancestor: the clipping command inside the chunk. */
#nested { position: absolute; left: 20px; top: 180px; width: 120px; height: 80px;
  border-radius: 16px; overflow: hidden; background: #ffffff; }
#inner { position: absolute; left: 10px; top: 10px; width: 140px; height: 60px; border-radius: 8px;
  background-image: linear-gradient(#225566, #88aacc); }
/* Per-corner radii on a gradient. */
#corners { position: absolute; left: 160px; top: 180px; width: 160px; height: 80px;
  border-radius: 24px 4px 24px 4px; overflow: hidden;
  background-image: linear-gradient(#662244, #ccaa88); }
/* One rounded corner and three square ones: a zero radius stays square, it is not the clipping
   radius. The square corners keep their content. */
#square { position: absolute; left: 240px; top: 180px; width: 96px; height: 40px;
  border-radius: 24px 0 0 0; overflow: hidden;
  background-image: linear-gradient(#224466, #66ccaa); }
</style></head><body>
<div id="card"><span class="title">Card title</span></div>
<div id="art"><img src="stripes.png" alt=""></div>
<div id="nested"><div id="inner"></div></div>
<div id="corners"></div>
<div id="square"></div>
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

// The two rasterisers can round a boundary differently by a pixel or two, so a difference is
// allowed only near a boundary in the replay: a box edge, the corner arcs of every clip, a
// glyph. Everything inside those bands is flat and must be identical.
const bound = (img: { rgba: Uint8Array; w: number }, x: number, y: number, nx: number, ny: number): number => {
  const o = (y * img.w + x) * 4, n = (ny * img.w + nx) * 4;
  return Math.max(Math.abs(img.rgba[o] - img.rgba[n]), Math.abs(img.rgba[o + 1] - img.rgba[n + 1]),
    Math.abs(img.rgba[o + 2] - img.rgba[n + 2]));
};
const EDGE = 20;
const band = Math.max(3, Math.round(4 * scale));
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
// A gradient's ramp is evaluated by two different engines: the GPU's stops and CoreGraphics'
// agree to a few levels per channel over the whole area, with no edge involved. That is flat
// ground for this comparison, so a flat difference up to the ramp tolerance passes; anything
// larger is a pixel one of the two clips wrongly.
const RAMP = 8;
let differing = 0;
let offEdge = 0;
let flatMax = 0;
let max = 0;
let total = 0;
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    const d = Math.max(
      Math.abs(replay.rgba[o] - gpu.rgba[o]),
      Math.abs(replay.rgba[o + 1] - gpu.rgba[o + 1]),
      Math.abs(replay.rgba[o + 2] - gpu.rgba[o + 2]),
    );
    total += d;
    if (d === 0) continue;
    differing++;
    if (d > max) max = d;
    if (!nearEdge(x, y)) {
      if (d > flatMax) flatMax = d;
      if (d > RAMP) offEdge++;
    }
  }
}
ok("the replay's boundaries cover the differences", edgePixels > 0, `${edgePixels} edge pixels`);
ok("every difference is a boundary's or in a gradient's ramp", offEdge === 0 && total / (w * h) <= 1.0,
  `${differing} differing pixels, ${offEdge} flat above ${RAMP}/255 (flat max ${flatMax}), overall max ${max}, mean ${(total / (w * h)).toFixed(3)} (in ${dir})`);

const declined = gpu.stderr.split("\n").filter((l) => l.includes("gpu_raster_decline: clip-rounded"));
ok("no chunk declined for a rounded clip", declined.length === 0, declined.slice(0, 2).join(" | "));
const stats = /gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/.exec(gpu.stderr);
ok("the GPU rasterizer drew the page with no fallbacks",
  stats !== null && Number(stats[1]) > 0 && Number(stats[3]) === 0,
  stats === null ? "no raster stats" : stats[0]);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
