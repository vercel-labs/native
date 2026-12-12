// A backdrop-filter element shows the pixels painted behind it, blurred. The GPU scene lowers it
// where it is painted: the box grown by the kernel's reach is copied from the parent target,
// blurred there and composited back before the element's own content. The frame must build with
// no fallback, and the picture must match the CPU replay (CoreGraphics filters the same region).
//   npm test
//
// The page paints a gradient, then a rounded box whose backdrop is blurred by 8 px. A sibling
// blur group checks the backdrop's scratch does not disturb a group layer. (No text: the GPU
// glyph rasteriser's anti-aliasing is held to its own budget by gpu-raster-text-page, and it
// would drown the backdrop's delta on a sharp dark-on-light edge.)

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

function diff(a: Image, b: Image):
    { size: boolean; max: number; mean: number; at: string } {
  if (a.w !== b.w || a.h !== b.h) return { size: false, max: 255, mean: 255, at: "size" };
  let max = 0, sum = 0, at = "";
  for (let i = 0; i < a.rgba.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      sum += d;
      if (d > max) {
        max = d;
        at = `${(i / 4) % a.w},${Math.floor(i / 4 / a.w)}`;
      }
    }
  }
  return { size: true, max, mean: sum / (3 * a.w * a.h), at };
}

function stats(log: string): { frames: number; fallbacks: number; cancelled: number } {
  let frames = 0, fallbacks = 0;
  for (const m of log.matchAll(/gpu_raster_scene: fallbacks=(\d+)/g)) {
    frames++;
    fallbacks = Math.max(fallbacks, Number(m[1]));
  }
  const cancelled = [...log.matchAll(/gpu_raster_cancel: rasters=\d+/g)].length;
  return { frames, fallbacks, cancelled };
}

const W = 240, H = 180;
const dir = mkdtempSync(join(tmpdir(), "native-gpu-backdrop-"));

function page(): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#bg { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px;
  background-image: linear-gradient(120deg, #1d4ed8, #dc2626 55%, #15803d); }
#panel { position: absolute; left: 24px; top: 24px; width: 190px; height: 120px;
  border-radius: 18px; background: rgba(255, 255, 255, 0.35);
  -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px); }
#group { position: absolute; left: 150px; top: 120px; width: 70px; height: 40px;
  filter: blur(3px); background: #eab308; }
</style></head><body><div id="bg"></div><div id="panel"></div><div id="group"></div></body></html>`;
}

function build(name: string, html: string, script = "console.log('ready');\n"): string {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "index.html"), html);
  writeFileSync(join(d, "app.ts"), script);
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
  const exe = build("backdrop", page());
  const off = shot(exe, "backdrop-off", false);
  const on = shot(exe, "backdrop-on", true);
  const d = diff(off.image, on.image);
  const st = stats(on.log);
  console.log(`# backdrop: frames=${st.frames} fallbacks=${st.fallbacks} cancelled=${st.cancelled} ` +
              `max=${d.max} mean=${d.mean.toFixed(3)}`);
  ok("the backdrop page builds GPU frames", st.frames > 0 && st.cancelled === 0,
     `${st.frames} frames, ${st.cancelled} cancelled`);
  ok("the backdrop lowers with no fallback span", st.fallbacks === 0, `${st.fallbacks}`);
  ok("the filtered backdrop matches the replay within the blur budget",
     d.size && d.max <= 42 && d.mean <= 1.2, `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

/** The pixels differ inside one box given in CSS pixels, for a case whose whole-page average would
 *  hide a small but badly wrong patch. Snapshots are at the display scale, so the box scales too. */
function regionDiff(a: Image, b: Image, x0: number, y0: number, x1: number, y1: number):
    { max: number; mean: number } {
  const k = a.w / W;
  x0 = Math.round(x0 * k); x1 = Math.round(x1 * k);
  y0 = Math.round(y0 * k); y1 = Math.round(y1 * k);
  if (a.w !== b.w || a.h !== b.h) return { max: 255, mean: 255 };
  let max = 0, sum = 0, n = 0;
  for (let y = Math.max(0, y0); y < Math.min(a.h, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(a.w, x1); x++) {
      const i = (y * a.w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
        sum += d;
        n++;
        if (d > max) max = d;
      }
    }
  }
  return { max, mean: n > 0 ? sum / n : 0 };
}

/** A page whose backdrop is hard-edged stripes: a wrong sample region, a wrong UV or a missing
 *  rounded corner shows against the replay, where a smooth gradient would hide it. */
function striped(css: string, markup: string): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#bg { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px;
  background-image: repeating-linear-gradient(90deg, #000 0 12px, #fff 12px 24px); }
${css}
</style></head><body><div id="bg"></div>${markup}</body></html>`;
}

