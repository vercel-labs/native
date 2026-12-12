// CSSOM View's scrolling geometry, §6-7: the root element's scrollWidth counts the root box's own
// width, a sideways-lr box scrolls bottom to top, and `scrollIntoView` with `nearest` picks the
// edge of a box longer than its scrollport, without scrolling the document element inside itself.
//   node tests/cssom-view-scroll.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// A root box wider than the viewport is scrolling overflow: scrollWidth reads the box's own width,
// the viewport scrolls right to the far edge, and a nearest line-up of the document element moves
// neither axis — while `block: "end"` still lines the root's bottom up with the viewport's.
const WIDE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
html { margin: 0; padding: 0; width: 1200px; }
body { margin: 0; height: 2000px; background: #eeeeee; }
#out { position: fixed; left: 0; top: 0; background: #ffffff; }
.b { position: fixed; top: 40px; }
#show { left: 0; } #right { left: 100px; } #near0 { left: 200px; } #near9 { left: 300px; } #end { left: 400px; }
</style></head>
<body>
<div id="out">x</div>
<button class="b" id="show">show</button><button class="b" id="right">right</button>
<button class="b" id="near0">near0</button><button class="b" id="near9">near9</button>
<button class="b" id="end">end</button>
<script>
const out = document.getElementById("out");
const root = document.documentElement;
// scrollWidth, clientWidth, scrollX, scrollY
const show = (tag: string): void => {
  out.textContent = tag + " " + Math.round(root.scrollWidth) + " " + Math.round(root.clientWidth) + " " +
    Math.round(window.scrollX) + " " + Math.round(window.scrollY);
};
const on = (id: string, run: () => void): void => {
  document.getElementById(id).addEventListener("click", run);
};
on("show", () => show("read"));
on("right", () => { window.scrollTo(1000, 0); show("right"); });
on("near0", () => { window.scrollTo(0, 0); root.scrollIntoView({ block: "nearest", inline: "nearest" }); show("near0"); });
on("near9", () => { window.scrollTo(0, 900); root.scrollIntoView({ block: "nearest", inline: "nearest" }); show("near9"); });
on("end", () => { window.scrollTo(0, 0); root.scrollIntoView({ block: "end", inline: "start" }); show("end"); });
</script>
</body></html>`;

// A root box narrower than the viewport is no overflow at all, and neither is its own padding: the
// viewport has nothing to scroll right to (CSSOM View 2.2: a box's padding is not scrollable
// overflow, and the box here stops short of the viewport's right edge).
const NARROW = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
html { margin: 0; padding-right: 100px; width: 700px; }
body { margin: 0; height: 2000px; background: #eeeeee; }
#out { position: fixed; left: 0; top: 0; background: #ffffff; }
.b { position: fixed; top: 40px; }
#show { left: 0; } #right { left: 100px; }
</style></head>
<body>
<div id="out">x</div><button class="b" id="show">show</button><button class="b" id="right">right</button>
<script>
const out = document.getElementById("out");
const root = document.documentElement;
const show = (tag: string): void => {
  out.textContent = tag + " " + Math.round(root.scrollWidth) + " " + Math.round(root.clientWidth) + " " +
    Math.round(window.scrollX);
};
document.getElementById("show").addEventListener("click", () => show("read"));
document.getElementById("right").addEventListener("click", () => { window.scrollTo(1000, 0); show("right"); });
</script>
</body></html>`;

// `nearest` on a box longer than its scrollport: one that lies wholly before the scrollport lines
// its far edge up with the scrollport's, and one that only starts past the far edge lines its near
// edge up, so a box is never moved past the part of it already in view (CSSOM View 6.1).
const NEAREST = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; }
#scroller { width: 200px; height: 200px; overflow: scroll; }
#content { width: 1000px; height: 1000px; position: relative; }
#target { position: absolute; left: 50px; top: 50px; width: 400px; height: 400px; background: #00ffff; }
#small { position: absolute; left: 700px; top: 700px; width: 100px; height: 100px; background: #00ff00; }
#out { position: fixed; left: 0; top: 0; background: #ffffff; }
.b { position: fixed; top: 40px; }
#big { left: 0; } #partial { left: 100px; } #visible { left: 200px; }
</style></head>
<body>
<div id="scroller"><div id="content"><div id="target"></div><div id="small"></div></div></div>
<div id="out">x</div>
<button class="b" id="big">big</button><button class="b" id="partial">partial</button>
<button class="b" id="visible">visible</button>
<script>
const out = document.getElementById("out");
const scroller = document.getElementById("scroller");
const target = document.getElementById("target");
const small = document.getElementById("small");
const show = (tag: string): void => {
  out.textContent = tag + " " + Math.round(scroller.scrollLeft) + " " + Math.round(scroller.scrollTop);
};
const on = (id: string, run: () => void): void => {
  document.getElementById(id).addEventListener("click", run);
};
// The target is 400 square in a 200 square scrollport and lies wholly before it: the nearest edges
// are its right and bottom ones, so the minimal scroll lines those up with the scrollport's.
on("big", () => {
  scroller.scrollLeft = target.offsetLeft + target.offsetWidth + 100;
  scroller.scrollTop = target.offsetTop + target.offsetHeight + 100;
  target.scrollIntoView({ block: "nearest", inline: "nearest" });
  show("big");
});
// A box that starts past the scrollport's far edge is out of view whole: its near edge comes into
// line with that edge.
on("partial", () => {
  scroller.scrollTo(0, 0);
  small.scrollIntoView({ block: "nearest", inline: "nearest" });
  show("partial");
});
// A box already inside the scrollport stays put.
on("visible", () => {
  scroller.scrollTo(650, 650);
  small.scrollIntoView({ block: "nearest", inline: "nearest" });
  show("visible");
});
</script>
</body></html>`;

// A sideways-lr box lays its inline axis up the page, so scrollTop reads 0 at its block-end start
// and runs down to minus what it can scroll; a horizontal-tb box is untouched and reads 0 at the
// top and up from there (CSS Writing Modes 4, 3.1; CSSOM View 6).
const SIDEWAYS = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; }
.side { writing-mode: sideways-lr; overflow: scroll; width: 300px; height: 300px; }
.ltr { overflow: scroll; width: 300px; height: 300px; }
.inner { width: 600px; height: 600px; background: #eeeeee; }
#out { position: fixed; left: 0; top: 0; background: #ffffff; }
.b { position: fixed; top: 320px; }
#read { left: 0; } #neg { left: 100px; } #pos { left: 200px; } #ltrpos { left: 300px; } #ltrneg { left: 400px; }
</style></head>
<body>
<div class="side" id="side"><div class="inner"></div></div>
<div class="ltr" id="ltr"><div class="inner"></div></div>
<div id="out">x</div>
<button class="b" id="read">read</button><button class="b" id="neg">neg</button>
<button class="b" id="pos">pos</button><button class="b" id="ltrpos">ltrpos</button>
<button class="b" id="ltrneg">ltrneg</button>
<script>
const out = document.getElementById("out");
const side = document.getElementById("side");
const ltr = document.getElementById("ltr");
// side's scrollTop, ltr's scrollTop
const show = (tag: string): void => {
  out.textContent = tag + " " + Math.round(side.scrollTop) + " " + Math.round(ltr.scrollTop);
};
const on = (id: string, run: () => void): void => {
  document.getElementById(id).addEventListener("click", run);
};
on("read", () => show("read"));
on("neg", () => { side.scrollTop = -100; show("neg"); });
on("pos", () => { side.scrollTop = 100; show("pos"); });
on("ltrpos", () => { ltr.scrollTop = 100; show("ltrpos"); });
on("ltrneg", () => { ltr.scrollTop = -100; show("ltrneg"); });
</script>
</body></html>`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function build(name: string, html: string): string {
  const dir = mkdtempSync(join(tmpdir(), `native-cssom-view-${name}-`));
  writeFileSync(join(dir, "index.html"), html);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build of ${name} failed\n${b.stderr}`);
  return exe;
}

function run(exe: string, steps: string): string[] {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  return r.stdout.split("\n").slice(0, -1);
}

function expect(name: string, got: string[], want: string[]): void {
  check(`${name}: ran ${want.length} steps`, got.length === want.length, `got ${JSON.stringify(got)}`);
  for (let i = 0; i < Math.min(got.length, want.length); i++) {
    check(want[i], got[i] === want[i], `got ${JSON.stringify(got[i])}`);
  }
}

// The root box's own width is the viewport's scrolling area, and its nearest line-up is a no-op.
expect("a root box wider than the viewport", run(build("wide", WIDE), [
  "frame 16", "click #show", "print #out",        // scrollWidth is the root box's 1200
  "click #right", "print #out",                   // the viewport scrolls right to 400
  "click #near0", "print #out",                   // nearest moves neither axis at the top
  "click #near9", "print #out",                   // nor with the page scrolled down
  "click #end", "print #out",                     // end still lines the root up with the viewport
].join(" | ")), [
  "read 1200 800 0 0",
  "right 1200 800 400 0",
  "near0 1200 800 0 0",
  "near9 1200 800 0 900",
  "end 1200 800 0 1400",
]);

// A root box that stops short of the viewport, padding included, has nothing to scroll right to.
expect("a root box inside the viewport", run(build("narrow", NARROW), [
  "frame 16", "click #show", "print #out",
  "click #right", "print #out",
].join(" | ")), [
  "read 800 800 0",
  "right 800 800 0",
]);

expect("nearest on targets larger than the scrollport", run(build("nearest", NEAREST), [
  "frame 16",
  "click #big", "print #out",
  "click #partial", "print #out",
  "click #visible", "print #out",
].join(" | ")), [
  "big 250 250",
  "partial 600 600",
  "visible 650 650",
]);

expect("a sideways-lr box scrolls bottom to top", run(build("sideways", SIDEWAYS), [
  "frame 16",
  "click #read", "print #out",
  "click #neg", "print #out",
  "click #ltrpos", "print #out",
  "click #ltrneg", "print #out",
  "click #pos", "print #out",
].join(" | ")), [
  "read 0 0",
  "neg -100 0",
  "ltrpos -100 100",
  "ltrneg -100 0",
  "pos 0 0",
]);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
