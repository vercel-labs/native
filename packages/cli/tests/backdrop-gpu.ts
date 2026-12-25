// A backdrop filter's frame is composited from chunks, with the backdrop itself filtered on the
// GPU by the compositor's Metal pass instead of a whole-page CPU raster. The picture must still be
// the page (the glass reads what is behind it), and it must match the flat replay's closely: the
// two blur a little differently (a separable Gaussian against a three-box approximation), so the
// comparison allows a few levels rather than demanding identical pixels.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-backdrop-gpu-"));
const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=320">
<style>
html, body { margin: 0; width: 320px; height: 320px; background: #f7f6f3; overflow: hidden; }
#under { position: absolute; left: 20px; top: 20px; width: 280px; height: 120px;
  background: linear-gradient(90deg, #2b46d8 0 50%, #f0873a 50% 100%); }
#glass { position: absolute; left: 40px; top: 40px; width: 240px; height: 80px;
  border-radius: 20px; background: rgba(255, 255, 255, 0.10);
  backdrop-filter: blur(10px) saturate(1.6); }
/* A chain whose colour step comes before its blur: CSS brightens the backdrop and then blurs it,
   which is a different picture from blurring first and brightening the result. The ramp is smooth
   and the brightness clips part of it, so the two orders differ across the soft edge the clipping
   leaves; a radius wide enough to resample the backdrop (sigma over 2 device pixels) exercises the
   downsampled path too. */
#under2 { position: absolute; left: 20px; top: 180px; width: 280px; height: 120px;
  background: linear-gradient(90deg, #000000 0%, #f2f2f2 100%); }
#ordered { position: absolute; left: 20px; top: 180px; width: 280px; height: 120px;
  border-radius: 20px; background: rgba(255, 255, 255, 0.10);
  backdrop-filter: brightness(2) blur(16px); }
</style></head><body>
<div id="under"></div><div id="glass"></div>
<div id="under2"></div><div id="ordered"></div>
</body></html>`;
writeFileSync(join(dir, "index.html"), html);
writeFileSync(join(dir, "app.ts"), `// A static page: the snapshot is its only frame.
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const steps = "frame 0 | frame 16 | frame 32";
const live = join(dir, "live.png");
const flat = join(dir, "flat.png");
function runApp(extra: Record<string, string>): string {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, ...extra } });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return String(r.stderr);
}
const liveErr = runApp({
  NATIVE_COMPOSITOR_LIVE: "1",
  NATIVE_FRAME_TIMES: "1",
  NATIVE_COMPOSITOR_STATS: "1",
  NATIVE_DAMAGE: "0",
  NATIVE_STEPS: `${steps} | snapshotcomposited ${live}`,
});
runApp({ NATIVE_DAMAGE: "0", NATIVE_STEPS: steps, NATIVE_SNAPSHOT: flat });

if (process.platform !== "darwin") {
  ok("skipped: the compositor's GPU blur pass is macOS's", true);
  console.log("\nall passed");
  process.exit(0);
}

// The frame took the chunk path: its stats line names chunks and says it did not fall back to the
// whole-page raster.
const stats = liveErr.split("\n").filter((l) => l.startsWith("native: composite chunks=")).pop() ?? "";
const chunks = Number((/chunks=(\d+)/.exec(stats) ?? ["", "0"])[1]);
const wasFlat = /flat=1/.test(stats);
ok("the backdrop frame composited from chunks", chunks > 0 && !wasFlat, stats.trim());

if (!existsSync(flat) || !existsSync(live)) {
  ok("both runs wrote their picture", false, `flat=${existsSync(flat)} live=${existsSync(live)}`);
  console.log("\n1 failed");
  process.exit(1);
}
const a = decodePng(flat);
const b = decodePng(live);
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
// The two paths blur differently by design: the replay runs three box passes over the box grown
// by 3 sigma with its edge pixels repeated, the GPU runs a separable Gaussian over the box alone.
// Their results agree away from the box's edges; within `edge` device pixels of an edge (and at
// the rounded corners, which the GPU cuts without antialiasing) they can differ, so those pixels
// are left out of the comparison and the interior has to match closely.
const cssScale = a.w / 320; // the snapshot is drawn at the display scale (2x in the tests)
// Each box keeps its own margin inside its own edges, at most 60 CSS pixels and never more than
// half its shorter side.
const boxes: number[][] = []; // glass boxes in device pixels: [x0, y0, x1, y1, margin]
for (const m of html.matchAll(/#(?:glass|ordered)[^}]*left:\s*(\d+)px;\s*top:\s*(\d+)px;\s*width:\s*(\d+)px;\s*height:\s*(\d+)px/g)) {
  const x0 = +m[1] * cssScale, y0 = +m[2] * cssScale;
  const w = +m[3] * cssScale, h = +m[4] * cssScale;
  const margin = Math.min(60 * cssScale, Math.min(w, h) / 2 - 4 * cssScale);
  boxes.push([x0, y0, x0 + w, y0 + h, margin]);
}
function insideAnyBoxInterior(x: number, y: number): boolean {
  for (const [x0, y0, x1, y1, margin] of boxes) {
    if (x >= x0 + margin && x <= x1 - margin && y >= y0 + margin && y <= y1 - margin) return true;
  }
  return false;
}
let differing = 0;
let compared = 0;
let worst = 0;
let firstAt = "";
for (let y = 0; y < a.h; y++) {
  for (let x = 0; x < a.w; x++) {
    if (!insideAnyBoxInterior(x, y)) continue;
    const i = (y * a.w + x) * 4;
    const d = Math.max(
      Math.abs(a.rgba[i] - b.rgba[i]),
      Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
      Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
      Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
    );
    compared++;
    if (d > worst) worst = d;
    if (d > 8) {
      differing++;
      if (firstAt === "") firstAt = `${x},${y}`;
    }
  }
}
ok("the GPU filter's picture is close to the flat replay's inside the glass",
  compared > 0 && differing === 0,
  `${differing} of ${compared} interior pixels over 8 levels differ (worst ${worst}), first at ${firstAt}`);

// And the glass really reads the backdrop: blue on its left, orange on its right.
function px(img: { w: number; h: number; rgba: Uint8Array }, x: number, y: number): number[] {
  const i = (y * img.w + x) * 4;
  return [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]];
}
const scale = a.w / 320;
const left = px(a, Math.round(50 * scale), Math.round(110 * scale));
const right = px(a, Math.round(270 * scale), Math.round(110 * scale));
ok("the glass shows the backdrop through its blur",
  left[2] > left[0] + 20 && right[0] > right[2] + 20,
  `left rgb(${left.join(",")}), right rgb(${right.join(",")})`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
