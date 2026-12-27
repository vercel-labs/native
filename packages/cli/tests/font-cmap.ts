// A @font-face file's tables are read by FreeType and HarfBuzz, as Chrome reads them. A cmap whose
// subtable length or group count is wrong must still render: the libraries bound every read to
// the file, so the page draws instead of taking the app down.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { brotliCompressSync, constants, deflateSync } from "node:zlib";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// The host that reads a font's tables itself is the Linux one; other platforms hand the file to
// the system's font stack.
if (process.platform !== "linux") {
  console.log("ok   font table bounds are read by the Linux host (skipped on this platform)");
  console.log("\nall passed");
  process.exit(0);
}

const match = spawnSync("fc-match", ["-f", "%{file}", "sans-serif"], { encoding: "utf8" });
const source = match.status === 0 ? match.stdout.trim() : "";
if (source === "" || !existsSync(source)) {
  console.log("ok   font table bounds need a system font (fc-match found none; skipped)");
  console.log("\nall passed");
  process.exit(0);
}
const font = readFileSync(source);

/** A table's file offset and length, from the font's table directory. */
function table(tag: string): { off: number; len: number } | null {
  const count = font.readUInt16BE(4);
  for (let i = 0; i < count; i++) {
    const rec = 12 + i * 16;
    if (font.toString("ascii", rec, rec + 4) === tag) {
      return { off: font.readUInt32BE(rec + 8), len: font.readUInt32BE(rec + 12) };
    }
  }
  return null;
}

/** The file offset of the first format 12 subtable of the cmap table. */
function format12(cmap: { off: number; len: number }): number {
  const count = font.readUInt16BE(cmap.off + 2);
  for (let i = 0; i < count; i++) {
    const rec = cmap.off + 4 + i * 8;
    const off = cmap.off + font.readUInt32BE(rec + 4);
    if (off + 2 <= cmap.off + cmap.len && font.readUInt16BE(off) === 12) return off;
  }
  return -1;
}

const cmap = table("cmap");
const sub = cmap === null ? -1 : format12(cmap);
if (sub < 0) {
  console.log("ok   font table bounds need a font with a format 12 cmap (this one has none; skipped)");
  console.log("\nall passed");
  process.exit(0);
}

// Three copies of the same font: one as it is, one whose subtable length stops before its
// groups, and one whose group count runs past them.
const plain = Buffer.from(font);
const short = Buffer.from(font);
short.writeUInt32BE(16, sub + 4);
const groups = Buffer.from(font);
groups.writeUInt32BE(0xffffffff, sub + 12);

/** The SFNT checksum of some bytes: their big-endian 32-bit words summed, zero-padded. */
function checksum(bytes: Buffer): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const word = bytes[i] * 0x1000000 + (bytes[i + 1] ?? 0) * 0x10000 +
      (bytes[i + 2] ?? 0) * 0x100 + (bytes[i + 3] ?? 0);
    sum = (sum + word) >>> 0;
  }
  return sum;
}

/** A copy of the font whose table checksums and head adjustment match its bytes. The test's
 *  corruption is a malformed cmap subtable, which is what a sanitizer rejects; a WOFF2 reader
 *  also checks the container's integrity, so the copies wrapped below have to add up. */
function sanitized(sfnt: Buffer): Buffer {
  const out = Buffer.from(sfnt);
  const count = out.readUInt16BE(4);
  let headOff = -1;
  for (let i = 0; i < count; i++) {
    const rec = 12 + i * 16;
    const off = out.readUInt32BE(rec + 8), len = out.readUInt32BE(rec + 12);
    const data = Buffer.from(out.subarray(off, off + len));
    if (out.toString("ascii", rec, rec + 4) === "head") {
      headOff = off;
      data.writeUInt32BE(0, 8);
    }
    out.writeUInt32BE(checksum(data), rec + 4);
  }
  if (headOff >= 0) {
    out.writeUInt32BE(0, headOff + 8);
    out.writeUInt32BE((0xb1b0afba - checksum(out)) >>> 0, headOff + 8);
  }
  return out;
}

/** The font in a WOFF container: its tables zlib-packed, or stored as they are when packing
 *  does not make them smaller, behind the WOFF header and directory. */
