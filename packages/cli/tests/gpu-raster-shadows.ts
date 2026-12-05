// Stage C pixel diff: pages of box shadows render through the GPU rasterizer (NATIVE_GPU_RASTER=1)
// and through the existing CoreGraphics replay (0), and the two snapshots are compared.
//
// The hard page holds square, axis-aligned outer and inset shadows (offsets, positive and negative
// spread, a translucent colour, fractional positions). Both renderers snap those the same way and
// the shader's coverage is exact, so the pages must agree pixel for pixel: a silent fallback to
// CoreGraphics would pass the pixels but test nothing, so the scene must also report draws > 0 and
// fallbacks == 0.
//
// The blurred page holds square blurred outer and inset shadows. The shader's Gaussian is close to
// Chrome's (the primitive test, gpu-raster-shadow-primitive.ts, compares it there one case at a
// time), but today's CoreGraphics blur kernel is a different approximation, so the flag-on and
// flag-off pixels differ inside the penumbra within the bound below and the statistics still have
// to show the shadows were drawn on the GPU.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng, encodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU raster path is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const W = 320, H = 240;

const HARD_PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #eef2f7; }
.box { position: absolute; }
</style></head><body>
<div class="box" style="left:20px;top:20px;width:80px;height:50px;background:#1d4ed8;box-shadow:8px 6px 0 0 #111827"></div>
<div class="box" style="left:130px;top:20px;width:70px;height:50px;background:#dc2626;box-shadow:-6px 4px 0 0 rgba(0,0,0,0.45)"></div>
<div class="box" style="left:230px;top:20px;width:60px;height:60px;background:#16a34a;box-shadow:0 0 0 10px #0f766e"></div>
<div class="box" style="left:20px;top:110px;width:90px;height:50px;background:#f59e0b;box-shadow:12px 8px 0 -6px #7c3aed"></div>
<div class="box" style="left:140px;top:110px;width:70px;height:50px;background:#ffffff;box-shadow:inset 0 0 0 8px #dc2626"></div>
<div class="box" style="left:240px;top:110px;width:60px;height:50px;background:#ffffff;box-shadow:inset 6px 4px 0 0 #1d4ed8"></div>
<div class="box" style="left:20px;top:190px;width:80px;height:40px;background:#0ea5e9;box-shadow:4px 4px 0 4px rgba(2,6,23,0.5)"></div>
<div class="box" style="left:130.5px;top:190.25px;width:70.5px;height:40px;background:#a16207;box-shadow:9px 5px 0 0 #000000"></div>
</body></html>`;

const BLUR_PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #eef2f7; }
.box { position: absolute; }
</style></head><body>
<div class="box" style="left:20px;top:20px;width:90px;height:60px;background:#1d4ed8;box-shadow:0 6px 12px rgba(15,23,42,0.5)"></div>
<div class="box" style="left:140px;top:20px;width:80px;height:60px;background:#dc2626;box-shadow:0 0 24px #1d4ed8"></div>
<div class="box" style="left:250px;top:20px;width:50px;height:50px;background:#16a34a;box-shadow:10px 10px 18px 4px #7c3aed"></div>
<div class="box" style="left:20px;top:120px;width:90px;height:50px;background:#ffffff;box-shadow:inset 0 0 12px #dc2626"></div>
<div class="box" style="left:140px;top:120px;width:80px;height:60px;background:#ffffff;box-shadow:inset 6px 6px 16px 2px rgba(22,163,74,0.8)"></div>
<div class="box" style="left:250px;top:120px;width:50px;height:60px;background:#f59e0b;box-shadow:-8px 0 8px -2px #f59e0b"></div>
<div class="box" style="left:20px;top:190px;width:100px;height:40px;background:#0ea5e9;box-shadow:0 4px 32px #0f766e"></div>
<div class="box" style="left:140.5px;top:190.25px;width:70.5px;height:40px;background:#a16207;box-shadow:0 6px 12px rgba(2,6,23,0.5)"></div>
<div class="box" style="left:250.5px;top:185.75px;width:50.5px;height:45px;background:#7c3aed;transform:translate(3.5px,2.25px);box-shadow:0 4px 10px rgba(15,23,42,0.6)"></div>
</body></html>`;

