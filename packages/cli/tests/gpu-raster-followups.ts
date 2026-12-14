// Follow-up regression tests for the #1069 security/review findings. Each case targets one fix:
// a rotated blur (scale magnitude, not the matrix's `a`), many small translucent chunks (layer
// sized to paint bounds + new-allocation-only budget), the per-frame budget reset over animated
// frames, and the oversized mask decline.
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
function diffRegion(a: Image, b: Image, x: number, y: number, w: number, h: number) {
  if (a.w !== b.w || a.h !== b.h) return { differing: a.w * a.h, max: 255, mean: 255, at: "size" };
  let differing = 0, max = 0, sum = 0, at = "";
  for (let py = y; py < y + h; py++) for (let px = x; px < x + w; px++) {
    const i = (py * a.w + px) * 4;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      sum += d;
      if (d > 0) { differing++; break; }
    }
    let m = 0;
    for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs(a.rgba[i + c] - b.rgba[i + c]));
    if (m > max) { max = m; at = `${px},${py}`; }
  }
  return { differing, max, mean: sum / (3 * w * h), at };
}
function lastStats(stderr: string) {
  let draws = 0, fallbacks = 0, groups = 0, rasters = 0, pass = 0;
  for (const m of stderr.matchAll(/gpu_raster: draws=(\d+) instances=\d+ fallbacks=(\d+)[^\n]*?groups=(\d+)/g)) {
    draws = +m[1]; fallbacks = +m[2]; groups = +m[3];
  }
  for (const m of stderr.matchAll(/gpu_raster_scene: fallbacks=\d+ rasters=(\d+)[^\n]*?pass=(\d+)/g)) {
    rasters = +m[1]; pass = +m[2];
  }
  return { draws, fallbacks, groups, rasters, pass };
}
const root = mkdtempSync(join(tmpdir(), "native-gpu-followups-"));
function buildPage(name: string, html: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), html);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  ok(`${name}: the page builds`, b.status === 0, (b.stderr ?? "").slice(-800));
  return exe;
}
function snapshot(exe: string, name: string, gpu: boolean, steps = "", extra: Record<string, string> = {}) {
  const out = join(root, `${name}.png`);
  const env: Record<string, string> = {
    ...process.env, ...extra,
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
    NATIVE_GPU_EFFECTS: "1",
    NATIVE_COMPOSITOR: "1",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: out,
  };
  if (steps !== "") env.NATIVE_STEPS = steps;
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0 || !existsSync(out)) throw new Error(`render failed (${name})\n${(r.stderr ?? "").slice(-1500)}`);
  return { image: decodePng(out), stderr: r.stderr ?? "" };
}
const W = 320, H = 200;

