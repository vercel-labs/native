// A box that paints through an effect layer — `isolation: isolate`, a filter, a blend mode or an
// opacity group — and whose own transform moves it: the layer is cut from the pixels the box
// paints into, so the box must land where its transform puts it, as Chrome does. On Linux the
// effect layer used the page's base matrix instead of the current CTM, so every transformed effect
// box painted at its untransformed position (Facet's segmented control, 175.5 CSS px off).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inflateSync } from "node:zlib";

interface Image {
  w: number;
  h: number;
  rgba: Uint8Array;
}

function decodePng(path: string): Image {
  const b = readFileSync(path);
  let i = 8;
  let w = 0;
  let h = 0;
  const idat: Buffer[] = [];
  while (i < b.length) {
    const len = b.readUInt32BE(i);
    const type = b.toString("ascii", i + 4, i + 8);
    const data = b.subarray(i + 8, i + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
    }
    if (type === "IDAT") idat.push(data);
    i += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = w * bpp + 1;
  const out = new Uint8Array(w * h * bpp);
  let prev = new Uint8Array(w * bpp);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * stride];
    const line = raw.subarray(y * stride + 1, y * stride + 1 + w * bpp);
    const cur = new Uint8Array(w * bpp);
    for (let x = 0; x < w * bpp; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const up = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (a + up) >> 1;
      else if (filter === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      cur[x] = v & 255;
    }
    out.set(cur, y * w * bpp);
    prev = cur;
  }
  return { w, h, rgba: out };
}

// Every box is 200x40, absolutely positioned at left: 50% with translateX(-50%): 360..560 of the
// 920-wide window. Move one box's transform onto the wrong side and it lands at 460..660 instead.
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=920, height=560">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { background: #fff; }
  .b { position: absolute; left: 50%; transform: translateX(-50%); width: 200px; height: 40px; background: #0000ff; }
  #iso { top: 20px; isolation: isolate; }
  #filter { top: 80px; filter: brightness(1); }
  #blend { top: 140px; mix-blend-mode: multiply; }
  #opacity { top: 200px; opacity: 0.99; background: #0000ff; }
  #plain { top: 260px; background: #ff0000; }
</style></head>
<body>
<div class="b" id="iso"></div>
<div class="b" id="filter"></div>
<div class="b" id="blend"></div>
<div class="b" id="opacity"></div>
<div class="b" id="plain"></div>
</body></html>`;

function buildAndRun(): Image {
  const dir = mkdtempSync(join(tmpdir(), "native-effect-transform-"));
  writeFileSync(join(dir, "index.html"), PAGE);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
  const png = join(dir, "out.png");
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  return decodePng(png);
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const img = buildAndRun();
const rgb = (x: number, y: number): number[] => {
  const o = (Math.round(y * 2) * img.w + Math.round(x * 2)) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
};
const near = (x: number, y: number, c: number[], tol = 24): boolean => {
  const p = rgb(x, y);
  return Math.abs(p[0] - c[0]) <= tol && Math.abs(p[1] - c[1]) <= tol && Math.abs(p[2] - c[2]) <= tol;
};
const BLUE = [0, 0, 255];
const RED = [255, 0, 0];
const WHITE = [255, 255, 255];

// y is the middle of each 40px box.
const cases: [string, number][] = [
  ["isolation: isolate", 40],
  ["filter", 100],
  ["mix-blend-mode", 160],
  ["an opacity group", 220],
];
for (const [name, y] of cases) {
  check(`${name} + translateX(-50%) is centred`, near(460, y, BLUE), `centre ${rgb(460, y)}`);
  check(`${name} keeps its left half inside 360..460`, near(380, y, BLUE), `left ${rgb(380, y)}`);
  check(`${name} does not paint at the untransformed 460..660`, near(600, y, WHITE), `right ${rgb(600, y)}`);
  check(`${name} leaves 340..360 clear`, near(350, y, WHITE), `margin ${rgb(350, y)}`);
}
// The plain box is the control: it already painted in the right place before the fix.
check("a plain transformed box is centred", near(460, 280, RED), `centre ${rgb(460, 280)}`);
check("a plain transformed box does not paint past 560", near(600, 280, WHITE), `right ${rgb(600, 280)}`);

if (failed > 0) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
