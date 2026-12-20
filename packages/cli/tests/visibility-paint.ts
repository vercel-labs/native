// `visibility: hidden` keeps a box's room but paints none of the box: no text, background, border,
// shadow or outline. A descendant that says `visible` still paints, and so do its own decorations
// and generated content. Each case below sits in its own band, beside a visible twin where the
// difference is what proves the paint happened or did not.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=600, height=400"><style>
body { margin: 0; background: #ffffff; font: 16px monospace; }
.hidden { visibility: hidden; }
.band { position: absolute; left: 10px; width: 560px; height: 24px; }
#text-hidden { top: 10px; }
#text-shown { top: 40px; }
#flex-hidden { top: 70px; display: flex; gap: 8px; }
#flex-inner { display: flex; gap: 8px; }
#nested-visible { top: 100px; }
span.vis { visibility: visible; }
#bg-hidden { top: 130px; background: #000000; }
#bg-shown { top: 130px; left: 300px; width: 100px; background: #000000; }
#deco-hidden { top: 160px; height: 20px; width: 100px; border: 4px solid #000000;
               box-shadow: 0 0 6px 6px #000000; outline: 2px solid #000000; }
#deco-shown { top: 160px; left: 300px; height: 20px; width: 100px; border: 4px solid #000000;
              box-shadow: 0 0 6px 6px #000000; outline: 2px solid #000000; }
#underline-hidden { top: 200px; text-decoration: underline; }
#underline-shown { top: 230px; text-decoration: underline; }
#canvas-hidden { top: 260px; }
#canvas-shown { top: 290px; }
#before-hidden::before { content: "PB"; }
#before-visible::before { visibility: visible; content: "PV"; }
#before-hidden { top: 320px; }
#before-visible { top: 350px; }
</style></head><body>
<div class="band hidden" id="text-hidden">HIDDEN TEXT</div>
<div class="band" id="text-shown">SHOWN TEXT</div>
<div class="band hidden" id="flex-hidden"><div id="flex-inner">bare flex text <span>span text</span></div><div>block text</div></div>
<div class="band hidden" id="nested-visible"><span class="vis">VISIBLE NESTED</span></div>
<div class="band hidden" id="bg-hidden"></div>
<div class="band" id="bg-shown"></div>
<div class="band hidden" id="deco-hidden"></div>
<div class="band" id="deco-shown"></div>
<div class="band hidden" id="underline-hidden">UNDERLINE HIDDEN</div>
<div class="band" id="underline-shown">UNDERLINE SHOWN</div>
<div class="band hidden" id="canvas-hidden"><canvas width="80" height="20"></canvas><svg width="20" height="20"><rect width="20" height="20" fill="#000000"/></svg></div>
<div class="band" id="canvas-shown"><canvas width="80" height="20"></canvas><svg width="20" height="20"><rect width="20" height="20" fill="#000000"/></svg></div>
<div class="band hidden" id="before-hidden"></div>
<div class="band hidden" id="before-visible"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
for (const id of ["canvas-hidden", "canvas-shown"]) {
  const c = document.querySelector("#" + id + " canvas") as HTMLCanvasElement;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, c.width, c.height);
}
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-visibility-paint-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const img = decodePng(png);
const darkIn = (x0: number, y0: number, x1: number, y1: number): number => {
  let n = 0;
  for (let y = y0; y < y1; y += 0.5) {
    for (let x = x0; x < x1; x += 0.5) {
      const o = (Math.floor(y * 2) * img.w + Math.floor(x * 2)) * 4;
      if (img.rgba[o] < 100 && img.rgba[o + 1] < 100 && img.rgba[o + 2] < 100) n++;
    }
  }
  return n;
};

check("a hidden box paints no text", darkIn(10, 10, 560, 34) === 0, `${darkIn(10, 10, 560, 34)} dark samples`);
check("a visible box paints its text", darkIn(10, 40, 560, 64) > 100, `${darkIn(10, 40, 560, 64)} dark samples`);
check("a hidden flex box paints none of its text runs", darkIn(10, 70, 560, 94) === 0,
  `${darkIn(10, 70, 560, 94)} dark samples`);
check("a visible descendant inside a hidden box paints", darkIn(10, 100, 560, 124) > 100,
  `${darkIn(10, 100, 560, 124)} dark samples`);
check("a hidden box paints no background", darkIn(10, 130, 200, 154) === 0, `${darkIn(10, 130, 200, 154)} dark samples`);
check("a visible box paints its background", darkIn(300, 130, 400, 154) > 1000, `${darkIn(300, 130, 400, 154)} dark samples`);
check("a hidden box paints no border, shadow or outline", darkIn(10, 160, 140, 190) === 0,
  `${darkIn(10, 160, 140, 190)} dark samples`);
check("a visible box paints its border, shadow and outline", darkIn(300, 160, 430, 190) > 100,
  `${darkIn(300, 160, 430, 190)} dark samples`);
check("a hidden box paints no text decoration", darkIn(10, 200, 560, 224) === 0, `${darkIn(10, 200, 560, 224)} dark samples`);
check("a visible box paints its text decoration", darkIn(10, 230, 560, 254) > 100, `${darkIn(10, 230, 560, 254)} dark samples`);
check("a hidden canvas and SVG child paint nothing", darkIn(10, 260, 560, 284) === 0,
  `${darkIn(10, 260, 560, 284)} dark samples`);
check("a visible canvas and SVG child paint", darkIn(10, 290, 560, 314) > 1000, `${darkIn(10, 290, 560, 314)} dark samples`);
check("a hidden box paints no generated content", darkIn(10, 320, 560, 344) === 0,
  `${darkIn(10, 320, 560, 344)} dark samples`);
check("a visible pseudo inside a hidden box paints", darkIn(10, 350, 560, 374) > 50,
  `${darkIn(10, 350, 560, 374)} dark samples`);

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall visibility paint checks passed");
