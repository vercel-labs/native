// The document's own scroll moves the viewport's content without a repaint, whatever the root's
// overflow says. A positioned box the clip cull skipped is recorded in that content, so a scroll
// of the root has to paint the page again — otherwise the box a scroll brings into view is blank.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; background: #ffffff; }
body { height: 2000px; }
#box { position: absolute; left: 100px; top: 900px; width: 100px; height: 100px; background: #ff0000; }
</style></head><body>
<div id="box"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
let n = 0;
function tick(): void {
  n++;
  // The first frames paint the page with the box far below the viewport; then the page scrolls
  // it into view, as a composited scroll of the root does.
  if (n === 2) {
    window.scrollTo(0, 800);
    document.documentElement.scrollTop = 800;
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-cull-page-scroll-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const STEPS = "frame 16 | frame 32 | frame 48 | frame 64";

function run(env: Record<string, string>): { status: number | null; stderr: string } {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: STEPS, ...env } });
  return { status: r.status, stderr: r.stderr };
}

const onPng = join(dir, "on.png");
const offPng = join(dir, "off.png");
const on = run({ NATIVE_SNAPSHOT: onPng });
const off = run({ NATIVE_SNAPSHOT: offPng, NATIVE_PAINT_CULL: "0" });
check("both snapshot runs succeed", on.status === 0 && off.status === 0);
const a = decodePng(onPng);
const b = decodePng(offPng);
const scale = a.w / 800;
function pixel(img: { w: number; rgba: Uint8Array }, x: number, y: number): number[] {
  const at = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[at], img.rgba[at + 1], img.rgba[at + 2], img.rgba[at + 3]];
}
// The box is at document y 900..1000; scrolled by 800 it covers viewport y 100..200.
const mid = pixel(a, 150, 150);
check("the box the scroll brought into view is painted", mid[0] > 200 && mid[1] < 60 && mid[2] < 60, `${mid}`);
let differing = 0;
let maxDelta = 0;
for (let i = 0; i < a.rgba.length; i += 4) {
  let d = 0;
  for (let k = 0; k < 4; k++) {
    const x = Math.abs(a.rgba[i + k] - b.rgba[i + k]);
    if (x > d) d = x;
  }
  if (d > 0) differing++;
  if (d > maxDelta) maxDelta = d;
}
check("the cull leaves every pixel as it was", differing === 0 && a.w === b.w && a.h === b.h,
  `${differing} pixels differ, max delta ${maxDelta}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
