
// Mask groups are not pooled: each one makes its own pair of textures every frame. The frame
// budget must charge every pair actually allocated, or a page of sibling masks pays for one pair
// while allocating a pair each, and styled markup can reach multi-GB memory.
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

/** The last frame's scene: fallbacks, rasters and the group textures it charged. */
function lastScene(stderr: string): { fallbacks: number; rasters: number; kb: number } {
  let fallbacks = 0, rasters = 0, kb = 0;
  for (const m of stderr.matchAll(/gpu_raster_scene: fallbacks=(\d+) rasters=(\d+)[^\n]*?group_kb=(\d+)/g)) {
    fallbacks = Number(m[1]);
    rasters = Number(m[2]);
    kb = Number(m[3]);
  }
  return { fallbacks, rasters, kb };
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-mask-budget-"));

function buildPage(name: string, html: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), html);
  writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  ok(`${name}: the page builds`, b.status === 0, (b.stderr ?? "").slice(-800));
  return exe;
}

function shot(exe: string, name: string, gpu: boolean): { image: Image; stderr: string } {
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

/** `count` masked elements of `w` by `h` CSS pixels, each its own mask group. */
function maskPage(count: number, w: number, h: number, cols: number): string {
  const W = Math.max(320, cols * (w + 8) + 8), H = Math.ceil(count / cols) * (h + 8) + 8;
  let boxes = "";
  for (let i = 0; i < count; i++) {
    const x = 8 + (i % cols) * (w + 8), y = 8 + Math.floor(i / cols) * (h + 8);
    boxes += `<div class="m" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px"></div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.m { position: absolute; background-image: linear-gradient(45deg, #1d4ed8, #dc2626);
  -webkit-mask-image: linear-gradient(90deg, #000, transparent);
  mask-image: linear-gradient(90deg, #000, transparent); }
</style></head><body>${boxes}</body></html>`;
}

// Ten masks, each 200x120 CSS (400x240 device): a pair is about 768 KB, so ten pairs charge
// roughly 7.5 MB. Charging one pair for the depth would report under 1 MB.
{
  const exe = buildPage("ten", maskPage(10, 200, 120, 3));
  const off = shot(exe, "ten-off", false);
  const on = shot(exe, "ten-on", true);
  const st = lastScene(on.stderr);
  console.log(`# ten masks: group_kb=${st.kb} fallbacks=${st.fallbacks}`);
  ok("every sibling mask's pair is charged", st.kb >= 6000, `${st.kb} KB`);
  ok("no mask needs the replay", st.fallbacks === 0 && st.rasters === 0,
     `${st.fallbacks} fallbacks, ${st.rasters} rasters`);
  const d = diff(off.image, on.image);
  ok("the masks match the replay", d.size && d.max <= 42 && d.mean <= 1.2,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

// Forty masks, each 512x320 CSS (1024x640 device, about 5.2 MB a pair): the budget cannot hold
// them all, so the ones past it keep the replay and the frame stays bounded.
{
  const exe = buildPage("forty", maskPage(40, 512, 320, 4));
  const off = shot(exe, "forty-off", false);
  const on = shot(exe, "forty-on", true);
  const st = lastScene(on.stderr);
  console.log(`# forty masks: group_kb=${st.kb} fallbacks=${st.fallbacks} rasters=${st.rasters}`);
  ok("the frame stays under the group budget", st.kb > 0 && st.kb <= 64 * 1024, `${st.kb} KB`);
  ok("the masks past the budget keep the replay", st.fallbacks > 0 || st.rasters > 0,
     `${st.fallbacks} fallbacks, ${st.rasters} rasters`);
  const d = diff(off.image, on.image);
  ok("the mixed page matches the replay", d.size && d.max <= 42 && d.mean <= 1.2,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
