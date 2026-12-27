// Opacity groups on the GPU: an element whose draws do not overlap needs no layer at all, because
// folding its alpha into each primitive paints the same pixels with no group texture. Groups whose
// draws do overlap keep their layer, and every group at one nesting depth reuses that depth's
// scratch texture, so a page of them holds a pair of textures per depth, not one per group.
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

/** The frame's scene: fallbacks and rasters the replay had to paint, the groups composited, the
 *  groups whose alpha folded into their primitives, and the peak group textures. */
function stats(stderr: string): { fallbacks: number; rasters: number; groupKb: number; pass: number } {
  let fallbacks = 0, rasters = 0, groupKb = 0, pass = 0;
  for (const m of stderr.matchAll(
      /gpu_raster_scene: fallbacks=(\d+) rasters=(\d+)[^\n]*?group_kb=(\d+) pass=(\d+)/g)) {
    fallbacks = Number(m[1]);
    rasters = Number(m[2]);
    groupKb = Number(m[3]);
    pass = Number(m[4]);
  }
  return { fallbacks, rasters, groupKb, pass };
}

function groupsDrawn(stderr: string): number {
  let groups = 0;
  for (const m of stderr.matchAll(/gpu_raster: draws=\d+ instances=\d+ fallbacks=\d+[^\n]*?groups=(\d+)/g)) {
    groups = Number(m[1]);
  }
  return groups;
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-opacity-pass-"));

function buildPage(name: string, html: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), html);
  writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");
  const exe = join(dir, "app");
  const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  ok(`${name}: the page builds`, build.status === 0, (build.stderr ?? "").slice(-800));
  return exe;
}

function snapshot(exe: string, name: string, gpu: boolean): { image: Image; stderr: string } {
  const out = join(root, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: out,
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
  } });
  if (r.status !== 0 || !existsSync(out)) {
    console.error(`${name} did not render\n${(r.stderr ?? "").slice(-1500)}`);
    process.exit(1);
  }
  return { image: decodePng(out), stderr: r.stderr ?? "" };
}

const W = 320, H = 200;

// A: sixty small translucent rectangles, each its own element, none overlapping another.
const APART = (() => {
  let boxes = "";
  for (let i = 0; i < 60; i++) {
    const x = 8 + (i % 12) * 26, y = 8 + Math.floor(i / 12) * 30;
    boxes += `<div style="position:absolute;left:${x}px;top:${y}px;width:18px;height:18px;opacity:0.5;background:#1d4ed8"></div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html,body{margin:0;width:${W}px;height:${H}px;background:#fff}</style></head><body>${boxes}</body></html>`;
})();
{
  const exe = buildPage("apart", APART);
  const off = snapshot(exe, "apart-off", false);
  const on = snapshot(exe, "apart-on", true);
  const st = stats(on.stderr);
  const groups = groupsDrawn(on.stderr);
  console.log(`# apart: pass=${st.pass} groups=${groups} fallbacks=${st.fallbacks} rasters=${st.rasters}`);
  ok("every element folds its alpha into its primitive", st.pass >= 60 && groups === 0,
     `${st.pass} passed through, ${groups} groups`);
  ok("no element needs the replay", st.fallbacks === 0 && st.rasters === 0,
     `${st.fallbacks} fallbacks, ${st.rasters} rasters`);
  const d = diff(off.image, on.image);
  ok("the folded alpha paints the replay's pixels", d.size && d.max <= 2 && d.mean <= 0.1,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

// B: twelve groups whose own children overlap, so each needs its layer; all twelve share the
//    scratch texture of their depth instead of pinning one each.
const OVERLAP = (() => {
  let boxes = "";
  for (let i = 0; i < 12; i++) {
    const x = 8 + (i % 4) * 78, y = 8 + Math.floor(i / 4) * 62;
    boxes += `<div style="position:absolute;left:${x}px;top:${y}px;width:80px;height:60px;opacity:0.6">
      <div style="position:absolute;left:0;top:0;width:50px;height:40px;background:#1d4ed8"></div>
      <div style="position:absolute;left:24px;top:16px;width:50px;height:40px;background:#dc2626"></div>
    </div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html,body{margin:0;width:${W}px;height:${H}px;background:#fff}</style></head><body>${boxes}</body></html>`;
})();
{
  const exe = buildPage("overlap", OVERLAP);
  const off = snapshot(exe, "overlap-off", false);
  const on = snapshot(exe, "overlap-on", true);
  const st = stats(on.stderr);
  const groups = groupsDrawn(on.stderr);
  console.log(`# overlap: groups=${groups} group_kb=${st.groupKb} fallbacks=${st.fallbacks}`);
  ok("every overlapping group keeps its layer", groups >= 12, `${groups} groups`);
  ok("the groups share their depth's scratch texture", st.groupKb > 0 && st.groupKb <= 1024,
     `${st.groupKb} KB`);
  ok("no group needs the replay", st.fallbacks === 0 && st.rasters === 0,
     `${st.fallbacks} fallbacks, ${st.rasters} rasters`);
  const d = diff(off.image, on.image);
  ok("the layered alpha matches the replay", d.size && d.max <= 2 && d.mean <= 0.1,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

// C: a blur wider than the blur kernel's taps: the layer renders at 1/k so the Gaussian fits,
//    and the composite samples it back up. It must still lower rather than replay.
const WIDE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html,body{margin:0;width:${W}px;height:${H}px;background:#0b0e14}
#b{position:absolute;left:40px;top:30px;width:200px;height:120px;
 background:linear-gradient(120deg,#2a5bd7,#0f8f7a);filter:blur(70px);opacity:.34}</style>
</head><body><div id="b"></div></body></html>`;
{
  const exe = buildPage("wide", WIDE);
  const off = snapshot(exe, "wide-off", false);
  const on = snapshot(exe, "wide-on", true);
  const st = stats(on.stderr);
  console.log(`# wide blur: group_kb=${st.groupKb} fallbacks=${st.fallbacks} rasters=${st.rasters}`);
  ok("a blur past the kernel's taps still lowers", st.fallbacks === 0 && st.rasters === 0,
     `${st.fallbacks} fallbacks, ${st.rasters} rasters`);
  ok("its layer stays small", st.groupKb > 0 && st.groupKb <= 4096, `${st.groupKb} KB`);
  const d = diff(off.image, on.image);
  ok("the wide blur matches the replay within the blur budget", d.size && d.max <= 42 && d.mean <= 1.2,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
