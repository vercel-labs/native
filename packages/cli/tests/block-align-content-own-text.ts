// align-content places a block container's content along its block axis (CSS Box Alignment 3 §5.1
// and §5.4), and a box's own text is content like any child box: a text-only block with a height
// of its own moves its lines, and with none of its own there is nothing to place them in, so the
// lines stay at the content edge. A box whose text overflows keeps the overflow at the start edge
// unless the value says `unsafe`, and the button default that centres its own label is no
// alignment of its own, so an explicit align-content replaces it.
//
// The page is rendered twice, because reading a box's rect settles it and lays its text out
// again. The first run only draws, and the snapshot says where the glyphs landed; the second only
// asks for rects, which have to agree with what the first run drew.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=420, height=730"><style>
@font-face { font-family: "Fixture"; src: url("fixture.ttf"); }
html, body { margin: 0; padding: 0; background: #ffffff; }
.b { position: absolute; width: 200px; height: 100px; background: #f4f4f4; color: #000000;
     font: 16px/20px "Fixture"; }
.s { height: 40px; white-space: pre; }
button.b { border: 0; padding: 0; text-align: left; }
#start { left: 10px; top: 10px; align-content: start; }
#center { left: 210px; top: 10px; align-content: center; }
#plain { left: 10px; top: 130px; }
#end { left: 210px; top: 130px; align-content: end; }
#safe { left: 10px; top: 250px; align-content: center; }
#unsafe { left: 210px; top: 250px; align-content: unsafe center; }
#bstart { left: 10px; top: 370px; align-content: start; }
#bplain { left: 210px; top: 370px; }
#rlstart { left: 10px; top: 490px; writing-mode: vertical-rl; align-content: start; }
#rlcenter { left: 210px; top: 490px; writing-mode: vertical-rl; align-content: center; }
#llstart { left: 10px; top: 610px; writing-mode: vertical-lr; align-content: start; }
#llcenter { left: 210px; top: 610px; writing-mode: vertical-lr; align-content: center; }
</style></head><body>
<div class="b" id="start">HHHH</div>
<div class="b" id="center">HHHH</div>
<div class="b" id="plain">HHHH</div>
<div class="b" id="end">HHHH</div>
<div class="b s" id="safe">HHHH
HHHH
HHHH</div>
<div class="b s" id="unsafe">HHHH
HHHH
HHHH</div>
<button class="b" id="bstart">HHHH</button>
<button class="b" id="bplain">HHHH</button>
<div class="b" id="rlstart">HHHH</div>
<div class="b" id="rlcenter">HHHH</div>
<div class="b" id="llstart">HHHH</div>
<div class="b" id="llcenter">HHHH</div>
<script src="app.ts"></script>
</body></html>`;

// The rects run reads them on the second frame, once the page has laid out and settled. The
// drawing run asks for no rect at all, so nothing lays the text out a second time.
const SCRIPT = `
const ids = ["start", "center", "plain", "end", "safe", "unsafe", "bstart", "bplain", "rlstart", "rlcenter", "llstart", "llcenter"];
const one = (v: number): number => Math.round(v * 10) / 10;
if (process.env["NATIVE_RECTS"] === undefined) {
  requestAnimationFrame(() => { requestAnimationFrame(() => { console.log("drawn"); }); });
} else {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      for (const id of ids) {
        const el = document.getElementById(id) as Element;
        const node = el.firstChild as Node;
        const r = document.createRange();
        r.setStart(node, 0);
        r.setEnd(node, (node as Text).data.length);
        const parts: string[] = [];
        for (const rect of [r.getBoundingClientRect(), el.getBoundingClientRect()]) {
          parts.push([rect.left, rect.top, rect.width, rect.height].map(one).join(","));
        }
        console.log(id + " line " + parts[0] + " box " + parts[1]);
      }
    });
  });
}
`;

const IDS = ["start", "center", "plain", "end", "safe", "unsafe", "bstart", "bplain", "rlstart", "rlcenter", "llstart", "llcenter"];
const WINDOW_W = 420;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `: ${detail}`}`);
}

/** Rounds to a tenth, as the values are compared. */
function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= 0.1 + 1e-9;
}

