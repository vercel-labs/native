// Stage A pixel diff: a page of solid rects renders through the GPU rasterizer (NATIVE_GPU_RASTER=1)
// and through the existing compositor (0), and the two composited snapshots must agree exactly.
//
// The page holds a full-page fill, overlapping z-ordered boxes, boxes at fractional positions
// (which the replay snaps), two nested axis-aligned overflow clips, and a programmatically
// scrolled container. Every one of these is a solid fill or a scroll translation, so the GPU
// scene must report draws > 0 and fallbacks == 0: a silent fallback to CoreGraphics would pass the
// pixels but test nothing.
//   npm test

import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { decodePng, encodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU raster path is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const W = 320, H = 240;

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #fdfdfd; }
.box { position: absolute; }
.clip { position: absolute; overflow: hidden; }
</style></head><body>
<div class="box" style="left:0;top:0;width:${W}px;height:${H}px;background:#eef2f7"></div>
<div class="box" style="left:16px;top:16px;width:120px;height:80px;background:#1d4ed8"></div>
<div class="box" style="left:96px;top:56px;width:90px;height:70px;background:#dc2626"></div>
<div class="box" style="left:120px;top:30px;width:60px;height:120px;background:#16a34a"></div>
<div class="box" style="left:211.4px;top:31.6px;width:40.3px;height:23.7px;background:#7c3aed"></div>
<div class="box" style="left:24px;top:118px;width:80px;height:60px;background:#f59e0b"></div>
<div class="box" style="left:44px;top:138px;width:80px;height:60px;background:rgba(30,64,175,0.5)"></div>
<div class="clip" style="left:196px;top:88px;width:96px;height:72px">
  <div class="box" style="left:-18px;top:-12px;width:70px;height:54px;background:#db2777"></div>
  <div class="clip" style="left:40px;top:20px;width:40px;height:34px">
    <div class="box" style="left:-14px;top:-9px;width:70px;height:50px;background:#0891b2"></div>
    <div class="box" style="left:20px;top:16px;width:60px;height:40px;background:#4d7c0f"></div>
  </div>
</div>
<div class="clip" id="scroller" style="left:20px;top:150px;width:140px;height:70px">
  <div style="position:absolute;left:0;top:0;width:140px;height:220px;background:#f1f5f9"></div>
  <div class="box" style="left:6px;top:4px;width:110px;height:26px;background:#be123c"></div>
  <div class="box" style="left:10px;top:40px;width:90px;height:30px;background:#0f766e"></div>
  <div class="box" style="left:14px;top:82px;width:100px;height:34px;background:#a16207"></div>
  <div class="box" style="left:8px;top:126px;width:80px;height:28px;background:#4338ca"></div>
</div>
<script src="app.ts"></script>
</body></html>`;

// A fractional scroll offset exercises the scroll translation path (CMD_PK_SCROLL).
const SCRIPT = `
const s = document.getElementById("scroller") as HTMLElement;
s.scrollTop = 13;
`;

// A page the GPU scene cannot express as primitives: a 2D canvas is keyless (its pixels change
// without a new command), so the frame must fall back to the existing compositor even with the
// flag on. The snapshot must still be written and must match the flag-off picture.
const CANVAS_PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=120, height=80">
<style>html, body { margin: 0; width: 120px; height: 80px; background: #ffffff; }
canvas { display: block; position: absolute; left: 10px; top: 8px; width: 100px; height: 64px; }</style>
</head><body><canvas id="c" width="200" height="128"></canvas><script src="app.ts"></script></body></html>`;

const CANVAS_SCRIPT = `
const c = document.getElementById("c") as HTMLCanvasElement;
const ctx = c.getContext("2d")!;
ctx.fillStyle = "#123456";
ctx.fillRect(0, 0, 100, 64);
ctx.fillStyle = "#e11d48";
ctx.fillRect(60, 20, 30, 30);
`;

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

interface Diff { differing: number; max: number; at: string }

function diffImages(a: Image, b: Image): Diff {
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

const root = mkdtempSync(join(tmpdir(), "native-gpu-raster-rects-"));
mkdirSync(root, { recursive: true });

function buildPage(name: string, html: string, script: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), html);
  writeFileSync(join(dir, "app.ts"), script);
  const exe = join(dir, "app");
  const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  ok(`${name}: the page builds`, build.status === 0, (build.stderr ?? "").slice(-800));
  return exe;
}

