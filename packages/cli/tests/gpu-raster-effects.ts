// Stage F: mask and filter groups rendered offscreen on the GPU.
//
// One page holds three groups: a blur with an opacity step, a blur on a child inside a masked
// group, and a mask on a child inside a blurred group. The app renders it three ways — the
// flag-off replay, the GPU path with NATIVE_GPU_EFFECTS=1, and the GPU path with the effect gate
// off — and the snapshots must agree:
//   1. with the gate off the frame is the replay's, pixel for pixel (the groups fall back to a
//      cached CoreGraphics raster), so turning groups on cannot change a page the gate does not
//      cover;
//   2. with the gate on every group is lowered (the frame reports its offscreen groups, no CG
//      span, no raster)
//      and the picture stays within the blur budget of the CPU filter: a true Gaussian against
//      the replay's three box passes (mean <= 1.2/255, max <= 42/255, the native#1045 rule);
//   3. the groups actually paint something (the two snapshots differ).
//   npm test
//
// macOS only: Metal is the target and CoreGraphics the reference.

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

/** The largest channel delta, the mean over the three channels, and where the largest is. */
function diffRegion(a: Image, b: Image, x: number, y: number, w: number, h: number): {
  differing: number; max: number; mean: number; at: string;
} {
  if (a.w !== b.w || a.h !== b.h) return { differing: a.w * a.h, max: 255, mean: 255, at: "size" };
  let differing = 0, max = 0, sum = 0, at = "";
  for (let py = y; py < y + h; py++) {
    for (let px = x; px < x + w; px++) {
      const i = (py * a.w + px) * 4;
      let differs = false;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
        if (d > 0) differs = true;
        sum += d;
        if (d > max) { max = d; at = `${px},${py}`; }
      }
      if (differs) differing++;
    }
  }
  return { differing, max, mean: sum / (3 * w * h), at };
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-raster-effects-"));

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

function snapshot(exe: string, name: string, gpu: boolean, effects: boolean,
                  extra: Record<string, string> = {}): { image: Image; stderr: string } {
  const out = join(root, `${name}.png`);
  const env: Record<string, string> = {
    ...process.env,
    ...extra,
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
    NATIVE_GPU_EFFECTS: effects ? "1" : "0",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: out,
  };
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0 || !existsSync(out)) {
    throw new Error(`render failed (${name})\n${(r.stderr ?? "").slice(-2000)}`);
  }
  return { image: decodePng(out), stderr: r.stderr ?? "" };
}

/** The last painted frame's scene and draw stats. */
function frameStats(stderr: string): { groups: number; fallbacks: number; rasters: number; draws: number } {
  let groups = 0, fallbacks = 0, rasters = 0, draws = 0;
  for (const m of stderr.matchAll(/gpu_raster: draws=(\d+) instances=\d+ fallbacks=\d+[^\n]*?groups=(\d+)/g)) {
    draws = Number(m[1]);
    groups = Number(m[2]);
  }
  for (const m of stderr.matchAll(/gpu_raster_scene: fallbacks=(\d+) rasters=(\d+)/g)) {
    fallbacks = Number(m[1]);
    rasters = Number(m[2]);
  }
  return { groups, fallbacks, rasters, draws };
}

