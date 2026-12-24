// Inherited values a descendant resolves OTHER values from. The inherited-only fast path hands a
// descendant the values that moved without computing it, which is only right when the descendant
// reads those values themselves: a colour scheme, the display of an inherited font's default size,
// the physical side a logical property maps to, and a length in the lh unit are all resolved by
// the descendant's own pass, so a change to them has to restyle the subtree in full. The page
// drives each case with one class change and is rendered twice, once with the fast path and once
// with it off (NATIVE_INHERITED_ONLY=0): a fast path that skipped any of these would draw
// something the full pass does not, so the two snapshots have to match pixel for pixel.
//   npm test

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

const W = 260, H = 400;
// #scheme: light-dark() colours resolve against each box's own used color scheme.
// #lh: a length in the lh unit resolves against the used line height, which an inherited font
//      size moves when line-height is a number.
// #dir: a logical margin maps to a physical side by the box's direction.
// #fam: the default (medium) size is the family's, so a descendant with its own family keeps
//       its own default when the family it inherits from changes.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; color: #000000; }
body { font-size: medium; }
/* Each section is written through its inline style, so its own subtree is the restyle root and
   the inherited-only fast path decides whether the descendants are computed. */
#scheme { position: absolute; left: 10px; top: 10px; width: 220px; height: 40px;
  color-scheme: light; }
#scheme .sw { width: 100px; height: 16px; background: light-dark(#113355, #ddeeff); }
/* A system colour and a control the UA styles both read the element's own scheme. */
#scheme .sys { width: 100px; height: 16px; background: Canvas; color: CanvasText; font: 10px Helvetica; }
#scheme button { position: absolute; left: 110px; top: 0; }

#lh { position: absolute; left: 10px; top: 70px; width: 220px; font-size: 10px; line-height: 1.5; }
#lh .bar { width: 100px; height: 2lh; background: #008844; }

#dir { position: absolute; left: 10px; top: 140px; width: 220px; direction: ltr; }
#dir .box { width: 60px; height: 20px; margin-inline-start: 140px; background: #2244cc; }

#fam { position: absolute; left: 10px; top: 190px; font-family: sans-serif; }
#fam .own { font-family: sans-serif; white-space: nowrap; }

/* A length in lh under a normal line height: the used line height is the font's own metrics, so
   an inherited family moves it even when the size does not. */
#lhfam { position: absolute; left: 10px; top: 240px; width: 220px; font: 20px Helvetica;
  line-height: normal; }
#lhfam .bar { width: 80px; height: 2lh; background: #aa1188; }

/* The same under a weight and a style change: the face whose metrics decide a normal line height
   is picked by the family, the weight and the style, so each moves an lh length too. */
#lhwt { position: absolute; left: 10px; top: 300px; width: 220px; font: 20px Helvetica;
  line-height: normal; font-weight: 400; }
#lhwt .bar { width: 80px; height: 2lh; background: #2266cc; }
#lhst { position: absolute; left: 10px; top: 340px; width: 220px; font: 20px "Times New Roman";
  line-height: normal; font-style: normal; }
#lhst .bar { width: 80px; height: 2lh; background: #cc6622; }
</style></head><body>
<div id="scheme"><div class="sw"></div><div class="sys">Canvas</div><button>Go</button></div>
<div id="lh"><div class="bar"></div></div>
<div id="dir"><div class="box"></div></div>
<div id="fam"><span class="own">Default size</span></div>
<div id="lhfam"><div class="bar"></div></div>
<div id="lhwt"><div class="bar"></div></div>
<div id="lhst"><div class="bar"></div></div>
<script>
var scheme = document.getElementById("scheme");
var lh = document.getElementById("lh");
var dir = document.getElementById("dir");
var fam = document.getElementById("fam");
var lhfam = document.getElementById("lhfam");
var lhwt = document.getElementById("lhwt");
var lhst = document.getElementById("lhst");
requestAnimationFrame(function () {
  scheme.style.colorScheme = "dark";
  lh.style.fontSize = "20px";
  dir.style.direction = "rtl";
  fam.style.fontFamily = "monospace";
  lhfam.style.fontFamily = "Courier";
  lhwt.style.fontWeight = "900";
  lhst.style.fontStyle = "italic";
  // The read a script makes after writing, which flushes style and layout.
  document.body.offsetHeight;
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-inherited-resolution-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));

function shot(name: string, fast: boolean): { image: Image | null; log: string } {
  const png = join(dir, `${name}.png`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NATIVE_SNAPSHOT: png,
    NATIVE_STEPS: "frame 16",
    NATIVE_FRAME_TIMES: "1",
  };
  if (!fast) env.NATIVE_INHERITED_ONLY = "0";
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  return { image: r.status === 0 ? decodePng(png) : null, log: `${r.stdout}${r.stderr}` };
}

const fast = shot("fast", true);
const full = shot("full", false);
// The frame that writes the four inline styles, as the fast path styled it: the whole of each
// subtree whose value a descendant resolves from (the scheme section, the direction section) and
// only the boxes whose own lengths depend on the font size and family in the other two. A fast
// path that copied those values instead would style the four sections alone.
function styledCounts(log: string): number[] {
  const counts: number[] = [];
  for (const m of log.matchAll(/native: frame \d+ .*?styled=(\d+)/g)) counts.push(Number(m[1]));
  return counts;
}
const fastCounts = styledCounts(fast.log);
console.log(`# styled per frame (fast): ${fastCounts.join(",")}`);
// The write frame computes every subtree whose values a descendant resolves from (the scheme and
// direction sections in full) and every box that resolved a length against a font value that
// moved: the lh bars under the family, weight and style writes. A fast path that copied those
// values instead styles the sections alone — eighteen nodes, where this page styles twenty.
// (The system faces keep the same vertical metrics across weight and style, so those two bars'
// pixels do not move; what the count shows is that they are resolved again.)
const writeFrame = fastCounts.length > 1 ? Math.max(...fastCounts.slice(1)) : -1;
ok("a change to a value descendants resolve restyles them", writeFrame >= 19,
  `${writeFrame} nodes styled on the write frame`);

ok("both renders run", fast.image !== null && full.image !== null,
  `${fast.log.split("\n").slice(-3).join(" | ")}`);

if (fast.image !== null && full.image !== null) {
  const a = full.image, b = fast.image;
  let differing = 0, max = 0, sum = 0;
  if (a.w !== b.w || a.h !== b.h) {
    differing = a.w * a.h;
    max = 255;
  } else {
    for (let i = 0; i < a.rgba.length; i += 4) {
      let differs = false;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
        if (d > 0) differs = true;
        sum += d;
        if (d > max) max = d;
      }
      if (differs) differing++;
    }
  }
  console.log(`# inherited-resolution: differing=${differing} max=${max} mean=${(sum / (3 * a.w * a.h)).toFixed(4)}`);
  ok("the inherited values a descendant resolves agree with the full pass", differing === 0,
    `${differing} pixels differ, max ${max}/255`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