// A stack of shadow-only boxes: consecutive CMD_SHADOW commands with nothing between them, so
// the encoder must draw them as one instanced draw rather than one draw per shadow.
const STACK_PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #eef2f7; }
.cell { position: absolute; width: 20px; height: 15px;
        box-shadow: 4px 4px 0 0 #334155; }
</style></head><body>
${Array.from({ length: 24 }, (_, i) =>
  `<div class="cell" style="left:${20 + (i % 6) * 48}px;top:${20 + Math.floor(i / 6) * 52}px"></div>`).join("\n")}
</body></html>`;

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

interface Diff { differing: number; max: number; mean: number; at: string }

function diffImages(a: Image, b: Image): Diff {
  if (a.w !== b.w || a.h !== b.h) return { differing: a.w * a.h, max: 255, mean: 255, at: "size" };
  let differing = 0, max = 0, sum = 0, count = 0, at = "";
  for (let i = 0; i < a.rgba.length; i += 4) {
    let differs = false;
    for (let c = 0; c < 4; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      if (d > 0) differs = true;
      if (d > max) { max = d; const p = i >> 2; at = `${p % a.w},${Math.floor(p / a.w)}`; }
      sum += d;
      count++;
    }
    if (differs) differing++;
  }
  return { differing, max, mean: count ? sum / count : 0, at };
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-raster-shadows-"));
mkdirSync(root, { recursive: true });

interface Snapshot { image: Image; stderr: string; path: string }

function snapshot(dir: string, exe: string, name: string, gpu: boolean): Snapshot {
  const out = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env,
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: out,
  } });
  if (r.status !== 0 || !existsSync(out)) {
    throw new Error(`render failed (${name})\n${(r.stderr ?? "").slice(-2000)}`);
  }
  return { image: decodePng(out), stderr: r.stderr ?? "", path: out };
}

interface Stats { draws: number; instances: number; fallbacks: number }

function stats(stderr: string): Stats {
  const total: Stats = { draws: 0, instances: 0, fallbacks: 0 };
  for (const m of stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/g)) {
    total.draws += Number(m[1]);
    total.instances += Number(m[2]);
    total.fallbacks += Number(m[3]);
  }
  return total;
}

/** Builds one page and snapshots it both ways; answers the two images and the GPU statistics. */
function renderPage(name: string, html: string): { off: Snapshot; on: Snapshot; stats: Stats } {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), html);
  writeFileSync(join(dir, "app.ts"), "");
  const exe = join(dir, "app");
  const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  ok(`${name}: the page builds`, build.status === 0, (build.stderr ?? "").slice(-800));
  if (build.status !== 0) throw new Error(`build failed for ${name}`);
  const off = snapshot(dir, exe, "off", false);
  const on = snapshot(dir, exe, "on", true);
  return { off, on, stats: stats(on.stderr) };
}

function writeDiffImage(path: string, a: Image, b: Image): void {
  writeFileSync(path, encodePng(a.w, a.h, (x, y) => {
    const i = (y * a.w + x) * 4;
    let changed = false;
    for (let c = 0; c < 4; c++) if (a.rgba[i + c] !== b.rgba[i + c]) changed = true;
    if (changed) return [255, 0, 255, 255];
    const g = Math.round((a.rgba[i] + a.rgba[i + 1] + a.rgba[i + 2]) / 3 / 3);
    return [g, g, g, 255];
  }));
}

function keep(name: string, off: Snapshot, on: Snapshot): void {
  if (process.env.SHADOWS_KEEP === undefined || process.env.SHADOWS_KEEP === "0") return;
  copyFileSync(off.path, `/tmp/native-shadow-${name}-off.png`);
  copyFileSync(on.path, `/tmp/native-shadow-${name}-on.png`);
  writeDiffImage(`/tmp/native-shadow-${name}-diff.png`, off.image, on.image);
  console.log(`# kept /tmp/native-shadow-${name}-{off,on,diff}.png`);
}

