// Stage D on the real host: a page of text renders through the GPU rasterizer (NATIVE_GPU_RASTER=1)
// and through the existing CoreGraphics replay (0). The two differ only where the atlas places a
// glyph at a different subpixel position than the replay's whole-pixel snapping, so every differing
// pixel must sit in a text block and the page's flat areas must be identical. With the flag off no
// GPU rasterizer line may appear, and with it on the stats must show glyph instances and an atlas
// page with no fallback span.
//   node tests/gpu-raster-text-page.ts

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU raster path is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const W = 420, H = 280;

/** A text block's CSS rect, used to prove every changed pixel belongs to text. */
interface Block { x: number; y: number; w: number; h: number }
const BLOCKS: Block[] = [
  { x: 10, y: 8, w: 400, h: 30 },
  { x: 10, y: 44, w: 400, h: 34 },
  { x: 10, y: 88, w: 400, h: 42 },
  { x: 10, y: 140, w: 400, h: 36 },
  { x: 190, y: 188, w: 220, h: 84 },
];

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #f7f8fa; }
.line { position: absolute; left: 10px; width: 400px; font-family: Helvetica; white-space: pre; }
#dark { top: 8px; font-size: 20px; color: #111827; }
#light { top: 44px; font-size: 18px; color: #ffffff; }
#heading { top: 88px; font-size: 30px; font-weight: 600; color: #0f172a; }
#shadow { top: 140px; font-size: 22px; color: #111827; text-shadow: 2px 2px #9ca3af; }
#panel { position: absolute; left: 190px; top: 188px; width: 220px; height: 84px;
         background: #ffffff; overflow: hidden; }
#clipped { position: absolute; left: -18px; top: 10px; width: 300px; font-family: Helvetica;
           font-size: 20px; color: #1d4ed8; white-space: pre; }
#darkbox { position: absolute; left: 0; top: 36px; width: 420px; height: 36px; background: #1f2937; }
</style></head><body>
<div id="darkbox"></div>
<div class="line" id="dark">Hamburgefonstiv 0123</div>
<div class="line" id="light">Hamburgefonstiv 0123</div>
<div class="line" id="heading">Hamburgefonstiv</div>
<div class="line" id="shadow">Hamburgefonstiv 0123</div>
<div id="panel"><div id="clipped">Hamburgefonstiv 0123 456789</div></div>
</body></html>`;

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

interface Diff { differing: number; outside: number; max: number; mean: number; at: string }

function diffImages(a: Image, b: Image, scale: number): Diff {
  if (a.w !== b.w || a.h !== b.h) {
    return { differing: a.w * a.h, outside: a.w * a.h, max: 255, mean: 255, at: "size" };
  }
  let differing = 0, outside = 0, max = 0, sum = 0, at = "";
  for (let i = 0; i < a.rgba.length; i += 4) {
    const p = i >> 2, x = (p % a.w) / scale, y = Math.floor(p / a.w) / scale;
    const inText = BLOCKS.some((r) => x >= r.x - 3 && x <= r.x + r.w + 3 && y >= r.y - 3 && y <= r.y + r.h + 3);
    let differs = false;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      if (d > 0) differs = true;
      if (d > max) { max = d; at = `${p % a.w},${Math.floor(p / a.w)}`; }
    }
    if (differs) {
      differing++;
      if (!inText) outside++;
      for (let c = 0; c < 3; c++) sum += Math.abs(a.rgba[i + c] - b.rgba[i + c]);
    }
  }
  const total = a.w * a.h * 3;
  return { differing, outside, max, mean: sum / total, at };
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-raster-text-page-"));
mkdirSync(root, { recursive: true });
writeFileSync(join(root, "index.html"), PAGE);
const exe = join(root, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", root, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-800));
if (build.status !== 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}

function snapshot(name: string, gpu: boolean, stderrFile: string): Image {
  const out = join(root, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env,
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: out,
  } });
  writeFileSync(stderrFile, r.stderr ?? "");
  if (r.status !== 0 || !existsSync(out)) {
    throw new Error(`render failed (${name})\n${(r.stderr ?? "").slice(-2000)}`);
  }
  return decodePng(out);
}

const offErr = join(root, "off.log"), onErr = join(root, "on.log");
const off = snapshot("off", false, offErr);
const on = snapshot("on", true, onErr);
const scale = off.w / W;
const d = diffImages(off, on, scale);
console.log(`# gpu-raster-text-page: size=${off.w}x${off.h} differing=${d.differing} outside-text=${d.outside} max=${d.max}/255 at ${d.at} mean=${d.mean.toFixed(3)}`);
ok("both paths render the same size", off.w === on.w && off.h === on.h,
   `${off.w}x${off.h} vs ${on.w}x${on.h}`);
ok("only text pixels differ", d.outside === 0, `${d.outside} pixels outside the text blocks`);
ok("the atlas moves glyphs off the replay's snapped positions", d.differing > 0,
   `${d.differing} differing pixels`);
ok("the page's mean difference is a text-edge delta", d.mean < 6,
   `mean ${d.mean.toFixed(3)}/255`);

const onLog = readFileSync(onErr, "utf8");
const offLog = readFileSync(offErr, "utf8");
let draws = 0, instances = 0, fallbacks = 0, atlasPages = 0;
for (const m of onLog.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+) tracked=\d+ atlas_pages=(\d+)/g)) {
  draws += Number(m[1]);
  instances += Number(m[2]);
  fallbacks += Number(m[3]);
  atlasPages = Math.max(atlasPages, Number(m[4]));
}
console.log(`# stats: draws=${draws} instances=${instances} fallbacks=${fallbacks} atlas_pages=${atlasPages}`);
ok("the GPU rasterizer drew glyph instances", instances > 0, `${instances} instances`);
ok("the glyph atlas has a page", atlasPages > 0, `${atlasPages} pages`);
ok("no text chunk needed the fallback", fallbacks === 0, `${fallbacks} fallback spans`);
ok("the flag-off path does not run the GPU rasterizer", !/gpu_raster:/.test(offLog));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
