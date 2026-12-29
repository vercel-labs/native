// A colour function that names currentColor (color-mix(), light-dark(), relative colour syntax)
// needs the element's own colour, so the declaration is applied after the rest of the cascade.
// It must still keep its place in the cascade (CSS Cascade 5 §6): a later layer, the inline style
// or an !important declaration of the same property wins over it, and a shorthand only keeps the
// longhands nothing later declared. On `color` itself currentColor is the inherited colour (CSS
// Color 4 §4.4), so a later `color: inherit` keeps the parent's colour rather than mixing again.
// A currentColor that arrives through var() is substituted first (CSS Variables 1 §3) and then
// needs the element's colour as much as one written out.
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
body { margin: 0; color: rgb(0, 128, 0); }
div { width: 10px; height: 10px; }
@layer low, high;
@layer low { #layer { color: rgb(255, 0, 0); border-top-color: color-mix(in srgb, currentcolor 50%, white); } }
@layer high { #layer { border-top-color: rgb(0, 0, 255); } }
@layer high { #unlayered { border-top-color: rgb(0, 0, 255); } }
#unlayered { color: rgb(255, 0, 0); border-top-color: color-mix(in srgb, currentcolor 50%, white); }
#inline { color: rgb(255, 0, 0); background-color: color-mix(in srgb, currentcolor 50%, white); }
#imp { color: rgb(255, 0, 0); outline-color: rgb(0, 0, 255) !important; }
#imp { outline-color: color-mix(in srgb, currentcolor 50%, white); }
#short { color: rgb(255, 0, 0); border: 2px solid color-mix(in srgb, currentcolor 50%, white); }
#short { border-left-color: rgb(0, 0, 255); }
#mix { color: color-mix(in srgb, currentcolor 50%, white); }
#mix > div { color: inherit; }
#own { color: rgb(255, 0, 0); border-top-color: color-mix(in srgb, currentcolor 50%, white); }
#own { border-top-color: color-mix(in srgb, currentcolor 50%, black); }
#vars { --c: currentcolor; color: rgb(0, 0, 255); background-color: color-mix(in srgb, var(--c) 50%, white); }
#rel { --c: currentcolor; color: rgb(0, 0, 255); border-top-color: rgb(from var(--c) r g b / 50%); }
#ld { color: rgb(0, 128, 0); background-color: light-dark(currentcolor, currentcolor); }
#varld { --c: light-dark(currentcolor, currentcolor); color: rgb(0, 128, 0); background-color: var(--c); }
</style></head><body>
<div id="layer"></div>
<div id="unlayered"></div>
<div id="inline" style="background-color: rgb(0, 0, 255)"></div>
<div id="imp"></div>
<div id="short"></div>
<div id="mix"><div id="mixchild"></div></div>
<div id="own"></div>
<div id="vars"></div>
<div id="rel"></div>
<div id="ld"></div>
<div id="varld"></div>
<script>
function line(id, prop) {
  console.log("v " + id + " " + prop + " = " + getComputedStyle(document.getElementById(id)).getPropertyValue(prop));
}
line("layer", "border-top-color");
line("unlayered", "border-top-color");
line("inline", "background-color");
line("imp", "outline-color");
line("short", "border-left-color");
line("short", "border-top-color");
line("short", "border-top-width");
line("mix", "color");
line("mixchild", "color");
line("own", "border-top-color");
line("vars", "background-color");
line("rel", "border-top-color");
line("ld", "background-color");
line("varld", "background-color");
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-deferred-currentcolor-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0" } });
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

ok("a later layer's declaration beats a deferred currentColor mix", near(value("layer border-top-color"), [0, 0, 255, 1]),
  value("layer border-top-color"));
ok("an unlayered deferred currentColor mix beats a layered declaration",
  near(value("unlayered border-top-color"), [255, 127.5, 127.5, 1]), value("unlayered border-top-color"));
ok("the inline style beats a deferred currentColor mix", near(value("inline background-color"), [0, 0, 255, 1]),
  value("inline background-color"));
ok("an !important declaration beats a later deferred currentColor mix", near(value("imp outline-color"), [0, 0, 255, 1]),
  value("imp outline-color"));
ok("a longhand declared after a deferred shorthand keeps its value", near(value("short border-left-color"), [0, 0, 255, 1]),
  value("short border-left-color"));
ok("the deferred shorthand still sets the longhands nothing later declared",
  near(value("short border-top-color"), [255, 127.5, 127.5, 1]) && value("short border-top-width") === "2px",
  `${value("short border-top-color")} ${value("short border-top-width")}`);
ok("color: color-mix(currentcolor …) mixes the inherited colour", near(value("mix color"), [127.5, 191.5, 127.5, 1]),
  value("mix color"));
ok("a later color: inherit takes the parent's colour without mixing again",
  near(value("mixchild color"), [127.5, 191.5, 127.5, 1]), value("mixchild color"));
ok("of two deferred declarations the later one wins", near(value("own border-top-color"), [127.5, 0, 0, 1]),
  value("own border-top-color"));
ok("a currentColor from var() in color-mix() resolves against the element's colour",
  near(value("vars background-color"), [127.5, 127.5, 255, 1]), value("vars background-color"));
ok("a currentColor from var() in a relative colour resolves against the element's colour",
  near(value("rel border-top-color"), [0, 0, 255, 0.5]), value("rel border-top-color"));
ok("light-dark(currentcolor, currentcolor) is the element's colour", near(value("ld background-color"), [0, 128, 0, 1]),
  value("ld background-color"));
ok("light-dark(currentcolor, …) from var() is the element's colour", near(value("varld background-color"), [0, 128, 0, 1]),
  value("varld background-color"));

if (failed > 0) {
  console.log(`${failed} failed`);
  process.exit(1);
}
