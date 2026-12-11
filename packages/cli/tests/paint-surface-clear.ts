// A canvas's pixels are a surface of their own, drawn over the picture the host keeps. That is
// only right when the box's pixels are replaced whole: a cleared canvas is transparent, and
// blending that texture over the kept picture would leave the *old* drawing showing instead of
// the page under it. A box the surface doesn't cover opaquely is painted as page damage, so the
// content underneath is repainted with it. This clears a canvas that had painted opaque pixels
// and compares the composited picture with a full repaint of the same frame, pixel for pixel.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=200, height=150"><style>
html, body { margin: 0; background: #ffffff; }
#c { position: absolute; left: 20px; top: 20px; width: 100px; height: 80px; }
</style></head><body><canvas id="c" width="200" height="160"></canvas>
<script type="module" src="app.ts"></script></body></html>`;

// Frame one paints the whole canvas opaque red; frame two clears it to transparent, and nothing
// else on the page changes.
const SCRIPT = `
const c = document.getElementById("c") as HTMLCanvasElement;
const x = c.getContext("2d")!;
let n = 0;
function tick(): void {
  n++;
  if (n === 1) { x.fillStyle = "#ff0000"; x.fillRect(0, 0, 100, 80); }
  else if (n === 2) { x.clearRect(0, 0, 100, 80); }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-surface-clear-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const STEPS = "frame 10 | frame 20 | frame 30";
const onPng = join(dir, "on.png");
const offPng = join(dir, "off.png");
function shot(path: string, extra: Record<string, string>): void {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_DAMAGE_STATS: "1", NATIVE_STEPS: `${STEPS} | snapshotcomposited ${path}`, ...extra },
  });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
}
// The damaged run paints frame two as damage; the reference paints every frame whole.
shot(onPng, {});
shot(offPng, { NATIVE_DAMAGE: "0" });

const a = decodePng(onPng);
const b = decodePng(offPng);
check("both shots have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differing = 0;
let worst = 0;
const n = Math.min(a.rgba.length, b.rgba.length);
for (let i = 0; i < n; i += 4) {
  const d = Math.max(
    Math.abs(a.rgba[i] - b.rgba[i]),
    Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
    Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
    Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
  );
  if (d > 1) differing++;
  if (d > worst) worst = d;
}
check("a cleared canvas shows the page under it in a damaged frame", differing === 0,
  `${differing} pixels differ from the full repaint, worst ${worst}`);

// The cleared area is the page's white, not the red the canvas had painted.
const scale = b.w / 200;
const at = (Math.round(60 * scale) * a.w + Math.round(60 * scale)) * 4;
check("the cleared canvas's box is the page background",
  a.rgba[at] > 240 && a.rgba[at + 1] > 240 && a.rgba[at + 2] > 240,
  `pixel ${[a.rgba[at], a.rgba[at + 1], a.rgba[at + 2]]}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
