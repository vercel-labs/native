// `data:` image URLs: base64 and percent-encoded, in the markup, in a style sheet and in URLs a
// script builds after the build. A static image is decoded while the app is built and written out
// as a file; one a script sets is decoded and written out by the runtime. SVG, PNG, JPEG, GIF,
// BMP and ICO media types are read, whitespace and charset parameters are allowed, and a
// malformed or oversized payload leaves the image unloaded instead of failing the app.
//   npm test

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodeDataImageUrl, decodeDataUrlPayload, isSvgDocument } from "../compiler/data-url-image.ts";
import { writePrivateBytes } from "../compiler/compile.ts";
import { WRITTEN_LIMIT, dataImagePath, decodeDataImageUrl as runtimeDecodeDataImageUrl, decodeDataUrlPayload as runtimeDecodeDataUrlPayload, forgetDataImagePath, isReplaceableRenameError } from "../runtime/data-image-url.ts";
import { RUNTIME_DATA_LIMIT, RuntimeDataCache, type RuntimeDataFile } from "../runtime/data-image-cache.ts";
import { isAbsolutePath } from "../runtime/assets.ts";
import { decodePng, encodePng } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const solid = (rgb: number[]): Buffer => encodePng(4, 4, () => rgb);
const b64 = (bytes: Buffer): string => bytes.toString("base64");
const pngUrl = (rgb: number[], params = ""): string => `data:image/png${params};base64,${b64(solid(rgb))}`;
const svg = (fill: string): string =>
  `<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'><rect width='20' height='20' fill='${fill}'/></svg>`;
const svgPercent = (fill: string): string => `data:image/svg+xml,${encodeURIComponent(svg(fill))}`;
const svgBase64 = (fill: string): string => `data:image/svg+xml;base64,${b64(Buffer.from(svg(fill)))}`;
const svgUtf8 = (fill: string): string => `data:image/svg+xml;utf8,${svg(fill)}`;

