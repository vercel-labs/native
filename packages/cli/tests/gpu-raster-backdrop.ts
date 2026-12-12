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
