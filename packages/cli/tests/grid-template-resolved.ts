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

/* M: a grid that becomes a block computes its template again, and a grid again uses its tracks */
.m { display: grid; width: 300px; height: 100px; grid-template-columns: 100px 1fr;
     grid-template-rows: 30px 1fr; }

/* N: a detached grid has no used tracks; it reports its computed template until laid out again */
.n { display: grid; width: 300px; grid-template-columns: repeat(auto-fit, 100px); }

/* O to R: with no items every copy of an auto-fit repeat collapses to nothing, its gutters too */
.o { display: grid; width: 300px; grid-template-columns: repeat(auto-fit, 100px); }
.p { display: grid; width: 300px; gap: 10px; grid-template-columns: repeat(auto-fit, 100px); }
.q { display: grid; width: 300px; grid-template-rows: repeat(auto-fit, 40px); }
.r2 { display: grid; width: 300px; grid-template-columns: repeat(auto-fit, minmax(100px, 1fr)); }

/* S and T: auto-fill keeps the empty tracks, whose sizes an empty grid takes as its own room */
.s2 { display: grid; width: 300px; grid-template-columns: repeat(auto-fill, 100px); }
.t2 { display: grid; width: 300px; row-gap: 10px; grid-template-rows: 30px 30px; }

/* Y: an empty grid shares out its box among the tracks an auto-fit repeat leaves behind, not the
   copies that collapse with their gutters */
.y1 { display: grid; width: 300px; grid-template-columns: repeat(auto-fit, 100px) 1fr; }
.y2 { display: grid; width: 300px; gap: 10px; grid-template-columns: repeat(auto-fit, 100px) 1fr; }
.y3 { display: grid; height: 200px; grid-template-rows: repeat(auto-fit, 40px) 1fr; }

/* Z: a box that isn't a grid reads back the names an auto-repeat body ends with */
.z2 { display: block; width: 300px; grid-template-columns: repeat(auto-fill, [a] 50px [b]); }

/* U and X: a box that isn't a grid reads back the template it wrote, repetition and names */
.u2 { display: block; width: 300px; grid-template-columns: repeat(auto-fit, 120px); }
.x2 { display: block; width: 300px; grid-template-columns: [a] 50px [b] 50px [c]; }

/* V and W: a lanes box reports its lane tracks as used, and the stacking axis as computed */
.v2 { display: grid-lanes; width: 300px; grid-template-columns: 50% 50px; }
.w2 { display: grid-lanes; width: 300px; height: 100px; grid-template-rows: 30px 1fr; }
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
<div class="m" id="m"><div class="cell"></div></div>
<div id="nw"><div class="n" id="n"><div class="cell"></div></div></div>
<div class="o" id="o"></div>
<div class="p" id="p"></div>
<div class="q" id="q"></div>
<div class="r2" id="r2"></div>
<div class="s2" id="s2"></div>
<div class="t2" id="t2"></div>
<div class="u2" id="u2"></div>
<div class="x2" id="x2"></div>
<div class="y1" id="y1"></div>
<div class="y2" id="y2"></div>
<div class="y3" id="y3"></div>
<div class="z2" id="z2"></div>
<div class="v2" id="v2"><div class="cell"></div></div>
<div class="w2" id="w2"><div class="cell"></div></div>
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
// A laid-out grid reports the tracks it used. Give the box another display and the template is
// its computed value again; a grid again, and the used tracks are back.
const m = document.getElementById("m")!;
console.log("m.grid-cols=" + getComputedStyle(m).gridTemplateColumns);
console.log("m.grid-rows=" + getComputedStyle(m).gridTemplateRows);
m.style.display = "block";
console.log("m.block-cols=" + getComputedStyle(m).gridTemplateColumns);
console.log("m.block-rows=" + getComputedStyle(m).gridTemplateRows);
m.style.display = "grid";
console.log("m.back-cols=" + getComputedStyle(m).gridTemplateColumns);
// A grid taken out of the page has no used tracks either, and finds them again once it is back.
const n = document.getElementById("n")!;
console.log("n.grid=" + getComputedStyle(n).gridTemplateColumns);
document.getElementById("nw")!.removeChild(n);
console.log("n.detached=" + getComputedStyle(n).gridTemplateColumns);
document.body.appendChild(n);
console.log("n.back=" + getComputedStyle(n).gridTemplateColumns);
// A grid with no items collapses every copy of an auto-fit repeat, and its gutters.
console.log("o.empty=" + cols("o"));
console.log("p.empty-gap=" + cols("p"));
const q = document.getElementById("q")!;
console.log("q.empty-rows=" + getComputedStyle(q).gridTemplateRows + " h=" + q.getBoundingClientRect().height);
console.log("r2.empty-minmax=" + cols("r2"));
// auto-fill keeps the empty tracks, and an empty grid is still as tall as its rows and gutters.
console.log("s2.empty-fill=" + cols("s2"));
const t2 = document.getElementById("t2")!;
console.log("t2.empty-gap=" + getComputedStyle(t2).gridTemplateRows + " h=" + t2.getBoundingClientRect().height);
// A box that isn't a grid container reads back the template it wrote, repetition and names and all.
console.log("u2.block-repeat=" + cols("u2"));
console.log("x2.block-names=" + cols("x2"));
// With no items, an auto-fit repeat's copies collapse before the tracks that stay are sized.
console.log("y1.empty-fr=" + cols("y1"));
console.log("y2.empty-fr-gap=" + cols("y2"));
const y3 = document.getElementById("y3")!;
console.log("y3.empty-fr-rows=" + getComputedStyle(y3).gridTemplateRows + " h=" + y3.getBoundingClientRect().height);
// The names an auto-repeat body ends with are part of the template it reads back.
console.log("z2.block-repeat-names=" + cols("z2"));
// A lanes box reports the used sizes of its lane axis; the axis the items stack along computes.
console.log("v2.lanes-cols=" + cols("v2"));
console.log("v2.lanes-rows=" + rows("v2"));
console.log("w2.lanes-rows=" + rows("w2"));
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
at("m.grid-cols", "100px 200px");
at("m.grid-rows", "30px 70px");
at("m.block-cols", "100px 1fr");
at("m.block-rows", "30px 1fr");
at("m.back-cols", "100px 200px");
at("n.grid", "100px 0px 0px");
at("n.detached", "repeat(auto-fit, 100px)");
at("n.back", "100px 0px 0px");
at("o.empty", "0px 0px 0px");
at("p.empty-gap", "0px 0px");
at("q.empty-rows", "0px h=0");
at("r2.empty-minmax", "0px 0px 0px");
at("s2.empty-fill", "100px 100px 100px");
at("t2.empty-gap", "30px 30px h=70");
at("u2.block-repeat", "repeat(auto-fit, 120px)");
at("x2.block-names", "[a] 50px [b] 50px [c]");
at("y1.empty-fr", "0px 0px 0px 300px");
at("y2.empty-fr-gap", "0px 0px 300px");
at("y3.empty-fr-rows", "0px 0px 0px 0px 0px 200px h=200");
at("z2.block-repeat-names", "repeat(auto-fill, [a] 50px [b])");
at("v2.lanes-cols", "150px 50px");
at("v2.lanes-rows", "none");
at("w2.lanes-rows", "30px 70px");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
