// The GPU rasterizer's fallback edge cases:
// 1. a backdrop filter lowers on the GPU against the scene painted behind it, matching the
//    replay apart from a few counts where the pass samples the real backdrop beyond the box and
//    the replay repeats the box's edge pixels;
// 2. a chunk with a translucent fill and text draws both on the GPU — the fill as a quad, the
//    text through the glyph atlas — with no CoreGraphics span and no draw repeated;
// 3. text a frame draws from the atlas needs no CoreGraphics raster on any frame;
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

/** How two same-size images differ: the pixels with any RGB channel different, the largest
 *  channel delta, the mean over the three channels, and where the largest is. */
function diffImages(a: Image, b: Image): { differing: number; max: number; mean: number; at: string } {
  if (a.w !== b.w || a.h !== b.h) return { differing: a.w * a.h, max: 255, mean: 255, at: "size" };
  let differing = 0, max = 0, sum = 0, at = "";
  for (let i = 0; i < a.rgba.length; i += 4) {
    let differs = false;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      if (d > 0) differs = true;
      sum += d;
      if (d > max) { max = d; const p = i >> 2; at = `${p % a.w},${Math.floor(p / a.w)}`; }
    }
    if (differs) differing++;
  }
  return { differing, max, mean: sum / (3 * a.w * a.h), at };
}

/** How many pixels differ outside a device-space rectangle. */
function diffOutside(a: Image, b: Image, x: number, y: number, w: number, h: number): number {
  let count = 0;
  for (let py = 0; py < a.h; py++) {
    for (let px = 0; px < a.w; px++) {
      if (px >= x && px < x + w && py >= y && py < y + h) continue;
      const o = (py * a.w + px) * 4;
      if (a.rgba[o] !== b.rgba[o] || a.rgba[o + 1] !== b.rgba[o + 1] ||
          a.rgba[o + 2] !== b.rgba[o + 2]) count++;
    }
  }
  return count;
}

/** The CoreGraphics spans a GPU frame reported across its painted frames. */
function fallbackCount(stderr: string): number {
  let n = 0;
  for (const m of stderr.matchAll(/gpu_raster_scene: fallbacks=(\d+)/g)) n += Number(m[1]);
  return n;
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-raster-fallbacks-"));
mkdirSync(root, { recursive: true });
// Chrome's screenshot of each page below, at 2x, used where the GPU path no longer matches the
// replay: the text's quarter-pixel positioning is the flag's visible change.
const CHROME = join(import.meta.dirname, "gpu-raster", "fallbacks", "chrome");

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

// 1. Backdrop filter over a gradient: the GPU scene lowers the filtered backdrop in place.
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
  // The filtered backdrop's blur samples the real backdrop past the box where the replay repeats
  // the box's edge pixels; that edge is the only difference (a handful of counts).
  ok("backdrop: matches the flag-off picture within the backdrop budget", d.max <= 6,
     `${d.differing} differ, max ${d.max} at ${d.at}`);
  ok("backdrop: the frame lowers with no fallback",
     /gpu_raster_scene: fallbacks=0/.test(on.stderr) && !/gpu_raster_cancel/.test(on.stderr),
     on.stderr.slice(-500));
}

// 2. A translucent fill with text in one chunk. The scene lowers the fill as a quad and the text
//    through the glyph atlas, so nothing here goes to CoreGraphics. The fill must stay exact; the
//    text keeps the GPU's quarter-pixel glyph positions instead of the replay's whole-pixel ones,
//    so the difference is the text's subpixel delta and must sit inside the box, no further from
//    Chrome than the replay's text is.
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
  const chrome = decodePng(join(CHROME, "mixed.png"));
  ok("mixed: the snapshot is the Chrome size", on.image.w === chrome.w && on.image.h === chrome.h,
     `${on.image.w}x${on.image.h} vs ${chrome.w}x${chrome.h}`);
  const fallbacks = fallbackCount(on.stderr);
  ok("mixed: the fill and its text draw on the GPU with no CG span", fallbacks === 0,
     `${fallbacks} fallbacks`);
  const d = diffImages(off.image, on.image);
  // The div's border box: 10px + 8px padding at 2x, 146x86 CSS px.
  const outside = diffOutside(off.image, on.image, 20, 20, 292, 172);
  console.log(`# mixed: on-off differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}, ` +
              `${outside} pixels differ outside the box`);
  ok("mixed: only the text differs from the replay", outside === 0, `${outside} pixels outside the box`);
  // The design's text budget is a mean under 0.20/255 against Chrome. Deltas live on glyph edges,
  // where Chrome's rasterizer and CoreText's differ whatever the positions; the mean is what says
  // which of the two positions the GPU's text is closer to. The worst pixel is reported beside it.
  const cpuChrome = diffImages(off.image, chrome), gpuChrome = diffImages(on.image, chrome);
  console.log(`# mixed vs Chrome: gpu max=${gpuChrome.max}/255 mean=${gpuChrome.mean.toFixed(3)}, ` +
              `cpu max=${cpuChrome.max}/255 mean=${cpuChrome.mean.toFixed(3)}`);
  ok("mixed: the GPU text is no further from Chrome than the replay's",
     gpuChrome.mean <= cpuChrome.mean + 0.02,
     `gpu mean ${gpuChrome.mean.toFixed(3)} max ${gpuChrome.max}, cpu mean ${cpuChrome.mean.toFixed(3)} max ${cpuChrome.max}`);
}

