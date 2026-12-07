// The first transform a script writes to a `will-change: transform` box is a compositor change,
// not a paint. The paint already recorded the identity transform the layer moves by, so the frame
// that takes the new matrix must not repaint the page (and must not leave a damage-limited display
// list behind, which the next transform-only frame would have to composite whole).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=200"><style>
html, body { margin: 0; background: #ffffff; }
#move { position: absolute; left: 10px; top: 10px; width: 100px; height: 60px; background: #3366cc;
  will-change: transform; }
#child { position: absolute; left: 20px; top: 10px; width: 10px; height: 10px; background: #ff0000; }
</style></head><body>
<div id="move"><div id="child"></div></div>
<script type="module">
const move = document.querySelector("#move");
let x = 0;
function frame() {
  x += 10;
  move.style.transform = "translate3d(" + x + "px, 0, 0)";
  // After the last write of the run: the transform the box computes.
  if (x === 40) console.log("move-transform " + getComputedStyle(move).transform);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
</script></body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-inline-will-change-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (built.status !== 0) {
  console.error(built.stdout + built.stderr);
  process.exit(1);
}
const run = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_FRAME_TIMES: "1", NATIVE_STEPS: "frame 0 | frame 16 | frame 32 | frame 48" },
});
if (run.status !== 0) {
  console.error(run.stdout + run.stderr);
  process.exit(1);
}
const out: Record<string, string> = {};
for (const line of run.stdout.split("\n")) {
  const at = line.indexOf(" ");
  if (at > 0) out[line.slice(0, at)] = line.slice(at + 1).trim();
}
const frames = run.stderr.split("\n").filter((l) => l.startsWith("native: frame "));
const painted = frames.map((l) => Number(/painted=(\d+)/.exec(l)?.[1] ?? "-1"));
const laidOut = frames.map((l) => Number(/laidOut=(\d+)/.exec(l)?.[1] ?? "-1"));
ok("the box took the scripted transform", out["move-transform"] === "matrix(1, 0, 0, 1, 40, 0)",
   out["move-transform"]);
// The first frame paints; every frame after it is the compositor moving the recorded layer.
const last = frames.length - 1;
ok("the frame after the write does no paint walk", last >= 1 && painted[last] === 0, `painted=${painted}`);
ok("the frame after the write lays nothing out", last >= 1 && laidOut[last] === 0, `laidOut=${laidOut}`);

process.exit(failed === 0 ? 0 : 1);
