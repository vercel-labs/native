// An opacity change on a transformed backdrop-filter box is not a compositor-only change: the
// compositor keeps the filtered backdrop of the page behind the box, which fading the box's own
// contents cannot fade. This frame must paint the box again, so the composited picture still
// matches the flat replay when the box reaches opacity 0.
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

const dir = mkdtempSync(join(tmpdir(), "native-backdrop-opacity-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=220">
<style>
html, body { margin: 0; width: 320px; height: 220px; background: #f7f6f3; overflow: hidden; }
#under { position: absolute; left: 40px; top: 40px; width: 200px; height: 120px;
  background: linear-gradient(90deg, #3d3bf3 0 50%, #ff6a3d 50% 100%); }
/* A transformed backdrop box: the paint gives it a transform and a layer. */
#glass { position: absolute; left: 40px; top: 40px; width: 200px; height: 120px;
  background: rgba(255, 255, 255, 0.5); backdrop-filter: blur(14px);
  filter: saturate(0.6); isolation: isolate; transform: translateX(0px); }
</style></head><body>
<div id="under"></div>
<div id="glass"></div>
<script type="module">
const glass = document.getElementById("glass")!;
let frame = 0;
function tick(): void {
  // The transform already exists from the first paint; this frame only fades the box out.
  if (frame === 1) glass.style.opacity = "0";
  frame++;
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
</script></body></html>`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const steps = "frame 0 | frame 16 | frame 32";
const flat = join(dir, "flat.png");
const live = join(dir, "live.png");
function runApp(extra: Record<string, string>): string {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, ...extra } });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return String(r.stderr);
}
runApp({
  NATIVE_COMPOSITOR_LIVE: "1",
  NATIVE_FRAME_TIMES: "1",
  NATIVE_COMPOSITOR_STATS: "1",
  NATIVE_DAMAGE: "0",
  NATIVE_STEPS: `${steps} | snapshotcomposited ${live}`,
});
runApp({ NATIVE_DAMAGE: "0", NATIVE_STEPS: steps, NATIVE_SNAPSHOT: flat });

if (!existsSync(flat) || !existsSync(live)) {
  ok("both runs wrote their picture", false, `flat=${existsSync(flat)} live=${existsSync(live)}`);
  process.exit(1);
}
const a = decodePng(flat);
const b = decodePng(live);
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differing = 0;
let firstAt = "";
const n = Math.min(a.rgba.length, b.rgba.length);
for (let i = 0; i < n; i += 4) {
  const d = Math.max(
    Math.abs(a.rgba[i] - b.rgba[i]), Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
    Math.abs(a.rgba[i + 2] - b.rgba[i + 2]), Math.abs(a.rgba[i + 3] - b.rgba[i + 3]));
  if (d > 1) {
    differing++;
    if (firstAt === "") firstAt = `${(i / 4) % a.w},${Math.floor(i / 4 / a.w)}`;
  }
}
ok("the faded backdrop box leaves the flat replay's picture", differing === 0,
  differing === 0 ? "" : `${differing} pixels differ, first at ${firstAt}`);

// The box is fully transparent, so the gradient behind it shows unchanged: blue on the left half
// and orange on the right, at the box's centre.
const scale = a.w / 320;
const at = (x: number, y: number): number[] => {
  const i = (Math.round(y * scale) * a.w + Math.round(x * scale)) * 4;
  return [a.rgba[i], a.rgba[i + 1], a.rgba[i + 2]];
};
const left = at(90, 100);
ok("the blue half shows through", left[0] < 120 && left[2] > 150, left.join(","));
const right = at(190, 100);
ok("the orange half shows through", right[0] > 150 && right[2] < 120, right.join(","));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
