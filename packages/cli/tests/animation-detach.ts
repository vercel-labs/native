// An element that is moved keeps its animation state (it is still referenced by the page), and an
// element that is removed still reports its transition's cancel; an animation still running on a
// removed element the script kept completes and reports its end. These rows pin the behaviour
// that makes the animation state table weak without losing state a live element still owns.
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

/** Builds a page in a fresh directory and runs it with the given steps, returning stdout. */
function runPage(name: string, html: string, app: string, steps: string): string {
  const dir = mkdtempSync(join(tmpdir(), `native-${name}-`));
  writeFileSync(join(dir, "index.html"), html);
  writeFileSync(join(dir, "app.ts"), app);
  const exe = join(dir, "app");
  const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (build.status !== 0) {
    console.error(build.stdout + build.stderr);
    throw new Error(`the ${name} page did not build`);
  }
  const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
  if (run.status !== 0) {
    console.error(run.stdout + run.stderr);
    throw new Error(`the ${name} page exited ${run.status}`);
  }
  return run.stdout.trim();
}

// A running animation keeps its state when the element is moved: the move is not the element
// leaving the page, so its run continues instead of starting over. The opacity is sampled at
// 100 ms and 250 ms with a move at 150 ms; a restart would show the same value at both samples.
{
  const html = `<!doctype html><html><head><title>move</title>
<style>
html, body { margin: 0; font: 13px/1.4 system-ui; }
#a, #b { position: absolute; top: 0; left: 0; width: 100px; height: 100px; }
#b { top: 200px; }
@keyframes grow { from { opacity: 0 } to { opacity: 1 } }
.box { width: 100px; height: 100px; background: #000; animation: grow 400ms linear; }
</style></head><body><div id="a"><div id="box" class="box"></div></div><div id="b"></div>
<div id="out"></div><script type="module" src="app.ts"></script></body></html>`;
  const app = `const box = document.getElementById("box")!;
const target = document.getElementById("b")!;
const out = document.getElementById("out")!;
let text = "";
let moved = false;
function draw(now: number): void {
  if (!moved && now >= 100) {
    text += "before:" + String(Math.round(Number(getComputedStyle(box).opacity) * 100)) + " ";
  }
  if (!moved && now >= 150) {
    moved = true;
    target.moveBefore(box, null);
    text += "runs:" + String(box.getAnimations().length) + " ";
  }
  if (now >= 250) {
    text += "after:" + String(Math.round(Number(getComputedStyle(box).opacity) * 100));
    out.textContent = text;
    return;
  }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);
`;
  // 16 ms frames from 0 to 320 ms; the two samples must keep growing across the move.
  const steps = Array.from({ length: 21 }, (_, i) => `frame ${i * 16}`).join(" | ");
  const out = runPage("move", html, app, `${steps} | print #out`);
  const m = /before:(\d+) runs:(\d+) after:(\d+)/.exec(out);
  ok("a running animation survives a move with its state",
    m !== null && Number(m[1]) >= 15 && Number(m[2]) === 1 && Number(m[3]) >= Number(m[1]) + 20,
    out === "" ? "no output" : out);
}

// Removing an element mid-transition cancels it: transitioncancel fires, transitionend does not.
{
  const html = `<!doctype html><html><head><title>cancel</title>
<style>
html, body { margin: 0; font: 13px/1.4 system-ui; }
.box { width: 100px; height: 100px; background: #000; opacity: 0; transition: opacity 500ms linear; }
#stage2 { position: absolute; left: 0; top: 120px; }
.anim { width: 100px; height: 100px; background: #555; opacity: 1; animation: grow 400ms linear; }
@keyframes grow { from { opacity: 0 } to { opacity: 1 } }
</style></head><body><div id="stage"><div id="box" class="box"></div></div>
<div id="stage2"><div id="abox" class="anim"></div></div>
<div id="log"></div><script type="module" src="app.ts"></script></body></html>`;
  const app = `const box = document.getElementById("box")!;
const stage = document.getElementById("stage")!;
const abox = document.getElementById("abox")!;
const stage2 = document.getElementById("stage2")!;
const log = document.getElementById("log")!;
let trans = "";
let acancel = "";
let before = "";
let after = "";
let runs = "";
let restart = "";
let restartRuns = "";
function render(): void {
  log.textContent = "T:" + trans + " A: cancel=" + acancel + " before=" + before + " after=" + after +
    " runs=" + runs + " restart=" + restart + " restartRuns=" + restartRuns;
}
void getComputedStyle(box).opacity;
box.style.opacity = "1";
for (const type of ["transitioncancel", "transitionend"]) {
  box.addEventListener(type, () => { trans += type + " "; render(); });
}
abox.addEventListener("animationcancel", (e) => {
  acancel = "cancel:" + String(Math.round((e as AnimationEvent).elapsedTime * 1000)) + ":" + e.animationName;
  render();
});
let removed = false;
let added = false;
let transitionRemoved = false;
function frame(now: number): void {
  if (!removed && now >= 96) {
    removed = true;
    before = String(Math.round(Number(getComputedStyle(abox).opacity) * 100));
    stage2.removeChild(abox);
    after = String(Math.round(Number(getComputedStyle(abox).opacity) * 100));
    runs = String(abox.getAnimations().length);
  }
  if (removed && !added && now >= 128) {
    added = true;
    stage2.appendChild(abox);
  }
  if (added && restart === "") {
    restart = String(Math.round(Number(getComputedStyle(abox).opacity) * 100));
    restartRuns = String(abox.getAnimations().length);
  }
  if (!transitionRemoved && now >= 150) {
    transitionRemoved = true;
    stage.removeChild(box);
  }
  render();
  if (now < 200) requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
`;
  const out = runPage("cancel", html, app, "frame 0 | frame 96 | frame 150 | frame 176 | frame 200 | print #log");
  ok("removing an element mid-transition reports transitioncancel, not transitionend",
    out.includes("transitioncancel") && !out.includes("transitionend"), out === "" ? "no output" : out);
  const m = /A: cancel=cancel:(\d+):grow before=(\d+) after=(\d+) runs=(\d+) restart=(\d+) restartRuns=(\d+)/.exec(out);
  ok("removing an element 96 ms into a 400 ms animation cancels it at that time",
    m !== null && Number(m[1]) >= 80 && Number(m[1]) <= 110, out === "" ? "no output" : out);
  ok("a removed animation's values return to the cascade baseline",
    m !== null && Number(m[2]) >= 15 && Number(m[2]) <= 40 && m[3] === "100" && m[4] === "0",
    out === "" ? "no output" : out);
  ok("re-inserting the element restarts the animation",
    m !== null && Number(m[5]) < 30 && m[6] === "1", out === "" ? "no output" : out);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
