// A positioned box painted inside a scroller that the compositor moves carries that scroll's
// transform, so where it stands at scroll 0 is not where a later scroll shows it. A damaged frame
// that skips it must record the skip as that scroller's incomplete content: otherwise the next
// scroll composites the kept list as if it held the box's commands, and the box a scroll brings
// into view is blank. The run with the cull and the run without it must agree pixel for pixel.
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
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; background: #ffffff; }
#pane { position: absolute; left: 40px; top: 40px; width: 200px; height: 150px; overflow: scroll; }
#tall { width: 100px; height: 2000px; background: #eeeeee; }
#box { position: absolute; left: 50px; top: 800px; width: 80px; height: 60px; background: #ff0000; }
#m { position: absolute; left: 320px; top: 20px; width: 20px; height: 20px; background: #000000; }
</style></head><body>
<div id="pane"><div id="tall"></div><div id="box"></div></div><div id="m"></div>
<script type="module" src="app.ts"></script></body></html>`;

// The marker changes every frame, so the frames after the first are damage-limited; the scroll
// then moves the pane's kept content, where the box below the port was skipped.
const SCRIPT = `
const pane = document.getElementById("pane")!;
const m = document.getElementById("m")!;
let n = 0;
function tick(): void {
  n++;
  m.style.background = n % 2 === 0 ? "#000000" : "#333333";
  if (n === 3) pane.scrollTop = 700;
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-cull-positioned-scroll-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const STEPS = "frame 10 | frame 20 | frame 30 | frame 40";
function shot(path: string, extra: Record<string, string>): { status: number | null; stderr: string } {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_STEPS: `${STEPS} | snapshotcomposited ${path}`, ...extra },
  });
  return { status: r.status, stderr: r.stderr };
}
const onPng = join(dir, "on.png");
const offPng = join(dir, "off.png");
const on = shot(onPng, {});
const off = shot(offPng, { NATIVE_PAINT_CULL: "0" });
check("both snapshot runs succeed", on.status === 0 && off.status === 0, `${on.status} ${off.status}`);

const a = decodePng(onPng);
const b = decodePng(offPng);
check("both shots have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
// The pane sits at 40,40; scrolled by 700 the box at content y 800 shows at viewport y 140..200,
// x 90..170.
const scale = a.w / 400;
function pixel(img: { w: number; rgba: Uint8Array }, x: number, y: number): number[] {
  const at = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[at], img.rgba[at + 1], img.rgba[at + 2], img.rgba[at + 3]];
}
const mid = pixel(a, 130, 160);
check("the box the scroll brought into view is painted", mid[0] > 200 && mid[1] < 60 && mid[2] < 60, `${mid}`);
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
check("the cull leaves every pixel as the run without it does", differing === 0,
  `${differing} pixels differ, worst ${worst}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