// The decoder itself: whitespace in base64, charset parameters, both SVG spellings, and the
// malformed and oversized payloads that have to be refused.
{
  const png = solid([1, 2, 3]);
  const plain = decodeDataImageUrl(pngUrl([1, 2, 3]));
  check("base64 decodes", plain !== null && Buffer.from(plain.bytes).equals(png));
  const split = b64(png);
  const wrapped = decodeDataImageUrl(`data:image/png;base64,${split.slice(0, 8)}\n  ${split.slice(8)}`);
  check("base64 ignores whitespace", wrapped !== null && Buffer.from(wrapped.bytes).equals(png));
  const charset = decodeDataImageUrl(`data:image/png;charset=utf-8;base64,${b64(png)}`);
  check("charset parameter is accepted", charset !== null && Buffer.from(charset.bytes).equals(png));
  const padded = decodeDataImageUrl(`data:image/png;base64,${b64(png).replace(/=+$/, "")}`);
  check("unpadded base64 decodes", padded !== null && Buffer.from(padded.bytes).equals(png));
  const upper = decodeDataImageUrl(`DATA:IMAGE/PNG;BASE64,${b64(png)}`);
  check("media type and base64 are case-insensitive", upper !== null && upper.mime === "image/png");
  // The smallest file of each raster format, each declaring a 1 by 1 picture: a raster has to be a
  // format whose size can be read, so a few arbitrary bytes are no image.
  const le32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
  const rasters: [string, Buffer][] = [
    ["image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9])],
    ["image/gif", Buffer.from([...Buffer.from("GIF89a"), 1, 0, 1, 0, 0, 0, 0, 0x3b])],
    ["image/webp", Buffer.from([...Buffer.from("RIFF"), ...le32(22), ...Buffer.from("WEBPVP8X"), ...le32(10), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
    ["image/bmp", Buffer.from([...Buffer.from("BM"), ...le32(58), 0, 0, 0, 0, ...le32(54), ...le32(40), ...le32(1), ...le32(1), 1, 0, 24, 0, ...new Array(28).fill(0)])],
    ["image/x-icon", Buffer.from([0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0, 32, 0, ...le32(solid([1, 2, 3]).length), ...le32(22), ...solid([1, 2, 3])])],
  ];
  for (const [mime, bytes] of rasters) {
    check(`${mime} is an image`, decodeDataImageUrl(`data:${mime};base64,${b64(bytes)}`)?.mime === mime);
  }
  check("a raster media type with bytes that are no image is refused",
    decodeDataImageUrl(`data:image/jpeg;base64,${b64(Buffer.from([1, 2, 3, 4]))}`) === null);
  check("a non-image media type is refused", decodeDataImageUrl("data:text/plain;base64,aGk=") === null);
  check("malformed base64 is refused", decodeDataImageUrl("data:image/png;base64,!!not base64!!") === null);
  check("base64 padding in the middle is refused", decodeDataImageUrl("data:image/png;base64,QQ==QQ==") === null);
  check("a one-character base64 payload is refused", decodeDataImageUrl("data:image/png;base64,QQQQA") === null);
  check("an empty payload is refused", decodeDataImageUrl("data:image/png;base64,") === null);
  check("a path-looking payload is refused", decodeDataImageUrl("data:image/png;base64,../../etc/passwd") === null);
  check("a percent escape that is cut short is refused", decodeDataImageUrl("data:image/svg+xml,%3Csvg%2") === null);
  check("a payload over the limit is refused", decodeDataImageUrl(pngUrl([1, 2, 3]), 8) === null);
  check("an SVG needs an <svg> root", decodeDataImageUrl("data:image/svg+xml,%3Cdiv%3Ex%3C/div%3E") === null);
  const pct = decodeDataImageUrl(svgPercent("red"));
  check("percent-encoded SVG decodes", pct !== null && Buffer.from(pct.bytes).toString("utf8").includes("<svg"));
  const literal = decodeDataImageUrl(svgUtf8("lime"));
  check("literal UTF-8 SVG decodes", literal !== null && Buffer.from(literal.bytes).toString("utf8").includes("<svg"));
  const latin = decodeDataImageUrl("data:image/svg+xml;charset=iso-8859-1,%3Csvg%20xmlns%3D%27x%27%3E%3C/svg%3E");
  check("an SVG charset is transcoded", latin !== null && Buffer.from(latin.bytes).toString("utf8").includes("<svg"));
}

// The runtime decoder writes bytes into a private directory and answers a path; the same URL
// answers the same path, a broken one answers none, and the file is not group- or world-readable.
{
  const url = pngUrl([9, 8, 7]);
  const first = dataImagePath(url);
  check("runtime data: URL writes a file", first !== "" && readFileSync(first).equals(solid([9, 8, 7])));
  check("the same URL answers the same path", dataImagePath(url) === first);
  check("the file is private", (statSync(first).mode & 0o077) === 0,
    `mode ${(statSync(first).mode & 0o777).toString(8)}`);
  check("a broken runtime URL answers no path", dataImagePath("data:image/png;base64,!!!!") === "");
  const runtimeSvg = dataImagePath(svgPercent("red"));
  check("a runtime SVG writes a .svg file", runtimeSvg.endsWith(".svg") && readFileSync(runtimeSvg, "utf8").includes("<svg"));
}

// The build and the runtime accept exactly the same URLs and decode them to the same bytes: a
// URL the markup can use is one a script can set, and the reverse.
{
  const u8 = (text: string): Uint8Array => new TextEncoder().encode(text);
  const corpus: [string, string, boolean][] = [
    ["padded base64", "data:image/png;base64,AAAA", true],
    ["two padding characters", "data:image/png;base64,AA==", true],
    ["one padding character", "data:image/png;base64,AAA=", true],
    ["unpadded two-digit tail", "data:image/png;base64,AA", true],
    ["padding that doesn't complete a quantum", "data:image/png;base64,AA=", false],
    ["three padding characters", "data:image/png;base64,A===", false],
    ["padding after a whole quantum", "data:image/png;base64,AAAA=", false],
    ["padding after a whole quantum, twice", "data:image/png;base64,AAAA==", false],
    ["padding in the middle", "data:image/png;base64,AA==AA==", false],
    ["whitespace inside padding", "data:image/png;base64,AA= =", true],
    ["a digit after padding and whitespace", "data:image/png;base64,AA== A", false],
    ["a lone trailing digit", "data:image/png;base64,AAAAA", false],
    ["URL-safe base64 alphabet", "data:image/png;base64,AA-_", false],
    ["only whitespace", "data:image/png;base64, \n ", false],
    ["only padding", "data:image/png;base64,==", false],
    ["empty base64 raster", "data:image/png;base64,", false],
    ["empty percent-encoded raster", "data:image/png,", false],
    ["empty percent-encoded GIF", "data:image/gif;charset=utf-8,", false],
    ["percent-encoded raster", "data:image/gif,GIF89a%01%00", true],
    ["an incomplete escape", "data:image/gif,GIF%4", false],
    ["a non-hex escape", "data:image/gif,GIF%zz", false],
    ["__proto__ media type", "data:__proto__;base64,AAAA", false],
    ["constructor media type", "data:constructor;base64,AAAA", false],
    ["toString media type", "data:tostring;base64,AAAA", false],
    ["hasOwnProperty media type", "data:hasownproperty;base64,AAAA", false],
    ["no media type", "data:;base64,AAAA", false],
    ["no comma", "data:image/png;base64", false],
    ["an over-long header", `data:image/png;${"x".repeat(300)};base64,AAAA`, false],
    ["a header just within its bound", `data:image/png;${"x".repeat(200)};base64,AAAA`, true],
    ["an SVG root", "data:image/svg+xml,<svg/>", true],
    ["an SVG root with attributes", "data:image/svg+xml,<svg width='1' height=\"1\"></svg>", true],
    ["an SVG root after a prologue", "data:image/svg+xml," + encodeURIComponent(
      "\ufeff<?xml version='1.0'?>\n<!-- c --><!DOCTYPE svg [<!ENTITY a '>'>]>\n<svg></svg>\n<!-- end -->\n"), true],
    ["a namespaced SVG root", "data:image/svg+xml,<s:svg xmlns:s='http://www.w3.org/2000/svg'></s:svg>", true],
    ["an SVG inside another root", "data:image/svg+xml,<div><svg></svg></div>", false],
    ["an SVG after other text", "data:image/svg+xml,hello<svg></svg>", false],
    ["an SVG in a comment", "data:image/svg+xml,<!-- <svg></svg> -->", false],
    ["an unclosed SVG root", "data:image/svg+xml,<svg width='1'>", false],
    ["an unterminated SVG start tag", "data:image/svg+xml,<svg width='1'", false],
    ["a root that only starts with svg", "data:image/svg+xml,<svgx></svgx>", false],
    ["an uppercase SVG root", "data:image/svg+xml,<SVG></SVG>", false],
    ["a mismatched end tag", "data:image/svg+xml,<svg></g>", false],
    ["text after the SVG root", "data:image/svg+xml,<svg></svg>trailing", false],
    ["a second root after the SVG", "data:image/svg+xml,<svg/><svg/>", false],
    ["invalid UTF-8 in an SVG", `data:image/svg+xml;base64,${Buffer.from([...u8("<svg>"), 0xff, ...u8("</svg>")]).toString("base64")}`, false],
    ["an SVG with an unknown charset", "data:image/svg+xml;charset=no-such-charset,<svg/>", false],
    ["an SVG with nested elements", "data:image/svg+xml,<svg><g id='a'><rect width=\"1\"/>text<![CDATA[<x>]]><!-- c --></g></svg>", true],
    ["an SVG with spaced attribute syntax", "data:image/svg+xml,<svg a = '1'\n b=\"2\" ></svg >", true],
    ["a valueless attribute", "data:image/svg+xml,<svg data-test/>", false],
    ["an unquoted attribute", "data:image/svg+xml,<svg width=1></svg>", false],
    ["attributes with no space between", "data:image/svg+xml,<svg a='1'b='2'/>", false],
    ["a < in an attribute value", "data:image/svg+xml,<svg a='<'/>", false],
    ["a valueless attribute on a child", "data:image/svg+xml,<svg><rect hidden/></svg>", false],
    ["an unclosed child element", "data:image/svg+xml,<svg><g></svg>", false],
    ["an end tag with nothing open", "data:image/svg+xml,<svg></g></svg>", false],
    ["misnested elements", "data:image/svg+xml,<svg><g><a></g></a></svg>", false],
    ["a stray < in text", "data:image/svg+xml,<svg>a < b</svg>", false],
    ["two SVG roots", "data:image/svg+xml,<svg></svg><svg></svg>", false],
    ["a second root after an empty SVG", "data:image/svg+xml,<svg/><g></g>", false],
    // XML well-formedness: repeated attributes, `--` in comments, bare `&` and illegal characters.
    ["a repeated attribute on the root", "data:image/svg+xml,<svg width='1' width='2'></svg>", false],
    ["a repeated attribute on a child", "data:image/svg+xml,<svg><rect x='1' y='2' x=\"3\"/></svg>", false],
    ["attributes that only share a prefix", "data:image/svg+xml,<svg w='1' width='2' xlink:w='3'></svg>", true],
    ["a -- inside a comment", "data:image/svg+xml,<svg><!-- a--b --></svg>", false],
    ["a -- inside a comment before the root", "data:image/svg+xml,<!-- a--b --><svg/>", false],
    ["a comment ending --->", "data:image/svg+xml,<svg><!-- a ---></svg>", false],
    ["a comment with single dashes", "data:image/svg+xml,<svg><!-- a-b - c --></svg>", true],
    ["a bare & in text", "data:image/svg+xml,<svg>a %26 b</svg>", false],
    ["a bare & in an attribute value", "data:image/svg+xml,<svg a='x%26y'></svg>", false],
    ["an unterminated entity reference", "data:image/svg+xml,<svg>%26amp</svg>", false],
    ["an empty character reference", "data:image/svg+xml,<svg>%26%23;%26%23x;</svg>", false],
    ["a character reference to NUL", "data:image/svg+xml,<svg a='%26%230;'></svg>", false],
    ["a character reference to a control character", "data:image/svg+xml,<svg>%26%23x1F;</svg>", false],
    ["a character reference past U+10FFFF", "data:image/svg+xml,<svg>%26%23x110000;</svg>", false],
    ["entity and character references", "data:image/svg+xml,<svg a='%26amp;%26%23123;%26%23x1F600;'>%26lt;%26%2338;%26%23xA;</svg>", true],
    ["a NUL in text", "data:image/svg+xml,<svg>a%00b</svg>", false],
    ["a NUL in an attribute value", "data:image/svg+xml,<svg a='%00'></svg>", false],
    ["a control character in text", "data:image/svg+xml,<svg>%01%1B</svg>", false],
    ["a NUL after the root", "data:image/svg+xml,<svg/>%00", false],
    ["U+FFFF in text", "data:image/svg+xml,<svg>%EF%BF%BF</svg>", false],
    ["tab, LF and CR in text", "data:image/svg+xml,<svg>%09%0A%0D</svg>", true],
  ];
  for (const [name, url, accepted] of corpus) {
    // The raster entries are about the encoding (their bytes are no image), so the payload layer
    // under the image check is what both have to agree on; an SVG entry is about the document.
    const svg = /^data:image\/svg\+xml/i.test(url);
    const built = svg ? decodeDataImageUrl(url) : decodeDataUrlPayload(url);
    const run = svg ? runtimeDecodeDataImageUrl(url) : runtimeDecodeDataUrlPayload(url);
    const same = (built === null) === (run === null) &&
      (built === null || (built.mime === run!.mime && built.ext === run!.ext && Buffer.from(built.bytes).equals(Buffer.from(run!.bytes))));
    check(`parity: ${name} is ${accepted ? "accepted" : "refused"} by both`, same && (built !== null) === accepted,
      `build ${built === null ? "refused" : "accepted"}, runtime ${run === null ? "refused" : "accepted"}`);
    // The runtime writer goes through the same decoder: a URL that isn't an image writes nothing.
    const image = decodeDataImageUrl(url) !== null && (svg || accepted);
    check(`parity: ${name} ${image ? "writes" : "writes no"} runtime file`, (dataImagePath(url) !== "") === image);
  }
  const short = decodeDataUrlPayload("data:image/png;base64,AAA=");
  check("one padding character decodes to two bytes", short !== null && short.bytes.length === 2);
  const wrappedBytes = decodeDataUrlPayload("data:image/png;base64,/w\n==");
  check("whitespace before padding decodes", wrappedBytes !== null && wrappedBytes.bytes.length === 1 && wrappedBytes.bytes[0] === 0xff);
  check("an SVG check alone refuses a stray <svg", !isSvgDocument(new TextEncoder().encode("<p><svg/></p>")));
  check("an SVG check alone refuses a NUL", !isSvgDocument(new TextEncoder().encode("<svg>\0</svg>")));
  check("an SVG check alone refuses a repeated attribute", !isSvgDocument(new TextEncoder().encode("<svg width='1' width='1'/>")));
  check("an SVG check alone refuses a -- in a comment", !isSvgDocument(new TextEncoder().encode("<svg><!-- a--b --></svg>")));
  check("an SVG check alone refuses a bare &", !isSvgDocument(new TextEncoder().encode("<svg>&</svg>")));
}

// The byte limit holds without allocating past it: base64 padded out with whitespace is measured
// rather than copied, a percent-encoded payload is counted before it is allocated, and an SVG whose
// legacy charset grows when it is re-encoded as UTF-8 is held to the limit after transcoding.
{
  const limit = 64;
  const digits = (n: number): string => "A".repeat(n);
  // 21 whole quanta are 63 bytes; two more digits are the 64th.
  check("base64 exactly at the limit decodes", decodeDataUrlPayload(`data:image/png;base64,${digits(86)}`, limit)?.bytes.length === limit);
  check("base64 one quantum over the limit is refused",
    decodeDataUrlPayload(`data:image/png;base64,${digits(Math.ceil(limit / 3) * 4 + 4)}`, limit) === null);
  check("whitespace doesn't count toward the limit",
    decodeDataUrlPayload(`data:image/png;base64,AAAA${" \n".repeat(10_000)}AAAA`, limit)?.bytes.length === 6);
  check("percent-encoded bytes over the limit are refused",
    decodeDataUrlPayload(`data:image/gif,${"%41".repeat(limit + 1)}`, limit) === null);
  check("percent-encoded bytes at the limit decode",
    decodeDataUrlPayload(`data:image/gif,${"%41".repeat(limit)}`, limit)?.bytes.length === limit);
  check("literal characters count their UTF-8 bytes toward the limit",
    decodeDataUrlPayload(`data:image/gif,${"\u00e9".repeat(limit / 2 + 1)}`, limit) === null);
  // 40 bytes of ISO-8859-1 that become 40 + 30 = 70 bytes of UTF-8.
  const latin = `<svg>${"%E9".repeat(30)}</svg>`;
  check("a transcoded SVG within the limit decodes", decodeDataImageUrl(`data:image/svg+xml;charset=iso-8859-1,${latin}`, 80)?.bytes.length === 71);
  check("a transcoded SVG over the limit is refused", decodeDataImageUrl(`data:image/svg+xml;charset=iso-8859-1,${latin}`, limit) === null);
  // A legacy-charset SVG longer than a transcoding chunk (64 KiB) is measured chunk by chunk:
  // 100,000 bytes of é become 200,000 bytes of UTF-8, refused under that and accepted at it.
  const longLatin = `<svg>${"%E9".repeat(100_000)}</svg>`;
  const longUtf8 = 100_000 * 2 + 11;
  check("a multi-chunk transcoded SVG at the limit decodes",
    decodeDataImageUrl(`data:image/svg+xml;charset=iso-8859-1,${longLatin}`, longUtf8)?.bytes.length === longUtf8);
  check("a multi-chunk transcoded SVG over the limit is refused",
    decodeDataImageUrl(`data:image/svg+xml;charset=iso-8859-1,${longLatin}`, longUtf8 - 1) === null);
  // A two-byte Shift_JIS character split across the chunk boundary still decodes as one.
  const sjisPad = 64 * 1024 - 1 - "<svg>".length;
  const sjis = `<svg>${"a".repeat(sjisPad)}%82%A0</svg>`;
  const sjisOut = decodeDataImageUrl(`data:image/svg+xml;charset=shift_jis,${sjis}`, 1 << 20);
  check("a multi-byte character across a transcoding chunk decodes whole",
    sjisOut !== null && Buffer.from(sjisOut.bytes).toString("utf8") === `<svg>${"a".repeat(sjisPad)}\u3042</svg>`);
  check("the default limit refuses a payload over 16 MiB",
    decodeDataUrlPayload(`data:image/png;base64,${digits(Math.ceil((16 * 1024 * 1024 + 1) / 3) * 4)}`) === null);
}

// Staging: the runtime removes a staging file only when it made it, and the build never removes
// the target a failed rename left in place on a platform whose rename replaces files.
{
  const uid = process.getuid?.();
  const runtimeDir = join(tmpdir(), uid === undefined ? "native-data-images" : `native-data-images-${uid}`);
  const planted: string[] = [];
  // The next staging names this process would use; something else is already at all of them.
  for (let n = 0; n < 4096; n++) {
    const name = join(runtimeDir, `.${process.pid}-${n}.png`);
    if (!existsSync(name)) {
      writeFileSync(name, "not ours");
      planted.push(name);
    }
  }
  const blocked = dataImagePath(pngUrl([4, 5, 6]));
  check("a staging name that's taken fails the runtime write", blocked === "");
  check("a staging file the runtime didn't create is left alone",
    planted.every((name) => existsSync(name) && readFileSync(name, "utf8") === "not ours"));
  for (const name of planted) rmSync(name, { force: true });

  const kind = `native-data-image-urls-test-${process.pid}`;
  const url = "data:image/png;base64,AAAA";
  const compilerDir = join(tmpdir(), uid === undefined ? kind : `${kind}-${uid}`);
  const target = join(compilerDir, createHash("sha1").update(url).digest("hex").slice(0, 20) + ".png");
  // A directory at the target name, with something in it, makes the rename fail.
  writePrivateBytes(kind, "data:image/png;base64,AAAB", ".png", new Uint8Array([1]));
  mkdirSync(join(target, "keep"), { recursive: true });
  let threw = false;
  try {
    writePrivateBytes(kind, url, ".png", new Uint8Array([1, 2, 3]));
  } catch {
    threw = true;
  }
  if (process.platform !== "win32") {
    check("a failed build rename reports the failure", threw);
    check("a failed build rename leaves the target alone", existsSync(join(target, "keep")));
  }
  check("a failed build rename leaves no staging file behind",
    readdirSync(compilerDir).every((name) => !name.startsWith(".")), readdirSync(compilerDir).join(", "));
  rmSync(compilerDir, { recursive: true, force: true });

  // On Windows the build removes an existing target only for the errors a rename onto an existing
  // file answers (the runtime's check); any other rename error leaves the target as it was.
  const winKind = `native-data-image-urls-win-test-${process.pid}`;
  const winDir = join(tmpdir(), uid === undefined ? winKind : `${winKind}-${uid}`);
  const winUrl = "data:image/png;base64,AAAC";
  const winTarget = join(winDir, createHash("sha1").update(winUrl).digest("hex").slice(0, 20) + ".png");
  writePrivateBytes(winKind, winUrl, ".png", new Uint8Array([7, 7, 7]));
  const errno = (code: string): Error => Object.assign(new Error(code), { code });
  let unrelated: unknown = null;
  try {
    writePrivateBytes(winKind, winUrl, ".png", new Uint8Array([1, 2, 3]), undefined, () => { throw errno("EXDEV"); }, "win32");
  } catch (error) {
    unrelated = error;
  }
  check("an unrelated Windows build rename error is reported", (unrelated as { code?: string } | null)?.code === "EXDEV");
  check("an unrelated Windows build rename error leaves the target intact",
    existsSync(winTarget) && Buffer.from(readFileSync(winTarget)).equals(Buffer.from([7, 7, 7])));
  check("an unrelated Windows build rename error leaves no staging file behind",
    readdirSync(winDir).every((name) => !name.startsWith(".")), readdirSync(winDir).join(", "));
  // EEXIST, as a Windows rename onto an existing file answers, replaces the target.
  let renames = 0;
  writePrivateBytes(winKind, winUrl, ".png", new Uint8Array([1, 2, 3]), undefined, (from, to) => {
    renames++;
    if (existsSync(to)) throw errno("EEXIST");
    renameSync(from, to);
  }, "win32");
  check("an EEXIST Windows build rename replaces the target",
    renames === 2 && Buffer.from(readFileSync(winTarget)).equals(Buffer.from([1, 2, 3])));
  rmSync(winDir, { recursive: true, force: true });
}

// The runtime keeps a bounded number of the data: URLs a page set: past RUNTIME_DATA_LIMIT the
// least recently used ones are dropped, their IMAGE_FILES entries given back to the next URL rather
// than growing the table, and their files removed. A page that sets a fresh data: URL every frame
// grows neither the tables nor the private directory that way.
{
  const dropped: string[] = [];
  const droppedFiles: RuntimeDataFile[] = [];
  const files = ["build.png"];
  const cache = new RuntimeDataCache(RUNTIME_DATA_LIMIT, (url: string, entry: RuntimeDataFile) => {
    dropped.push(url);
    droppedFiles.push(entry);
  });
  // The URL set k-th gets IMAGE_FILES entry k + 1, after the one the build resolved.
  const slotOf = (k: number): number => k + 1;
  const urlAt = (k: number): string => `data:image/png;base64,${b64(Buffer.from(`runtime-${k}`))}`;
  for (let k = 0; k < RUNTIME_DATA_LIMIT; k++) cache.add(urlAt(k), `file-${k}.png`, files);
  check("the cache keeps the bound and the table holds one entry each",
    cache.size === RUNTIME_DATA_LIMIT && files.length === RUNTIME_DATA_LIMIT + 1,
    `${cache.size} URLs, ${files.length} entries`);
  check("nothing is dropped before the bound", dropped.length === 0, dropped.join(","));
  check("a URL the page set is found", cache.get(urlAt(0))?.index === slotOf(0));

  // urlAt(0) was just used, so urlAt(1) is now the least recently used one.
  const entered = cache.add(urlAt(RUNTIME_DATA_LIMIT), "file-new.png", files);
  check("past the bound the least recently used URL is dropped", dropped.join(",") === urlAt(1), dropped.join(","));
  check("a dropped URL's entry holds no stale file",
    files[slotOf(1)] === "file-new.png", JSON.stringify(files.slice(0, 3)));
  check("the entry it gave back is reused rather than growing the table",
    entered.index === slotOf(1) && files.length === RUNTIME_DATA_LIMIT + 1, `${entered.index}, ${files.length}`);
  check("a dropped URL is no longer held", cache.get(urlAt(1)) === undefined);
  check("a URL still held keeps its entry", cache.get(urlAt(0))?.index === slotOf(0));
  check("the dropped URL is reported with the file it named",
    droppedFiles.length === 1 && droppedFiles[0]!.path === "file-1.png" && droppedFiles[0]!.index === slotOf(1),
    JSON.stringify(droppedFiles));

  // Every URL set after the bound goes into the entry the one before gave back.
  for (let k = 0; k < 4 * RUNTIME_DATA_LIMIT; k++) {
    cache.add(urlAt(RUNTIME_DATA_LIMIT + 1 + k), `file-${RUNTIME_DATA_LIMIT + 1 + k}.png`, files);
  }
  check("a page that keeps setting URLs doesn't grow the table",
    files.length === RUNTIME_DATA_LIMIT + 1 && cache.size === RUNTIME_DATA_LIMIT,
    `${files.length} entries, ${cache.size} URLs`);
  check("every dropped URL is dropped once", new Set(dropped).size === dropped.length,
    `${dropped.length} drops, ${new Set(dropped).size} URLs`);

  const cleared = new RuntimeDataCache(RUNTIME_DATA_LIMIT, () => { throw new Error("nothing to drop"); });
  const firstTable = ["build.png"];
  cleared.add(urlAt(0), "file-0.png", firstTable);
  cleared.clear();
  check("a new image table drops what the old one held",
    cleared.size === 0 && cleared.get(urlAt(0)) === undefined);
  // The build replaces IMAGE_FILES itself, so a URL set after the clear appends to that table.
  const replaced = ["build.png"];
  const entry = cleared.add(urlAt(0), "file-0.png", replaced);
  check("a URL set after the clear starts the table it is given",
    entry.index === 1 && replaced.length === 2 && replaced[1] === "file-0.png", JSON.stringify(replaced));
  check("the runtime's bound leaves the decoded files a longer table",
    RUNTIME_DATA_LIMIT < WRITTEN_LIMIT, `${RUNTIME_DATA_LIMIT} vs ${WRITTEN_LIMIT}`);
}

// Forgetting a URL the runtime dropped removes the file it wrote, and leaves it writable again: a
// page that sets it once more gets its picture back. A file another URL names stays where it is.
{
  const url = pngUrl([41, 42, 43]);
  const other = pngUrl([44, 45, 46]);
  const path = dataImagePath(url);
  const otherPath = dataImagePath(other);
  check("a runtime URL is written to the private directory", existsSync(path) && existsSync(otherPath));
  forgetDataImagePath(url);
  check("forgetting a URL removes its file", !existsSync(path));
  check("forgetting a URL leaves another URL's file alone", existsSync(otherPath));
  check("a forgotten URL is written again", dataImagePath(url) === path && existsSync(path));
  check("a forgotten URL that is written again is remembered", dataImagePath(url) === path);
  rmSync(path, { force: true });
  rmSync(otherPath, { force: true });
}

// The runtime remembers at most WRITTEN_LIMIT written URLs, least recently used first: a URL past
// the bound is decoded and written again (its file reappears), one used since is still remembered.
{
  const fill = (n: number, tag: string): void => {
    for (let k = 0; k < n; k++) dataImagePath(`data:image/png;base64,${b64(Buffer.concat([solid([1, 1, 1]), Buffer.from(`${tag}-${k}`)]))}`);
  };
  const evicted = pngUrl([21, 22, 23]);
  const evictedPath = dataImagePath(evicted);
  rmSync(evictedPath, { force: true });
  check("a remembered URL answers its path without writing again", dataImagePath(evicted) === evictedPath && !existsSync(evictedPath));
  fill(WRITTEN_LIMIT, `lru-a-${process.pid}`);
  check("a URL past the written bound is written again", dataImagePath(evicted) === evictedPath && existsSync(evictedPath));

  const kept = pngUrl([31, 32, 33]);
  const keptPath = dataImagePath(kept);
  rmSync(keptPath, { force: true });
  fill(WRITTEN_LIMIT - 1, `lru-b-${process.pid}`);
  dataImagePath(kept);
  fill(1, `lru-c-${process.pid}`);
  check("a recently used URL stays remembered", dataImagePath(kept) === keptPath && !existsSync(keptPath));
}

// The Windows rename fallback removes an existing destination only for the errors a rename onto
// an existing file answers, never for any other failure.
{
  const err = (code: string): Error => Object.assign(new Error(code), { code });
  check("EEXIST, EPERM and EACCES allow replacing the destination",
    isReplaceableRenameError(err("EEXIST")) && isReplaceableRenameError(err("EPERM")) && isReplaceableRenameError(err("EACCES")));
  check("other rename errors don't replace the destination",
    !isReplaceableRenameError(err("ENOENT")) && !isReplaceableRenameError(err("EXDEV")) && !isReplaceableRenameError(err("EBUSY")) &&
    !isReplaceableRenameError(new Error("x")) && !isReplaceableRenameError(null) && !isReplaceableRenameError("EEXIST"));
}

// Absolute paths the runtime reads as they are, rather than under the bundle: POSIX and a Windows
// drive. A Windows UNC share or device path names another machine, and is never read at all (see
// tests/data-image-limits.ts).
{
  check("a POSIX path is absolute", isAbsolutePath("/tmp/a.png"));
  check("a Windows drive path is absolute", isAbsolutePath("C:\\Temp\\a.png") && isAbsolutePath("c:/Temp/a.png"));
  check("a Windows UNC path is not read as absolute", !isAbsolutePath("\\\\server\\share\\a.png"));
  check("a Windows device path is not read as absolute", !isAbsolutePath("\\\\?\\C:\\Temp\\a.png"));
  check("a bundle path is relative", !isAbsolutePath("_data/a.png") && !isAbsolutePath("img\\a.png") && !isAbsolutePath("C:a.png"));
}

const BLUE = [0, 0, 255], RED = [255, 0, 0], LIME = [0, 255, 0], YELLOW = [255, 255, 0];
const GREEN = [0, 128, 0], CYAN = [0, 255, 255], MAGENTA = [255, 0, 255], ORANGE = [255, 165, 0];
const NAVY = [0, 0, 128], PURPLE = [128, 0, 128], TEAL = [0, 128, 128], MAROON = [128, 0, 0];
const OLIVE = [128, 128, 0], PINK = [255, 192, 203], WHITE = [255, 255, 255];

const chained = b64(solid(GREEN));
const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=120"><style>
body { margin: 0; background: #ffffff; }
.box { position: absolute; width: 20px; height: 20px; margin: 0; }
#a { left: 0; top: 0; }
#b { left: 30px; top: 0; }
#c { left: 60px; top: 0; }
#d { left: 90px; top: 0; }
#e { left: 120px; top: 0; }
#f { left: 150px; top: 0; background-image: url("${pngUrl(CYAN)}"); }
#g { left: 180px; top: 0; background-image: url("${svgPercent("magenta")}"); }
#h { left: 210px; top: 0; background-image: url("${svgBase64("orange")}"); }
#i { left: 0; top: 30px; }
#j { left: 30px; top: 30px; }
#k { left: 60px; top: 30px; }
#l { left: 90px; top: 30px; }
#m { left: 120px; top: 30px; }
#n { left: 150px; top: 30px; }
#o { left: 180px; top: 30px; }
#p { left: 210px; top: 30px; }
#q { left: 0; top: 60px; }
#r { left: 30px; top: 60px; }
#s { left: 60px; top: 60px; }
</style></head><body>
<img id="a" class="box" src="${pngUrl(BLUE)}">
<img id="b" class="box" src="${svgPercent("red")}">
<img id="c" class="box" src="${svgUtf8("lime")}">
<img id="d" class="box" src="${svgBase64("yellow")}">
<img id="e" class="box" src="data:image/png;charset=utf-8;base64,${chained.slice(0, 8)}
  ${chained.slice(8)}">
<div id="f" class="box"></div><div id="g" class="box"></div><div id="h" class="box"></div>
<img id="i" class="box"><div id="j" class="box"></div>
<img id="l" class="box"><img id="m" class="box"><img id="n" class="box"><img id="o" class="box">
<div id="p" class="box"></div>
<img id="q" class="box"><img id="r" class="box"><img id="s" class="box">
<script src="app.ts"></script>
</body></html>`;

const wrapped = b64(solid(NAVY));
const SCRIPT = `
const url = ${JSON.stringify(svgPercent("purple"))};
(document.getElementById("i") as HTMLImageElement).src =
  "data:image/png;charset=utf-8;base64," + ${JSON.stringify(wrapped.slice(0, 6))} + "\\n " +
  ${JSON.stringify(wrapped.slice(6))};
(document.getElementById("j") as HTMLElement).style.backgroundImage = "url(\\"" + url + "\\")";
const made = new Image(20, 20);
document.body.appendChild(made);
made.id = "k";
made.style.position = "absolute";
made.style.left = "60px";
made.style.top = "30px";
made.style.width = "20px";
made.style.height = "20px";
made.src = ${JSON.stringify(pngUrl(TEAL))};
(document.getElementById("l") as HTMLImageElement).src = ${JSON.stringify(svgPercent("maroon"))};
(document.getElementById("m") as HTMLImageElement).src = ${JSON.stringify(svgBase64("olive"))};
(document.getElementById("n") as HTMLImageElement).src = "data:image/png;base64,!!!!";
(document.getElementById("o") as HTMLImageElement).src = "data:image/svg+xml,%zz<svg/>";
(document.getElementById("p") as HTMLElement).style.backgroundImage =
  "url(\\"" + ${JSON.stringify(pngUrl(PINK))} + "\\")";
// An SVG source is drawn from its compiled program: it is complete at once, reports the SVG's own
// size, and its decode() resolves rather than waiting on a host decode that never comes.
const svgImg = document.getElementById("l") as HTMLImageElement;
const svgMade = new Image();
svgMade.src = ${JSON.stringify(svgBase64("teal"))};
const wide = new Image();
wide.src = ${JSON.stringify(`data:image/svg+xml,${encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='40' height='10'></svg>")}`)};
console.log("svg-now=" + svgImg.complete + "," + svgImg.naturalWidth + "x" + svgImg.naturalHeight + "," +
  svgMade.complete + "," + svgMade.naturalWidth + "x" + svgMade.naturalHeight + "," +
  wide.complete + "," + wide.naturalWidth + "x" + wide.naturalHeight);
let svgLoads = 0;
svgMade.onload = () => { svgLoads++; };
svgMade.onerror = () => { svgLoads = -100; };
Promise.all([svgImg.decode(), svgMade.decode(), wide.decode()]).then(
  () => console.log("svg-decode=resolved"),
  (error: unknown) => console.log("svg-decode=rejected " + String(error)));
setTimeout(() => {
  console.log("svg-later=" + svgImg.complete + "," + svgImg.naturalWidth + "x" + svgImg.naturalHeight + "," +
    svgMade.complete + "," + svgMade.naturalWidth + "x" + svgMade.naturalHeight + "," + svgLoads);
}, 300);
// An SVG source replaced by src = "", by a URL that can't be decoded, or by one whose bytes the
// host can't decode: none of the SVG's state survives, and its load never lands.
const events: Record<string, string> = { q: "", r: "", s: "" };
const replaced: [string, string][] = [
  ["q", ""],
  ["r", "data:image/png;base64,!!!!"],
  ["s", "data:image/png;base64,AAAA"],
];
for (const [id, next] of replaced) {
  const el = document.getElementById(id) as HTMLImageElement;
  el.onload = () => { events[id] += "L"; };
  el.onerror = () => { events[id] += "E"; };
  el.src = ${JSON.stringify(svgPercent("red"))};
  el.src = next;
}
const state = (id: string): string => {
  const el = document.getElementById(id) as HTMLImageElement;
  return el.complete + "," + el.naturalWidth + "x" + el.naturalHeight;
};
console.log("replaced-now=" + state("q") + ";" + state("r"));
setTimeout(() => {
  console.log("replaced-later=" + ["q", "r", "s"].map((id) => state(id) + "," + events[id]).join(";"));
}, 300);
setTimeout(() => {
  const i = document.getElementById("i") as HTMLImageElement;
  const madeEl = document.getElementById("k") as HTMLImageElement;
  const box = madeEl.getBoundingClientRect();
  console.log("loaded=" + i.complete + "," + i.naturalWidth + "x" + i.naturalHeight +
    "," + madeEl.complete + "," + madeEl.naturalWidth + "," +
    box.left + "x" + box.top + "x" + box.width);
}, 300);
`;

const dir = mkdtempSync(join(tmpdir(), "native-data-image-urls-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
check("the build reports no undecodable data: image", !/data: image URL isn't/.test(build.stderr), build.stderr.trim());

const shot = join(dir, "out.png");
const run = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: shot, NATIVE_STEPS: "wait 500 | frame" },
});
if (run.status !== 0) throw new Error(`render failed\n${run.stderr}`);
const img = decodePng(shot);

/** The pixel at CSS coordinates (cx, cy), as [r, g, b]. */
function at(cx: number, cy: number): number[] {
  const o = (Math.floor(cy * 2) * img.w + Math.floor(cx * 2)) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
}
function painted(name: string, cx: number, cy: number, want: number[]): void {
  const got = at(cx, cy);
  check(name, got.every((g, i) => Math.abs(g - want[i]!) <= 8), `got ${got.join(",")}, want about ${want.join(",")}`);
}

// Static markup: a base64 PNG, both SVG spellings, a base64 SVG, and a PNG whose base64 is
// wrapped across lines with a charset parameter.
painted("static base64 PNG", 10, 10, BLUE);
painted("static percent-encoded SVG", 40, 10, RED);
painted("static utf8 SVG", 70, 10, LIME);
painted("static base64 SVG", 100, 10, YELLOW);
painted("static base64 PNG with a line break", 130, 10, GREEN);
// Static style sheet: background-image data: URLs, base64 and percent-encoded.
painted("static CSS base64 PNG background", 160, 10, CYAN);
painted("static CSS percent-encoded SVG background", 190, 10, MAGENTA);
painted("static CSS base64 SVG background", 220, 10, ORANGE);
// Runtime URLs: img.src (with whitespace and a charset), style.backgroundImage, new Image(),
// and an SVG assigned to an <img> after the build.
painted("runtime img.src base64 PNG", 10, 40, NAVY);
painted("runtime style.backgroundImage percent-encoded SVG", 40, 40, PURPLE);
painted("runtime new Image() base64 PNG", 61, 31, TEAL);
painted("runtime img.src percent-encoded SVG", 100, 40, MAROON);
painted("runtime img.src base64 SVG", 130, 40, OLIVE);
// Malformed payloads leave the image unloaded; the page still runs and nothing is drawn.
painted("a malformed base64 image draws nothing", 160, 40, WHITE);
painted("a malformed percent-encoded image draws nothing", 190, 40, WHITE);
painted("runtime style.backgroundImage base64 PNG", 220, 40, PINK);
// An SVG replaced by src = "" or by a URL that fails to load paints nothing of the old SVG.
painted("an SVG replaced by src = \"\" draws nothing", 10, 70, WHITE);
painted("an SVG replaced by an undecodable URL draws nothing", 40, 70, WHITE);
painted("an SVG replaced by an image the host can't decode draws nothing", 70, 70, WHITE);

const loaded = run.stdout.split("\n").find((line) => line.startsWith("loaded="));
check("runtime images report their intrinsic size", loaded !== undefined && loaded.startsWith("loaded=true,4x4,true,4,"),
  loaded ?? run.stdout.trim());
const lineOf = (prefix: string): string => run.stdout.split("\n").find((line) => line.startsWith(prefix)) ?? run.stdout.trim();
check("runtime SVG img.src and new Image() are complete with the SVG's size at once",
  lineOf("svg-now=") === "svg-now=true,20x20,true,20x20,true,40x10", lineOf("svg-now="));
check("runtime SVG decode() resolves", lineOf("svg-decode=") === "svg-decode=resolved", lineOf("svg-decode="));
check("an SVG replaced by src = \"\" or a broken URL reports no size at once",
  lineOf("replaced-now=") === "replaced-now=true,0x0;false,0x0", lineOf("replaced-now="));
check("an SVG replaced by src = \"\" or a failed URL keeps none of its state and never fires its load",
  lineOf("replaced-later=") === "replaced-later=true,0x0,;false,0x0,E;false,0x0,E", lineOf("replaced-later="));
check("runtime SVG images stay complete and fire load", lineOf("svg-later=") === "svg-later=true,20x20,true,20x20,1", lineOf("svg-later="));

if (failed > 0) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
