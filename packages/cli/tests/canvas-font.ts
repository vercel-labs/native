// Canvas text uses the fonts the page has: a family @font-face loaded is the face `fillText` and
// `measureText` use, the family list falls to its later families, and `ctx.font` reads back the
// shorthand it was given, as a browser's does. The rows are Chrome 158's for the same page (the
// Geist variable face the font tests use, registered as "Geist Test"). That face covers
// "Hamburgefonstiv" in full, so a width row measures the face itself and not a fallback face whose
// metrics differ between browsers and machines.
//
// Two shapes Chrome takes and the parser must too:
//   - whitespace around the line-height slash: `12px / 1.5 "Geist Test"` is the same font as
//     `12px "Geist Test"` (a canvas font has no line height, so it is not read back);
//   - a family the host has no face for is walked past: `"Not Registered", "Geist Test"` draws
//     Geist, and a generic keyword in the list wins where it comes first.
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
<canvas id="c" width="300" height="120"></canvas>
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
  // Whitespace around the line-height slash is allowed, and the line height is not read back.
  '12px / 1.5 "Geist Test"',
  '12px/1.5 "Geist Test"',
  '12px /1.5 "Geist Test"',
  '12px/ 1.5 "Geist Test"',
  '12px / normal "Geist Test"',
  // A family with no face is walked past, so the first available family draws, as Chrome does.
  '16px "Not Registered", "Geist Test"',
  '16px "Not Registered", "Also Not", "Geist Test"',
  '16px "Not Registered", monospace',
  '16px "Not Registered", monospace, "Geist Test"',
  '16px monospace, "Geist Test"',
];
for (let i = 0; i < sets.length; i++) {
  ctx.font = sets[i];
  console.log(i + "|" + ctx.font + "|" + ctx.measureText("Hamburgefonstiv").width.toFixed(2));
}
ctx.font = "16px monospace";
ctx.font = "nonsense";
console.log("invalid " + ctx.font);
// The painted rows: the face's glyphs and the family the list falls to, read back as the left edge
// of the ink and its width.
ctx.clearRect(0, 0, 300, 120);
const paints = [
  '12px / 1.5 "Geist Test"',
  '16px "Not Registered", "Geist Test"',
  '500 16px "Geist Test"',
];
const boxes: string[] = [];
for (let i = 0; i < paints.length; i++) {
  const baseline = 24 + i * 40;
  ctx.clearRect(0, baseline - 20, 300, 36);
  ctx.font = paints[i];
  ctx.fillStyle = "#000000";
  ctx.fillText("Hamburgefonstiv", 10, baseline);
  const d = ctx.getImageData(0, baseline - 20, 300, 36).data;
  let minX = 1e9;
  let maxX = -1e9;
  for (let y = 0; y < 36; y++) {
    for (let x = 0; x < 300; x++) {
      if (d[(y * 300 + x) * 4 + 3] > 200) { if (x < minX) minX = x; if (x > maxX) maxX = x; }
    }
  }
  boxes.push(minX + ":" + (maxX - minX + 1));
}
console.log("painted " + boxes.join(" "));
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
// character run takes in that face is Chrome's within a pixel. A system monospace row has no fixed
// width to compare (its face is the machine's), so only its read-back is checked; a list that
// starts with monospace is checked against plain monospace below.
const READBACK = [
  '500 16px "Geist Test"',
  '16px "Geist Test"',
  '500 16px "Geist Test", monospace',
  '16px monospace',
  '500 16px "gEiSt TeSt"',
  '16px "Geist Test"',
  '12px "Geist Test"',
  '12px "Geist Test"',
  '12px "Geist Test"',
  '12px "Geist Test"',
  '12px "Geist Test"',
  '16px "Not Registered", "Geist Test"',
  '16px "Not Registered", "Also Not", "Geist Test"',
  '16px "Not Registered", monospace',
  '16px "Not Registered", monospace, "Geist Test"',
  '16px monospace, "Geist Test"',
];
// The face covers the whole string, so its width is the face's own and the same in every browser
// and on every machine.
const WIDTH: (number | null)[] = [
  132.0, 129.0, 132.0, null, 132.0, 129.0,
  97.0, 97.0, 97.0, 97.0, 97.0,
  129.0, 129.0, null, null, null,
];
for (let i = 0; i < READBACK.length; i++) {
  const parts = line(i).split("|");
  const width = WIDTH[i];
  check(`set ${i + 1} reads back${width === null ? "" : " and measures"} as Chrome does`, parts.length === 3 &&
    parts[0] === String(i) && parts[1] === READBACK[i] &&
    (width === null || Math.abs(parseFloat(parts[2]) - width) <= 1.5),
    `got ${JSON.stringify(line(i))}, want "${i}|${READBACK[i]}|${width === null ? "any" : width.toFixed(2)}"`);
}
check("a value the shorthand can't parse leaves the font alone", line(16) === "invalid 16px monospace", `got ${JSON.stringify(line(16))}`);
// A list that starts with a generic family draws that face, as Chrome does: the rows that name
// monospace first measure exactly what plain monospace does, whatever the machine's face is.
const monoWidth = parseFloat(line(3).split("|")[2] ?? "");
for (const i of [13, 14, 15]) {
  const w = parseFloat(line(i).split("|")[2] ?? "");
  check(`set ${i + 1} draws the monospace the list starts with`, Number.isFinite(w) && Math.abs(w - monoWidth) <= 0.01,
    `got ${JSON.stringify(line(i))}, want width ${monoWidth}`);
}
// Chrome paints the 12px face at x 11..105 (95 wide), the 16px face at 11..138 (128 wide) and the
// 500-weight face at 11..141 (131 wide); a pixel of antialiasing may differ by host.
const painted = /^painted ([0-9]+:[0-9]+) ([0-9]+:[0-9]+) ([0-9]+:[0-9]+)$/.exec(line(17));
const want = [[11, 95], [11, 128], [11, 131]];
check("each painted row is the face Chrome draws it in", painted !== null &&
  want.every(([x, w], i) => {
    const [gx, gw] = (painted[i + 1] ?? "").split(":").map((s) => parseInt(s, 10));
    return Math.abs(gx - x) <= 2 && Math.abs(gw - w) <= 3;
  }),
  `got ${JSON.stringify(line(17))}, want "painted 11:95 11:128 11:131" within 2 px`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