function snapshot(exe: string, name: string, gpu: boolean): { image: Image; stderr: string; out: string } {
  const out = join(root, `${name}.png`);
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
  return { image: decodePng(out), stderr: r.stderr, out };
}

const rectExe = buildPage("rects", PAGE, SCRIPT);
if (!existsSync(rectExe)) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
const off = snapshot(rectExe, "off", false);
const on = snapshot(rectExe, "on", true);
const d = diffImages(off.image, on.image);
const diffPath = join(root, "diff.png");
writeDiffImage(diffPath, off.image, on.image);

/** Writes a private copy without following a link or trusting an existing file. */
function writePrivate(path: string, data: Buffer): void {
  const fd = openSync(path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

// GPU_RASTER_KEEP=1 leaves the two snapshots and the diff where the wrapper's TMPDIR teardown
// can't delete them: under GPU_RASTER_KEEP_DIR when it is set, otherwise in a fixed per-user
// folder outside TMPDIR. The destination is a fresh 0700 directory this process owns; each file
// is created O_EXCL and never follows a link, so another local user cannot redirect the write
// with a planted symlink.
if (process.env.GPU_RASTER_KEEP !== undefined && process.env.GPU_RASTER_KEEP !== "0") {
  const parent = process.env.GPU_RASTER_KEEP_DIR !== undefined &&
                 process.env.GPU_RASTER_KEEP_DIR !== ""
    ? process.env.GPU_RASTER_KEEP_DIR
    : join(homedir(), ".native-gpu-raster-keep");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const keep = mkdtempSync(join(parent, "run-"));
  writePrivate(join(keep, "off.png"), readFileSync(off.out));
  writePrivate(join(keep, "on.png"), readFileSync(on.out));
  writePrivate(join(keep, "diff.png"), readFileSync(diffPath));
  console.log(`# kept ${keep}/{off,on,diff}.png`);
}
console.log(`# gpu-raster-rects: differing=${d.differing} max=${d.max}/255 at ${d.at}, diff=${diffPath}`);
ok("both paths render the same size", off.image.w === on.image.w && off.image.h === on.image.h,
   `${off.image.w}x${off.image.h} vs ${on.image.w}x${on.image.h}`);
ok("the GPU scene matches the compositor exactly", d.differing === 0,
   `${d.differing} pixels differ, max ${d.max} at ${d.at}`);

let draws = 0, instances = 0, fallbacks = 0;
for (const m of on.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/g)) {
  draws += Number(m[1]);
  instances += Number(m[2]);
  fallbacks += Number(m[3]);
}
console.log(`# stats: draws=${draws} instances=${instances} fallbacks=${fallbacks}`);
ok("the GPU rasterizer drew the rect page", draws > 0 && instances > 0, `${draws} draws, ${instances} instances`);
ok("no chunk of the rect page needed the fallback", fallbacks === 0, `${fallbacks} fallback spans`);
ok("the flag-off path does not run the GPU rasterizer", !/gpu_raster:/.test(off.stderr));

// The keyless canvas frame: the GPU scene declines it, so both the live composite and the
// snapshot must fall back to the replay rather than failing.
const canvasExe = buildPage("canvas", CANVAS_PAGE, CANVAS_SCRIPT);
if (existsSync(canvasExe)) {
  const canvasOff = snapshot(canvasExe, "canvas-off", false);
  const canvasOn = snapshot(canvasExe, "canvas-on", true);
  const cd = diffImages(canvasOff.image, canvasOn.image);
  console.log(`# canvas fallback: differing=${cd.differing} max=${cd.max}/255 at ${cd.at}`);
  ok("the canvas page still snapshots with the flag on", canvasOn.image.w > 0 && canvasOn.image.h > 0);
  ok("the canvas page matches both paths", cd.differing === 0,
     `${cd.differing} pixels differ, max ${cd.max} at ${cd.at}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
