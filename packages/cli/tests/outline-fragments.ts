// Outline painting beyond a plain block's ring (CSS UI 4, the outline properties): an inline box
// broken across lines is outlined piece by piece, a negative outline-offset never shrinks the
// outline below twice its width, `outline-style: auto` ignores outline-width, and the outline
// follows the border box's rounded corners. A bare `clip-path: border-box` clips along those
// corners too.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=320, height=400"><style>
body { margin: 0; font-family: monospace; font-size: 16px; line-height: 40px; background: #ffffff; }
#para { position: absolute; left: 20px; top: 10px; width: 200px; }
#span { outline: 4px solid #00ff00; color: #000000; }
#neg { position: absolute; left: 20px; top: 120px; width: 40px; height: 40px; background: #ff0000;
  outline: 20px solid #00ff00; outline-offset: -100px; }
#long { position: absolute; left: 100px; top: 120px; width: 100px; height: 20px; background: #ff0000;
  outline: 20px solid #00ff00; outline-offset: -30px; }
.auto { position: absolute; top: 200px; width: 40px; height: 40px; outline-style: auto; outline-color: #0000ff; }
#auto0 { left: 30px; outline-width: 0; }
#auto12 { left: 130px; outline-width: 12px; }
#round { position: absolute; left: 30px; top: 290px; width: 60px; height: 60px; border-radius: 50%;
  outline: 6px solid #ff00ff; }
#square { position: absolute; left: 150px; top: 290px; width: 60px; height: 60px;
  outline: 6px solid #ff00ff; }
#clipped { position: absolute; left: 240px; top: 290px; width: 60px; height: 60px; border-radius: 50%;
  background: #0000ff; clip-path: border-box; outline: 6px solid #ff0000; }
</style></head><body>
<div id="para"><span id="span">ab<br>second</span></div>
<div id="neg"></div>
<div id="long"></div>
<div class="auto" id="auto0"></div>
<div class="auto" id="auto12"></div>
<div id="round"></div>
<div id="square"></div>
<div id="clipped"></div>
</body></html>`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-outline-fragments-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) {
  console.error(b.stderr);
  process.exit(1);
}
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) {
  console.error(r.stderr);
  process.exit(1);
}
const img = decodePng(png);

// The snapshot is 2 device px per CSS px.
const scale = img.w / 320;
const px = (x: number, y: number): number[] => {
  const o = (Math.floor(y * scale) * img.w + Math.floor(x * scale)) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
};
const at = (x: number, y: number): string => px(x, y).join(",");

// The inline box breaks over two lines ("ab", then the longer "second"), and each line's piece
// gets an outline of its own. The pieces are shorter than the 40px lines, so down the column just
// left of where both start, their rings are two separate runs of outline, not one ring around the
// whole box; and along the first line, the ring closes right after "ab", well short of where the
// second line ends.
const green = (x: number, y: number): boolean => at(x, y) === "0,255,0";
const runs: number[][] = [];
for (let y = 5; y < 110; y += 0.5) {
  if (!green(18, y)) continue;
  if (runs.length > 0 && runs[runs.length - 1][1] >= y - 0.5) runs[runs.length - 1][1] = y;
  else runs.push([y, y]);
}
check("each line's piece has its own outline", runs.length === 2, `runs ${JSON.stringify(runs)}`);
if (runs.length === 2) {
  const y1 = (runs[0][0] + runs[0][1]) / 2;
  const y2 = (runs[1][0] + runs[1][1]) / 2;
  let right1 = -1;
  for (let x = 24; x < 120; x += 0.5) if (green(x, y1)) { right1 = x; break; }
  let right2 = -1;
  for (let x = 24; x < 160; x += 0.5) if (green(x, y2)) { right2 = x; break; }
  check("the first piece's ring closes after its own text", right1 > 24 && right1 < 50, `at ${right1}`);
  check("the second piece's ring reaches past the first's", right2 > right1 + 20, `at ${right2}`);
  check("between the pieces nothing is outlined", !green(30, (runs[0][1] + runs[1][0]) / 2),
    `got ${at(30, (runs[0][1] + runs[1][0]) / 2)}`);
}

// #neg: a -100px offset would take the outline's outer edge to nothing; it stays 40px (twice the
// 20px width) across, centred on the 40px box, so the whole box is covered in outline.
for (const [x, y] of [[21, 121], [40, 140], [58, 158]]) {
  check(`a large negative offset fills the box (${x},${y})`, at(x, y) === "0,255,0", `got ${at(x, y)}`);
}
check("a large negative offset paints nothing outside the box", at(18, 140) === "255,255,255", `got ${at(18, 140)}`);
// #long: 100x20 with a -30px offset. Across, the outline is 100 + 2 * (20 - 30) = 80px wide;
// down, it would be negative and is held at 40px, centred on the box: 10px above and below it.
check("the clamp holds the short dimension at twice the width", at(150, 112) === "0,255,0", `got ${at(150, 112)}`);
check("the long dimension keeps its offset", at(105, 130) === "255,0,0", `got ${at(105, 130)}`);
check("the long dimension keeps its outline", at(115, 130) === "0,255,0", `got ${at(115, 130)}`);

// `outline-style: auto` draws the same ring whatever outline-width says, zero included.
let same = true;
let ringPixels = 0;
for (let y = 180; y < 260; y++) {
  for (let x = 10; x < 90; x++) {
    const a = at(x, y);
    if (a !== at(x + 100, y)) same = false;
    if (a !== "255,255,255") ringPixels++;
  }
}
check("an auto outline with zero width still paints", ringPixels > 0, `${ringPixels} pixels`);
check("an auto outline ignores outline-width", same);

// #round is a circle: its outline follows the curve, so the square ring's corner is empty while
// the middle of each side is painted. #square keeps its square corner.
check("a rounded outline paints the middle of its side", at(60, 286) === "255,0,255", `got ${at(60, 286)}`);
check("a rounded outline leaves the corner empty", at(25, 285) === "255,255,255", `got ${at(25, 285)}`);
check("a square outline paints its corner", at(145, 285) === "255,0,255", `got ${at(145, 285)}`);

// #clipped: a bare `clip-path: border-box` clips to the border box with its rounded corners
// (CSS Shapes 1, <shape-box>), so the outline outside it is cut away and the box's corner is clear.
check("a border-box clip-path cuts the outline away", at(270, 286) === "255,255,255", `got ${at(270, 286)}`);
check("a border-box clip-path follows border-radius", at(242, 292) === "255,255,255", `got ${at(242, 292)}`);
check("a border-box clip-path keeps the box", at(270, 320) === "0,0,255", `got ${at(270, 320)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
