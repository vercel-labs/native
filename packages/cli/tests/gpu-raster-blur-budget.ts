// Blur group textures are bounded per frame. Each group's layer is cropped to its ink and the
// surrounding clip (grown by the blur's reach), and every group at one nesting depth shares that
// depth's scratch texture: the next group renders into it only after the previous one was
// composited. A page of many groups therefore holds a texture per depth, not per group, and the
// frame budget bounds a page that nests its groups deeply instead.
//   npm test
//
// Page A: sparse groups (small ink in large boxes), which the crop keeps tiny.
// Page B: dense groups that used to exceed a per-group budget. They now share the depth's layer,
// so every one lowers and the page stays far under the budget. Both pages must report group_kb
// under the 64 MB budget and match the replay within the blur budget.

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

const BUDGET_KB = 64 * 1024;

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

/** Peak per-frame group bytes and whether any frame rasterised a group through the replay. */
function peak(log: string): { kb: number; rasters: number; fallbacks: number } {
  let kb = 0, rasters = 0, fallbacks = 0;
  for (const m of log.matchAll(/gpu_raster_scene: fallbacks=(\d+) rasters=(\d+)[^\n]*?group_kb=(\d+)/g)) {
    fallbacks = Math.max(fallbacks, Number(m[1]));
    rasters = Math.max(rasters, Number(m[2]));
    kb = Math.max(kb, Number(m[3]));
  }
  return { kb, rasters, fallbacks };
}

const W = 360, H = 300;
const dir = mkdtempSync(join(tmpdir(), "native-gpu-blur-budget-"));

function sparsePage(): string {
  let boxes = "";
  for (let i = 0; i < 60; i++) {
    const x = (i % 6) * 58 + 4, y = Math.floor(i / 6) * 30 + 4;
    boxes += `<div class="g" style="left:${x}px;top:${y}px"><span style="left:16px;top:12px;width:24px;height:24px"></span></div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.g { position: absolute; width: 52px; height: 26px; filter: blur(2px); }
.g span { position: absolute; display: block; background: #1d4ed8; }
</style></head><body>${boxes}</body></html>`;
}

function densePage(): string {
  let boxes = "";
  for (let i = 0; i < 28; i++) {
    const x = (i % 4) * 30, y = Math.floor(i / 4) * 34;
    boxes += `<div class="g" style="left:${x}px;top:${y}px"></div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.g { position: absolute; width: 600px; height: 400px; filter: blur(2px);
  background-image: linear-gradient(90deg, #1d4ed8, #dc2626); }
</style></head><body>${boxes}</body></html>`;
}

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
  const exe = build("sparse", sparsePage());
  const off = shot(exe, "sparse-off", false);
  const on = shot(exe, "sparse-on", true);
  const d = diff(off.image, on.image);
  const st = peak(on.log);
  console.log(`# sparse: peak group_kb=${st.kb} max=${d.max} mean=${d.mean.toFixed(3)}`);
  ok("sparse groups stay under the frame budget", st.kb > 0 && st.kb <= BUDGET_KB,
     `${st.kb} KB`);
  ok("sparse groups match the replay within the blur budget", d.size && d.max <= 42 && d.mean <= 1.2,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

{
  const exe = build("dense", densePage());
  const off = shot(exe, "dense-off", false);
  const on = shot(exe, "dense-on", true);
  const d = diff(off.image, on.image);
  const st = peak(on.log);
  console.log(`# dense: peak group_kb=${st.kb} rasters=${st.rasters} fallbacks=${st.fallbacks} ` +
              `max=${d.max} mean=${d.mean.toFixed(3)}`);
  ok("a frame of dense blur groups stays under the frame budget", st.kb > 0 && st.kb <= BUDGET_KB,
     `${st.kb} KB`);
  ok("the dense groups share their depth's layer", st.rasters === 0 && st.fallbacks === 0,
     `${st.rasters} rasters, ${st.fallbacks} fallbacks`);
  ok("sharing keeps the frame's layers small", st.kb <= 4096, `${st.kb} KB`);
  ok("the mixed page matches the replay within the blur budget", d.size && d.max <= 42 && d.mean <= 1.2,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