function toWoff(sfnt: Buffer): Buffer {
  const entries: { tag: string; checksum: number; data: Buffer }[] = [];
  const count = sfnt.readUInt16BE(4);
  for (let i = 0; i < count; i++) {
    const rec = 12 + i * 16;
    const off = sfnt.readUInt32BE(rec + 8), len = sfnt.readUInt32BE(rec + 12);
    entries.push({
      tag: sfnt.toString("ascii", rec, rec + 4),
      checksum: sfnt.readUInt32BE(rec + 4),
      data: Buffer.from(sfnt.subarray(off, off + len)),
    });
  }
  entries.sort((a, b) => (a.tag < b.tag ? -1 : 1));
  const header = Buffer.alloc(44 + entries.length * 20);
  header.write("wOFF", 0, "ascii");
  header.writeUInt32BE(sfnt.readUInt32BE(0), 4);
  header.writeUInt16BE(entries.length, 12);
  let totalSfnt = 12 + entries.length * 16;
  for (const entry of entries) totalSfnt += (entry.data.length + 3) & ~3;
  header.writeUInt32BE(totalSfnt, 16);
  const parts: Buffer[] = [];
  let offset = header.length;
  entries.forEach((entry, at) => {
    const packed = deflateSync(entry.data);
    const data = packed.length < entry.data.length ? packed : entry.data;
    const rec = 44 + at * 20;
    header.write(entry.tag, rec, "ascii");
    header.writeUInt32BE(offset, rec + 4);
    header.writeUInt32BE(data.length, rec + 8);
    header.writeUInt32BE(entry.data.length, rec + 12);
    header.writeUInt32BE(entry.checksum, rec + 16);
    parts.push(data, Buffer.alloc(((data.length + 3) & ~3) - data.length));
    offset += (data.length + 3) & ~3;
  });
  const file = Buffer.concat([header, ...parts]);
  file.writeUInt32BE(file.length, 8);
  return file;
}

/** The tags WOFF2 keeps in its table directory by index; anything else is written out. */
const WOFF2_TAGS = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf",
  "loca", "prep", "CFF ", "VORG", "EBDT", "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT",
  "VDMX", "vhea", "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH", "CBDT",
  "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar", "bdat", "bloc", "bsln", "cvar",
  "fdsc", "feat", "fmtx", "fvar", "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd",
  "prop", "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill",
];

/** A number in WOFF2's variable-length encoding: seven bits a byte, high bit continues. */
function base128(value: number): Buffer {
  const bytes = [value & 0x7f];
  value = Math.floor(value / 128);
  while (value > 0) {
    bytes.unshift((value & 0x7f) | 0x80);
    value = Math.floor(value / 128);
  }
  return Buffer.from(bytes);
}

/** The font in a WOFF2 container: one Brotli stream of its tables, glyf and loca stored as they
 *  are (the null transform), behind the WOFF2 header and table directory. */
function toWoff2(sfnt: Buffer): Buffer {
  const entries: { tag: string; data: Buffer }[] = [];
  const count = sfnt.readUInt16BE(4);
  for (let i = 0; i < count; i++) {
    const rec = 12 + i * 16;
    const off = sfnt.readUInt32BE(rec + 8), len = sfnt.readUInt32BE(rec + 12);
    entries.push({ tag: sfnt.toString("ascii", rec, rec + 4), data: Buffer.from(sfnt.subarray(off, off + len)) });
  }
  entries.sort((a, b) => (a.tag < b.tag ? -1 : 1));
  let totalSfnt = 12 + entries.length * 16;
  for (const entry of entries) totalSfnt += (entry.data.length + 3) & ~3;
  const directory: Buffer[] = [];
  for (const entry of entries) {
    const known = WOFF2_TAGS.indexOf(entry.tag);
    const transform = entry.tag === "glyf" || entry.tag === "loca" ? 3 : 0;
    directory.push(Buffer.from([(known < 0 ? 63 : known) | (transform << 6)]));
    if (known < 0) directory.push(Buffer.from(entry.tag, "ascii"));
    directory.push(base128(entry.data.length));
  }
  const stream = Buffer.concat(entries.map((entry) => entry.data));
  const packed = brotliCompressSync(stream, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: stream.length,
    },
  });
  const header = Buffer.alloc(48);
  header.write("wOF2", 0, "ascii");
  header.writeUInt32BE(sfnt.readUInt32BE(0), 4);
  header.writeUInt16BE(entries.length, 12);
  header.writeUInt32BE(totalSfnt, 16);
  header.writeUInt32BE(packed.length, 20);
  // FreeType reads the file in whole words: a WOFF2 whose size is not a multiple of four is
  // rejected, so the container is padded and its length covers the padding.
  let file = Buffer.concat([header, ...directory, packed]);
  const pad = (4 - (file.length % 4)) % 4;
  if (pad > 0) file = Buffer.concat([file, Buffer.alloc(pad)]);
  file.writeUInt32BE(file.length, 8);
  return file;
}

