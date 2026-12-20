// Animation frame callbacks against Chrome 158: a callback that asks for the next frame runs once
// per frame; cancelAnimationFrame from inside a frame stops a callback of that same frame that has
// not run yet; a callback that cancels its own spent id and asks again keeps its loop; and an
// effect that re-runs inside an earlier callback of the frame (its cleanup cancels the old loop's
// queued callback, then it starts a new loop) leaves one loop, as React's effects need.
//   node tests/raf-cancel.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html><html><head><title>rows</title><meta name="native-window" content="width=200, height=100"></head>
<body><pre id="o"></pre><script src="app.ts"></script></body></html>`;

const SCRIPT = `const lines: string[] = [];
function out(s: string): void {
  lines.push(s);
  console.log(s);
}
function done(): void {
  document.getElementById("o")!.textContent = lines.join("\\n");
  document.title = "done";
}

// Row 1: a tick that asks for the next frame from inside itself runs once per frame.
let ticks = 0;
function tick(): void {
  ticks++;
  if (ticks < 5) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

// Row 2: a callback cancels a later one of the same frame, which then does not run.
let later = 0;
requestAnimationFrame(() => {
  cancelAnimationFrame(later);
});
later = requestAnimationFrame(() => out("row2 cancelled callback ran"));

// Row 3: a callback cancels its own (spent) id and asks again: the loop goes on.
let selfRuns = 0;
let selfId = 0;
function selfCancel(): void {
  selfRuns++;
  cancelAnimationFrame(selfId);
  if (selfRuns < 3) selfId = requestAnimationFrame(selfCancel);
}
selfId = requestAnimationFrame(selfCancel);

// Row 4: an effect that re-runs inside an earlier callback of the same frame: its cleanup
// cancels the old loop's pending callback and starts a new loop. One loop survives.
const loopTicks: number[] = [0, 0];
let frameId = 0;
function startLoop(which: number): void {
  const draw = (): void => {
    loopTicks[which]++;
    if (loopTicks[which] < 6) frameId = requestAnimationFrame(draw);
  };
  frameId = requestAnimationFrame(draw);
}
let rerunAt = 0;
function rerunner(): void {
  rerunAt++;
  if (rerunAt === 2) {
    cancelAnimationFrame(frameId); // the cleanup
    startLoop(1); // the effect again
  }
  if (rerunAt < 6) requestAnimationFrame(rerunner);
}
requestAnimationFrame(rerunner); // registered before the loop, so it runs first in each frame
startLoop(0);

let frames = 0;
function report(): void {
  frames++;
  if (frames < 10) {
    requestAnimationFrame(report);
    return;
  }
  out("row1 ticks " + ticks);
  out("row3 self-cancel runs " + selfRuns);
  out("row4 old loop " + loopTicks[0] + " new loop " + loopTicks[1]);
  done();
}
requestAnimationFrame(report);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-raf-cancel-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8", cwd: process.cwd() });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const steps = Array.from({ length: 12 }, (_, i) => `frame ${16 * (i + 1)}`).join(" | ");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
const lines = r.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");

// The lines Chrome 158 (headless shell 158.0.8127.88) writes for the same script.
check("a tick that asks for the next frame runs once per frame", lines.includes("row1 ticks 5"), r.stdout);
check("a callback cancelled earlier in its own frame does not run", !lines.includes("row2 cancelled callback ran"), r.stdout);
check("cancelling a spent id and asking again keeps the loop", lines.includes("row3 self-cancel runs 3"), r.stdout);
check("an effect re-run inside the frame leaves one loop", lines.includes("row4 old loop 1 new loop 6"), r.stdout);

process.exit(failed === 0 ? 0 : 1);
