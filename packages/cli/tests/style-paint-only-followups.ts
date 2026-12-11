// Two corners of the paint-only restyle path (see style-paint-only.ts). A write that only repaints
// the element's box restyles it alone, unless a rule can see the write from somewhere else: a
// descendant selector that tests the attribute on an ancestor compound ([style] > span) sees one,
// so the write must take the ordinary subtree path. And a transform that path resolves is a layout
// input of its ancestors — a scroll container measures its scrollable overflow over the box's
// transformed reach — so the element's new values must reach noteLayoutInputs and ask for a pass.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${cond(detail)}`);
}
function cond(detail: string): string {
  return detail === "" ? "" : ` — ${detail}`;
}

function build(page: string, script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "native-paint-only-2-"));
  writeFileSync(join(dir, "index.html"), page);
  writeFileSync(join(dir, "app.ts"), script);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
  return exe;
}

function run(exe: string, steps: string): string {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  return r.stdout + r.stderr;
}

// (1) The element gets no style attribute until the write: a rule that tests one on the ancestor
// compound starts matching then, and the descendant's colour has to follow.
const ATTR_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=240, height=120"><style>
html, body { margin: 0; background: #ffffff; }
#d > span { color: rgb(255, 0, 0); }
#d[style] > span { color: rgb(0, 128, 0); }
</style></head><body><div id="d"><span id="s">x</span></div>
<script type="module" src="app.ts"></script></body></html>`;

const ATTR_SCRIPT = `
const d = document.getElementById("d")!;
const s = document.getElementById("s")!;
let n = 0;
function tick(): void {
  n++;
  const before = getComputedStyle(s).color;
  if (n === 1) d.style.opacity = "0.5";
  const after = getComputedStyle(s).color;
  console.log("t" + n + " " + before + " -> " + after);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

// The first tick reads the colour before the write (the selector without [style]) and again after
// it; every later tick reads the colour the write left.
const attrLines = run(build(ATTR_PAGE, ATTR_SCRIPT), "frame 10 | frame 20 | frame 30")
  .split("\n").filter((l) => /^t\d+ rgb/.test(l));
check("without the attribute the descendant matches the ancestor selector",
  attrLines.length >= 3 && /^t1 rgb\(255, 0, 0\) -> /.test(attrLines[0]), attrLines.join(" | "));
check("a paint-only write that creates [style] on an ancestor restyles the descendants it now matches",
  attrLines.length >= 3 && / -> rgb\(0, 128, 0\)$/.test(attrLines[0]) &&
    /^t\d+ rgb\(0, 128, 0\) -> rgb\(0, 128, 0\)$/.test(attrLines[attrLines.length - 1]),
  attrLines.join(" | "));

// (2) A transform the paint-only path resolves has to reach the layout inputs: an ancestor reads
// the reach it paints at when it measures its scrollable overflow.
const SCROLL_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=200"><style>
html, body { margin: 0; background: #ffffff; }
#pane { position: absolute; left: 0; top: 0; width: 200px; height: 100px; overflow: auto; }
#c { width: 50px; height: 50px; background: #000000; transform: translateX(0px); }
</style></head><body><div id="pane"><div id="c"></div></div>
<script type="module" src="app.ts"></script></body></html>`;

const SCROLL_SCRIPT = `
const pane = document.getElementById("pane")!;
const c = document.getElementById("c")!;
let n = 0;
function tick(): void {
  n++;
  if (n === 2) c.style.transform = "translateX(300px)";
  console.log("s" + n + "=" + pane.scrollWidth);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const widths = run(build(SCROLL_PAGE, SCROLL_SCRIPT), "frame 10 | frame 20 | frame 30 | frame 40")
  .split("\n").map((l) => /^s(\d+)=(\d+)$/.exec(l)).filter((m) => m !== null);
const last = widths.length === 0 ? 0 : Number(widths[widths.length - 1]![2]);
check("the pane's scroll extent follows a transform the paint-only path resolved",
  last >= 340, `scrollWidth ${last} (want 350: the 50px box moved 300px, in a 200px pane)`);

// (3) A runtime sheet's selectors are not in the compiled index: a rule it adds that tests
// [style] on the ancestor compound is still a rule the write can move.
const RUNTIME_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=240, height=120"><style>
html, body { margin: 0; background: #ffffff; }
#d > span { color: rgb(255, 0, 0); }
</style></head><body><div id="d"><span id="s">x</span></div>
<script type="module" src="app.ts"></script></body></html>`;

const RUNTIME_SCRIPT = `
const d = document.getElementById("d")!;
const s = document.getElementById("s")!;
const sheet = document.createElement("style");
sheet.textContent = "#d[style] > span { color: rgb(0, 128, 0) }";
document.head.appendChild(sheet);
let n = 0;
function tick(): void {
  n++;
  const before = getComputedStyle(s).color;
  if (n === 1) d.style.opacity = "0.5";
  const after = getComputedStyle(s).color;
  console.log("r" + n + " " + before + " -> " + after);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const runtimeLines = run(build(RUNTIME_PAGE, RUNTIME_SCRIPT), "frame 10 | frame 20 | frame 30")
  .split("\n").filter((l) => /^r\d+ rgb/.test(l));
check("a rule a runtime sheet adds sees the write too",
  runtimeLines.length >= 3 && / -> rgb\(0, 128, 0\)$/.test(runtimeLines[0]) &&
    /^r\d+ rgb\(0, 128, 0\) -> rgb\(0, 128, 0\)$/.test(runtimeLines[runtimeLines.length - 1]),
  runtimeLines.join(" | "));

// (4) `:has([style])` on a subject looks down: a write that creates the attribute below it
// changes what the subject matches, and its descendants inherit the new value.
const HAS_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=240, height=120"><style>
html, body { margin: 0; background: #ffffff; }
#w { color: rgb(255, 0, 0); }
#w:has([style]) { color: rgb(0, 128, 0); }
</style></head><body><div id="w"><span id="s">x</span></div>
<script type="module" src="app.ts"></script></body></html>`;

const HAS_SCRIPT = `
const s = document.getElementById("s")!;
let n = 0;
function tick(): void {
  n++;
  const before = getComputedStyle(s).color;
  if (n === 1) s.style.opacity = "0.5";
  const after = getComputedStyle(s).color;
  console.log("h" + n + " " + before + " -> " + after);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const hasLines = run(build(HAS_PAGE, HAS_SCRIPT), "frame 10 | frame 20 | frame 30")
  .split("\n").filter((l) => /^h\d+ rgb/.test(l));
check("a :has([style]) subject sees the attribute a write creates below it",
  hasLines.length >= 3 && /^h1 rgb\(255, 0, 0\) -> /.test(hasLines[0]) &&
    /^h\d+ rgb\(0, 128, 0\) -> rgb\(0, 128, 0\)$/.test(hasLines[hasLines.length - 1]),
  hasLines.join(" | "));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