// 3. A text page repainted every frame: the text is drawn from the atlas and the glyphs are kept
//    in it, so no frame rasters a chunk through CoreGraphics.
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
  const on = snapshot(exe, "cache-on", true, steps);
  const rasters: number[] = [];
  for (const m of on.stderr.matchAll(/gpu_raster_scene: fallbacks=\d+ rasters=(\d+)/g)) {
    rasters.push(Number(m[1]));
  }
  console.log(`# cache: rasters per painted frame = ${rasters.join(", ")}`);
  ok("cache: the page paints several times", rasters.length >= 3, `${rasters.length} frames`);
  ok("cache: no frame rasters a chunk through CoreGraphics", rasters.every((n) => n === 0),
     rasters.join(", "));
  let draws = 0;
  for (const m of on.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+)/g)) draws += Number(m[1]);
  ok("cache: the text and the box draw on the GPU", draws > 0, `${draws} draws`);

  const off = snapshot(exe, "cache-off", false, steps);
  const chrome = decodePng(join(CHROME, "cache.png"));
  ok("cache: the snapshot is the Chrome size", on.image.w === chrome.w && on.image.h === chrome.h,
     `${on.image.w}x${on.image.h} vs ${chrome.w}x${chrome.h}`);
  const cpuChrome = diffImages(off.image, chrome), gpuChrome = diffImages(on.image, chrome);
  console.log(`# cache vs Chrome: gpu max=${gpuChrome.max}/255 mean=${gpuChrome.mean.toFixed(3)}, ` +
              `cpu max=${cpuChrome.max}/255 mean=${cpuChrome.mean.toFixed(3)}`);
  ok("cache: the GPU text is no further from Chrome than the replay's",
     gpuChrome.mean <= cpuChrome.mean + 0.02,
     `gpu mean ${gpuChrome.mean.toFixed(3)} max ${gpuChrome.max}, cpu mean ${cpuChrome.mean.toFixed(3)} max ${cpuChrome.max}`);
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

// 5. A canvas inside an opacity group draws pixels no command pins down. The scene draws the
//    canvas's own texture under the group's alpha instead of sending the frame to the replay.
const CANVAS_OPACITY_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#thumb { position: absolute; left: 20px; top: 12px; width: 120px; height: 76px; opacity: 0.55; }
canvas { display: block; width: 120px; height: 76px; }</style>
</head><body><div id="thumb"><canvas id="c" width="240" height="152"></canvas></div>
<script src="app.ts"></script></body></html>`;

const CANVAS_OPACITY_SCRIPT = `
const c = document.getElementById("c") as HTMLCanvasElement;
const g = c.getContext("2d")!;
g.fillStyle = "#1d4ed8";
g.fillRect(0, 0, 240, 152);
g.fillStyle = "#f59e0b";
g.fillRect(24, 24, 120, 60);
`;

{
  const exe = buildPage("canvas-opacity", CANVAS_OPACITY_PAGE, CANVAS_OPACITY_SCRIPT);
  const off = snapshot(exe, "canvas-opacity-off", false);
  const on = snapshot(exe, "canvas-opacity-on", true);
  const d = diffImages(off.image, on.image);
  console.log(`# canvas-opacity: differing=${d.differing} max=${d.max}/255 at ${d.at}`);
  ok("canvas-opacity: matches the flag-off picture", d.differing === 0,
     `${d.differing} differ, max ${d.max} at ${d.at}`);
  let draws = 0, fallbacks = 0;
  for (const m of on.stderr.matchAll(/gpu_raster_scene: fallbacks=(\d+) rasters=(\d+)/g)) {
    fallbacks += Number(m[1]);
  }
  for (const m of on.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+)/g)) {
    draws += Number(m[1]);
  }
  ok("canvas-opacity: the GPU scene draws the canvas", draws > 0, `${draws} draws`);
  ok("canvas-opacity: the canvas took its texture, not a CG raster", fallbacks === 0,
     `${fallbacks} fallback spans`);
  let tracked = 0;
  for (const m of on.stderr.matchAll(/gpu_raster: draws=\d+ instances=\d+ fallbacks=\d+ tracked=(\d+)/g)) {
    tracked += Number(m[1]);
  }
  // A canvas is written again by its next present: the frame that samples it has to be recorded
  // as a reader of that texture, or the buffer is overwritten under the frame.
  ok("canvas-opacity: the canvas texture is tracked for the frame", tracked > 0,
     `${tracked} tracked reads`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
