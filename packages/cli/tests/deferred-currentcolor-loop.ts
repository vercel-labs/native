// A declaration that names currentColor is replayed after the cascade, and a replay can hold a
// declaration back again (a var() that comes out as `inherit` under a parent whose own value still
// names the colour). The replay must end: a value that keeps naming the same unresolved text may
// not go round forever, or a page's style pass never finishes. CSS Cascade 5 §6 only ever asks for
// the declaration's own place in the cascade, so a bounded number of passes is enough.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// A parent whose shorthand names currentColor, and children that inherit longhands of it: the
// parent keeps the colour unresolved, so each child's inherited value waits for its own colour.
const SHORT = `border: 7px solid color-mix(in srgb, currentcolor 50%, white)`;
// A custom property that refers to itself, and one that points at a currentColor: both are the
// values a replay could keep handing back.
const CYCLES = `--x: var(--y); --y: var(--x); --c: currentcolor; --d: var(--c)`;
const DEEP = 64;
// The inherited longhand of a shorthand, down a chain: each link inherits the unresolved colour.
const EM = 16;
let emOpen = "";
let emClose = "";
for (let i = 0; i < EM; i++) {
  emOpen += `<div class="deep2" id="em${i}">`;
  emClose = `</div>` + emClose;
}
let deepOpen = "";
let deepClose = "";
for (let i = 0; i < DEEP; i++) {
  deepOpen += `<div class="deep" id="deep${i}">`;
  deepClose = `</div>` + deepClose;
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; color: rgb(0, 128, 0); }
div { width: 10px; height: 10px; }
#short { color: rgb(255, 0, 0); ${SHORT}; }
#short > .c { border-top-color: inherit; border-top-width: inherit; border-top-style: inherit; }
#short > .all { all: inherit; }
.deep { color: rgb(255, 0, 0); ${SHORT}; border-top-color: inherit; }
#root { color: rgb(255, 0, 0); ${SHORT}; }
#cycle { color: rgb(0, 0, 255); ${CYCLES}; border-top-color: color-mix(in srgb, var(--x, currentcolor) 50%, white); }
#cyclechild { border-top-color: inherit; color: rgb(0, 0, 255); }
#keyword { --k: inherit; border-top-color: var(--k); }
#keyword > .c { border-top-color: inherit; }
/* The reported shape: a shorthand whose colour longhand is inherited. The parent keeps the mix
   unresolved, so the child's inherited value waits for the child's own colour too. */
#em { color: rgb(255, 0, 0); text-emphasis: filled color-mix(in srgb, currentcolor 50%, white); }
#em > .c { text-emphasis-color: inherit; }
#emchain { color: rgb(255, 0, 0); text-emphasis: filled color-mix(in srgb, currentcolor 50%, white); }
#emchain .deep2 { text-emphasis-color: inherit; }
</style></head><body>
<div id="short"><div class="c" id="c"></div><div class="all" id="all"></div></div>
<div id="root">${deepOpen}${deepClose}</div>
<div id="cycle"><div id="cyclechild"></div></div>
<div id="keyword"><div class="c" id="kwc"></div></div>
<div id="em"><div class="c" id="emc"></div></div>
<div id="emchain">${emOpen}<div id="emdeep"></div>${emClose}</div>
<script>
function line(id, prop) {
  console.log("v " + id + " " + prop + " = " + getComputedStyle(document.getElementById(id)).getPropertyValue(prop));
}
line("c", "border-top-width");
line("c", "border-top-style");
line("c", "border-top-color");
line("deep${DEEP - 1}", "border-top-color");
line("cyclechild", "border-top-color");
line("kwc", "border-top-color");
line("emc", "text-emphasis-color");
line("em${EM - 1}", "text-emphasis-color");
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-deferred-loop-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 0" };
delete env.NATIVE_SNAPSHOT;
// A style pass that never ends must fail here rather than hang the suite.
const started = Date.now();
const run = spawnSync(exe, [], { encoding: "utf8", env, timeout: 30000, killSignal: "SIGKILL" });
const elapsedMs = Date.now() - started;

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

if (run.error !== undefined || run.status !== 0) {
  ok("the style pass finishes", false, run.error !== undefined ? String(run.error.message) : `render failed\n${run.stderr}`);
  console.log(`${failed} failed`);
  process.exit(1);
}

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

ok("a longhand inherited from a currentColor shorthand renders", value("c border-top-width") === "7px" &&
  value("c border-top-style") === "solid" && near(value("c border-top-color"), [255, 127.5, 127.5, 1]),
  `${value("c border-top-width")} ${value("c border-top-style")} ${value("c border-top-color")}`);
ok(`a ${DEEP}-deep chain of inherited currentColor shorthands renders`,
  near(value(`deep${DEEP - 1} border-top-color`), [255, 127.5, 127.5, 1]), value(`deep${DEEP - 1} border-top-color`));
ok("a custom property that names itself settles instead of replaying",
  near(value("cyclechild border-top-color"), [127.5, 127.5, 255, 1]), value("cyclechild border-top-color"));
ok("a value that comes out as `inherit` over an unresolved parent text settles",
  near(value("kwc border-top-color"), [0, 128, 0, 1]), value("kwc border-top-color"));
ok("an inherited colour longhand of a shorthand resolves for the child",
  near(value("emc text-emphasis-color"), [255, 127.5, 127.5, 1]), value("emc text-emphasis-color"));
ok(`an ${EM}-deep chain of that inherited longhand renders`,
  near(value(`em${EM - 1} text-emphasis-color`), [255, 127.5, 127.5, 1]), value(`em${EM - 1} text-emphasis-color`));
ok("the pass stays well under the render timeout", elapsedMs < 20000, `${elapsedMs} ms`);

if (failed > 0) {
  console.log(`${failed} failed`);
  process.exit(1);
}
