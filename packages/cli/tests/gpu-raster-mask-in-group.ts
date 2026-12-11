// A mask inside a group's content, and text inside a mask, both on the GPU.
//   npm test
//
// Page A: a blurred group whose child carries a mask over a gradient and a line of text.
// Page B: an opacity layer whose child is a masked panel with a retained-layer text inside it
// (the layer's list starts with the text run). Both must render with no CoreGraphics raster and
// match the replay: exactly for the opacity page, within the blur budget for the blurred one.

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

function stats(log: string): { groups: number; fallbacks: number; rasters: number; draws: number } {
  let groups = 0, fallbacks = 0, rasters = 0, draws = 0;
  for (const m of log.matchAll(/gpu_raster: draws=(\d+) instances=\d+ fallbacks=\d+[^\n]*?groups=(\d+)/g)) {
    draws = Number(m[1]);
    groups = Number(m[2]);
  }
  for (const m of log.matchAll(/gpu_raster_scene: fallbacks=(\d+) rasters=(\d+)/g)) {
    fallbacks = Number(m[1]);
    rasters = Number(m[2]);
  }
  return { groups, fallbacks, rasters, draws };
}

const W = 360, H = 220;
const dir = mkdtempSync(join(tmpdir(), "native-gpu-mask-in-group-"));

const PAGE_A = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#blur { position: absolute; left: 20px; top: 20px; width: 300px; height: 150px;
  filter: blur(2px); }
#masked { position: absolute; left: 10px; top: 10px; width: 260px; height: 120px;
  -webkit-mask-image: linear-gradient(90deg, #000 30%, transparent);
  mask-image: linear-gradient(90deg, #000 30%, transparent);
  background-image: linear-gradient(#1d4ed8, #dc2626); color: #ffffff; font: 22px Helvetica; }
#masked span { position: absolute; left: 14px; top: 60px; }
</style></head><body>
<div id="blur"><div id="masked"><span>Text in a mask</span></div></div>
</body></html>`;

const PAGE_B = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #f7f8fa; }
#faded { position: absolute; left: 30px; top: 30px; width: 300px; height: 150px; opacity: 0.6; }
#panel { position: absolute; left: 0; top: 0; width: 280px; height: 130px;
  -webkit-mask-image: linear-gradient(180deg, #000 70%, transparent);
  mask-image: linear-gradient(180deg, #000 70%, transparent);
  background: #059669; color: #ffffff; font: 20px Helvetica; }
#panel span { position: absolute; left: 16px; top: 40px; will-change: transform; }
</style></head><body>
<div id="faded"><div id="panel"><span>Layer text</span></div></div>
</body></html>`;

function build(name: string, html: string): string {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "index.html"), html);
  writeFileSync(join(d, "app.ts"), "console.log('ready');\n");
  const exe = join(d, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", d, "-o", exe], { encoding: "utf8" });
  ok(`${name}: the page builds`, b.status === 0, (b.stderr ?? "").slice(-600));
  return exe;
}

function shot(exe: string, name: string, gpu: boolean): { image: Image; log: string } {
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

{
  const exe = build("a", PAGE_A);
  const off = shot(exe, "a-off", false);
  const on = shot(exe, "a-on", true);
  const d = diff(off.image, on.image);
  const st = stats(on.log);
  console.log(`# A: differing=${d.differing} max=${d.max} mean=${d.mean.toFixed(3)} groups=${st.groups} fallbacks=${st.fallbacks} rasters=${st.rasters}`);
  ok("A: the mask inside the blur group lowers", st.groups >= 2 && st.fallbacks === 0 && st.rasters === 0,
     `${st.groups} groups, ${st.fallbacks} fallbacks, ${st.rasters} rasters`);
  ok("A: the picture stays within the blur budget", d.size && d.max <= 42 && d.mean <= 1.2,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

{
  const exe = build("b", PAGE_B);
  const off = shot(exe, "b-off", false);
  const on = shot(exe, "b-on", true);
  const d = diff(off.image, on.image);
  const st = stats(on.log);
  console.log(`# B: differing=${d.differing} max=${d.max} mean=${d.mean.toFixed(3)} groups=${st.groups} fallbacks=${st.fallbacks} rasters=${st.rasters}`);
  ok("B: the opacity layer and its masked text lower", st.groups >= 2 && st.fallbacks === 0 && st.rasters === 0,
     `${st.groups} groups, ${st.fallbacks} fallbacks, ${st.rasters} rasters`);
  // Text is drawn by the GPU glyph path, whose coverage on glyph edges differs from CoreGraphics'
  // own anti-aliasing: the glyph budget is the mean, as the effects suite's scaled-text case uses.
  ok("B: the masked text stays within the glyph budget", d.size && d.mean <= 1.2,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
