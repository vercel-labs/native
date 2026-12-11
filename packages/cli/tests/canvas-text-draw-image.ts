// A fillText leaves no path behind: a later drawImage clips to its own destination rectangle, so
// it paints only there and never over the glyphs already on the canvas. The rows read the bitmap
// back through getImageData; Chrome 158 gives the same answers for the same page.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=48, height=32"><style>
body { margin: 0; background: #ffffff; }
canvas { position: absolute; left: 0; top: 0; }
</style></head><body>
<canvas id="c" width="40" height="24"></canvas>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const canvas = document.getElementById("c") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const at = (x: number, y: number): string => {
  const d = ctx.getImageData(x, y, 1, 1).data;
  return d[0] + "," + d[1] + "," + d[2] + "," + d[3];
};

ctx.fillStyle = "#000000";
ctx.font = "20px 'DejaVu Sans Mono'";
ctx.fillText("M", 2, 20);
// The first pixel of solid ink, which the glyph path covers.
let gx = -1;
let gy = -1;
for (let y = 0; y < 24 && gx < 0; y++) {
  for (let x = 0; x < 20; x++) {
    const d = ctx.getImageData(x, y, 1, 1).data;
    if (d[3] > 200 && d[0] < 40) { gx = x; gy = y; break; }
  }
}
const before = at(gx, gy);
console.log("glyph " + gx + "," + gy + " " + before);

// A small red image drawn to the right of the text.
const red = document.createElement("canvas") as HTMLCanvasElement;
red.width = 4; red.height = 4;
const r = red.getContext("2d")!;
r.fillStyle = "#ff0000";
r.fillRect(0, 0, 4, 4);
ctx.drawImage(red, 30, 2, 6, 6);

console.log("same " + (at(gx, gy) === before));
console.log("dest " + at(32, 4));
console.log("away " + at(24, 14));
`;

const dir = mkdtempSync(join(tmpdir(), "native-canvas-text-draw-image-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
// A headless run (the snapshot makes it one) paints the page and exits; a windowed run on a
// headless host would spin in its event loop.
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
check("the glyph was found", got.length === 4 && /^glyph [0-9]+,[0-9]+ [0-9]+,[0-9]+,[0-9]+,[0-9]+$/.test(got[0]),
  got[0] ?? "no line");
check("drawImage leaves the glyph's pixels alone", got[1] === "same true", `got ${JSON.stringify(got[1])}`);
check("the image paints inside its destination", got[2] === "dest 255,0,0,255", `got ${JSON.stringify(got[2])}`);
check("and nowhere else", got[3] === "away 0,0,0,0", `got ${JSON.stringify(got[3])}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
