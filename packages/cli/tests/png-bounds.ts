// A PNG's header decides how much picture its data holds, and the icon pipeline reads files a
// build is handed. Two crafted files must be refused rather than inflated or allocated: a stream
// that inflates past the size the header promises, and a header whose dimensions are absurd. The
// cover scaler must also stay bounded by the icon size, not by a thin picture's long side.
//   npm test

import { deflateSync } from "node:zlib";
import { coverPng, readPng, type Raster } from "../compiler/png.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const body = Buffer.concat([head, data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([body, tail]);
}

/** A grey PNG whose IDAT is `payload` deflated, whatever its header says. */
function pngOf(width: number, height: number, payload: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // eight bits a sample
  ihdr[9] = 0;   // greyscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(payload)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const dir = mkdtempSync(join(tmpdir(), "native-png-bounds-"));
const read = (name: string, bytes: Buffer): ReturnType<typeof readPng> => {
  const file = join(dir, name);
  writeFileSync(file, bytes);
  return readPng(file);
};

// A 16x16 picture promises 16 * (16 + 1) = 272 bytes of data; this stream holds four times that.
const promised = 16 * 17;
const overlong = read("overlong.png", pngOf(16, 16, Buffer.alloc(promised * 4, 0x7f)));
check("a stream longer than the header promises is refused", overlong === null,
  overlong === null ? "" : `read ${overlong.width}x${overlong.height}`);

// A header that claims billions of pixels must be refused rather than allocated.
let absurd: ReturnType<typeof readPng> | "threw" = null;
try {
  absurd = read("absurd.png", pngOf(0xffffffff, 1, Buffer.alloc(8, 0)));
} catch (e) {
  absurd = "threw";
}
check("absurd dimensions are refused, not thrown", absurd === null, `result ${String(absurd)}`);

// The cover scaler crops the source to the square first: a 20000x2 picture must cost the output
// size, not 824 x 8.24 million pixels.
const thin: Raster = { width: 20000, height: 2, rgba: new Uint8Array(20000 * 2 * 4) };
for (let i = 0; i < 20000 * 2; i++) {
  thin.rgba[i * 4] = 200;
  thin.rgba[i * 4 + 3] = 255;
}
let covered: Raster | "threw" = "threw";
try {
  covered = coverPng(thin, 824);
} catch {
  covered = "threw";
}
check("a very thin picture covers the icon size", covered !== "threw" && covered.width === 824 && covered.height === 824,
  covered === "threw" ? "threw" : `${covered.width}x${covered.height}`);
check("its colour fills the square", covered !== "threw" && covered.rgba[(400 * 824 + 400) * 4] > 150,
  covered === "threw" ? "threw" : `centre ${covered.rgba[(400 * 824 + 400) * 4]}`);

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall png bounds checks passed");
