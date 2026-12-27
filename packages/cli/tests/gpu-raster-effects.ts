// Groups on the GPU: a blur filter group, and a mask group with a blurred child. Every group
// renders offscreen and composites back, so the frame reports the groups it drew and no
// CoreGraphics raster, and the picture stays within the blur budget of the replay (a true
// Gaussian where the replay's filter is three box passes). A mask inside a group's content is
// not part of this suite: that nesting keeps the replay until it has its own lowering.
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
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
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

function buildPage(name: string, html: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), html);
  const exe = join(dir, "app");
  const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  ok(`${name}: the page builds`, build.status === 0, (build.stderr ?? "").slice(-800));
  return exe;
}

function snapshot(exe: string, name: string, gpu: boolean): { image: Image; stderr: string } {
  const out = join(root, `${name}.png`);
  const env: Record<string, string> = {
    ...process.env,
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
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
</style></head><body>
<div class="k" id="a"></div>
<div class="k" id="b"><div class="f"><span style="display:block;width:60px;height:40px;background:#111827"></span></div></div>
</body></html>`;

{
  const exe = buildPage("groups", PAGE);
  const off = snapshot(exe, "groups-off", false);
  const on = snapshot(exe, "groups-on", true);

  const st = frameStats(on.stderr);
  console.log(`# draws=${st.draws} groups=${st.groups} fallbacks=${st.fallbacks} rasters=${st.rasters}`);
  ok("every group is lowered", st.groups >= 3, `${st.groups} groups`);
  ok("no group falls back to CoreGraphics", st.fallbacks === 0 && st.rasters === 0,
     `fallbacks=${st.fallbacks} rasters=${st.rasters}`);
  ok("the frame draws", st.draws > 0, `${st.draws} draws`);

  const boxes: Array<[string, number, number, number, number]> = [
    ["blur-opacity", 40, 20, 360, 280],
    ["blur-in-mask", 40, 280, 360, 280],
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

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
