// A window's resizability and content size limits, read from the markup and changed while the
// page runs: the setup window that becomes the main workspace stops being resizable, and the
// next resizeTo() the page makes lands within the limits it set. `(resizable)` follows the
// window, as the media feature does in a browser.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-window-constraints-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=400, height=300, min-width=200, min-height=100, max-width=600, max-height=450, resizable=no">
<title>Window constraints</title></head>
<body><p id="log">-</p>
<button id="on">on</button><button id="max">max</button><button id="open">open</button>
<button id="min">min</button><button id="off">off</button><button id="full">full</button>
<script type="module" src="app.ts"></script></body></html>
`);
writeFileSync(join(dir, "app.ts"), `const log = document.getElementById("log")!;
const lines: string[] = [];
function note(s: string): void { lines.push(s); log.textContent = lines.join("|"); }
function state(): string {
  return String(window.resizable) + " " + String(window.minWidth) + "x" + String(window.minHeight) +
    " " + String(window.maxWidth) + "x" + String(window.maxHeight) +
    " mq=" + String(matchMedia("(resizable)").matches) +
    // The content size the page lays out at. A non-resizable window is framed with its own
    // non-client metrics, so it has to match the size the markup named, not a resizable frame's.
    " inner=" + String(window.innerWidth) + "x" + String(window.innerHeight);
}
function frame(): string {
  return String(window.outerWidth) + "x" + String(window.outerHeight);
}
window.addEventListener("resize", () => note("resize " + frame()));
note("start " + state());
// The setup window hands over to the workspace window: it becomes resizable.
document.getElementById("on")!.addEventListener("click", () => {
  window.resizable = true;
  note("on " + state());
});
// A resize the page asks for is clamped to the limits the markup named.
document.getElementById("max")!.addEventListener("click", () => {
  window.resizeTo(900, 700);
  note("max " + frame());
});
// The limits themselves change at run time, each one alone: width 500, height unset.
document.getElementById("open")!.addEventListener("click", () => {
  window.maxWidth = 500;
  window.maxHeight = 0;
  window.resizeTo(700, 800);
  note("open " + frame());
});
document.getElementById("min")!.addEventListener("click", () => {
  window.resizeTo(100, 50);
  note("min " + frame());
});
document.getElementById("off")!.addEventListener("click", () => {
  window.resizable = false;
  note("off " + state());
});
// Fullscreen and back must restore the frame the page set: a window the page made
// non-resizable is still non-resizable after it leaves fullscreen.
document.getElementById("full")!.addEventListener("click", () => {
  const back = () => note("full " + state());
  try {
    Promise.resolve(document.documentElement.requestFullscreen())
      .then(() => document.exitFullscreen()).catch(() => {}).then(back);
  } catch {
    back();
  }
});
`);

const exe = join(dir, "window-constraints");
const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (built.status !== 0) {
  console.error(built.stderr);
  console.log("FAIL the app builds");
  process.exit(1);
}
ok("the app builds", true);

const steps = "wait 10 | click #on | click #max | click #open | click #min | click #off | click #full | wait 100 | print #log";
const ran = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
if (ran.status !== 0) {
  console.error(ran.stderr);
  console.log("FAIL the headless run exits 0");
  process.exit(1);
}
const log = ran.stdout.trim();
const lines = log.split("|");
ok("the markup's limits are the window's at start", lines[0] === "start false 200x100 600x450 mq=false inner=400x300", log);
ok("the window becomes resizable at run time", lines[1] === "on true 200x100 600x450 mq=true inner=400x300", log);
ok("resizeTo() clamps to the maximum size", lines[2] === "max 600x450", log);
ok("the clamped resize fires resize with the size it landed on", lines[3] === "resize 600x450", log);
ok("the page lifts one limit and keeps the other", lines[4] === "open 500x800", log);
ok("the second clamped resize fires resize too", lines[5] === "resize 500x800", log);
ok("resizeTo() clamps to the minimum size", lines[6] === "min 200x100", log);
ok("the last clamped resize fires resize", lines[7] === "resize 200x100", log);
ok("the window stops being resizable, and (resizable) says so", lines[8] === "off false 200x100 500x0 mq=false inner=200x100", log);
ok("leaving fullscreen keeps the window non-resizable", lines[9] === "full false 200x100 500x0 mq=false inner=200x100", log);

process.exitCode = failed > 0 ? 1 : 0;
if (failed > 0) console.error(`${failed} check(s) failed`);
