// Stage E: a page whose tiled background asks the GPU scene for more image draws than its image
// table holds. The scene must refuse the chunk as a whole (so CoreGraphics raster it once as a
// fallback span) instead of publishing draws it never filled in: an uninitialized draw's index
// would be trusted by the Metal encoder and read outside the scene's arrays.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";
import { encodePng } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU rasterizer and its stats are macOS only");
  console.log("\nall passed");
  process.exit(0);
}

// 4 px tiles across a 560 px box ask for 140 x 140 = 19,600 image draws, well past the scene's
// 8,192 image slots. The tile is a 4x4 checker so a missed or moved tile shows at once.
const W = 560, H = 560, TILE = 4;

function tilePng(): Buffer {
  return encodePng(TILE, TILE, (x, y) => {
    const on = (x < TILE / 2) !== (y < TILE / 2);
    return on ? [224, 96, 32, 255] : [32, 160, 224, 255];
  });
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=${W}, height=${H}"><style>
body { margin: 0; background: #ffffff; }
#tiles { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px;
         background-image: url(tile.png); background-size: ${TILE}px ${TILE}px;
         background-repeat: repeat; }
</style></head><body><div id="tiles"></div></body></html>`;

function snapshot(exe: string, out: string, attributes: Record<string, string>): { image: Image; stderr: string } {
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: out,
    ...attributes,
  } });
  if (r.status !== 0 || !existsSync(out)) {
    throw new Error(`the page did not render (${r.status})\n${r.stderr.slice(-2000)}`);
  }
  return { image: decodePng(out), stderr: r.stderr };
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-image-overflow-"));
mkdirSync(root, { recursive: true });
writeFileSync(join(root, "index.html"), PAGE);
writeFileSync(join(root, "tile.png"), tilePng());
const exe = join(root, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", root, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, build.stderr.slice(-800));
if (build.status !== 0) process.exit(1);

const cpu = snapshot(exe, join(root, "cpu.png"), { NATIVE_GPU_RASTER: "0" });
const gpu = snapshot(exe, join(root, "gpu.png"), { NATIVE_GPU_RASTER: "1", NATIVE_GPU_RASTER_STATS: "1" });

let fallbacks = 0, draws = 0;
for (const m of gpu.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/g)) {
  draws += Number(m[1]);
  fallbacks += Number(m[3]);
}
// The frame either lowers the overflowing chunk as one CoreGraphics fallback span or declines the
// scene and takes the existing replay; both are safe. What must never happen is a draw the scene
// builder did not fill in, which the encoder now refuses (and which crashed before the fix).
if (/gpu_raster:/.test(gpu.stderr)) {
  ok("the overflowing image chunk took a fallback span", fallbacks > 0, `${fallbacks} fallbacks`);
  ok("the scene did not publish the overflowing tiles as image draws", draws < 8192,
     `${draws} draws`);
} else {
  console.log("ok   the frame took the replay for the overflowing scene");
}

let max = 0, at = "";
if (cpu.image.w !== gpu.image.w || cpu.image.h !== gpu.image.h) {
  ok("the GPU snapshot has the same size", false, `${gpu.image.w}x${gpu.image.h}`);
} else {
  for (let y = 0; y < cpu.image.h; y++) {
    for (let x = 0; x < cpu.image.w; x++) {
      const o = (y * cpu.image.w + x) * 4;
      for (let ch = 0; ch < 4; ch++) {
        const d = Math.abs(cpu.image.rgba[o + ch] - gpu.image.rgba[o + ch]);
        if (d > max) { max = d; at = `${x},${y} ch${ch}`; }
      }
    }
  }
  ok("the tiled page renders identically with the flag off and on", max <= 2, `max ${max} at ${at}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