// The same corrupt face in a WOFF and a WOFF2 container: a raw table walk cannot see into
// either, so the host has to ask FreeType for the table it decompressed.
const groupsWoff = toWoff(sanitized(groups));
const groupsWoff2 = toWoff2(sanitized(groups));

// A character the cmap doesn't map measures as glyph 0, the font's missing glyph.
const head = table("head");
const hmtx = table("hmtx");
const upem = head === null ? 0 : font.readUInt16BE(head.off + 18);
const missing = head === null || hmtx === null || upem === 0
  ? 0
  : (font.readUInt16BE(hmtx.off) / upem) * 20 * "Hamburgefonstiv".length;

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=200"><style>
body { margin: 0; font-size: 20px; }
span { white-space: pre; }
@font-face { font-family: Plain; src: url("plain.ttf"); }
@font-face { font-family: Short; src: url("short.ttf"); }
@font-face { font-family: Groups; src: url("groups.ttf"); }
@font-face { font-family: GroupsWoff; src: url("groups.woff"); }
@font-face { font-family: GroupsWoff2; src: url("groups.woff2"); }
</style></head><body>
<span id="plain" style="font-family: Plain">Hamburgefonstiv</span>
<span id="short" style="font-family: Short">Hamburgefonstiv</span>
<span id="groups" style="font-family: Groups">Hamburgefonstiv</span>
<span id="woff" style="font-family: GroupsWoff">Hamburgefonstiv</span>
<span id="woff2" style="font-family: GroupsWoff2">Hamburgefonstiv</span>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const byId = (id: string): HTMLElement => document.getElementById(id)!;
const width = (id: string): number => Math.round(byId(id).getBoundingClientRect().width * 100) / 100;
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    for (const id of ["plain", "short", "groups", "woff", "woff2"]) console.log(id + "=" + width(id));
  });
});
`;

const dir = mkdtempSync(join(tmpdir(), "native-font-cmap-"));
writeFileSync(join(dir, "plain.ttf"), plain);
writeFileSync(join(dir, "short.ttf"), short);
writeFileSync(join(dir, "groups.ttf"), groups);
writeFileSync(join(dir, "groups.woff"), groupsWoff);
writeFileSync(join(dir, "groups.woff2"), groupsWoff2);
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "out.png"), NATIVE_STEPS: "frame | frame" },
});
if (r.status !== 0) throw new Error(`render failed (exit ${r.status ?? r.signal})\n${r.stderr}`);

const widths: Record<string, number> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^(\w+)=([\d.]+)$/.exec(line.trim());
  if (m) widths[m[1]] = Number(m[2]);
}

check("the font as it is maps the text", widths.plain > 0, `plain ${widths.plain}`);
check("a group count past the table still renders the font", widths.groups > 0,
  `groups ${widths.groups}`);
check("a subtable length before its groups still renders the font", widths.short > 0,
  `short ${widths.short}`);
// FreeType fails closed on a group count it cannot trust: the characters draw as the missing
// glyph rather than as whichever glyphs the bad offsets would name.
check("a group count past the table names no glyphs", Math.abs(widths.groups - missing) < 0.05,
  `groups ${widths.groups}, missing glyph ${missing.toFixed(2)}`);
// The sanitizer trusts neither the group count nor a length that stops before the groups, so a
// subtable short of its own array draws the missing glyph as well.
check("a subtable length before its groups names no glyphs", Math.abs(widths.short - missing) < 0.05,
  `short ${widths.short}, missing glyph ${missing.toFixed(2)}`);
// The container does not change what the sanitizer sees: a WOFF or WOFF2 face with the same
// corrupt cmap draws the missing glyph too.
check("a WOFF face's corrupt cmap names no glyphs", Math.abs(widths.woff - missing) < 0.05,
  `woff ${widths.woff}, missing glyph ${missing.toFixed(2)}`);
check("a WOFF2 face's corrupt cmap names no glyphs", Math.abs(widths.woff2 - missing) < 0.05,
  `woff2 ${widths.woff2}, missing glyph ${missing.toFixed(2)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