const W = 320, H = 300;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.k { position: absolute; left: 20px; width: 160px; height: 120px; font: 18px Helvetica;
  color: #ffffff; background: linear-gradient(90deg, #1d4ed8, #dc2626); padding: 10px; }
#a { top: 10px; filter: blur(1.5px) opacity(0.6); }
#b { top: 140px;
  -webkit-mask-image: linear-gradient(180deg, transparent 0, #000 35%, #000 70%, transparent 100%);
  mask-image: linear-gradient(180deg, transparent 0, #000 35%, #000 70%, transparent 100%); }
#b .f { filter: blur(1px); }
#c { top: 140px; left: 200px; filter: blur(1px); padding: 0; background: transparent; }
#c .m { width: 160px; height: 120px; font: 18px Helvetica; color: #ffffff; padding: 10px;
  background: linear-gradient(180deg, #059669, #f59e0b);
  -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 40%, #000 100%);
  mask-image: linear-gradient(90deg, transparent 0, #000 40%, #000 100%); }
</style></head><body>
<div class="k" id="a">Alpha Blur</div>
<div class="k" id="b"><div class="f">Mask Blur <span style="opacity:0.5">Faded</span></div></div>
<div class="k" id="c"><div class="m">Fx In Mask</div></div>
</body></html>`;

{
  const exe = buildPage("groups", PAGE);
  const off = snapshot(exe, "groups-off", false, false);
  const gated = snapshot(exe, "groups-gated", true, false);
  const on = snapshot(exe, "groups-on", true, true);

  // 1. With the gate off, a GPU frame is the replay's picture: the groups go through the cached
  //    CoreGraphics chunk raster, not the new path.
  const gatedDiff = diffRegion(off.image, gated.image, 0, 0, off.image.w, off.image.h);
  const gatedStats = frameStats(gated.stderr);
  console.log(`# gate off: differing=${gatedDiff.differing} max=${gatedDiff.max}/255, ` +
              `fallbacks=${gatedStats.fallbacks} rasters=${gatedStats.rasters}`);
  ok("gate off: the GPU frame is the replay's picture pixel for pixel", gatedDiff.differing === 0,
     `${gatedDiff.differing} differ, max ${gatedDiff.max} at ${gatedDiff.at}`);
  ok("gate off: the groups stay on the CoreGraphics raster", gatedStats.fallbacks > 0,
     `${gatedStats.fallbacks} fallbacks`);

  // 2. With the gate on, every group is lowered offscreen and nothing falls back.
  const onStats = frameStats(on.stderr);
  console.log(`# gate on: draws=${onStats.draws} groups=${onStats.groups} ` +
              `fallbacks=${onStats.fallbacks} rasters=${onStats.rasters}`);
  ok("gate on: every group is lowered", onStats.groups >= 3, `${onStats.groups} groups`);
  ok("gate on: no group falls back to CoreGraphics", onStats.fallbacks === 0 && onStats.rasters === 0,
     `fallbacks=${onStats.fallbacks} rasters=${onStats.rasters}`);
  ok("gate on: the frame draws", onStats.draws > 0, `${onStats.draws} draws`);

  // 3. The groups paint, and the picture stays within the blur budget: the shader is a true
  //    Gaussian where the replay's filter is three box passes.
  const boxes: Array<[string, number, number, number, number]> = [
    ["blur-opacity", 40, 20, 360, 280],
    ["blur-in-mask", 40, 280, 360, 280],
    ["mask-in-blur", 400, 280, 360, 280],
  ];
  for (const [name, x, y, w, h] of boxes) {
    const d = diffRegion(off.image, on.image, x, y, w, h);
    console.log(`# ${name}: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)} at ${d.at}`);
    ok(`${name}: the group paints`, d.differing > 0, "no pixel differs");
    ok(`${name}: within the blur budget of the replay`, d.max <= 42 && d.mean <= 1.2,
       `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
  }
  const whole = diffRegion(off.image, on.image, 0, 0, off.image.w, off.image.h);
  console.log(`# whole page: differing=${whole.differing} max=${whole.max}/255 mean=${whole.mean.toFixed(3)}`);
  ok("effects: the page stays within the blur budget", whole.max <= 42 && whole.mean <= 1.2,
     `max ${whole.max}/255, mean ${whole.mean.toFixed(3)}`);
}

// 4. Transforms the replay lowering cannot express inside a group: rotated text in a mask, a
//    scaled line in a blur, and a rotated canvas in a blur. Each group must decline to the
//    CoreGraphics replay as a whole, so its region matches the flag-off picture exactly.
const TW = 320, TH = 200;
const TRANSFORMED_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${TW}, height=${TH}">
<style>html, body { margin: 0; width: ${TW}px; height: ${TH}px; background: #ffffff; }
#mask { position: absolute; left: 20px; top: 10px; width: 160px; height: 80px;
  background: linear-gradient(90deg, #1d4ed8, #dc2626);
  -webkit-mask-image: linear-gradient(180deg, transparent 0, #000 30%, #000 100%);
  mask-image: linear-gradient(180deg, transparent 0, #000 30%, #000 100%); }
#mask .t { display: inline-block; font: 18px Helvetica; color: #ffffff;
  transform: rotate(18deg); transform-origin: 0 0; }
#blur { position: absolute; left: 200px; top: 10px; width: 100px; height: 80px;
  background: linear-gradient(90deg, #059669, #f59e0b); filter: blur(1px); }
#blur .t { display: inline-block; font: 16px Helvetica; color: #ffffff; transform: scale(1.6);
  transform-origin: 0 0; }
#canvasbox { position: absolute; left: 20px; top: 110px; width: 160px; height: 70px;
  background: #111827; filter: blur(1px); }
#canvasbox canvas { position: absolute; left: 20px; top: 10px; width: 100px; height: 50px;
  transform: rotate(15deg); transform-origin: 0 0; }
</style></head><body>
<div id="mask"><span class="t">Rotated</span></div>
<div id="blur"><span class="t">Scaled</span></div>
<div id="canvasbox"><canvas id="cv" width="100" height="50"></canvas></div>
<script>
const ctx = (document.getElementById("cv") as HTMLCanvasElement).getContext("2d")!;
ctx.fillStyle = "#7c3aed";
ctx.fillRect(0, 0, 100, 50);
ctx.fillStyle = "#fbbf24";
ctx.fillRect(20, 10, 40, 30);
</script>
</body></html>`;

{
  const exe = buildPage("transformed", TRANSFORMED_PAGE);
  const off = snapshot(exe, "transformed-off", false, false);
  const on = snapshot(exe, "transformed-on", true, true);
  const declined: Array<[string, number, number, number, number]> = [
    ["rotated text in a mask", 40, 20, 320, 160],
    ["rotated canvas in a blur", 40, 220, 320, 140],
  ];
  for (const [name, x, y, w, h] of declined) {
    const d = diffRegion(off.image, on.image, x, y, w, h);
    console.log(`# ${name}: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    // A declined group is rastered by CoreGraphics through the scene's fallback span; the mask's
    // alpha rounding there can move a channel by one level, so the rule is "within 1/255".
    ok(`${name}: falls back to the replay`, d.max <= 1 && d.mean <= 0.05,
       `${d.differing} differ, max ${d.max} at ${d.at}, mean ${d.mean.toFixed(3)}`);
  }
  {
    // A uniform scale is lowered with its full transform: glyphs are rastered at the scaled
    // device size, so the picture stays the replay's within the glyph budget (a wrong scale
    // would move every glyph and show a far larger mean).
    const d = diffRegion(off.image, on.image, 400, 20, 200, 160);
    console.log(`# scaled text in a blur: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    ok("scaled text in a blur: lowered within the glyph budget", d.differing > 0 && d.mean <= 1.2,
       `${d.differing} differ, max ${d.max}, mean ${d.mean.toFixed(3)}`);
  }
  const reasons = on.stderr.match(/gpu_raster_decline: [^\n]*reason=(text-transform|canvas-transform|image-transform|clip-transform)/g) ?? [];
  console.log(`# transformed declines: ${reasons.length} reported (${reasons[0] ?? "none"})`);
  ok("transformed: the decline names the transform", reasons.length > 0, "no transform decline reported");
}

// 5. Nested groups of the same kind with later siblings: a mask inside a mask and a blur inside
//    a blur, each followed by a sibling group. Every group must lower, and the later siblings
//    must sample their own textures (a shifted slot would show the nested group's pixels).
const NW = 320, NH = 200;
const NESTED_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${NW}, height=${NH}">
<style>html, body { margin: 0; width: ${NW}px; height: ${NH}px; background: #ffffff; }
.box { position: absolute; width: 140px; height: 70px; font: 16px Helvetica; color: #ffffff; }
#m1 { left: 20px; top: 10px; background: linear-gradient(90deg, #1d4ed8, #dc2626);
  -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 35%, #000 100%);
  mask-image: linear-gradient(90deg, transparent 0, #000 35%, #000 100%); }
#m1 .inner { position: absolute; left: 20px; top: 15px; width: 100px; height: 40px;
  background: linear-gradient(180deg, #059669, #f59e0b);
  -webkit-mask-image: linear-gradient(180deg, transparent 0, #000 45%, #000 100%);
  mask-image: linear-gradient(180deg, transparent 0, #000 45%, #000 100%); }
#m2 { left: 180px; top: 10px; background: linear-gradient(90deg, #0f766e, #7c3aed);
  -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 40%, #000 100%);
  mask-image: linear-gradient(90deg, transparent 0, #000 40%, #000 100%); }
#b1 { left: 20px; top: 100px; background: linear-gradient(90deg, #1d4ed8, #dc2626);
  filter: blur(1px); }
#b1 .inner { position: absolute; left: 20px; top: 15px; width: 100px; height: 40px;
  background: linear-gradient(180deg, #059669, #f59e0b); filter: blur(1.5px); }
#b2 { left: 180px; top: 100px; background: linear-gradient(90deg, #0f766e, #7c3aed);
  filter: blur(1px); }
</style></head><body>
<div class="box" id="m1"><div class="inner"></div></div>
<div class="box" id="m2"><div style="position: absolute; left: 20px; top: 20px; width: 80px;
  height: 30px; background: linear-gradient(90deg, #fbbf24, #ef4444)"></div></div>
<div class="box" id="b1"><div class="inner"></div></div>
<div class="box" id="b2">Sibling blur</div>
</body></html>`;

{
  const exe = buildPage("nested", NESTED_PAGE);
  const off = snapshot(exe, "nested-off", false, false);
  const on = snapshot(exe, "nested-on", true, true);
  const st = frameStats(on.stderr);
  console.log(`# nested: draws=${st.draws} groups=${st.groups} fallbacks=${st.fallbacks} rasters=${st.rasters}`);
  ok("nested: every group lowers", st.groups >= 4 && st.fallbacks === 0 && st.rasters === 0,
     `${st.groups} groups, ${st.fallbacks} fallbacks, ${st.rasters} rasters`);
  const regions: Array<[string, number, number, number, number]> = [
    ["mask in mask", 40, 20, 280, 140],
    ["sibling mask", 360, 20, 280, 140],
    ["blur in blur", 40, 200, 280, 140],
    ["sibling blur", 360, 200, 280, 140],
  ];
  for (const [name, x, y, w, h] of regions) {
    const d = diffRegion(off.image, on.image, x, y, w, h);
    console.log(`# ${name}: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    ok(`${name}: within the blur budget of the replay`, d.max <= 42 && d.mean <= 1.2,
       `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
  }
}

// 6. Content that reaches a rounded clip's corner cannot be cut by the rect shortcut: the chunk
//    must decline (and be rastered by the replay) rather than paint the corner square.
const RW = 240, RH = 160;
const ROUNDED_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${RW}, height=${RH}">
<style>html, body { margin: 0; width: ${RW}px; height: ${RH}px; background: #ffffff; }
#r1 { position: absolute; left: 20px; top: 10px; width: 160px; height: 70px; border-radius: 24px;
  overflow: hidden; }
#r1 .fill { position: absolute; left: 0; top: 0; width: 160px; height: 70px;
  background: linear-gradient(90deg, #1d4ed8, #dc2626); }
#r2 { position: absolute; left: 20px; top: 90px; width: 160px; height: 60px; border-radius: 24px;
  overflow: hidden; }
#r2 .inner { position: absolute; left: 30px; top: 15px; width: 100px; height: 30px;
  background: #059669; }
</style></head><body>
<div id="r1"><div class="fill"></div></div>
<div id="r2"><div class="inner"></div></div>
</body></html>`;

{
  const exe = buildPage("rounded", ROUNDED_PAGE);
  const off = snapshot(exe, "rounded-off", false, false);
  const on = snapshot(exe, "rounded-on", true, true);
  const regions: Array<[string, number, number, number, number]> = [
    ["rounded corner content", 40, 20, 320, 140],
    ["interior content under a rounded clip", 40, 180, 320, 120],
  ];
  for (const [name, x, y, w, h] of regions) {
    const d = diffRegion(off.image, on.image, x, y, w, h);
    console.log(`# ${name}: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    // The clip's corner arcs are CoreGraphics paths in the replay and an analytic SDF on the GPU,
    // the model difference gpu-raster-borders accepts up to 40/255 in the two-pixel band along an
    // arc; the region's interior and everything away from those arcs still has to match.
    ok(`${name}: matches the replay`, d.max <= 40 && d.mean <= 0.05,
       `${d.differing} differ, max ${d.max}, mean ${d.mean.toFixed(3)}`);
  }
  const reasons = on.stderr.match(/gpu_raster_decline: [^\n]*reason=clip-rounded/g) ?? [];
  console.log(`# rounded declines: ${reasons.length} reported (${reasons[0] ?? "none"})`);
  ok("rounded: the corner-reaching content stays on the GPU", reasons.length === 0,
     `${reasons.length} clip-rounded declines: ${reasons[0] ?? ""}`);
}

// 7. Review-thread cases: disjoint nested clips inside a group, a rounded overflow clip inside a
//    group, a blur group under a CSS scale, and a radial gradient under a CSS scale.
const CW = 400, CH = 240;
const REVIEW_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${CW}, height=${CH}">
<style>html, body { margin: 0; width: ${CW}px; height: ${CH}px; background: #ffffff; }
.m { position: absolute; top: 10px; height: 60px;
  -webkit-mask-image: linear-gradient(#000, #000); mask-image: linear-gradient(#000, #000); }
#d1 { left: 10px; width: 100px; }
#d1 .outer { position: absolute; left: 0; top: 0; width: 60px; height: 60px; overflow: hidden; }
#d1 .inner { position: absolute; left: 80px; top: 0; width: 60px; height: 60px; overflow: hidden;
  background: #1d4ed8; }
#d1 .inner div { width: 100%; height: 100%; background: #dc2626; }
#d2 { left: 130px; width: 100px; }
#d2 .round { position: absolute; left: 0; top: 0; width: 100px; height: 60px;
  border-radius: 28px; overflow: hidden; }
#d2 .round div { width: 100%; height: 100%; background: linear-gradient(90deg, #059669, #f59e0b); }
#d3 { position: absolute; left: 10px; top: 90px; width: 120px; height: 60px;
  transform: scale(1.6); transform-origin: 0 0; }
#d3 div { position: absolute; left: 10px; top: 10px; width: 80px; height: 40px;
  background: linear-gradient(90deg, #1d4ed8, #dc2626); filter: blur(1px); }
#d4 { position: absolute; left: 240px; top: 90px; width: 100px; height: 60px;
  transform: scale(1.5); transform-origin: 0 0;
  background: radial-gradient(circle at 50% 50%, #fbbf24 0, #dc2626 60%, #1d4ed8 100%); }
</style></head><body>
<div class="m" id="d1"><div class="outer"><div class="inner"><div></div></div></div></div>
<div class="m" id="d2"><div class="round"><div></div></div></div>
<div id="d3"><div></div></div>
<div id="d4"></div>
</body></html>`;

{
  const exe = buildPage("review", REVIEW_PAGE);
  const off = snapshot(exe, "review-off", false, false);
  const on = snapshot(exe, "review-on", true, true);
  const gpuNoFx = snapshot(exe, "review-gpu-no-effects", true, false);

  // (1) Disjoint clips inside a mask: the intersection is empty, so nothing of the child paints.
  {
    const d = diffRegion(off.image, on.image, 20, 20, 200, 120);
    console.log(`# disjoint clips: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    ok("disjoint nested clips: nothing paints between them", d.max <= 1 && d.mean <= 0.05,
       `${d.differing} differ, max ${d.max}, mean ${d.mean.toFixed(3)}`);
  }
  // (2) A rounded overflow clip inside a mask whose content reaches the corners: the group must
  //     decline and the corners must match the replay.
  {
    const d = diffRegion(off.image, on.image, 260, 20, 200, 120);
    console.log(`# rounded clip in a mask: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    // Same arc-model budget as the rounded page above: the corners are a CG path on one side.
    ok("rounded overflow clip in a mask: corners match the replay", d.max <= 40 && d.mean <= 0.05,
       `${d.differing} differ, max ${d.max}, mean ${d.mean.toFixed(3)}`);
    const reasons = on.stderr.match(/gpu_raster_decline: [^\n]*reason=clip-rounded/g) ?? [];
    ok("rounded overflow clip in a mask: stays on the GPU", reasons.length === 0,
       `${reasons.length} clip-rounded declines: ${reasons[0] ?? ""}`);
  }
  // (2b) A blurred child inside a rounded overflow clip: the filter reads the pixels just outside
  //      the rounded arc and only the filtered result is clipped, as the replay draws it.
  {
    const BLUR_CLIP_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=460, height=340"><style>
html, body { margin: 0; background: #f7f8fa; }
#outer { position: absolute; left: 20px; top: 20px; width: 180px; height: 130px;
  border-radius: 40px; overflow: hidden; }
#child { position: absolute; left: -30px; top: -30px; width: 240px; height: 190px;
  background-image: linear-gradient(135deg, #1d4ed8, #dc2626); filter: blur(8px); }
</style></head><body><div id="outer"><div id="child"></div></div></body></html>`;
    const exe = buildPage("blurclip", BLUR_CLIP_PAGE);
    const off = snapshot(exe, "blurclip-off", false, true);
    const on = snapshot(exe, "blurclip-on", true, true);
    const d = diffRegion(off.image, on.image, 0, 0, 460, 360);
    console.log(`# blurred child in a rounded clip: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    ok("blurred child in a rounded clip: within the blur budget", d.max <= 42 && d.mean <= 1.2,
       `${d.differing} differ, max ${d.max}, mean ${d.mean.toFixed(3)}`);
    const reasons = on.stderr.match(/gpu_raster_decline: [^\n]*reason=clip-rounded/g) ?? [];
    ok("blurred child in a rounded clip: stays on the GPU", reasons.length === 0,
       `${reasons.length} clip-rounded declines: ${reasons[0] ?? ""}`);
  }
  // (3) A blur group under a CSS scale blurs at the scaled device size.
  {
    const d = diffRegion(off.image, on.image, 20, 180, 384, 192);
    console.log(`# scaled blur: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    ok("scaled blur: within the blur budget", d.max <= 42 && d.mean <= 1.2,
       `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
  }
  // (4) A radial gradient under a CSS scale reaches its stops at the scaled radii, with the
  //     effects gate off (this is the plain chunk lowering).
  {
    const d = diffRegion(off.image, gpuNoFx.image, 480, 180, 300, 180);
    console.log(`# scaled radial: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    ok("scaled radial gradient: within the gradient budget", d.max <= 8 && d.mean <= 0.5,
       `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
  }
}

// 8. Review round 3: a transform inside a rounded clip must not end the corner scan; asymmetric
//    radii must be tested at their real reach; a painted WebGL canvas without a surface must fall
//    back to CoreGraphics, not be skipped.
const RW3 = 400, RH3 = 240;
const REVIEW3_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${RW3}, height=${RH3}">
<style>html, body { margin: 0; width: ${RW3}px; height: ${RH3}px; background: #ffffff; }
.m { position: absolute; top: 10px; height: 60px;
  -webkit-mask-image: linear-gradient(#000, #000); mask-image: linear-gradient(#000, #000); }
#e1 { left: 10px; width: 120px; }
#e1 .round { position: absolute; left: 0; top: 0; width: 120px; height: 60px;
  border-radius: 30px; overflow: hidden; }
#e1 .moved { position: absolute; left: 60px; top: 30px; width: 30px; height: 20px;
  background: #059669; transform: translateX(10px); }
#e1 .corner { position: absolute; left: 0; top: 0; width: 22px; height: 22px;
  background: #dc2626; }
#e2 { left: 150px; width: 120px; }
#e2 .pre { position: absolute; left: 110px; top: 50px; width: 4px; height: 4px;
  background: #94a3b8; }
#e2 .asym { position: absolute; left: 0; top: 0; width: 120px; height: 60px;
  border-radius: 90px 2px 2px 2px / 6px 2px 2px 2px; overflow: hidden; }
#e2 .moved { position: absolute; left: 100px; top: 40px; width: 10px; height: 10px;
  background: #059669; transform: translateX(2px); }
#e2 .top { position: absolute; left: 35px; top: 0; width: 45px; height: 3px; background: #dc2626; }
#e3 { position: absolute; left: 10px; top: 90px; width: 100px; height: 60px;
  background: #111827; }
#e3 canvas { position: absolute; left: 0; top: 0; width: 100px; height: 60px; }
</style></head><body>
<div class="m" id="e1"><div class="round"><div class="moved"></div><div class="corner"></div></div></div>
<div class="m" id="e2"><div class="pre"></div><div class="asym"><div class="moved"></div><div class="top"></div></div></div>
<div id="e3"><canvas id="gl3" width="100" height="60"></canvas></div>
<script>
const gl = (document.getElementById("gl3") as HTMLCanvasElement).getContext("webgl");
if (gl) { gl.clearColor(0.1, 0.7, 0.35, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
</script>
</body></html>`;

{
  const exe = buildPage("review3", REVIEW3_PAGE);
  const off = snapshot(exe, "review3-off", false, false);
  const on = snapshot(exe, "review3-on", true, true);
  {
    const d = diffRegion(off.image, on.image, 20, 20, 240, 120);
    console.log(`# transform inside a rounded clip: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    ok("transform inside a rounded clip: matches the replay", d.max <= 40 && d.mean <= 0.05,
       `${d.differing} differ, max ${d.max}, mean ${d.mean.toFixed(3)}`);
    const reasons = on.stderr.match(/gpu_raster_decline: [^\n]*reason=clip-rounded/g) ?? [];
    ok("transform inside a rounded clip: stays on the GPU", reasons.length === 0,
       `${reasons.length} clip-rounded declines: ${reasons[0] ?? ""}`);
  }
  {
    const d = diffRegion(off.image, on.image, 300, 20, 240, 120);
    console.log(`# asymmetric rounded corner: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    // Per-corner radii: each corner's own arc is evaluated per fragment against the replay.
    ok("asymmetric rounded corner: matches the replay", d.max <= 4 && d.mean <= 0.05,
       `${d.differing} differ, max ${d.max}, mean ${d.mean.toFixed(3)}`);
  }
  {
    const noSurface = { NATIVE_GL_SURFACE: "0" };
    const cpu = snapshot(exe, "review3-canvas-off", false, false, noSurface);
    const gpu = snapshot(exe, "review3-canvas-on", true, false, noSurface);
    const d = diffRegion(cpu.image, gpu.image, 20, 180, 200, 120);
    console.log(`# canvas without a surface: differing=${d.differing} max=${d.max}/255 mean=${d.mean.toFixed(3)}`);
    ok("canvas without a surface: falls back to the replay", d.max <= 1 && d.mean <= 0.05,
       `${d.differing} differ, max ${d.max}, mean ${d.mean.toFixed(3)}`);
  }
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
