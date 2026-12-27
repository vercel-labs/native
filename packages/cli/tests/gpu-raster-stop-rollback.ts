// Rolling back a failed chunk must restore the scene's derived caches too, not just its array
// counts: the gradient stop cache is keyed into the stop array, and a later identical gradient
// that reused a stale offset would name stops the frame never packs — reading past the stop table.
//   npm test
//
// NATIVE_GPU_RASTER_FAIL_RANGE fails the first chunk that packed gradient stops after lowering it
// (a test seam like FAIL_AFTER_INSTALL), so the page's first gradient is rolled back and the
// second, identical one is drawn on the GPU. The frame must report no out-of-range stop draw and
// match the replay; Metal API validation is on for the run.
//
// The page draws the same gradient twice: rollback drops its stop-cache entry, the second draw
// packs the stops again, and the stop table stays consistent.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

function diff(a: Image, b: Image): { size: boolean; max: number; mean: number } {
  if (a.w !== b.w || a.h !== b.h) return { size: false, max: 255, mean: 255 };
  let max = 0, sum = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      sum += d;
      if (d > max) max = d;
    }
  }
  return { size: true, max, mean: sum / (3 * a.w * a.h) };
}

const W = 240, H = 140;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.g { position: absolute; left: 20px; width: 90px; height: 90px;
  background-image: linear-gradient(90deg, #1d4ed8 0%, #dc2626 60%, #f59e0b 100%); }
#a { top: 20px; }
#b { top: 20px; left: 130px; }
</style></head><body>
<div class="g" id="a"></div><div class="g" id="b"></div>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-gpu-stop-rollback-"));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));

function shot(name: string, gpu: boolean, extra: Record<string, string> = {}): { image: Image; log: string } {
  const png = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, ...extra, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
  } });
  if (r.status !== 0) {
    console.error(`${name} did not render\n${(r.stderr ?? "").slice(-1500)}`);
    process.exit(1);
  }
  return { image: decodePng(png), log: `${r.stdout}${r.stderr}` };
}

const off = shot("off", false);
const on = shot("on", true, { NATIVE_GPU_RASTER_FAIL_RANGE: "1", MTL_DEBUG_LAYER: "1" });
const d = diff(off.image, on.image);
const oob = (on.log.match(/gpu_stops_out_of_bounds/g) ?? []).length;
let rasters = 0;
for (const m of on.log.matchAll(/gpu_raster_scene: fallbacks=\d+ rasters=(\d+)/g)) {
  rasters = Math.max(rasters, Number(m[1]));
}
console.log(`# stop rollback: max=${d.max} mean=${d.mean.toFixed(3)} out_of_bounds=${oob} rasters=${rasters}`);
ok("the first gradient chunk was rolled back", rasters > 0, "no fallback raster in the frame");
ok("no draw names stops outside the packed table", oob === 0, `${oob} out-of-range stop draws`);
ok("the page matches the replay", d.size && d.max <= 8 && d.mean <= 0.5,
   `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
