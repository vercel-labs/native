// A declaration that names currentColor keeps the text that named it, so a property inherited
// from a child resolves the colour against the child's own. That text belongs to one longhand: a
// shorthand's colour is one component of its value, and the width and style it also set are not
// that component. A child that inherits `border-top-width` must get the width the parent computed,
// whether the parent's shorthand was written out or came through var(), rather than re-reading the
// whole `7px solid color-mix(…)` value as a width.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; color: rgb(0, 128, 0); }
div { width: 10px; height: 10px; }
#lit { color: rgb(255, 0, 0); border: 7px solid color-mix(in srgb, currentcolor 50%, white); }
#litw { border-top-width: inherit; border-top-style: inherit; }
#lits { border-top-style: inherit; }
#litc { border-top-color: inherit; color: rgb(255, 0, 0); }
#vars { color: rgb(255, 0, 0); --w: 13px; --s: dashed; border: var(--w) var(--s) color-mix(in srgb, currentcolor 50%, white); }
#varsw { border-top-width: inherit; border-top-style: inherit; }
#varss { border-top-style: inherit; }
#varsc { border-top-color: inherit; color: rgb(255, 0, 0); }
#side { color: rgb(255, 0, 0); border-top: 9px double color-mix(in srgb, currentcolor 50%, white); }
#sideall { border: inherit; }
</style></head><body>
<div id="lit"><div id="litw"></div><div id="lits"></div><div id="litc"></div></div>
<div id="vars"><div id="varsw"></div><div id="varss"></div><div id="varsc"></div></div>
<div id="side"><div id="sideall"></div></div>
<script>
function line(id, prop) {
  console.log("v " + id + " " + prop + " = " + getComputedStyle(document.getElementById(id)).getPropertyValue(prop));
}
line("litw", "border-top-width");
line("litw", "border-top-style");
line("lits", "border-top-style");
line("litc", "border-top-color");
line("varsw", "border-top-width");
line("varsw", "border-top-style");
line("varss", "border-top-style");
line("varsc", "border-top-color");
line("sideall", "border-top-width");
line("sideall", "border-top-style");
line("sideall", "border-top-color");
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-deferred-inherit-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 0" };
delete env.NATIVE_SNAPSHOT;
const run = spawnSync(exe, [], { encoding: "utf8", env });
if (run.status !== 0) throw new Error(`render failed\n${run.stderr}`);

const values = new Map<string, string>();
for (const l of run.stdout.split("\n")) {
  const m = /^v (\S+ \S+) = (.*)$/.exec(l);
  if (m !== null) values.set(m[1], m[2].trim());
}
function value(key: string): string {
  return values.get(key) ?? "<missing>";
}

/** The sRGB channels (0-255) and alpha of a computed colour, in either serialization. */
function channels(text: string): number[] | null {
  let m = /^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(text);
  if (m !== null) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  m = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(text);
  if (m !== null) return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255, m[4] === undefined ? 1 : Number(m[4])];
  return null;
}
function near(text: string, want: number[]): boolean {
  const c = channels(text);
  if (c === null) return false;
  for (let i = 0; i < 3; i++) if (Math.abs(c[i] - want[i]) > 1.5) return false;
  return Math.abs(c[3] - want[3]) < 0.01;
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

// A border's computed width is 0 while its style is none, so the width comes with the style.
ok("a width inherited from a currentColor shorthand keeps its length",
  value("litw border-top-width") === "7px" && value("litw border-top-style") === "solid",
  `${value("litw border-top-width")} ${value("litw border-top-style")}`);
ok("a style inherited from a currentColor shorthand keeps its keyword",
  value("lits border-top-style") === "solid", value("lits border-top-style"));
ok("a colour inherited from a currentColor shorthand resolves against the child",
  near(value("litc border-top-color"), [255, 127.5, 127.5, 1]), value("litc border-top-color"));
ok("a width inherited from a var() shorthand keeps its length",
  value("varsw border-top-width") === "13px" && value("varsw border-top-style") === "dashed",
  `${value("varsw border-top-width")} ${value("varsw border-top-style")}`);
ok("a style inherited from a var() shorthand keeps its keyword",
  value("varss border-top-style") === "dashed", value("varss border-top-style"));
ok("a colour inherited from a var() shorthand resolves against the child",
  near(value("varsc border-top-color"), [255, 127.5, 127.5, 1]), value("varsc border-top-color"));
ok("border: inherit copies the parent's side, colour included",
  value("sideall border-top-width") === "9px" && value("sideall border-top-style") === "double" &&
    near(value("sideall border-top-color"), [255, 127.5, 127.5, 1]),
  `${value("sideall border-top-width")} ${value("sideall border-top-style")} ${value("sideall border-top-color")}`);

if (failed > 0) {
  console.log(`${failed} failed`);
  process.exit(1);
}
