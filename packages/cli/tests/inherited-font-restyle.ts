// A per-frame inline style write on a line of text: font-size, letter-spacing, font-variation
// settings and colour, the way a lyric animation rewrites its lines. The line's descendants read
// the new values through inheritance, and only the branches whose own lengths are computed from
// them (an em width) have to be styled again; the rest keep their cascade, take the inherited
// values and are laid out where those move them.
//   npm test
//
// The page is rendered twice, once with the inherited-only fast path (its default) and once with
// it off (NATIVE_INHERITED_ONLY=0), and the two snapshots have to agree pixel for pixel: the fast
// path may change how much work a frame does, never what it draws. The frame line also has to
// show the difference: a page of sixty descendants must not restyle sixty nodes for the write.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const W = 240, H = 120;
// #line holds sixty spans. #em's width is computed from the line's font size, so it has to be
// styled again; #txt has no declaration of its own and takes everything by inheritance, so it has
// to be laid out again when the font size moves; #fixed declares every length it uses.
const SPANS = Array.from({ length: 60 }, (_, i) => `<span class="dot"></span>`).join("");
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#line { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px;
  font: 20px Helvetica; color: #ff0000; background: #ffffff; }
.dot { display: inline-block; width: 2px; height: 2px; background: #808080; }
#em { position: absolute; left: 0; top: 0; width: 2em; height: 10px; background-color: currentColor; }
#half { position: absolute; left: 0; top: 20px; width: 1em; height: 10px; background-color: #000000; }
/* The lyric word spans' own rule: opacity transitions, which a line's font change must not
   restart or compute for — the box takes the inherited font and stays out of the pass. */
#txt { position: absolute; left: 0; top: 60px; white-space: nowrap;
  transition: opacity .28s cubic-bezier(.2,.7,.2,1); opacity: .9;
  background-color: #0000ff; color: #ffffff; }
#fixed { position: absolute; left: 0; top: 40px; width: 20px; height: 10px; background-color: #00ff00; }
</style></head><body>
<div id="line"><span id="em"></span><span id="half"></span><span id="txt">MMMMMM</span><span id="fixed"></span>${SPANS}</div>
<script>
var line = document.getElementById("line");
var fixed = document.getElementById("fixed");
var i = 0;
requestAnimationFrame(function tick() {
  // The animation the line settles at: a bigger font, more spread, a new colour, and the opacity
  // its own box writes. The writes repeat every frame, as a lyric animation's do, and change
  // nothing after the first — the state both runs are compared in is the same whatever frame the
  // snapshot lands on.
  if (i === 0) {
    line.style.fontSize = "40px";
    line.style.fontVariationSettings = '"wght" 620';
    line.style.letterSpacing = "0.05em";
    line.style.color = "#00ff00";
    fixed.style.opacity = "0.9";
  }
  i++;
  line.style.fontSize = "40px";
  line.style.color = "#00ff00";
  // The read a lyric animation makes: it forces the style and layout flush inside the callback.
  line.offsetTop;
  if (i < 20) requestAnimationFrame(tick);
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-inherited-font-"));
writeFileSync(join(dir, "index.html"), PAGE);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the line page builds", build.status === 0, (build.stderr ?? "").slice(-600));

/** Renders the page to a snapshot after the written frames, and returns its styled-node counts. */
function run(name: string, fast: boolean): { image: Image | null; styled: number[]; log: string } {
  const png = join(dir, `${name}.png`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NATIVE_SNAPSHOT: png,
    NATIVE_STEPS: "frame 16",
    NATIVE_FRAME_TIMES: "1",
  };
  if (!fast) env.NATIVE_INHERITED_ONLY = "0";
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  const log = `${r.stdout}${r.stderr}`;
  const styled: number[] = [];
  for (const m of log.matchAll(/native: frame \d+ .* styled=(\d+)/g)) styled.push(Number(m[1]));
  return { image: r.status === 0 ? decodePng(png) : null, styled, log };
}

const fast = run("fast", true);
ok("the fast-path page renders", fast.image !== null, fast.log.split("\n").slice(-4).join("\n"));
const slow = run("slow", false);
ok("the full-pass page renders", slow.image !== null, slow.log.split("\n").slice(-4).join("\n"));

if (fast.image !== null && slow.image !== null) {
  const a = fast.image, b = slow.image;
  let differing = 0, max = 0;
  if (a.w !== b.w || a.h !== b.h) {
    differing = a.w * a.h;
    max = 255;
  } else {
    for (let i = 0; i < a.rgba.length; i += 4) {
      let differs = false;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
        if (d > max) max = d;
        if (d !== 0) differs = true;
      }
      if (differs) differing++;
    }
  }
  ok("the inherited fast path draws what the full pass draws", differing === 0,
    `${differing} pixels differ, max ${max}/255`);
  // The em box is a currentColor fill and a black box of half its width follows it inside the
  // line; wherever the frame's font size stands, the two inherit it and lay out at 2:1.
  const at = (x: number, y: number): string => {
    const i = ((y * 2) * a.w + x * 2) * 4;
    return `${a.rgba[i]},${a.rgba[i + 1]},${a.rgba[i + 2]}`;
  };
  const fillRun = (cssY: number): number => {
    let n = 0;
    for (let x = 0; x < a.w; x++) if (at(x / 2, cssY) !== "255,255,255") n++;
    return n;
  };
  const emRun = fillRun(4);
  const halfRun = fillRun(24);
  console.log(`# em box ${emRun} device px wide, half box ${halfRun}`);
  ok("an em width follows the inherited font size", emRun > 0 && halfRun > 0 &&
    Math.abs(emRun - 2 * halfRun) <= 2, `em ${emRun}, half ${halfRun}`);
  ok("the em box takes the line's currentColor", at(1, 4) !== "255,255,255", at(1, 4));
}

// The write changes two inherited values and two painted ones on the line itself; its descendants
// that declare nothing of their own are not styled again, and the sixty grey dots stay unstyled.
// The first entry is the page's own first style pass, which every path pays; the write's frame is
// the busiest of the rest.
const peakFast = fast.styled.length > 1 ? Math.max(...fast.styled.slice(1)) : -1;
const peakSlow = slow.styled.length > 1 ? Math.max(...slow.styled.slice(1)) : -1;
console.log(`# styled per frame: fast=${fast.styled.join(",")} slow=${slow.styled.join(",")}`);
// The line, the two boxes whose lengths are computed from its font size, and the box whose own
// style was written in the same frame: the text box that transitions only its opacity and the
// sixty grey spans are handed the new inherited values without their own cascade.
ok("the fast path restyles exactly the four nodes whose own style moved", peakFast === 4,
  `${peakFast} nodes styled (full pass: ${peakSlow})`);
ok("the full pass restyles the whole line subtree", peakSlow >= 40, `${peakSlow} nodes`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
