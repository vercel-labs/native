// Container size queries: which container a condition selects, and how its value is read.
//   `node tests/scratch.ts node tests/container-query-evaluation.ts`
//
// The parts cover CSS Conditional 5 §5.4 (the query container is the nearest ancestor that answers
// every feature of the condition) and §6.1 (a size feature reads the container's content box on the
// axis it names, with relative units resolved against the container's computed style).

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=600, height=400"><style>
html { font-size: 10px; line-height: 2; }
body { margin: 0; font-size: 10px; }
.q { width: 10px; height: 10px; }

/* A logical feature reads the axis the container's own writing mode puts it on: inline-size is
   the width of a horizontal container and the height of a vertical one, block-size the other way
   round. width and height stay physical in both. The .e rules name the size the container has on
   the other axis, so they must not apply. */
#wm { container-type: size; width: 500px; height: 300px; }
@container (inline-size = 500px) { #wm .a { width: 41px; } }
@container (block-size = 300px) { #wm .b { height: 41px; } }
@container (width = 500px) { #wm .c { width: 43px; } }
@container (height = 300px) { #wm .d { height: 43px; } }
@container (inline-size = 300px) { #wm .e { width: 91px; } }

#wmv { container-type: size; writing-mode: vertical-rl; width: 500px; height: 300px; }
@container (inline-size = 300px) { #wmv .a { width: 44px; } }
@container (block-size = 500px) { #wmv .b { height: 44px; } }
@container (width = 500px) { #wmv .c { height: 45px; } }
@container (height = 300px) { #wmv .d { width: 45px; } }
@container (inline-size = 500px) { #wmv .e { width: 92px; } }

/* The nearest container that answers the axis. The inline-size box writes vertically, so it
   contains the physical height axis and answers a height query; a width query passes it by for
   the size container above, the only one that contains the physical width axis there. */
#outer { container-type: size; width: 400px; height: 200px; }
#inner { container-type: inline-size; writing-mode: vertical-rl; width: 300px; height: 50px; }
@container (height = 50px) { #outer .h { width: 46px; } }
@container (height = 200px) { #outer .h { height: 46px; } }
@container (width = 400px) { #outer .w { width: 47px; } }
@container (width = 300px) { #outer .w { height: 47px; } }

/* A relative length in a condition resolves against the container's computed style: its font
   size, its line height, the root's, and its own content box. */
#len { container-type: inline-size; width: 200px; font-size: 10px; line-height: 5; }
@container (width = calc(100px + 10rem)) { #len .a { width: 48px; } }
@container (width = calc(1em + 190px)) { #len .b { width: 49px; } }
@container (width = 4lh) { #len .c { width: 50px; } }
@container (width = 10rlh) { #len .d { width: 51px; } }
@container (width = 100cqw) { #len .e { width: 52px; } }
@container (width = 100cqi) { #len .f { width: 53px; } }
@container (width >= 1ex) { #len .g { height: 48px; } }
@container (width >= 1ch) { #len .g { padding-left: 1px; } }

/* A ch is the "0" glyph's own advance, measured in the absence of shaping: the tracking below is
   laid out between characters and never enters the unit. 20ch of the 10px font clears the 200px
   width, while one ch per 1000px of tracking would put the threshold far above it. */
#ls { container-type: inline-size; width: 200px; font-size: 10px; letter-spacing: 1000px; }
@container (width >= 20ch) { #ls .a { width: 60px; } }

/* A cq unit inside calc() reads the same physical box a bare one does. */
#cql { container-type: inline-size; width: 200px; }
@container (width = calc(75cqw + 50px)) { #cql .a { width: 63px; } }

/* A cq unit inside calc() keeps cqw and cqh on the container's width and height in a vertical
   writing mode, where cqi and cqb are the ones that swap: 500 wide and 300 tall, so cqw is 500 and
   cqi 300. The .c rule names the height with cqi. */
#cqv { container-type: size; writing-mode: vertical-rl; width: 500px; height: 300px; }
@container (width = calc(75cqw + 125px)) { #cqv .a { width: 61px; } }
@container (height = calc(75cqh + 75px)) { #cqv .b { height: 62px; } }
@container (height = calc(50cqi + 150px)) { #cqv .c { height: 93px; } }

/* The viewport units, including the block and inline ones the writing mode swaps: on the vertical
   container vi is the viewport's height and vb its width. */
#vp { container-type: size; width: 300px; height: 100px; }
@container (width = 50vw) { #vp .a { width: 54px; } }
@container (height = 25vh) { #vp .b { width: 55px; } }
@container (width = 50vi) { #vp .c { width: 56px; } }
@container (height = 25vb) { #vp .d { width: 57px; } }
#vpv { container-type: size; writing-mode: vertical-rl; width: 200px; height: 300px; }
@container (width = 50vi) { #vpv .a { width: 58px; } }
@container (height = 50vb) { #vpv .b { width: 59px; } }

/* Changing the container's writing mode re-evaluates the logical features on its descendants. */
#switch { container-type: size; width: 500px; height: 300px; }
#sw { color: rgb(0, 0, 255); }
@container (inline-size = 500px) { #sw { color: rgb(255, 0, 0); } }
@container (inline-size = 300px) { #sw { color: rgb(0, 128, 0); } }
</style></head><body>
<div id="wm"><div class="q a" id="wm-a"></div><div class="q b" id="wm-b"></div>
  <div class="q c" id="wm-c"></div><div class="q d" id="wm-d"></div><div class="q e" id="wm-e"></div></div>
<div id="wmv"><div class="q a" id="wmv-a"></div><div class="q b" id="wmv-b"></div>
  <div class="q c" id="wmv-c"></div><div class="q d" id="wmv-d"></div><div class="q e" id="wmv-e"></div></div>
<div id="outer"><div id="inner"><div class="q h" id="in-h"></div><div class="q w" id="in-w"></div></div></div>
<div id="len"><div class="q a" id="len-a"></div><div class="q b" id="len-b"></div>
  <div class="q c" id="len-c"></div><div class="q d" id="len-d"></div><div class="q e" id="len-e"></div>
  <div class="q f" id="len-f"></div><div class="q g" id="len-g"></div></div>
<div id="ls"><div class="q a" id="ls-a"></div></div>
<div id="cql"><div class="q a" id="cql-a"></div></div>
<div id="cqv"><div class="q a" id="cqv-a"></div><div class="q b" id="cqv-b"></div>
  <div class="q c" id="cqv-c"></div></div>
<div id="vp"><div class="q a" id="vp-a"></div><div class="q b" id="vp-b"></div>
  <div class="q c" id="vp-c"></div><div class="q d" id="vp-d"></div></div>
<div id="vpv"><div class="q a" id="vpv-a"></div><div class="q b" id="vpv-b"></div></div>
<div id="switch"><div id="sw">switch</div></div>
<script type="module">
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    const log = (name, value) => { console.log(name + " " + value); };
    const size = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return r.width + "x" + r.height;
    };
    log("horizontal logical", size("#wm-a") + " " + size("#wm-b") + " " + size("#wm-c") + " " +
      size("#wm-d") + " " + size("#wm-e"));
    log("vertical logical", size("#wmv-a") + " " + size("#wmv-b") + " " + size("#wmv-c") + " " +
      size("#wmv-d") + " " + size("#wmv-e"));
    log("nearest height", size("#in-h"));
    log("nearest width", size("#in-w"));
    log("lengths", size("#len-a") + " " + size("#len-b") + " " + size("#len-c") + " " +
      size("#len-d") + " " + size("#len-e") + " " + size("#len-f"));
    const g = getComputedStyle(document.querySelector("#len-g"), "");
    log("font relative", size("#len-g") + " " + g.paddingLeft);
    log("ch tracking", size("#ls-a"));
    log("cq units in calc", size("#cql-a"));
    log("vertical cq units", size("#cqv-a") + " " + size("#cqv-b") + " " + size("#cqv-c"));
    log("viewport horizontal", size("#vp-a") + " " + size("#vp-b") + " " + size("#vp-c") + " " +
      size("#vp-d"));
    log("viewport vertical", size("#vpv-a") + " " + size("#vpv-b"));
    const sw = document.querySelector("#sw");
    log("writing mode before", getComputedStyle(sw, "").color);
    document.querySelector("#switch").style.writingMode = "vertical-rl";
    log("writing mode after", getComputedStyle(sw, "").color);
  });
});
</script>
</body></html>`;

const EXPECTED_LOG = [
  // inline-size is the width here and block-size the height, the physical features read the same
  // sizes, and the .e rule names the size the container has on the other axis.
  "horizontal logical 41x10 10x41 43x10 10x43 10x10",
  // The vertical container swaps them: inline-size is its height and block-size its width.
  "vertical logical 44x10 10x44 10x45 45x10 10x10",
  // The height query stops at the nearer inline-size container (50), so the 200px rule above it
  // doesn't apply; the width query passes that container and finds the size container (400).
  "nearest height 46x10",
  "nearest width 47x10",
  // calc() with rem and em, lh, rlh, cqw and cqi all measure the container.
  "lengths 48x10 49x10 50x10 51x10 52x10 53x10",
  // An ex and a ch resolve against the container's font instead of leaving the query unknown.
  "font relative 11x48 1px",
  // The 1000px letter spacing stays out of the ch: 20ch is a fifth of the 200px width, not 20000px.
  "ch tracking 60x10",
  // A bare cq unit and the same unit inside calc() read the same box.
  "cq units in calc 63x10",
  // A vertical container keeps cqw and cqh on its width (500) and height (300), and cqi on its
  // inline size, which is the height there.
  "vertical cq units 61x10 10x62 10x93",
  "viewport horizontal 54x10 55x10 56x10 57x10",
  "viewport vertical 58x10 59x10",
  // The container writes horizontally until script changes it: inline-size is its width (500)
  // before, and its height (300) after.
  "writing mode before rgb(255, 0, 0)",
  "writing mode after rgb(0, 128, 0)",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-container-eval-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame | frame" },
});
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
check(`log lines (${EXPECTED_LOG.length})`, got.length === EXPECTED_LOG.length,
  `got ${got.length}: ${JSON.stringify(got.slice(EXPECTED_LOG.length))}`);
const n = Math.min(got.length, EXPECTED_LOG.length);
for (let i = 0; i < n; i++) check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
