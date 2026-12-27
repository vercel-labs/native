// A backdrop filter sits inside boxes that clip with rounded corners: its own overflow parent, a
// parent with a plain wrapper between, and a rounded box nested in another. The compositor's blur
// pass draws under the element and has to cut the result to the shape the element paints in, so
// the filtered pixels stay out of the corners those clips keep their content out of — as they do
// in the flat replay.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const W = 320, H = 240;
const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #f2ece2; overflow: hidden; }
#under { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px;
  background: repeating-linear-gradient(45deg, #12224f 0 8px, #f2ece2 8px 16px); }
/* The element's own overflow parent rounds the corner. */
#p1 { position: absolute; left: 20px; top: 20px; width: 120px; height: 100px;
  border-radius: 40px; overflow: hidden; }
#g1 { position: absolute; left: 0; top: 0; width: 100%; height: 100%;
  backdrop-filter: blur(7px); background: rgba(255, 255, 255, 0.06); }
/* A plain wrapper sits between the rounded parent and the element. */
#p2 { position: absolute; left: 180px; top: 20px; width: 120px; height: 100px;
  border-radius: 40px; overflow: hidden; }
#w2 { position: absolute; left: 0; top: 0; width: 100%; height: 100%; }
#g2 { position: absolute; left: 0; top: 0; width: 100%; height: 100%;
  backdrop-filter: blur(7px); }
/* A rounded box nested in another: the inner one rounds the corner the element fills. */
#p3 { position: absolute; left: 20px; top: 150px; width: 120px; height: 70px;
  border-radius: 35px; overflow: hidden; }
#in3 { position: absolute; left: 10px; top: 10px; width: 100px; height: 50px;
  border-radius: 24px; overflow: hidden; }
#g3 { position: absolute; left: 0; top: 0; width: 100%; height: 100%;
  backdrop-filter: blur(7px); }
</style></head><body>
<div id="under"></div>
<div id="p1"><div id="g1"></div></div>
<div id="p2"><div id="w2"><div id="g2"></div></div></div>
<div id="p3"><div id="in3"><div id="g3"></div></div></div>
</body></html>`;

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

if (process.platform !== "darwin") {
  console.log("ok   skipped: the compositor's GPU blur pass is macOS's");
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-backdrop-clip-shape-"));
writeFileSync(join(dir, "index.html"), html);
writeFileSync(join(dir, "app.ts"), `// A static page: the snapshot is its only frame.
`);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, build.stderr.slice(-600));
if (build.status !== 0) {
  console.log(`\n${failed} failed`);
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

const stats = liveErr.split("\n").filter((l) => l.startsWith("native: composite chunks=")).pop() ?? "";
const chunks = Number((/chunks=(\d+)/.exec(stats) ?? ["", "0"])[1]);
const wasFlat = /flat=1/.test(stats);
ok("the backdrop frame composited from chunks", chunks > 0 && !wasFlat, stats.trim());
if (!existsSync(flat) || !existsSync(live)) {
  ok("both runs wrote their picture", false, `flat=${existsSync(flat)} live=${existsSync(live)}`);
  console.log("\n1 failed");
  process.exit(1);
}
const a = decodePng(flat); // the flat replay
const b = decodePng(live); // the compositor's pass
const scale = a.w / W;

// Each corner a rounded clip keeps clear of the element, in CSS pixels: the square between the
// box's corner and its arc, and the arc itself, which the probe stays a margin away from.
type Corner = { name: string; sq: [number, number, number, number]; arc: [number, number, number] };
const corners: Corner[] = [
  { name: "own parent", sq: [20, 20, 31.7, 31.7], arc: [60, 60, 40] },
  { name: "plain wrapper between", sq: [180, 20, 191.7, 31.7], arc: [220, 60, 40] },
  { name: "rounded box nested in another", sq: [30, 160, 37, 167], arc: [54, 184, 24] },
];
function px(img: Image, x: number, y: number): number[] {
  const i = (y * img.w + x) * 4;
  return [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]];
}
const margin = 3; // device pixels away from the arc, where the cut is a hard edge
// The page's stripes as they are drawn behind everything: a corner the filtered result stays out
// of shows them untouched.
const stripes = [[242, 236, 226], [18, 34, 79]];
function nearestStripe(rgb: number[]): number {
  let best = 255;
  for (const c of stripes) best = Math.min(best, Math.max(...c.map((v, k) => Math.abs(v - rgb[k]))));
  return best;
}
function cornerProbe(img: Image, c: Corner): { show: number; n: number; worst: number } {
  const [x0, y0, x1, y1] = c.sq;
  const [ax, ay, r] = c.arc;
  let show = 0, n = 0, worst = 0;
  const dx0 = Math.round(x0 * scale), dy0 = Math.round(y0 * scale);
  const dx1 = Math.round(x1 * scale), dy1 = Math.round(y1 * scale);
  for (let y = dy0; y <= dy1; y++) {
    for (let x = dx0; x <= dx1; x++) {
      const dx = (x + 0.5) / scale - ax, dy = (y + 0.5) / scale - ay;
      if (Math.hypot(dx, dy) < r + margin / scale) continue; // on or inside the arc
      const d = nearestStripe(px(img, x, y));
      n++;
      worst = Math.max(worst, d);
      if (d <= 12) show++;
    }
  }
  return { show: n > 0 ? show / n : 0, n, worst };
}
for (const c of corners) {
  for (const [img, arm] of [[b, "composited"], [a, "flat"]] as const) {
    const p = cornerProbe(img, c);
    console.log(`# ${arm} ${c.name}: ${(100 * p.show).toFixed(0)}% of ${p.n} probe pixels on a stripe colour, worst ${p.worst}`);
    ok(`the ${arm} frame's corner stays clear with a ${c.name}`,
      p.n > 40 && p.show >= 0.8,
      `${(100 * p.show).toFixed(0)}% of ${p.n} on a stripe colour, worst ${p.worst}`);
  }
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
