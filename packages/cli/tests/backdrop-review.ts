// The #935 review findings as pages.
//
// Page A keeps the chunk path and checks five rendering threads: a backdrop chain's additive
// offsets (invert(1)) reach the shader in the right units, an ancestor's overflow clip cuts the
// filtered result, a radius larger than half the box's height cuts only the corners, a blur the
// chain names before a colour filter stays on the chunk path (the Strata tooltip's shape), and a
// colour-only filter does not blur.
// Page B must fall back to the flat replay: a backdrop filter inside an opacity layer would run on
// a raster worker otherwise (the HIGH finding's trigger), and a rotated glass is not an axis-aligned
// box for the GPU pass.
//
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const pageA = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=220">
<style>
html, body { margin: 0; width: 320px; height: 220px; overflow: hidden; background: #3a3a3a; }
#under { position: absolute; left: 0; top: 0; width: 320px; height: 220px;
  background: linear-gradient(90deg, #c03030 0 50%, #3060c0 50% 100%); }
#inv { position: absolute; left: 10px; top: 10px; width: 80px; height: 60px;
  backdrop-filter: invert(1); }
#clipbox { position: absolute; left: 110px; top: 10px; width: 80px; height: 60px;
  overflow: hidden; }
#glassclip { position: absolute; left: 0px; top: 0px; width: 120px; height: 90px;
  background: rgba(0, 0, 0, 0.10); backdrop-filter: blur(6px); }
#rad { position: absolute; left: 10px; top: 100px; width: 160px; height: 30px;
  border-radius: 40px; background: rgba(0, 0, 0, 0.10); backdrop-filter: blur(4px); }
#chain { position: absolute; left: 190px; top: 100px; width: 120px; height: 40px;
  backdrop-filter: brightness(2) brightness(0.5); }
#blursat { position: absolute; left: 190px; top: 150px; width: 120px; height: 60px;
  backdrop-filter: blur(4px) saturate(1.6); }
#stripes { position: absolute; left: 10px; top: 140px; width: 150px; height: 70px;
  background: repeating-linear-gradient(90deg, #000000 0 3px, #ffffff 3px 6px); }
#invpat { position: absolute; left: 20px; top: 150px; width: 100px; height: 50px;
  backdrop-filter: invert(1); }
</style></head><body>
<div id="under"></div><div id="inv"></div>
<div id="clipbox"><div id="glassclip"></div></div>
<div id="rad"></div><div id="chain"></div><div id="blursat"></div>
<div id="stripes"></div><div id="invpat"></div>
</body></html>`;

const pageB = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=220">
<style>
html, body { margin: 0; width: 320px; height: 220px; overflow: hidden; background: #3a3a3a; }
#under { position: absolute; inset: 0; background: repeating-linear-gradient(90deg, #e8e8ee 0 16px, #50607a 16px 32px); }
#layer { position: absolute; left: 20px; top: 20px; width: 120px; height: 80px; opacity: 0.6; }
#nested { position: absolute; inset: 0; backdrop-filter: blur(6px); }
#rot { position: absolute; left: 180px; top: 60px; width: 110px; height: 70px;
  transform: rotate(20deg); background: rgba(0, 0, 0, 0.10); backdrop-filter: blur(4px); }
</style></head><body>
<div id="under"></div>
<div id="layer"><div id="nested"></div></div>
<div id="rot"></div>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-backdrop-review-"));
function build(html: string, tag: string): string {
  const page = join(dir, tag);
  const exe = join(page, "app");
  spawnSync("mkdir", ["-p", page]);
  writeFileSync(join(page, "index.html"), html);
  writeFileSync(join(page, "app.ts"), `// A static page: the snapshot is its only frame.\n`);
  const b = spawnSync("node", ["compiler/cli.ts", "build", page, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) {
    console.error(b.stderr);
    process.exit(1);
  }
  return exe;
}
function run(exe: string, tag: string, live: boolean): { stats: string; png: string } {
  const png = join(dir, `${tag}-${live ? "comp" : "flat"}.png`);
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  env.NATIVE_DAMAGE = "0";
  env.NATIVE_STEPS = `frame 0 | frame 16 | ${live ? "snapshotcomposited" : "snapshotnow"} ${png}`;
  if (live) {
    env.NATIVE_COMPOSITOR_LIVE = "1";
    env.NATIVE_COMPOSITOR_STATS = "1";
  } else {
    delete env.NATIVE_COMPOSITOR_LIVE;
  }
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  const stats = String(r.stderr).split("\n").filter((l) => l.startsWith("native: composite chunks=")).pop() ?? "";
  return { stats, png };
}
function px(img: { w: number; h: number; rgba: Uint8Array }, x: number, y: number): number[] {
  const i = (y * img.w + x) * 4;
  return [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]];
}
function worst(a: { w: number; h: number; rgba: Uint8Array }, b: { w: number; h: number; rgba: Uint8Array },
               x0: number, y0: number, x1: number, y1: number): number {
  let worst = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * a.w + x) * 4, j = (y * b.w + x) * 4;
    for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(a.rgba[i + c] - b.rgba[j + c]));
  }
  return worst;
}

