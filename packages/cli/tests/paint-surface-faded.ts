// A canvas surface is drawn on its own over the picture the host keeps only when nothing fades it:
// an opacity group above the surface makes the quad translucent, so it blends with the pixels it
// is drawn over — and those are the surface's *old* drawing in the kept picture, not the page
// under it. A faded surface is painted with the page instead, so a cleared canvas shows what is
// behind it. Compared with a full repaint of the same frame, pixel for pixel.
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
#wrap { position: absolute; left: 0; top: 0; width: 200px; height: 150px; opacity: 0.5; }
/* An opaque background of its own: the quad replaces the box, but the group still fades it. */
#c { position: absolute; left: 20px; top: 20px; width: 100px; height: 80px; background: #ffffff; }
</style></head><body><div id="wrap"><canvas id="c" width="200" height="160"></canvas></div>
<script type="module" src="app.ts"></script></body></html>`;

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

const dir = mkdtempSync(join(tmpdir(), "native-surface-faded-"));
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
    env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_STEPS: `${STEPS} | snapshotcomposited ${path}`, ...extra },
  });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
}
shot(onPng, {});
shot(offPng, { NATIVE_DAMAGE: "0" });

const a = decodePng(onPng);
const b = decodePng(offPng);
check("both shots have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differing = 0;
let worst = 0;
for (let i = 0; i < Math.min(a.rgba.length, b.rgba.length); i += 4) {
  const d = Math.max(
    Math.abs(a.rgba[i] - b.rgba[i]),
    Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
    Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
    Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
  );
  if (d > 1) differing++;
  if (d > worst) worst = d;
}
check("a cleared canvas inside an opacity group shows the page under it", differing === 0,
  `${differing} pixels differ from the full repaint, worst ${worst}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