{
  // Two backdrops in one frame: the second, smaller one reuses the first's pooled scratch
  // texture, so it must sample only the region its blit filled.
  const css = `#big, #small { position: absolute; border-radius: 10px;
    background: rgba(255, 255, 255, 0.3); backdrop-filter: blur(4px); }
  #big { left: 8px; top: 8px; width: 150px; height: 100px; }
  #small { left: 168px; top: 122px; width: 60px; height: 44px; }`;
  const markup = `<div id="big"></div><div id="small"></div>`;
  const exe = build("backdrop-pooled", striped(css, markup));
  const off = shot(exe, "backdrop-pooled-off", false);
  const on = shot(exe, "backdrop-pooled-on", true);
  const d = diff(off.image, on.image);
  const small = regionDiff(off.image, on.image, 168, 122, 228, 166);
  const st = stats(on.log);
  const big = regionDiff(off.image, on.image, 8, 8, 158, 108);
  console.log(`# backdrop-pooled: frames=${st.frames} cancelled=${st.cancelled} max=${d.max}@${d.at} ` +
              `mean=${d.mean.toFixed(3)} big_max=${big.max} small_max=${small.max}`);
  ok("backdrop-pooled: both lower on the GPU", st.frames > 0 && st.cancelled === 0,
     `${st.frames} frames, ${st.cancelled} cancelled`);
  // The panel's border row differs by a count or two from the replay at its edge; a wrong sample
  // region scales the stripes and lifts the region's mean by an order of magnitude.
  ok("backdrop-pooled: the smaller panel samples its own region", small.mean <= 12,
     `small max ${small.max}/255, mean ${small.mean.toFixed(2)}`);
}

{
  // The panel's own border radius cuts the filtered backdrop: its corners show the page, not a
  // square patch of blurred stripes.
  const css = `#panel { position: absolute; left: 24px; top: 24px; width: 190px; height: 120px;
    border-radius: 34px; background: rgba(255, 255, 255, 0.35); backdrop-filter: blur(6px); }`;
  const exe = build("backdrop-radius", striped(css, `<div id="panel"></div>`));
  const off = shot(exe, "backdrop-radius-off", false);
  const on = shot(exe, "backdrop-radius-on", true);
  const d = diff(off.image, on.image);
  // The top-left corner of the rounded panel, where the square patch would show.
  const corner = regionDiff(off.image, on.image, 24, 24, 24 + 30, 24 + 30);
  const st = stats(on.log);
  console.log(`# backdrop-radius: frames=${st.frames} cancelled=${st.cancelled} max=${d.max} ` +
              `mean=${d.mean.toFixed(3)} corner_max=${corner.max} corner_mean=${corner.mean.toFixed(2)}`);
  ok("backdrop-radius: the panel lowers on the GPU", st.frames > 0 && st.cancelled === 0,
     `${st.frames} frames, ${st.cancelled} cancelled`);
  // A square patch of blurred stripes in the corner lifts the corner's mean tenfold; the arc's
  // own antialiasing keeps a count or two at its edge.
  ok("backdrop-radius: the filtered backdrop is cut to the panel's radius", corner.mean <= 4,
     `corner max ${corner.max}/255, mean ${corner.mean.toFixed(2)}`);
}