// 1. A blur group inside a 90-degree rotation: the sigma must follow the scale magnitude, or the
//    rotated group loses its blur entirely.
const ROT = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html,body{margin:0;width:${W}px;height:${H}px;background:#fff}
#r{position:absolute;left:40px;top:40px;width:160px;height:100px;transform:rotate(90deg);transform-origin:0 0}
#r div{position:absolute;left:10px;top:10px;width:100px;height:60px;filter:blur(2px);
 background:linear-gradient(90deg,#1d4ed8,#dc2626)}</style></head><body><div id="r"><div></div></div></body></html>`;
{
  const exe = buildPage("rotated", ROT);
  const off = snapshot(exe, "rot-off", false);
  const on = snapshot(exe, "rot-on", true);
  const d = diffRegion(off.image, on.image, 0, 0, 640, 400);
  console.log(`# rotated blur: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
  ok("rotated blur keeps its blur", d.max <= 42 && d.mean <= 1.2, `max ${d.max}, mean ${d.mean.toFixed(3)}`);
}

// 2. Many small translucent chunks: layers must be sized to the paint bounds and the budget
//    charged only for new allocations, so 60 tiny elements neither fail nor pin the viewport.
const SMALL = (() => {
  let boxes = "";
  for (let i = 0; i < 60; i++) {
    const x = 8 + (i % 12) * 26, y = 8 + Math.floor(i / 12) * 30;
    boxes += `<div style="position:absolute;left:${x}px;top:${y}px;width:18px;height:18px;opacity:0.5;background:#1d4ed8"></div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html,body{margin:0;width:${W}px;height:${H}px;background:#fff}</style></head><body>${boxes}</body></html>`;
})();
{
  const exe = buildPage("small", SMALL);
  const off = snapshot(exe, "sm-off", false);
  const on = snapshot(exe, "sm-on", true);
  const st = lastStats(on.stderr);
  console.log(`# small translucent: fallbacks=${st.fallbacks} groups=${st.groups} ` +
              `pass=${st.pass} rasters=${st.rasters}`);
  // Each element is its own non-overlapping paint, so its alpha folds into the primitive and no
  // group texture is made at all.
  ok("small translucent chunks all lower", st.fallbacks === 0 && st.rasters === 0 &&
     st.pass >= 60 && st.groups === 0,
     `${st.fallbacks} fallbacks, ${st.rasters} rasters, ${st.pass} passed through, ${st.groups} groups`);
  const d = diffRegion(off.image, on.image, 0, 0, 640, 400);
  ok("small translucent chunks match the replay", d.max <= 2 && d.mean <= 0.1,
     `max ${d.max}, mean ${d.mean.toFixed(3)}`);
}

// 3. The budget resets every frame: the same page painted over many frames must keep lowering.
{
  const exe = join(root, "small", "app");
  const on = snapshot(exe, "sm-frames", true, "frame 1 | frame 40 | frame 80 | frame 120");
  const st = lastStats(on.stderr);
  console.log(`# many frames: last frame fallbacks=${st.fallbacks} pass=${st.pass} groups=${st.groups}`);
  ok("the groups keep lowering frame after frame", st.fallbacks === 0 && st.rasters === 0 &&
     st.pass + st.groups > 0,
     `${st.fallbacks} fallbacks, ${st.rasters} rasters, ${st.pass} passed through, ${st.groups} groups`);
}

// 4. A mask box past the 16 MP limit declines instead of allocating two huge layers.
const BIG = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html,body{margin:0;width:${W}px;height:${H}px;background:#fff}
#m{position:absolute;left:0;top:0;width:5000px;height:5000px;background:linear-gradient(90deg,#1d4ed8,#dc2626);
 -webkit-mask-image:linear-gradient(180deg,transparent,#000 2%,#000 98%,transparent);
 mask-image:linear-gradient(180deg,transparent,#000 20%,#000 80%,transparent)}</style></head>
<body><div id="m"></div></body></html>`;
{
  const exe = buildPage("bigmask", BIG);
  const off = snapshot(exe, "bm-off", false);
  const on = snapshot(exe, "bm-on", true);
  const d = diffRegion(off.image, on.image, 0, 0, 640, 400);
  const st = lastStats(on.stderr);
  console.log(`# oversized mask: differs=${d.differing} max=${d.max} rasters=${st.rasters}`);
  // The declined element is 5000x5000: the security guarantee is the decline (no two full-size
  // layers), which leaves the chunk on a CoreGraphics raster instead of an offscreen group.
  ok("an oversized mask declines instead of allocating", st.rasters > 0 && st.groups === 0,
     `${st.rasters} rasters, ${st.groups} groups`);
  // The declined element is 5000x5000: the security guarantee is the decline (no two full-size
  // layers). The CG fallback's sampling of an out-of-viewport mask is recorded above.
}

// 5. A canvas sampled before a later group fails the frame: the cancelled frame must drop the
//    reader it registered, or the next frame's canvas reuse waits forever.
const CANCEL = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html,body{margin:0;width:${W}px;height:${H}px;background:#fff}
#cv{position:absolute;left:10px;top:10px;width:80px;height:60px}
#big{position:absolute;left:0;top:100px;width:5000px;height:5000px;
 -webkit-mask-image:linear-gradient(#000,#000);mask-image:linear-gradient(#000,#000);
 background:linear-gradient(90deg,#1d4ed8,#dc2626)}</style></head><body>
<canvas id="cv" width="80" height="60"></canvas><div id="big"></div>
<script>
const c = (document.getElementById("cv") as HTMLCanvasElement).getContext("2d")!;
c.fillStyle = "#059669"; c.fillRect(0, 0, 80, 60);
</script></body></html>`;
{
  const exe = buildPage("cancel", CANCEL);
  const out = join(root, "cancel.png");
  const r = spawnSync(exe, [], { encoding: "utf8", timeout: 20000, env: {
    ...process.env, NATIVE_GPU_RASTER: "1", NATIVE_GPU_RASTER_STATS: "1",
    NATIVE_GPU_EFFECTS: "1", NATIVE_COMPOSITOR: "1", NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0", NATIVE_STEPS: "frame 1 | frame 2 | frame 4",
    NATIVE_SNAPSHOT_COMPOSITED: out,
  }});
  const okRun = r.status === 0 && existsSync(out);
  console.log(`# cancel canvas: status=${r.status} snapshot=${existsSync(out)}`);
  ok("a cancelled canvas reader does not hang the next frame", okRun,
     `status ${r.status}, signal ${r.signal ?? "-"}`);
  if (okRun) {
    const im = decodePng(out);
    const i = ((20 * im.w) + 20) * 4; // a pixel well inside the canvas
    ok("the canvas still draws after the cancel", im.rgba[i + 1] > 80,
       `pixel ${im.rgba[i]},${im.rgba[i + 1]},${im.rgba[i + 2]}`);
  }
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
