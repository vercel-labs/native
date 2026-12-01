// A transform Cairo cannot invert paints nothing, and must not take the rest of the frame with
// it; a tiny but invertible scale still paints, because a descendant can scale it back up.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
body { margin: 0; }
.box { position: absolute; width: 40px; height: 40px; background: #00aa00; }
#zero { left: 0; top: 0; transform: scale(0); }
#zeroChild { position: absolute; left: 0; top: 0; width: 40px; height: 40px; background: #00aa00; }
#tiny { position: absolute; left: 0; top: 60px; width: 100px; height: 40px;
  transform-origin: 0 0; transform: scale(0.000001); }
#big { position: absolute; left: 0; top: 0; width: 100px; height: 40px;
  transform-origin: 0 0; transform: scale(1000000); background: #0000ff; }
#sx { left: 120px; top: 0; transform: scaleX(0); }
#sy { left: 120px; top: 60px; transform: scaleY(0); }
#after { position: absolute; left: 0; top: 120px; width: 40px; height: 20px; background: #ff0000; }
</style></head><body>
<div class="box" id="zero"><div id="zeroChild"></div></div>
<div id="tiny"><div id="big"></div></div>
<div class="box" id="sx"></div>
<div class="box" id="sy"></div>
<div id="after"></div>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-singular-transform-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const img = decodePng(png);

/** The colour at a CSS coordinate; the snapshot is 2 device px per CSS px. */
function at(x: number, y: number): number[] {
  const o = (Math.round(y * 2) * img.w + Math.round(x * 2)) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
}
const near = (p: number[], c: number[], tol: number): boolean =>
  Math.abs(p[0] - c[0]) <= tol && Math.abs(p[1] - c[1]) <= tol && Math.abs(p[2] - c[2]) <= tol;
const WHITE = [255, 255, 255];
const GREEN = [0, 170, 0];
const BLUE = [0, 0, 255];
const RED = [255, 0, 0];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// scale(0), scaleX(0) and scaleY(0) paint nothing, and none of them may poison the frame.
check("a scale(0) box and its child paint nothing", near(at(20, 20), WHITE, 12), `got ${at(20, 20)}`);
check("a scaleX(0) box paints nothing", near(at(140, 20), WHITE, 12), `got ${at(140, 20)}`);
check("a scaleY(0) box paints nothing", near(at(140, 80), WHITE, 12), `got ${at(140, 80)}`);
check("content after a singular transform still paints", near(at(20, 130), RED, 12), `got ${at(20, 130)}`);
// A tiny but invertible scale is not singular: the 1e6 descendant paints at 100x40 full size.
check("an inverse-scaled descendant paints through a tiny scale",
  near(at(50, 80), BLUE, 12), `got ${at(50, 80)}`);
check("and it does not paint outside its box", near(at(120, 110), WHITE, 12), `got ${at(120, 110)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
