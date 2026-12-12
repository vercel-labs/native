// A square fill inside a rounded clip and a rounded fill of the same shape must land on the same
// edge pixels. The Linux host blends a shape fill through a coverage mask for rounding; through a
// clip, that mask multiplied the clip's own coverage into the fill's and painted a lighter edge.
// The corner arc's midpoint is a half-covered pixel in both cases and is where the two differ.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=200"><style>
body { margin: 0; background: #000000; }
.box { position: absolute; top: 20px; width: 160px; height: 160px; border-radius: 40px; }
#clipped { left: 20px; overflow: hidden; }
#clipped > div { width: 160px; height: 160px; background: #ffffff; }
#filled { left: 220px; background: #ffffff; }
</style></head><body>
<div class="box" id="clipped"><div></div></div>
<div class="box" id="filled"></div>
</body></html>`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-shape-fill-clip-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const img = decodePng(png);
const at = (cx: number, cy: number): number[] => {
  const o = (Math.floor(cy * 2) * img.w + Math.floor(cx * 2)) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
};

// The top-left arc's midpoint of a 40 px radius corner: r*(1 - 1/sqrt(2)) in from both edges.
const inset = 40 * (1 - Math.SQRT1_2);
const clipped = at(20 + inset, 20 + inset);
const filled = at(220 + inset, 20 + inset);
check("the rounded fill is a half-covered edge pixel",
  filled[0] > 70 && filled[0] < 200, `filled ${filled.join(",")}`);
check("a fill inside a rounded clip lands on the same edge pixel",
  Math.abs(clipped[0] - filled[0]) <= 16, `clipped ${clipped.join(",")}, filled ${filled.join(",")}`);
check("both interiors are the fill colour", (() => {
  const a = at(100, 100), z = at(300, 100);
  return a.every((v) => v > 250) && z.every((v) => v > 250);
})(), `interiors ${at(100, 100).join(",")} / ${at(300, 100).join(",")}`);

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall shape fill clip checks passed");