const hard = renderPage("hard", HARD_PAGE);
keep("hard", hard.off, hard.on);
const hardDiff = diffImages(hard.off.image, hard.on.image);
console.log(`# hard: differing=${hardDiff.differing} max=${hardDiff.max}/255 mean=${hardDiff.mean.toFixed(3)} at ${hardDiff.at}`);
console.log(`# hard stats: draws=${hard.stats.draws} instances=${hard.stats.instances} fallbacks=${hard.stats.fallbacks}`);
ok("the hard shadows draw on the GPU", hard.stats.draws > 0 && hard.stats.instances > 0,
   `${hard.stats.draws} draws, ${hard.stats.instances} instances`);
ok("no chunk of the hard page needed the fallback", hard.stats.fallbacks === 0,
   `${hard.stats.fallbacks} fallback spans`);
ok("the hard shadows match CoreGraphics pixel for pixel", hardDiff.differing === 0,
   `${hardDiff.differing} pixels differ, max ${hardDiff.max} at ${hardDiff.at}`);
ok("the flag-off path does not run the GPU rasterizer", !/gpu_raster:/.test(hard.off.stderr));

const blur = renderPage("blur", BLUR_PAGE);
keep("blur", blur.off, blur.on);
const blurDiff = diffImages(blur.off.image, blur.on.image);
console.log(`# blur: differing=${blurDiff.differing} max=${blurDiff.max}/255 mean=${blurDiff.mean.toFixed(3)} at ${blurDiff.at}`);
console.log(`# blur stats: draws=${blur.stats.draws} instances=${blur.stats.instances} fallbacks=${blur.stats.fallbacks}`);
ok("the blurred shadows draw on the GPU", blur.stats.draws > 0 && blur.stats.instances > 0,
   `${blur.stats.draws} draws, ${blur.stats.instances} instances`);
ok("no chunk of the blurred page needed the fallback", blur.stats.fallbacks === 0,
   `${blur.stats.fallbacks} fallback spans`);
// The CoreGraphics kernel is a different approximation. The shader's Gaussian is held to Chrome
// by the primitive test; here the flag-on/off difference stays inside the documented kernel delta.
ok("the blurred shadows stay within the CoreGraphics kernel delta", blurDiff.max <= 12 && blurDiff.mean <= 0.6,
   `max ${blurDiff.max}, mean ${blurDiff.mean.toFixed(3)}`);
ok("the flag-off path does not run the GPU rasterizer", !/gpu_raster:/.test(blur.off.stderr));

const stack = renderPage("stack", STACK_PAGE);
const stackDiff = diffImages(stack.off.image, stack.on.image);
console.log(`# stack: differing=${stackDiff.differing} max=${stackDiff.max}/255`);
console.log(`# stack stats: draws=${stack.stats.draws} instances=${stack.stats.instances} fallbacks=${stack.stats.fallbacks}`);
ok("the stack page matches the replay", stackDiff.differing === 0,
   `${stackDiff.differing} pixels differ, max ${stackDiff.max}`);
// The stats add up the frames the snapshot rendered (three or so), so the bound is per-frame
// draws x frames, not a single frame's count.
ok("consecutive shadows batch into one instanced draw", stack.stats.draws <= 12 && stack.stats.instances >= 24,
   `${stack.stats.draws} draws for ${stack.stats.instances} instances`);
ok("no chunk of the stack page needed the fallback", stack.stats.fallbacks === 0,
   `${stack.stats.fallbacks} fallback spans`);
ok("the flag-off path does not run the GPU rasterizer", !/gpu_raster:/.test(stack.off.stderr));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
