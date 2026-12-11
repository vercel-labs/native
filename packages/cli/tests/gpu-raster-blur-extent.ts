// A blurred group renders into its nesting depth's pooled scratch texture, and a pooled texture
// can be larger than the group reusing it: a big blur leaves a big layer, then every smaller
// sibling at that depth draws into it. Every scratch pass must cover only the group's own extent
// (its clear, its content and both blur passes), never the pooled allocation's. Otherwise a page
// with one big blurred box followed by many tiny ones makes the GPU do the big layer's work once
// per tiny sibling, inside the memory budget — a DoS any styled markup can write.
//   npm test
//
// The stats line reports scratch_px: the pixels the frame's scratch passes covered. Page A is one
// 320x90 box blurred by 20 px; page B is that box plus 24 boxes blurred by 2 px, all at the same
// nesting depth, so each small one reuses A's much larger pooled layer. With region-limited
// passes B's work is A's plus the small layers' own texels (about 1.2-1.3x A); with passes over
// the pooled allocation every small sibling costs about A again (about 25x A). Both pictures must
// match the replay, with no fallbacks.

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

/** The frame's peak scratch pass pixels, and the peak fallbacks the frames reported. */
function peak(log: string): { px: number; frames: number; fallbacks: number } {
  let px = 0, frames = 0, fallbacks = 0;
  for (const m of log.matchAll(/native: gpu_raster: [^\n]*?fallbacks=(\d+)[^\n]*?scratch_px=(\d+)/g)) {
    frames++;
    fallbacks = Math.max(fallbacks, Number(m[1]));
    px = Math.max(px, Number(m[2]));
  }
  return { px, frames, fallbacks };
}

const W = 360, H = 300;
const BIG_W = 320, BIG_H = 90, BIG_SIGMA = 20;
const SMALL_W = 20, SMALL_H = 14, SMALL_SIGMA = 2, SMALL_COUNT = 24;

const dir = mkdtempSync(join(tmpdir(), "native-gpu-blur-extent-"));

function page(siblings: boolean): string {
  let tiny = "";
  const cols = 6;
  if (siblings) {
    for (let i = 0; i < SMALL_COUNT; i++) {
      const x = 8 + (i % cols) * 57;
      const y = 150 + Math.floor(i / cols) * 33;
      tiny += `<div class="small" style="left:${x}px;top:${y}px"></div>`;
    }
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.big { position: absolute; left: 8px; top: 8px; width: ${BIG_W}px; height: ${BIG_H}px;
  filter: blur(${BIG_SIGMA}px);
  background-image: linear-gradient(90deg, #1d4ed8, #dc2626); }
.small { position: absolute; width: ${SMALL_W}px; height: ${SMALL_H}px;
  filter: blur(${SMALL_SIGMA}px); background: #15803d; }
</style></head><body><div class="big"></div>${tiny}</body></html>`;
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

const bigExe = build("big", page(false));
const bigOff = shot(bigExe, "big-off", false);
const bigOn = shot(bigExe, "big-on", true);
const bigD = diff(bigOff.image, bigOn.image);
const bigSt = peak(bigOn.log);
console.log(`# big: scratch_px=${bigSt.px} frames=${bigSt.frames} fallbacks=${bigSt.fallbacks} ` +
            `max=${bigD.max} mean=${bigD.mean.toFixed(3)}`);
ok("the big blur reports scratch pass pixels", bigSt.px > 0, `${bigSt.px}`);
ok("the big page matches the replay within the blur budget",
   bigD.size && bigD.max <= 42 && bigD.mean <= 1.2, `max ${bigD.max}/255, mean ${bigD.mean.toFixed(3)}`);

const sibExe = build("siblings", page(true));
const sibOff = shot(sibExe, "siblings-off", false);
const sibOn = shot(sibExe, "siblings-on", true);
const sibD = diff(sibOff.image, sibOn.image);
const sibSt = peak(sibOn.log);
const ratio = bigSt.px > 0 ? sibSt.px / bigSt.px : Infinity;
console.log(`# siblings: scratch_px=${sibSt.px} frames=${sibSt.frames} fallbacks=${sibSt.fallbacks} ` +
            `ratio=${ratio.toFixed(2)} max=${sibD.max} mean=${sibD.mean.toFixed(3)}`);
ok("the siblings page reports scratch pass pixels", sibSt.px > 0, `${sibSt.px}`);
ok("the small blurs add their own texels, not the pooled layer's", ratio < 2,
   `${sibSt.px} px for ${SMALL_COUNT} small siblings vs ${bigSt.px} px for the big layer alone ` +
   `(${ratio.toFixed(2)}x)`);
ok("the small blurs still do their own work", sibSt.px > bigSt.px,
   `${sibSt.px} vs ${bigSt.px}`);
ok("the siblings page has no fallbacks", sibSt.fallbacks === 0, `${sibSt.fallbacks}`);
ok("the siblings page matches the replay within the blur budget",
   sibD.size && sibD.max <= 42 && sibD.mean <= 1.2, `max ${sibD.max}/255, mean ${sibD.mean.toFixed(3)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
