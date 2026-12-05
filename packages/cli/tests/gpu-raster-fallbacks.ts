// The GPU rasterizer's fallback edge cases:
// 1. a backdrop filter must decline the GPU frame (it reads the page behind it);
// 2. a chunk with a fill followed by an unsupported op must draw each command once;
// 3. an unchanged fallback chunk must come from the texture cache, not CoreGraphics;
// 4. a frame that declines (cancel) between submitted frames must not disturb the ring buffers.
//   npm test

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
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

function diffImages(a: Image, b: Image): { differing: number; max: number; at: string } {
  if (a.w !== b.w || a.h !== b.h) return { differing: a.w * a.h, max: 255, at: "size" };
  let differing = 0, max = 0, at = "";
  for (let i = 0; i < a.rgba.length; i += 4) {
    let differs = false;
    for (let c = 0; c < 4; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      if (d > 0) differs = true;
      if (d > max) { max = d; const p = i >> 2; at = `${p % a.w},${Math.floor(p / a.w)}`; }
    }
    if (differs) differing++;
  }
  return { differing, max, at };
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-raster-fallbacks-"));
mkdirSync(root, { recursive: true });

function buildPage(name: string, html: string, script = ""): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), html);
  if (script !== "") writeFileSync(join(dir, "app.ts"), script);
  const exe = join(dir, "app");
  const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  ok(`${name}: the page builds`, build.status === 0, (build.stderr ?? "").slice(-800));
  return exe;
}

function snapshot(exe: string, name: string, gpu: boolean, steps = ""): { image: Image; stderr: string } {
  const out = join(root, `${name}.png`);
  const env: Record<string, string> = {
    ...process.env,
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: out,
  };
  if (steps !== "") env.NATIVE_STEPS = steps;
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0 || !existsSync(out)) {
    throw new Error(`render failed (${name})\n${(r.stderr ?? "").slice(-2000)}`);
  }
  return { image: decodePng(out), stderr: r.stderr ?? "" };
}

const W = 160, H = 100;

// 1. Backdrop filter over a gradient: the GPU scene must decline the frame.
const BACKDROP_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#under { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px;
  background: linear-gradient(90deg, #1d4ed8, #dc2626); }
#glass { position: absolute; left: 24px; top: 18px; width: 110px; height: 64px;
  background: rgba(255, 255, 255, 0.25); backdrop-filter: blur(6px); }</style>
</head><body><div id="under"></div><div id="glass"></div></body></html>`;

{
  const exe = buildPage("backdrop", BACKDROP_PAGE);
  const off = snapshot(exe, "backdrop-off", false);
  const on = snapshot(exe, "backdrop-on", true);
  const d = diffImages(off.image, on.image);
  console.log(`# backdrop: differing=${d.differing} max=${d.max}/255 at ${d.at}`);
  ok("backdrop: both snapshot", on.image.w > 0 && on.image.h > 0);
  ok("backdrop: matches the flag-off picture", d.differing === 0,
     `${d.differing} differ, max ${d.max} at ${d.at}`);
  ok("backdrop: the GPU frame declines", !/gpu_raster:/.test(on.stderr), on.stderr.slice(-500));
}

// 2. A translucent fill followed by text in one chunk: the chunk falls back whole, so the fill is
//    painted once, not once as a quad and again inside the fallback texture.
const MIXED_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }</style>
</head><body><div style="position: absolute; left: 10px; top: 10px; width: 130px; height: 70px;
  padding: 8px; background: rgba(30, 64, 175, 0.5); font: 16px -apple-system; color: #111827">
  Mixed fill and text</div></body></html>`;

{
  const exe = buildPage("mixed", MIXED_PAGE);
  const off = snapshot(exe, "mixed-off", false);
  const on = snapshot(exe, "mixed-on", true);
  const d = diffImages(off.image, on.image);
  console.log(`# mixed: differing=${d.differing} max=${d.max}/255 at ${d.at}`);
  ok("mixed: matches the flag-off picture", d.differing === 0,
     `${d.differing} differ, max ${d.max} at ${d.at}`);
  let fallbacks = 0;
  for (const m of on.stderr.matchAll(/gpu_raster_scene: fallbacks=(\d+)/g)) fallbacks += Number(m[1]);
  ok("mixed: the chunk took the fallback", fallbacks > 0, `${fallbacks} fallbacks`);
}

// 3. A static text page repainted every frame: the fallback chunk is rastered once, then cached.
const CACHE_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.t { position: absolute; font: 15px -apple-system; color: #111827; }</style>
</head><body>
<div class="t" style="left: 10px; top: 10px">Cached fallback text</div>
<div style="position: absolute; left: 10px; top: 40px; width: 60px; height: 24px; background: #0f766e"></div>
</body></html>`;

{
  const exe = buildPage("cache", CACHE_PAGE);
  const steps = Array.from({ length: 6 }, () => "resize 160 100 | frame 16").join(" | ");
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env,
    NATIVE_GPU_RASTER: "1",
    NATIVE_GPU_RASTER_STATS: "1",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0",
    NATIVE_STEPS: steps,
  } });
  const rasters: number[] = [];
  for (const m of (r.stderr ?? "").matchAll(/gpu_raster_scene: fallbacks=\d+ rasters=(\d+)/g)) {
    rasters.push(Number(m[1]));
  }
  console.log(`# cache: rasters per painted frame = ${rasters.join(", ")}`);
  ok("cache: the page paints several times", rasters.length >= 3, `${rasters.length} frames`);
  ok("cache: frame 1 rastered the fallback", rasters.length > 0 && rasters[0] > 0, `${rasters[0] ?? "none"}`);
  ok("cache: later frames hit the cache", rasters.slice(1).every((n) => n === 0),
     rasters.join(", "));
}

// 4. Frames alternate between a submitted GPU scene and a declined backdrop frame. A cancelled
//    frame must not consume a ring slot.
const TOGGLE_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#box { position: absolute; left: 12px; top: 12px; width: 90px; height: 60px; background: #1d4ed8; }
#glass { position: absolute; left: 20px; top: 20px; width: 70px; height: 40px; background: rgba(255,255,255,0.2); }
</style></head><body><div id="box"></div><div id="glass"></div><script src="app.ts"></script></body></html>`;

const TOGGLE_SCRIPT = `
const glass = document.getElementById("glass") as HTMLElement;
const box = document.getElementById("box") as HTMLElement;
let n = 0;
const tick = (): void => {
  n++;
  glass.style.backdropFilter = n % 2 === 1 ? "blur(5px)" : "none";
  box.style.left = (12 + (n % 5)) + "px";
  requestAnimationFrame(tick);
};
requestAnimationFrame(tick);
`;

{
  const exe = buildPage("toggle", TOGGLE_PAGE, TOGGLE_SCRIPT);
  const steps = Array.from({ length: 16 }, (_, i) => `frame ${i * 16}`).join(" | ");
  const off = snapshot(exe, "toggle-off", false, steps);
  const on = snapshot(exe, "toggle-on", true, steps);
  const d = diffImages(off.image, on.image);
  console.log(`# toggle: differing=${d.differing} max=${d.max}/255 at ${d.at}`);
  ok("toggle: the alternating submit/cancel frames match", d.differing === 0,
     `${d.differing} differ, max ${d.max} at ${d.at}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