{
  // A chunk the lowering refuses before it reaches the backdrop (here a 90-degree rotation, whose
  // map is singular) must take the frame's replay: a CPU span would paint the panel without its
  // backdrop.
  const css = `#panel { position: absolute; left: 70px; top: 40px; width: 80px; height: 60px;
    border-radius: 10px; background: rgba(255, 255, 255, 0.35); backdrop-filter: blur(5px);
    transform: rotate(90deg); }`;
  const exe = build("backdrop-rotated", striped(css, `<div id="panel"></div>`));
  const off = shot(exe, "backdrop-rotated-off", false);
  const on = shot(exe, "backdrop-rotated-on", true);
  const d = diff(off.image, on.image);
  const st = stats(on.log);
  console.log(`# backdrop-rotated: frames=${st.frames} cancelled=${st.cancelled} max=${d.max} ` +
              `mean=${d.mean.toFixed(3)}`);
  ok("backdrop-rotated: the frame keeps the replay", st.frames === 0, `${st.frames} GPU frames`);
  ok("backdrop-rotated: the picture matches the replay", d.size && d.max === 0, `max ${d.max}/255`);
}

{
  // A backdrop inside a box the compositor kept as its own recorded layer, inside a chunk the
  // lowering refuses for a clip path: the chunk's own raster would draw the layer's retained
  // pixels, not the scene behind the element, so the frame must replay. Finding the backdrop means
  // following the layer reference the chunk draws (the seam test pins that scan directly).
  const css = `#outer { position: absolute; left: 20px; top: 20px; width: 200px; height: 140px;
    clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%); }
  #anim { width: 200px; height: 140px; will-change: transform; }
  #panel { position: absolute; left: 20px; top: 24px; width: 90px; height: 70px;
    border-radius: 10px; background: rgba(255, 255, 255, 0.35); backdrop-filter: blur(5px); }`;
  const markup = `<div id="outer"><div id="anim"><div id="panel"></div></div></div>`;
  const exe = build("backdrop-layer-ref", striped(css, markup));
  const off = shot(exe, "backdrop-layer-ref-off", false);
  const on = shot(exe, "backdrop-layer-ref-on", true);
  const d = diff(off.image, on.image);
  const st = stats(on.log);
  console.log(`# backdrop-layer-ref: frames=${st.frames} cancelled=${st.cancelled} max=${d.max} ` +
              `mean=${d.mean.toFixed(3)}`);
  ok("backdrop-layer-ref: the frame keeps the replay", st.frames === 0, `${st.frames} GPU frames`);
  ok("backdrop-layer-ref: the picture matches the replay", d.size && d.max === 0, `max ${d.max}/255`);
}

/** A backdrop filter inside an element that needs a group of its own (an opacity) or inside
 *  another backdrop's content keeps the frame on the replay: the pass would filter a composite,
 *  not the scene behind the element, so the picture must come from the replay untouched. */
function replayPage(content: string): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#bg { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px;
  background-image: repeating-linear-gradient(90deg, #000 0 12px, #fff 12px 24px); }
#panel { position: absolute; left: 24px; top: 24px; width: 190px; height: 120px;
  border-radius: 18px; background: rgba(255, 255, 255, 0.35);
  -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); ${content} }
</style></head><body><div id="bg"></div><div id="panel"></div></body></html>`;
}

const REPLAY_CASES = [
  ["backdrop-opacity", replayPage("opacity: 0.6;")],
  ["backdrop-nested", replayPage("").replace(
    "</div></body></html>",
    `<div id="inner" style="position: absolute; left: 20px; top: 20px; width: 80px; height: 50px;` +
    ` background: rgba(255, 255, 255, 0.3); backdrop-filter: blur(3px);"></div></div></body></html>`)],
] as const;

for (const [name, page] of REPLAY_CASES) {
  const exe = build(name, page);
  const off = shot(exe, `${name}-off`, false);
  const on = shot(exe, `${name}-on`, true);
  const d = diff(off.image, on.image);
  const st = stats(on.log);
  console.log(`# ${name}: frames=${st.frames} cancelled=${st.cancelled} max=${d.max} ` +
              `mean=${d.mean.toFixed(3)}`);
  ok(`${name}: the frame keeps the replay`, st.frames === 0, `${st.frames} GPU frames`);
  ok(`${name}: the picture matches the replay`, d.size && d.max === 0, `max ${d.max}/255`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