const dir = mkdtempSync(join(tmpdir(), "native-block-align-content-own-text-"));
copyFileSync(fileURLToPath(new URL("./fonts/NotoSans-Variable-Subset.ttf", import.meta.url)), join(dir, "fixture.ttf"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

function run(env: Record<string, string>): string {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame", ...env } });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  return r.stdout;
}

// What was drawn, before any rect the test asks for can lay the text out again.
const shot = join(dir, "shot.png");
run({ NATIVE_SNAPSHOT: shot });
check("the page snapshots", existsSync(shot), "no snapshot");
if (existsSync(shot)) {
  const img = decodePng(shot);
  const scale = img.w / WINDOW_W;
  /** Whether any pixel of the CSS-px rect (x, y, w, h) holds a glyph. */
  const ink = (x: number, y: number, w: number, h: number): boolean => {
    const x0 = Math.round(x * scale), x1 = Math.round((x + w) * scale);
    const y0 = Math.round(y * scale), y1 = Math.round((y + h) * scale);
    for (let py = y0; py < y1 && py < img.h; py++) {
      for (let px = x0; px < x1 && px < img.w; px++) {
        const i = (py * img.w + px) * 4;
        if (img.rgba[i] < 128 && img.rgba[i + 1] < 128 && img.rgba[i + 2] < 128) return true;
      }
    }
    return false;
  };
  /** The rows of `h` CSS px starting `from` below `top` that hold a glyph of the box at `left`. */
  const band = (left: number, top: number, from: number, h: number): boolean => ink(left, top + from, 200, h);
  const drawn = (id: string, from: number, h: number): boolean => {
    const at: Record<string, number[]> = {
      start: [10, 10], center: [210, 10], plain: [10, 130], end: [210, 130], safe: [10, 250],
      unsafe: [210, 250], bstart: [10, 370], bplain: [210, 370],
    };
    const p = at[id];
    return band(p[0], p[1], from, h);
  };
  check("start draws its line at the top of its box", drawn("start", 0, 18));
  check("a block with no align-content draws its line at the top", drawn("plain", 0, 18));
  check("centre draws nothing in the first 40px of its box", !drawn("center", 0, 38));
  check("centre draws its line in the middle of its box", drawn("center", 42, 18));
  check("end draws its line at the bottom of its box", drawn("end", 82, 18));
  check("a button's align-content: start draws in the top of the button", drawn("bstart", 0, 18));
  check("a button with no align-content draws in the middle", drawn("bplain", 42, 18));
  // A vertical box's lines stack across the page: the block-start edge is the right one in
  // vertical-rl and the left one in vertical-lr, and a centred column sits 90 in from it. The
  // page's x holds the column, so a band of the box's own width says where it went.
  /** Whether any glyph of the box at (`left`, `top`) lies in the given CSS-px band of its own width. */
  const across = (left: number, top: number, from: number, w: number): boolean => ink(left + from, top, w, 100);
  check("a vertical-rl box at start draws its column against the right edge",
    !across(10, 490, 0, 180) && across(10, 490, 186, 24));
  check("a vertical-rl box centred draws its column 90 in from the right edge",
    !across(210, 490, 190, 20) && across(210, 490, 84, 40));
  check("a vertical-lr box at start draws its column against the left edge",
    !across(10, 610, 40, 160) && across(10, 610, 0, 34));
  check("a vertical-lr box centred draws its column 90 in from the left edge",
    !across(210, 610, 0, 90) && across(210, 610, 96, 40));
}

// The same places, as the query APIs report them.
const measured = new Map<string, { line: number[]; box: number[] }>();
for (const l of run({ NATIVE_RECTS: "1" }).split("\n")) {
  const m = /^(\S+) line ([\d.,-]+) box ([\d.,-]+)$/.exec(l);
  if (m === null) continue;
  measured.set(m[1], { line: m[2].split(",").map(Number), box: m[3].split(",").map(Number) });
}
check(`a rect for each of the ${IDS.length} boxes`, measured.size === IDS.length,
  `got ${measured.size}: ${JSON.stringify([...measured.keys()])}`);
const rect = (id: string): { line: number[]; box: number[] } =>
  measured.get(id) ?? { line: [NaN, NaN, NaN, NaN], box: [NaN, NaN, NaN, NaN] };
const off = (id: string): number => rect(id).line[1] - rect(id).box[1];
// A line box's top inside the font box is the upper leading, which the first box pins; every
// other box is measured from it, so the numbers do not depend on the face.
const lead = off("start");

check("align-content: start keeps the line at the content edge",
  near(rect("start").line[0], rect("start").box[0]) && near(lead, off("start")));
check("a block with no align-content keeps the line at the content edge", near(off("plain"), lead),
  `got ${off("plain")}, want ${lead}`);
check("align-content: center places the line in the middle of the box", near(off("center"), lead + 40),
  `got ${off("center")}, want ${lead + 40}`);
check("align-content: end places the line at the end edge", near(off("end"), lead + 80),
  `got ${off("end")}, want ${lead + 80}`);
check("text taller than the box keeps its overflow at the start edge", near(off("safe"), lead),
  `got ${off("safe")}, want ${lead}`);
check("unsafe center centres text taller than the box", near(off("unsafe"), lead - 10),
  `got ${off("unsafe")}, want ${lead - 10}`);
check("a button's align-content: start replaces its default centring", near(off("bstart"), lead),
  `got ${off("bstart")}, want ${lead}`);
check("a button with no align-content still centres its label", near(off("bplain"), lead + 40),
  `got ${off("bplain")}, want ${lead + 40}`);
// In a vertical box the block axis runs across the page: the column of a 200-wide box sits against
// the block-start edge at start, and 90 in from it when centred. Its font box is 22 wide in a 20px
// line, so it reaches a pixel past each edge.
const fromEdge = (id: string): number => {
  const r = rect(id);
  return r.box[0] + r.box[2] - r.line[0] - r.line[2];
};
const toEdge = (id: string): number => {
  const r = rect(id);
  return r.line[0] - r.box[0];
};
check("a vertical-rl box's start column sits against the right edge", near(fromEdge("rlstart"), -1),
  `got ${fromEdge("rlstart")}, want -1`);
check("align-content: center centres a vertical-rl box's column", near(fromEdge("rlcenter"), 89),
  `got ${fromEdge("rlcenter")}, want 89`);
check("a vertical-lr box's start column sits against the left edge", near(toEdge("llstart"), -1),
  `got ${toEdge("llstart")}, want -1`);
check("align-content: center centres a vertical-lr box's column", near(toEdge("llcenter"), 89),
  `got ${toEdge("llcenter")}, want 89`);

if (failed > 0) {
  console.error(`\n${failed} block align-content own-text check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall block align-content own-text checks passed");
