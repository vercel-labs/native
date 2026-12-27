// A chunk whose group-aware range fails after lowering part of it must fall back as a whole: the
// lowered draws are rolled back, so the chunk's single CoreGraphics raster is the only paint. A
// translucent prefix lowered before the failure would otherwise be drawn and then covered by the
// raster, compositing its alpha twice.
//   npm test
//
// The walker emits one group per chunk today, so this page's prefix and failing group land in
// separate chunks and the frame matches the replay with or without the rollback; the test pins
// the fallback path and the picture, and would catch a chunk that does reach the partial state.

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

const W = 240, H = 160;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.row { display: flex; width: ${W}px; height: 60px; }
.row div { width: 70px; height: 50px; }
.safe { background: #1d4ed8; filter: blur(0px) opacity(0.5); }
.bad { background: #dc2626; filter: saturate(2); }
</style></head><body>
<div class="row"><div class="safe"></div><div class="bad"></div></div>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-gpu-group-rollback-"));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));

function shot(name: string, gpu: boolean): { image: Image; log: string } {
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

const off = shot("off", false);
const on = shot("on", true);
const d = diff(off.image, on.image);
let fallbacks = 0;
for (const m of on.log.matchAll(/gpu_raster: draws=\d+ instances=\d+ fallbacks=(\d+)/g)) {
  fallbacks = Math.max(fallbacks, Number(m[1]));
}
console.log(`# failed group: max=${d.max} mean=${d.mean.toFixed(3)} fallbacks=${fallbacks}`);
ok("the chunk with the unsupported group falls back as a whole", fallbacks > 0,
   "no fallback span in the frame");
ok("the translucent prefix is not composited twice", d.size && d.max <= 1 && d.mean <= 0.05,
   `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
