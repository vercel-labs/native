// A declaration that names currentColor is applied once the cascade has settled the element's
// colour, so its importance has to be recorded there too: CSS Cascade 5 §6.1 puts an important
// declaration over every CSS animation of the value it wins, and the animation engine looks the
// property up in the element's important set. That covers the longhands a deferred shorthand
// expands to, a deferred value that comes out as a CSS-wide keyword, and `color` itself, which
// needs no wait and is applied with the rest of the cascade. A currentColor that arrives through
// var() is substituted first (CSS Variables 1 §3), so it counts the same.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; color: rgb(0, 128, 0); border-top-color: rgb(0, 128, 0); }
div { width: 10px; height: 10px; }
@keyframes paint {
  from { border-top-color: rgb(0, 0, 255); outline-color: rgb(0, 0, 255) }
  to { border-top-color: rgb(0, 0, 255); outline-color: rgb(0, 0, 255) }
}
@keyframes ink { from { color: rgb(0, 0, 255) } to { color: rgb(0, 0, 255) } }
#direct { color: rgb(255, 0, 0); border-top-color: rgb(from currentcolor r g b) !important; animation: paint 1000s forwards; }
#vars { --c: currentcolor; color: rgb(0, 128, 0); border-top-color: rgb(from var(--c) r g b) !important; animation: paint 1000s forwards; }
#short { color: rgb(255, 0, 0); border: 2px solid rgb(from currentcolor r g b) !important; animation: paint 1000s forwards; }
#ink { color: light-dark(currentcolor, currentcolor) !important; animation: ink 1000s forwards; }
#keyword { --k: inherit; border-top-color: var(--k) !important; animation: paint 1000s forwards; }
#loser { color: rgb(255, 0, 0); border-top-color: rgb(from currentcolor r g b); animation: paint 1000s forwards; }
</style></head><body>
<div id="direct"></div>
<div id="vars"></div>
<div id="short"></div>
<div id="ink"></div>
<div id="keyword"></div>
<div id="loser"></div>
<script>
function line(id, prop) {
  console.log("v " + id + " " + prop + " = " + getComputedStyle(document.getElementById(id)).getPropertyValue(prop));
}
line("direct", "border-top-color");
line("vars", "border-top-color");
line("short", "border-top-color");
line("short", "border-top-width");
line("ink", "color");
line("keyword", "border-top-color");
line("loser", "border-top-color");
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-deferred-important-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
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

ok("an !important deferred currentColor beats an animation on its longhand",
  near(value("direct border-top-color"), [255, 0, 0, 1]), value("direct border-top-color"));
ok("an !important deferred currentColor from var() beats an animation",
  near(value("vars border-top-color"), [0, 128, 0, 1]), value("vars border-top-color"));
ok("an !important deferred shorthand beats an animation on the longhands it wins",
  near(value("short border-top-color"), [255, 0, 0, 1]) && value("short border-top-width") === "2px",
  `${value("short border-top-color")} ${value("short border-top-width")}`);
ok("an !important color that names currentColor beats an animation on color",
  near(value("ink color"), [0, 128, 0, 1]), value("ink color"));
ok("an !important value that comes out as a CSS-wide keyword beats an animation",
  near(value("keyword border-top-color"), [0, 128, 0, 1]), value("keyword border-top-color"));
// The other side of the same rule: without !important the animation is the value that shows.
ok("an animation beats a deferred currentColor that isn't important",
  near(value("loser border-top-color"), [0, 0, 255, 1]), value("loser border-top-color"));

if (failed > 0) {
  console.log(`${failed} failed`);
  process.exit(1);
}
