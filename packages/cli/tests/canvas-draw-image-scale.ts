// Canvas drawImage of an opaque image: the canvas re-samples the picture with vImage on a
// backend that has it (macOS, for a plain draw: opaque source, source-over at full alpha, no
// clip, identity transform, destination wholly on the canvas). The cases here are the ones that
// path has to get exactly right: a 1:1 draw, source rects from the top and bottom rows (a
// vertical flip would swap them), and a whole-image 2x scale.
//   npm test
//   node tests/canvas-draw-image-scale.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// A 4x4 PNG with no alpha channel: rows red, green, blue, white. A draw of an opaque image is
// the one the vImage path takes on macOS.
const IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGP4z8AAR0hMdN5/JAAA0m8X6YFvxBYAAAAASUVORK5CYII=";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=100"><style>
body { margin: 0; }
canvas { display: block; }
</style></head><body>
<img id="i" src="data:image/png;base64,${IMAGE}">
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const img = document.getElementById("i") as HTMLImageElement;
function canvas(w: number, h: number): CanvasRenderingContext2D {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  document.body.appendChild(c);
  return c.getContext("2d")!;
}
function pixels(ctx: CanvasRenderingContext2D, w: number, h: number): string {
  const px = ctx.getImageData(0, 0, w, h).data;
  let line = "";
  for (let i = 0; i < px.length; i++) line += (i === 0 ? "" : ",") + px[i];
  return line;
}
img.decode().then(() => {
  const full = canvas(4, 4);
  full.drawImage(img, 0, 0);
  console.log("full " + pixels(full, 4, 4));
  const top = canvas(4, 1);
  top.drawImage(img, 0, 0, 4, 1, 0, 0, 4, 1);
  console.log("top " + pixels(top, 4, 1));
  const bottom = canvas(4, 1);
  bottom.drawImage(img, 0, 3, 4, 1, 0, 0, 4, 1);
  console.log("bottom " + pixels(bottom, 4, 1));
  const up = canvas(8, 8);
  up.drawImage(img, 0, 0, 4, 4, 0, 0, 8, 8);
  console.log("up " + pixels(up, 8, 8));
  // A rect whose edges are huge, negative or NaN draws nothing and must not be written through:
  // an int sum of two rect edges wraps, and a double no int holds converts to nothing defined.
  const wild = canvas(4, 4);
  wild.drawImage(img, 2147483000, 0, 1000, 1000);
  wild.drawImage(img, 0, 2147483000, 1000, 1000);
  wild.drawImage(img, -2147483000, -2147483000, 1000, 1000);
  wild.drawImage(img, 1e300, 1e300, 1e300, 1e300);
  wild.drawImage(img, 0, 0, 1e300, 4);
  wild.drawImage(img, NaN, 0, 4, 4);
  wild.drawImage(img, 6.5, 6.5, 2, 2);
  console.log("wild " + pixels(wild, 4, 4));
  // The canvas still draws normally afterwards.
  const after = canvas(4, 4);
  after.drawImage(img, 0, 0);
  console.log("after " + pixels(after, 4, 4));
}).catch((e: Error) => { console.log("decode-failed " + e.message); });
`;

const dir = mkdtempSync(join(tmpdir(), "native-drawimage-scale-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "wait 500" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
function line(name: string): number[] {
  const found = r.stdout.split("\n").find((l) => l.startsWith(`${name} `));
  check(`prints the ${name} draw`, found !== undefined);
  return found ? found.slice(name.length + 1).split(",").map(Number) : [];
}
function exact(name: string, got: number[], want: number[]): void {
  let at = -1;
  for (let i = 0; i < Math.min(got.length, want.length); i++) if (got[i] !== want[i]) { at = i; break; }
  const how = got.length !== want.length ? `got ${got.length} values, want ${want.length}`
    : at < 0 ? "" : `at ${at}: ${got[at]} not ${want[at]}`;
  check(name, how === "", how);
}
function near(name: string, got: number[], want: number[], spread: number): void {
  let at = -1;
  const n = Math.min(got.length, want.length);
  for (let i = 0; i < n; i++) if (Math.abs(got[i] - want[i]) > spread) { at = i; break; }
  const how = got.length !== want.length ? `got ${got.length} values, want ${want.length}`
    : at < 0 ? "" : `at ${at}: ${got[at]} not ${want[at]} ±${spread}`;
  check(name, how === "", how);
}

/** RGBA rows for one colour. */
function row(r: number, g: number, b: number, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(r, g, b, 255);
  return out;
}

const RED = row(255, 0, 0, 4);
const GREEN = row(0, 255, 0, 4);
const BLUE = row(0, 0, 255, 4);
const WHITE = row(255, 255, 255, 4);

// A 1:1 draw copies the image's pixels exactly, top row first.
exact("a 1:1 draw is the image, top row first",
  line("full"), [...RED, ...GREEN, ...BLUE, ...WHITE]);
// Source rects from the top and bottom rows draw those rows: a draw that counted y from the
// image's bottom would swap them.
exact("a source rect from the top row is red", line("top"), RED);
exact("a source rect from the bottom row is white", line("bottom"), WHITE);
// Doubling the image keeps its colours in order: the top two rows are red, then two green, two
// blue and two white. A scaled draw's filter differs between backends (and between a vImage
// scale and CoreGraphics' interpolation), so the rows are checked by which channel leads, not by
// exact values: a flip or a wrong source window cannot pass this.
const up = line("up");
function rowMean(values: number[], y: number, w: number): number[] {
  const out = [0, 0, 0];
  for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) out[c] += values[(y * w + x) * 4 + c];
  return out.map((v) => v / w);
}
const means = [0, 1, 2, 3, 4, 5, 6, 7].map((y) => rowMean(up, y, 8));
const lead = (m: number[]): string => (m[0] > m[1] && m[0] > m[2] ? "r" : m[1] > m[2] ? "g" : "b");
check("a 2x draw keeps the red rows on top", means.slice(0, 2).every((m) => lead(m) === "r"),
  means.slice(0, 2).map(lead).join(""));
check("a 2x draw keeps the green rows next", means.slice(2, 4).every((m) => lead(m) === "g"),
  means.slice(2, 4).map(lead).join(""));
check("a 2x draw keeps the blue rows below them", means.slice(4, 6).every((m) => lead(m) === "b"),
  means.slice(4, 6).map(lead).join(""));
check("a 2x draw ends on the white rows", means.slice(6).every((m) => m.every((v) => v >= 150)),
  JSON.stringify(means.slice(6)));

// Nothing reached the canvas: every rect above is off it, and an off-canvas draw paints nothing.
exact("an off-canvas rect paints nothing", line("wild"), new Array(4 * 4 * 4).fill(0));
exact("the canvas still draws after an off-canvas rect", line("after"), [...RED, ...GREEN, ...BLUE, ...WHITE]);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
