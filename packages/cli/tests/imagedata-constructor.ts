// ImageData's two DOM constructor forms: `new ImageData(width, height[, data])` and
// `new ImageData(data, width[, height])`, the form a page writes when it converts pixels back
// from a canvas (a size-first-only constructor refused the second form with a type error).
// The data form's height follows from the buffer when it is omitted; a buffer whose length is
// not a multiple of four is an InvalidStateError, and one that does not make whole rows of the
// named width is an IndexSizeError, as Chrome's constructor throws.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; }
</style></head><body>
<canvas id="c" width="4" height="2"></canvas>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const a = new ImageData(2, 3);
console.log("size " + a.width + "x" + a.height + " " + a.data.length + " " + a.data[0]);

const pixels = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]);
const b = new ImageData(pixels, 2);
console.log("data " + b.width + "x" + b.height + " " + b.data.length + " " + b.data[0] + " " + b.data[5]);

const c = new ImageData(pixels, 2, 1);
console.log("sized " + c.width + "x" + c.height + " " + c.data.length);

let err = "none";
try {
  new ImageData(new Uint8ClampedArray(7), 2, 1);
} catch (e) {
  err = (e as Error).message.split(":")[0];
}
console.log("bad " + err);

// The size-first constructor refuses an empty size, and the data form refuses an empty buffer.
let zeroSize = "none";
try {
  new ImageData(0, 1);
} catch (e) {
  zeroSize = (e as Error).message.split(":")[0];
}
console.log("zero-size " + zeroSize);
let zeroData = "none";
try {
  new ImageData(new Uint8ClampedArray(0), 1);
} catch (e) {
  zeroData = (e as Error).message.split(":")[0];
}
console.log("zero-data " + zeroData);

// The settings object names a color space and pixel format; an unknown color space is a
// TypeError, as the enum conversion is.
const tuned = new ImageData(2, 2, { colorSpace: "display-p3" });
console.log("tuned " + tuned.colorSpace + " " + tuned.pixelFormat);
let badSpace = "none";
try {
  new ImageData(2, 2, { colorSpace: "bogus" });
} catch (e) {
  badSpace = (e as Error).message.split(":")[0];
}
console.log("bad-space " + badSpace);

// Chrome converts an explicit height whenever a settings argument follows it: an explicit
// undefined height with settings is an IndexSizeError, while the same call without settings
// derives the height. A real height keeps the settings, and these P3 bytes become red in the
// sRGB canvas while the unlabelled copy keeps its bytes.
const p3pixels = new Uint8ClampedArray([234, 51, 35, 255]);
let undefinedSettings = "none";
try {
  new ImageData(p3pixels, 1, undefined, { colorSpace: "display-p3" });
} catch (e) {
  undefinedSettings = (e as Error).message.split(":")[0];
}
console.log("undefined-settings " + undefinedSettings);
const plain = new ImageData(p3pixels, 1, undefined);
console.log("plain-height " + plain.width + "x" + plain.height + " " + plain.colorSpace);
const labelled = new ImageData(p3pixels, 1, 1, { colorSpace: "display-p3" });
console.log("explicit-height " + labelled.colorSpace);

// The data form's errors: empty or ragged buffers are InvalidStateError, a size the buffer can't
// fill is IndexSizeError, and a view that isn't a Uint8ClampedArray is a TypeError.
function kindOf(f: () => void): string {
  try {
    f();
    return "none";
  } catch (e) {
    return (e as Error).message.split(":")[0];
  }
}
console.log("bounds " + kindOf(() => new ImageData(new Uint8ClampedArray(0), 1))
  + " " + kindOf(() => new ImageData(new Uint8ClampedArray(3), 1))
  + " " + kindOf(() => new ImageData(new Uint8ClampedArray(4), 0))
  + " " + kindOf(() => new ImageData(new Uint8ClampedArray(4), 1, 2))
  + " " + kindOf(() => new ImageData(new Uint8Array(8), 1, 2))
  + " " + kindOf(() => new ImageData(new Int8Array(8), 1, 2)));

// A canvas round trip through the data form: read the pixels, hand them back, write them down.
const ctx = (document.getElementById("c") as HTMLCanvasElement).getContext("2d")!;
ctx.fillStyle = "#ff0000";
ctx.fillRect(0, 0, 2, 1);
const read = ctx.getImageData(0, 0, 2, 1);
const copy = new ImageData(read.data, 2, 1);
console.log("round " + copy.width + "x" + copy.height + " " + copy.data[0] + "," + copy.data[1] + "," + copy.data[2] + "," + copy.data[3]);
ctx.putImageData(labelled, 2, 0);
ctx.putImageData(plain, 3, 0);
const converted = ctx.getImageData(2, 0, 1, 1).data;
const kept = ctx.getImageData(3, 0, 1, 1).data;
console.log("explicit-p3 " + converted[0] + "," + converted[1] + "," + converted[2] + "," + converted[3]
  + " plain-srgb " + kept[0] + "," + kept[1] + "," + kept[2] + "," + kept[3]);
`;

const dir = mkdtempSync(join(tmpdir(), "native-imagedata-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 0" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const EXPECTED = [
  "size 2x3 24 0",
  "data 2x1 8 255 255",
  "sized 2x1 8",
  "bad InvalidStateError",
  "zero-size IndexSizeError",
  "zero-data InvalidStateError",
  "tuned display-p3 rgba-unorm8",
  "bad-space TypeError",
  "undefined-settings IndexSizeError",
  "plain-height 1x1 srgb",
  "explicit-height display-p3",
  "bounds InvalidStateError InvalidStateError IndexSizeError IndexSizeError TypeError TypeError",
  "round 2x1 255,0,0,255",
  "explicit-p3 255,0,0,255 plain-srgb 234,51,35,255",
];

const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
