// One frame files the values every run on an element produces. A property a later run sets
// replaces the earlier run's value, the other properties stay, and a property no run sets any more
// goes back to the element's own value. The frame's list is held in a const state object, since
// this module takes part in an import cycle and the compiler refuses a module-level `let` that the
// cycle can reach before its declaration runs (SC1016), so a build of this app is part of the
// check as well.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; font: 13px monospace; }
#d { width: 100px; height: 100px; opacity: 1; background: #eee; }
#c { position: absolute; left: 0; top: 0; width: 20px; height: 20px; }
</style></head><body>
<div id="d"></div>
<canvas id="c" width="20" height="20"></canvas>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
const d = document.getElementById("d") as HTMLElement;
// A canvas draw is part of the check too: its paint path is one of the module edges that make the
// frame counters part of an import cycle, so an app without a canvas compiles either way.
const c = document.getElementById("c") as HTMLCanvasElement;
const ctx = c.getContext("2d")!;
ctx.fillStyle = "#123456";
ctx.fillRect(0, 0, 20, 20);
function show(which: string): void {
  const s = getComputedStyle(d);
  log(which + " width " + s.width + " height " + s.height + " opacity " + s.opacity);
}
// Two runs on one element: the first moves width and height, the second moves height and opacity.
// One frame files three properties, and height comes from the run that comes later.
const size = d.animate([
  { offset: 0, width: "100px", height: "100px" },
  { offset: 1, width: "200px", height: "200px" },
], { fill: "forwards", duration: 1000, easing: "linear" });
const fade = d.animate([
  { offset: 0, height: "0px", opacity: "0" },
  { offset: 1, height: "1000px", opacity: "1" },
], { fill: "forwards", duration: 1000, easing: "linear" });
show("start");
size.currentTime = 500;
fade.currentTime = 500;
show("half");
// The second run's properties leave the frame: height falls back to the first run's value at the
// same time, and opacity to the element's own.
fade.cancel();
show("after");
log("done");
`;

const EXPECTED = [
  "start width 100px height 0px opacity 0",
  "half width 150px height 500px opacity 0.5",
  "after width 150px height 150px opacity 1",
  "done",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-animation-frame-values-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
