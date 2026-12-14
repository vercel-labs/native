// A polygon command carries its points in `text`, not a rectangle, so its command box is empty.
// The opacity pass-through's overlap test cannot see one: a group holding a polygon would pass
// every overlap check, fold its alpha into each primitive, and composite a translucent border
// over its own background at the wrong opacity. A group with a polygon keeps its layer.
//   npm test
//
// macOS only: Metal is the target and CoreGraphics the reference.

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

function stats(stderr: string): { pass: number; groups: number } {
  let pass = 0;
  for (const m of stderr.matchAll(/gpu_raster_scene: fallbacks=\d+ rasters=\d+[^\n]*?pass=(\d+)/g)) {
    pass = Number(m[1]);
  }
  let groups = 0;
  for (const m of stderr.matchAll(/gpu_raster: draws=\d+ instances=\d+ fallbacks=\d+[^\n]*?groups=(\d+)/g)) {
    groups = Number(m[1]);
  }
  return { pass, groups };
}

const W = 200, H = 160;
// A border-box background under a thick border: the border sides are polygons that sit on the
// background, so the element's own draws overlap. All of it is translucent.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#b { position: absolute; left: 20px; top: 20px; width: 120px; height: 120px; box-sizing: border-box;
  background: #1d4ed8; border: 24px solid #dc2626; opacity: 0.5; }
</style></head><body><div id="b"></div></body></html>`;

const root = mkdtempSync(join(tmpdir(), "native-gpu-opacity-poly-"));
const dir = join(root, "poly");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-800));

function shot(name: string, gpu: boolean): { image: Image; stderr: string } {
  const png = join(root, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
  } });
  if (r.status !== 0 || !existsSync(png)) {
    console.error(`${name} did not render\n${(r.stderr ?? "").slice(-1500)}`);
    process.exit(1);
  }
  return { image: decodePng(png), stderr: r.stderr ?? "" };
}

const off = shot("poly-off", false);
const on = shot("poly-on", true);
const st = stats(on.stderr);
const d = diff(off.image, on.image);
console.log(`# polygon group: pass=${st.pass} groups=${st.groups} max=${d.max} mean=${d.mean.toFixed(3)}`);
ok("a group holding a polygon keeps its layer", st.pass === 0 && st.groups >= 1,
   `${st.pass} passed through, ${st.groups} groups`);
ok("the translucent border and background match the replay", d.size && d.max <= 2 && d.mean <= 0.1,
   `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
