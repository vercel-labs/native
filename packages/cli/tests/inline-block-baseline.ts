// Regression tests for the baseline an atomic inline box is aligned on: a box that clips its
// overflow, or that holds no in-flow line box, stands on its bottom margin edge rather than a line
// (CSS 2.1 10.8.1), while a flex or grid container keeps the baseline of its first line or row
// (CSS Flexbox 8.5, CSS Grid 10.1). A single-line select stands on the baseline of the label line
// it draws inside its own box, as a text field does (CSS Inline 3 4.1).
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The font is pinned to a bundled fixture, so the line box and the baseline inside it are the same
// on every platform; a system stack resolves to a different face on macOS and on Linux.
const FONT = join(process.cwd(), "..", "..", "examples", "todo", "NotoSans-Variable-Subset.ttf");

// Every row holds a letter, the box under test, and a zero-size inline-block. That box stands on
// its own bottom edge, which is the line's baseline, so its top is where the line sits.
const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=1400"><style>
@font-face { font-family: "Fixture"; src: url("NotoSans-Variable-Subset.ttf"); }
body { margin: 0; font-family: "Fixture"; font-size: 16px; line-height: 20px; }
.row { position: relative; margin: 0 0 40px 0; }
.m { display: inline-block; width: 0; height: 0; }
.ib { display: inline-block; width: 60px; }
.clip { overflow: hidden; }
.pad { padding: 3px; border: 2px solid #000; }
</style></head><body>
<div class="row"><span>H</span><span id="a" class="ib">x</span><i class="m" id="am"></i></div>
<div class="row"><span>H</span><span id="b" class="ib clip">x</span><i class="m" id="bm"></i></div>
<div class="row"><span>H</span><span id="c" class="ib clip pad" style="margin-bottom:5px">x</span><i class="m" id="cm"></i></div>
<div class="row"><span>H</span><span id="d" class="ib clip"><div>block</div></span><i class="m" id="dm"></i></div>
<div class="row"><span>H</span><textarea id="e">hello</textarea><i class="m" id="em"></i></div>
<div class="row"><span>H</span><textarea id="f"></textarea><i class="m" id="fm"></i></div>
<div class="row"><span>H</span><select id="g"><option>one</option><option>two</option></select><i class="m" id="gm"></i></div>
<div class="row"><span>H</span><select id="h" style="padding:4px 6px;border:2px solid #000;margin-top:3px"><option>one</option></select><i class="m" id="hm"></i></div>
<div class="row"><span>H</span><span id="j" class="ib clip" style="display:inline-flex;height:30px"><span>x</span></span><i class="m" id="jm"></i></div>
<div class="row"><span>H</span><input id="k" style="padding:0;border:0;font:inherit"><i class="m" id="km"></i></div>
<div class="row"><span>H</span><span id="l" class="ib clip pad" style="margin-top:6px">x</span><i class="m" id="lm"></i></div>
<div class="row"><span>H</span><button id="m" class="clip" style="font:inherit;padding:0;border:0;height:36px">go</button><i class="m" id="mm"></i></div>
<script src="app.ts"></script>
</body></html>`;

// The rects are laid out by the first frame, so every read happens from inside a later one.
const SCRIPT = `
const n = (v: number): number => Math.round(v * 100) / 100;
const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "j", "k", "l", "m"];
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    for (const id of ids) {
      const el = document.getElementById(id) as HTMLElement;
      const m = document.getElementById(id + "m") as HTMLElement;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const mt = parseFloat(cs.marginTop);
      const mb = parseFloat(cs.marginBottom);
      // Where the baseline sits, from the top of the box's margin box: the line's baseline is the
      // top of the zero-size inline-block that follows the box.
      const base = m.getBoundingClientRect().top - r.top + mt;
      console.log(id + " y=" + n(r.top) + " h=" + n(r.height) + " base=" + n(base) +
        " edge=" + n(r.height + mt + mb));
    }
  });
});
`;

function buildAndRun(): string {
  const dir = mkdtempSync(join(tmpdir(), "native-inline-block-baseline-"));
  copyFileSync(FONT, join(dir, "NotoSans-Variable-Subset.ttf"));
  writeFileSync(join(dir, "index.html"), PAGE);
  writeFileSync(join(dir, "app.ts"), SCRIPT);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
  const png = join(dir, "out.png");
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame | frame" },
  });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  return `${r.stdout}${r.stderr}`;
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

interface Row {
  name: string;
  y: number;
  h: number;
  base: number;
  edge: number;
}

// `y`, `h` and `edge` say where the box is and how far its margin box reaches; `base` is the
// number the row is about.
const EXPECTED: Row[] = [
  { name: "an inline-block with text stands on its last line", y: 0, h: 20, base: 16, edge: 20 },
  { name: "a clipped inline-block stands on its bottom margin edge", y: 60, h: 20, base: 20, edge: 20 },
  { name: "the margin below a clipped box counts too", y: 124, h: 30, base: 35, edge: 35 },
  { name: "a clipped box of blocks stands on its bottom edge", y: 203, h: 20, base: 20, edge: 20 },
  { name: "a textarea stands on its bottom margin edge", y: 267, h: 46, base: 46, edge: 46 },
  { name: "an empty textarea too", y: 357, h: 46, base: 46, edge: 46 },
  { name: "a single-line select stands on the line of the label it shows", y: 447, h: 24, base: 16, edge: 24 },
  { name: "the select's padding and border carry that line down", y: 514, h: 32, base: 23, edge: 35 },
  { name: "a clipped flex container keeps its first line's baseline", y: 586, h: 30, base: 16, edge: 30 },
  { name: "a text field stands on the line it draws", y: 656, h: 20, base: 16, edge: 20 },
  { name: "a clipped box with a top margin starts below it", y: 722, h: 30, base: 36, edge: 36 },
  { name: "a clipped button keeps the baseline of its label", y: 796, h: 36, base: 24, edge: 36 },
];

const out = buildAndRun();
const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "j", "k", "l", "m"];
const got = new Map<string, Row>();
for (const line of out.split("\n")) {
  const id = line.slice(0, line.indexOf(" "));
  if (!ids.includes(id)) continue;
  const read = (key: string): number => parseFloat(line.slice(line.indexOf(`${key}=`) + key.length + 1));
  got.set(id, { name: id, y: read("y"), h: read("h"), base: read("base"), edge: read("edge") });
}
const TOL = 0.06;
EXPECTED.forEach((want, i) => {
  const id = ids[i];
  const g = got.get(id);
  if (g === undefined) {
    check(want.name, false, `no rects for ${id}`);
    return;
  }
  const ok = Math.abs(g.y - want.y) <= TOL && Math.abs(g.h - want.h) <= TOL &&
    Math.abs(g.base - want.base) <= TOL && Math.abs(g.edge - want.edge) <= TOL;
  check(want.name, ok, `got y=${g.y} h=${g.h} base=${g.base} edge=${g.edge}, ` +
    `want y=${want.y} h=${want.h} base=${want.base} edge=${want.edge}`);
});

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
