// A CSS `filter: blur()` group drawn on the GPU: the group's content renders into an offscreen
// layer the size of the filter region (the border box grown 10% on every side), the layer is
// blurred with a separable Gaussian, and the result composites back at the group's alpha, inside
// the clip it sits in. The replay filters a bitmap with three box passes, so the two pictures
// agree only within the blur budget: mean <= 1.2/255 and max <= 42/255.
//   npm test
//
// The frame must also report no CG raster at all: a group that fell back to the replay would
// still match the picture, so the stats line is what proves the groups lowered.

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

const W = 400, H = 300;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #f7f8fa; }
/* A plain blur group over a gradient. */
#a { position: absolute; left: 20px; top: 20px; width: 140px; height: 90px;
  filter: blur(2px); background-image: linear-gradient(90deg, #1d4ed8, #dc2626); }
/* A blur with an opacity step in the same chain. */
#b { position: absolute; left: 200px; top: 20px; width: 140px; height: 90px;
  filter: blur(1.5px) opacity(0.6); background: #059669; }
/* A blurred child inside a rounded overflow clip: the group composites inside the clip. */
#c { position: absolute; left: 20px; top: 150px; width: 160px; height: 110px;
  border-radius: 24px; overflow: hidden; background: #ffffff; }
#c div { position: absolute; left: 10px; top: 10px; width: 120px; height: 70px;
  filter: blur(2px); background-image: linear-gradient(#f59e0b, #7c3aed); }
/* A blurred group whose child overflows the border box: the filter region, not the box, holds
   the ink, so the part of the child inside the 10% margin still feeds the blur. */
#d { position: absolute; left: 220px; top: 160px; width: 120px; height: 80px;
  filter: blur(2px); }
#d span { position: absolute; left: -10px; top: 24px; width: 150px; height: 30px;
  background: #111827; }
</style></head><body>
<div id="a"></div><div id="b"></div>
<div id="c"><div></div></div>
<div id="d"><span></span></div>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-blur-groups-"));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function shot(name: string, gpu: boolean): { image: Image; log: string } {
  const png = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT_COMPOSITED: png,
    // Metal's API validation checks that every draw's buffers cover the shader's uniform
    // struct, so a layout drift between metal.m and shaders.metal fails this suite.
    MTL_DEBUG_LAYER: "1",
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
console.log(`# blur groups: differing=${d.differing} max=${d.max} mean=${d.mean.toFixed(3)}`);
ok("both pictures have the same size", d.size, `${off.image.w}x${off.image.h} vs ${on.image.w}x${on.image.h}`);
ok("the blurred groups match the replay within the blur budget", d.size && d.mean <= 1.2 && d.max <= 42,
   `max ${d.max}/255, mean ${d.mean.toFixed(3)} (in ${dir})`);

const raster = /gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/.exec(on.log);
console.log(`# ${raster === null ? "no gpu_raster stats" : raster[0]}`);
ok("the groups drew on the GPU", raster !== null && Number(raster[1]) > 0, "no raster stats");
ok("no group fell back to the replay", raster !== null && Number(raster[3]) === 0,
   raster === null ? "no stats" : `${raster[3]} fallbacks`);
const scene = /gpu_raster_scene: fallbacks=(\d+) rasters=(\d+)/.exec(on.log);
console.log(`# ${scene === null ? "no gpu_raster_scene stats" : scene[0]}`);
ok("nothing was rastered by CoreGraphics", scene !== null && Number(scene[2]) === 0,
   scene === null ? "no stats" : `${scene[2]} rasters`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
