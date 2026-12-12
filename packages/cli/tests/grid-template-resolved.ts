// The resolved value of a track listing: a grid container that has been laid out reports the
// tracks it used, each one in pixels and implicit tracks included, with the line names that
// separate them (CSS Grid 1 §7.2.6, CSSOM resolved values). An element that isn't a laid-out grid
// container keeps its computed value.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body { margin: 0; font: 16px/1 sans-serif; }
.cell { height: 20px; }

/* A: a flexible track takes the room the fixed ones leave, and the gaps come off first */
.a { display: grid; width: 300px; gap: 10px; grid-template-columns: 100px 1fr 2fr; }

/* B: the line names a template writes read back on the lines they name */
.b { display: grid; width: 200px; grid-template-columns: [a] 50px [b] 50px [c]; }

/* C: a percentage track resolves against the grid's content box */
.c { display: grid; width: 200px; grid-template-columns: 50% 50px; }

/* D: the implicit columns past the explicit grid take grid-auto-columns */
.d { display: grid; width: 300px; grid-template-columns: 60px; grid-auto-columns: 40px; }

/* E: a copy of an auto-fit repeat no item lands in takes no room */
.e { display: grid; width: 300px; grid-template-columns: repeat(auto-fit, 100px); }

/* F: names either side of a repetition print on the one line they share */
.f { display: grid; width: 200px; grid-template-columns: [a] 1px repeat(2, [b] 50px [c]) [d] 3px; }

/* G: a definite height is shared by a fixed row and a flexible one */
.g { display: grid; height: 100px; grid-template-rows: 30px 1fr; }

/* H: with no template the implicit rows are the ones the items made */
.h { display: grid; grid-auto-rows: 20px; }

/* I: an inline-grid reports the tracks it used too */
.i { display: inline-grid; width: 100px; grid-template-columns: 40px 1fr; }

/* J: a subgrid keeps the keyword and its own line names */
.j { display: grid; grid-template-rows: 50px 50px; width: 200px; }
.j > .s { display: grid; grid-template-rows: subgrid [x] [y]; grid-row: 1 / span 2; }

/* K and L: an element that generates no grid box keeps its computed value */
.k { display: block; grid-template-columns: 100px 1fr; }
.l { display: none; grid-template-columns: 100px 1fr; }
</style></head><body>
<div class="a" id="a"><div class="cell"></div></div>
<div class="b" id="b"><div class="cell"></div></div>
<div class="c" id="c"><div class="cell"></div></div>
<div class="d" id="d"><div class="cell"></div><div class="cell"></div>
  <div class="cell" style="grid-column: 3"></div></div>
<div class="e" id="e"><div class="cell"></div><div class="cell"></div></div>
<div class="f" id="f"><div class="cell"></div></div>
<div class="g" id="g"><div class="cell"></div><div class="cell"></div></div>
<div class="h" id="h"><div class="cell"></div><div class="cell"></div></div>
<div class="i" id="i"><div class="cell"></div></div>
<div class="j"><div class="s" id="s"><div class="cell"></div></div></div>
<div class="k" id="k"></div>
<div class="l" id="l"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const cols = (id: string): string => getComputedStyle(document.getElementById(id)!).gridTemplateColumns;
const rows = (id: string): string => getComputedStyle(document.getElementById(id)!).gridTemplateRows;
console.log("a=" + cols("a"));
console.log("b=" + cols("b"));
console.log("c=" + cols("c"));
console.log("d=" + cols("d"));
console.log("e=" + cols("e"));
console.log("f=" + cols("f"));
console.log("g=" + rows("g"));
console.log("h=" + rows("h"));
console.log("i=" + cols("i"));
console.log("sub=" + rows("s"));
console.log("block=" + cols("k"));
console.log("hidden=" + cols("l"));
// The value is a live view of the used tracks: a narrower box makes the flexible tracks smaller.
const a = document.getElementById("a")!;
console.log("before=" + getComputedStyle(a).gridTemplateColumns);
a.style.width = "210px";
console.log("after=" + getComputedStyle(a).gridTemplateColumns);
// An inline declaration reads back as it was written, while the computed style reports the tracks
// the layout used.
a.style.gridTemplateColumns = "50px 1fr";
console.log("inline=" + a.style.gridTemplateColumns);
console.log("inline-used=" + getComputedStyle(a).gridTemplateColumns);
// An element with no box of its own keeps its computed value.
const detached = document.createElement("div");
detached.style.display = "grid";
detached.style.gridTemplateColumns = "100px 1fr";
console.log("detached=" + getComputedStyle(detached).gridTemplateColumns);
`;

const dir = mkdtempSync(join(tmpdir(), "native-grid-template-resolved-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
check("the track listings compile without a warning",
  !/is not supported|unsupported value|unknown property|warning:/.test(`${b.stdout}${b.stderr}`),
  `${b.stdout}${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "out.png") } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const out = `${r.stdout}${r.stderr}`;
const value = (name: string): string => {
  const m = new RegExp(`^${name}=(.*)$`, "m").exec(out);
  return m === null ? `<missing ${name}>` : m[1];
};
const at = (name: string, want: string): void => {
  check(`${name}: ${want}`, value(name) === want, `got ${value(name)}`);
};

at("a", "100px 60px 120px");
at("b", "[a] 50px [b] 50px [c]");
at("c", "100px 50px");
at("d", "60px 40px 40px");
at("e", "100px 100px 0px");
at("f", "[a] 1px [b] 50px [c b] 50px [c d] 3px");
at("g", "30px 70px");
at("h", "20px 20px");
at("i", "40px 60px");
at("sub", "subgrid [x] [y]");
at("block", "100px 1fr");
at("hidden", "100px 1fr");
at("before", "100px 60px 120px");
at("after", "100px 30px 60px");
at("inline", "50px 1fr");
at("inline-used", "50px 150px");
at("detached", "100px 1fr");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
