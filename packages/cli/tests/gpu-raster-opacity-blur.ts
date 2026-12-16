// An opacity layer whose child is blurred: the layer must hold the child's blur tail, not just the
// child's unfiltered box. The group's ink is measured with every open descendant filter's reach
// (3 sigma, the same rule the blur crop uses), so the tail is not clipped at the layer edge.
//   npm test
//
// Without the reach the picture differs at the child's box edge, where the blur was cut.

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

const W = 260, H = 180;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#fade { position: absolute; left: 30px; top: 30px; width: 140px; height: 100px; opacity: 0.5; }
#blur { position: absolute; left: 40px; top: 30px; width: 60px; height: 40px;
  filter: blur(4px); background: #1d4ed8; }
</style></head><body><div id="fade"><div id="blur"></div></div></body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-gpu-opacity-blur-"));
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
const st = stats(on.log);
console.log(`# opacity layer with a blurred child: max=${d.max} mean=${d.mean.toFixed(3)} ` +
            `groups=${st.groups} fallbacks=${st.fallbacks} rasters=${st.rasters}`);
ok("the blur tail matches the replay within the blur budget", d.size && d.max <= 42 && d.mean <= 1.2,
   `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
ok("the opacity layer and its blurred child lower", st.groups >= 2 && st.fallbacks === 0 && st.rasters === 0,
   `${st.groups} groups, ${st.fallbacks} fallbacks, ${st.rasters} rasters`);

/** Groups drawn and any CoreGraphics raster the frame needed. */
function stats(log: string): { groups: number; fallbacks: number; rasters: number } {
  let groups = 0, fallbacks = 0, rasters = 0;
  for (const m of log.matchAll(/gpu_raster: draws=\d+ instances=\d+ fallbacks=(\d+)[^\n]*?groups=(\d+)/g)) {
    fallbacks = Number(m[1]);
    groups = Number(m[2]);
  }
  for (const m of log.matchAll(/gpu_raster_scene: fallbacks=\d+ rasters=(\d+)/g)) rasters = Number(m[1]);
  return { groups, fallbacks, rasters };
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
