// A positioned box is painted by the stacking context that reaches it, not by the boxes between it
// and that context in the tree. When an ancestor's inherited value changes (its colour), the
// subtree stamp sits on that ancestor, and a replayed positioned child must consult it even though
// the paint walk never carried it down: otherwise the child replays stale commands.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng, type Image } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-paint-positioned-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=240">
<style>
body { margin: 0; background: #101014; color: #d8d8dc; font: 12px/1.4 monospace; }
#wrap { padding: 8px; color: #6dffb0; }
#wrap.on { color: #ff3b30; }
#flow { width: 200px; height: 24px; background: #2a7cff; }
#abs { position: absolute; left: 24px; top: 64px; width: 120px; height: 56px; background: currentColor; }
</style></head><body>
<div id="wrap"><div id="flow">flow</div><div id="abs"></div></div>
<script type="module" src="app.ts"></script>
</body></html>`);
// The ancestor's colour (which the positioned child inherits through `currentColor`) flips every
// frame, so every frame restyles #wrap's subtree.
writeFileSync(join(dir, "app.ts"), `const wrap = document.getElementById("wrap")!;
let k = 0;
function tick(): void {
  k++;
  if (k % 2 === 0) wrap.classList.add("on");
  else wrap.classList.remove("on");
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function run(extra: Record<string, string>, png: string, steps: string): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_FRAME_TIMES: "1", ...extra,
      NATIVE_STEPS: `${steps} | snapshotcomposited ${png}` },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return r.stderr;
}

function diff(a: Image, b: Image): number {
  let n = 0;
  const count = Math.min(a.rgba.length, b.rgba.length);
  for (let i = 0; i < count; i += 4) {
    const d = Math.max(
      Math.abs(a.rgba[i] - b.rgba[i]),
      Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
      Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
      Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
    );
    if (d > 1) n++;
  }
  return n;
}

const stepsA = "frame 16 | frame 32 | frame 48 | frame 64";
const stepsB = "frame 16 | frame 32 | frame 48 | frame 64 | frame 80";
const plainA = join(dir, "plain-a.png");
const retainA = join(dir, "retain-a.png");
const plainB = join(dir, "plain-b.png");
const retainB = join(dir, "retain-b.png");
run({ NATIVE_RETAIN: "0" }, plainA, stepsA);
run({}, retainA, stepsA);
run({ NATIVE_RETAIN: "0" }, plainB, stepsB);
run({}, retainB, stepsB);
const pa = decodePng(plainA);
const ra = decodePng(retainA);
const pb = decodePng(plainB);
const rb = decodePng(retainB);
ok("both pictures have the same size", pa.w === ra.w && pa.h === ra.h, `${pa.w}x${pa.h} vs ${ra.w}x${ra.h}`);
// Sanity: the inherited colour the child paints with really moves between the two frames.
ok("the positioned child's inherited colour changes between frames",
  pa.w === pb.w && pa.h === pb.h && diff(pa, pb) > 0, `${diff(pa, pb)} pixels differ`);
ok("a positioned child repaints when an ancestor's inherited colour changes",
  pa.w === ra.w && pa.h === ra.h && diff(pa, ra) === 0, `${diff(pa, ra)} pixels differ`);
ok("and it repaints at the other parity too",
  pb.w === rb.w && pb.h === rb.h && diff(pb, rb) === 0, `${diff(pb, rb)} pixels differ`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