if (process.platform !== "darwin") {
  ok("skipped: the compositor's GPU blur pass is macOS's", true);
  console.log("\nall passed");
  process.exit(0);
}

// Page A: the chunk path still runs, and the three rendering fixes hold against the flat replay.
const exeA = build(pageA, "a");
const aComp = run(exeA, "a", true);
const aFlat = run(exeA, "a", false);
const aChunks = Number((/chunks=(\d+)/.exec(aComp.stats) ?? ["", "0"])[1]);
ok("page A composited from chunks", aChunks > 0 && !/flat=1/.test(aComp.stats), aComp.stats.trim());
if (!existsSync(aComp.png) || !existsSync(aFlat.png)) {
  ok("page A wrote its pictures", false);
} else {
  const A = decodePng(aComp.png), F = decodePng(aFlat.png);
  // invert(1) over the red half: the glass shows the inverse, not black.
  const inv = px(A, Math.round(50 * (A.w / 320)), Math.round(40 * (A.w / 320)));
  ok("invert(1) leaves the inverse, not black", inv[0] < 90 && inv[1] > 150 && inv[2] > 150,
     `pixel rgb(${inv.join(",")})`);
  // The ancestor's overflow clip: nothing filtered outside it.
  const s = A.w / 320;
  const outside = worst(A, F, Math.round(196 * s), Math.round(12 * s), Math.round(210 * s), Math.round(70 * s));
  ok("an ancestor overflow clip cuts the filtered result", outside <= 8, `worst ${outside}`);
  // The oversized radius: the whole box stays filtered (no edge strips).
  const rad = worst(A, F, Math.round(14 * s), Math.round(104 * s), Math.round(166 * s), Math.round(126 * s));
  ok("a radius larger than half the box cuts only the corners", rad <= 8, `worst ${rad}`);
  // A chain of colour filters clamps between them, so brightness(2) brightness(0.5) is grey where
  // the backdrop's own channel saturates, not the unclamped double.
  const chain = worst(A, F, Math.round(194 * s), Math.round(104 * s), Math.round(306 * s), Math.round(136 * s));
  ok("a colour filter chain clamps between its filters", chain <= 8, `worst ${chain}`);
  // A blur the chain names before a colour filter: the draw blurs the sampled backdrop and then
  // runs the filter, which is the order CSS asks for, so this box composites with the page's
  // chunks instead of sending the whole frame back to the flat replay.
  const blursat = worst(A, F, Math.round(204 * s), Math.round(164 * s), Math.round(296 * s), Math.round(196 * s));
  ok("a blur followed by a colour filter keeps the chunk path", blursat <= 8, `worst ${blursat}`);
  // A colour-only backdrop filter is not a blur: the stripes behind invert(1) stay stripes, and the
  // box is the flat replay's picture. A zero sigma used to reach the blur pass as a three-tap kernel,
  // which smeared them.
  const invpat = worst(A, F, Math.round(26 * s), Math.round(156 * s), Math.round(114 * s), Math.round(194 * s));
  ok("a colour-only backdrop filter does not blur", invpat <= 2, `worst ${invpat}`);
}

// Page B: the frame must keep the flat replay, and the picture is the replay's.
const exeB = build(pageB, "b");
const bComp = run(exeB, "b", true);
const bFlat = run(exeB, "b", false);
ok("a nested-opacity or rotated backdrop keeps the flat replay", /flat=1/.test(bComp.stats),
   bComp.stats.trim());
if (existsSync(bComp.png) && existsSync(bFlat.png)) {
  const B = decodePng(bComp.png), BF = decodePng(bFlat.png);
  const t = B.w / 320;
  const nested = worst(B, BF, Math.round(24 * t), Math.round(24 * t), Math.round(136 * t), Math.round(96 * t));
  const rot = worst(B, BF, Math.round(180 * t), Math.round(50 * t), Math.round(290 * t), Math.round(140 * t));
  ok("page B's composited frame is the replay's", nested <= 2 && rot <= 2, `nested ${nested}, rotated ${rot}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
