// Canvas text uses the fonts the page has: a family @font-face loaded is the face `fillText` and
// `measureText` use, the family list falls to its later families, and `ctx.font` reads back the
// shorthand it was given, as a browser's does. The rows are Chrome 158's for the same page (the
// Geist variable face the font tests use, registered as "Geist Test"). That face covers
// "Hamburgefonstiv" in full, so a width row measures the face itself and not a fallback face whose
// metrics differ between browsers and machines.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=320, height=120"><style>
@font-face { font-family: "Geist Test"; src: url("Geist-Variable-Subset.ttf"); }
body { margin: 0; background: #ffffff; }
canvas { position: absolute; left: 0; top: 0; }
</style></head><body>
<canvas id="c" width="300" height="40"></canvas>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const canvas = document.getElementById("c") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const sets = [
  '500 16px "Geist Test"',
  '16px "Geist Test"',
  '500 16px "Geist Test", monospace',
  '16px monospace',
  // A family matches case-insensitively, and the getter keeps the author's spelling; an unquoted
  // two-word family is read back quoted, as Chrome serializes it.
  '500 16px "gEiSt TeSt"',
  '16px Geist Test',
];
for (let i = 0; i < sets.length; i++) {
  ctx.font = sets[i];
  console.log(i + "|" + ctx.font + "|" + ctx.measureText("Hamburgefonstiv").width.toFixed(2));
}
ctx.font = "16px monospace";
ctx.font = "nonsense";
console.log("invalid " + ctx.font);
// The painted row: the face's glyphs with the monospace fallback the list names, read back as the
// left edge of the ink and its width.
ctx.clearRect(0, 0, 300, 40);
ctx.font = '500 16px "Geist Test"';
ctx.fillStyle = "#000000";
ctx.fillText("Hamburgefonstiv", 10, 30);
let minX = 1e9;
let maxX = -1e9;
for (let y = 0; y < 40; y++) {
  for (let x = 0; x < 300; x++) {
    const d = ctx.getImageData(x, y, 1, 1).data;
    if (d[3] > 200) { if (x < minX) minX = x; if (x > maxX) maxX = x; }
  }
}
console.log("painted " + minX + " " + (maxX - minX + 1));
`;

const dir = mkdtempSync(join(tmpdir(), "native-canvas-font-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
writeFileSync(join(dir, "Geist-Variable-Subset.ttf"), readFileSync(join(HERE, "fonts", "Geist-Variable-Subset.ttf")));
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
const line = (i: number): string => got[i] ?? "no line";

// The getter reads back the shorthand Chrome reads back for the same string, and the width a
// character run takes in that face is Chrome's within a pixel.
const READBACK = [
  '500 16px "Geist Test"',
  '16px "Geist Test"',
  '500 16px "Geist Test", monospace',
  '16px monospace',
  '500 16px "gEiSt TeSt"',
  '16px "Geist Test"',
];
// The face covers the whole string, so its width is the face's own and the same in every browser
// and on every machine; the system monospace row has no width of its own to compare (its face is
// the machine's), so only its read-back is checked.
const WIDTH: (number | null)[] = [132.0, 129.0, 132.0, null, 132.0, 129.0];
for (let i = 0; i < READBACK.length; i++) {
  const parts = line(i).split("|");
  const width = WIDTH[i];
  check(`set ${i + 1} reads back${width === null ? "" : " and measures"} as Chrome does`, parts.length === 3 &&
    parts[0] === String(i) && parts[1] === READBACK[i] &&
    (width === null || Math.abs(parseFloat(parts[2]) - width) <= 1.5),
    `got ${JSON.stringify(line(i))}, want "${i}|${READBACK[i]}|${width === null ? "any" : width.toFixed(2)}"`);
}
check("a value the shorthand can't parse leaves the font alone", line(6) === "invalid 16px monospace", `got ${JSON.stringify(line(6))}`);
const painted = /^painted ([0-9-]+) ([0-9-]+)$/.exec(line(7));
check("the painted label is the face and its fallback, where Chrome draws it", painted !== null &&
  Math.abs(parseInt(painted[1], 10) - 12) <= 2 && Math.abs(parseInt(painted[2], 10) - 129) <= 2,
  `got ${JSON.stringify(line(7))}, want "painted 12 129" within 2 px`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
