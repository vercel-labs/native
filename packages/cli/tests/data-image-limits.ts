// The bounds a data: image a page sets is held to, at the build and at run time: path data that
// stops at its first error, a raster whose header asks for more pixels than an image may have, a
// network path that never reaches the host, SVG bitmaps and image-table entries that are reused
// without leaking or leaking into other styles, an SVG check that stays linear in its attributes,
// and <use> references that draw a bounded amount however they nest. The native host is replaced
// by a stub that records the calls it gets, so this runs on any platform.
//
//   node tests/data-image-limits.ts

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-data-limits-"));
const moduleUrl = (rel: string): string => new URL(rel, import.meta.url).href;

/**
 * Runs `body` (an ES module's code, with `imports` resolved against tests/) in a child process
 * that has `ms` to finish: a parse that never ends fails its check instead of hanging the suite.
 * Answers what the child printed, or null when it ran out of time or failed.
 */
function bounded(imports: string, body: string, ms: number): string | null {
  const file = join(dir, `child-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, `${imports}\n${body}\n`);
  const run = spawnSync(process.execPath, [file], { encoding: "utf8", timeout: ms, maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) {
    if (run.error === undefined && run.stderr !== "") console.log(run.stderr.trim().split("\n").slice(-5).join("\n"));
    return null;
  }
  return run.stdout.trim();
}

/**
 * Runs `code` in a child process and answers what it printed, or null once `ms` has passed. The
 * child is killed from outside, so a parse that never finishes (a walk that was meant to be
 * bounded) fails its check instead of holding the suite: a synchronous spawn's own timeout cannot
 * interrupt a child stuck in native code, which is what a runaway parse looks like.
 */
async function boundedAsync(code: string, ms: number): Promise<string | null> {
  const file = join(dir, `child-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, code);
  const child = spawn(process.execPath, [file], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (text: string) => { out += text; });
  child.stderr.on("data", (text: string) => { out += text; });
  const watchdog = new Promise<string | null>((resolve) => {
    setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, ms).unref();
  });
  const ended = new Promise<string | null>((resolve) => {
    child.on("close", (status) => resolve(status === 0 ? out.trim() : null));
  });
  return await Promise.race([ended, watchdog]);
}

// ---------------------------------------------------------------------------------------------
// Path data is drawn up to its first error: an unknown command, a token that isn't a number, a
// missing argument or an arc flag that isn't 0 or 1 ends the path, and nothing loops on it.
{
  const out = bounded(`import { pathData } from ${JSON.stringify(moduleUrl("../shared/svg.ts"))};`, `
    const cases = ["M0 0 L10 10 #", "M0 0 L10 10 X 5 5", "M0 0 L10 10 L 5", "M0 0 L10 10 A1 1 0 2 0 5 5",
      "M0 0 L10 10 L . 5", "M0 0 L10 10 L - 5", "M0 0 L10 10 C 1 2 3 4 5", "M0 0 L10 10"];
    console.log(JSON.stringify(cases.map((d) => pathData(d))));
  `, 10000);
  check("malformed path data finishes parsing", out !== null);
  if (out !== null) {
    const results = JSON.parse(out) as number[][];
    const good = JSON.stringify(results[results.length - 1]);
    const same = results.every((ops) => JSON.stringify(ops) === good);
    check("a path ends before its first error, and keeps the segments before it", same, out.slice(0, 400));
  }
  const arcs = bounded(`import { pathData } from ${JSON.stringify(moduleUrl("../shared/svg.ts"))};`, `
    console.log(JSON.stringify([pathData("M0 0 a1 1 0 011 1").length > 3, pathData("M0 0 a1 1 0 1 0 2 0").length > 3]));
  `, 10000);
  check("arc flags written together or apart still parse", arcs === "[true,true]", String(arcs));
  const strict = bounded(`import { pathData } from ${JSON.stringify(moduleUrl("../shared/svg.ts"))};`, `
    console.log(JSON.stringify([pathData("L10 10"), pathData("M0,,0 L1 1"), pathData("M,0 0"),
      pathData("M0 0,L1 1"), pathData("M0 0 L,1 1"), pathData("M0,0 1,1"), pathData("m1 1 z l2 2")]));
  `, 10000);
  check("a path must start with a moveto, and commas separate only arguments",
    strict === JSON.stringify([[], [], [], [1, 0, 0], [1, 0, 0], [1, 0, 0, 2, 1, 1], [1, 1, 1, 5, 2, 3, 3]]), String(strict));

  // The same path in an SVG a page sets at run time, compiled into its draw program.
  const svgFile = join(dir, "bad-path.svg");
  writeFileSync(svgFile, "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><path d='M0 0 L10 10 #' fill='red'/></svg>");
  const program = bounded(`import { compileRuntimeSvg } from ${JSON.stringify(moduleUrl("../runtime/svg-data-url.ts"))};`, `
    console.log(compileRuntimeSvg(${JSON.stringify(svgFile)}) !== null ? "compiled" : "refused");
  `, 10000);
  check("a runtime SVG with malformed path data compiles", program === "compiled", String(program));
}

// ---------------------------------------------------------------------------------------------
// A raster whose header declares a picture past the side or pixel limits is refused, whatever
// media type the URL names: a decoder allocates the canvas it names before reading any pixels.
const { MAX_DATA_IMAGE_PIXELS, MAX_DATA_IMAGE_SIDE, decodeDataImageUrl, isSvgDocument } =
  await import("../shared/data-image-url.ts");
{
  const le16 = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff];
  const frame = (w: number, h: number): number[] =>
    [0x2c, 0, 0, 0, 0, ...le16(w), ...le16(h), 0, 2, 2, 0x4c, 0x01, 0];
  const gif = (w: number, h: number, frames: number[][]): Buffer => Buffer.from([
    ...Buffer.from("GIF89a"), ...le16(w), ...le16(h), 0x80, 0, 0,
    0, 0, 0, 255, 255, 255, // a two-colour global table
    ...frames.flat(), 0x3b,
  ]);
  const url = (bytes: Buffer, mime = "image/gif"): string => `data:${mime};base64,${bytes.toString("base64")}`;
  check("a small GIF decodes", decodeDataImageUrl(url(gif(1, 1, [frame(1, 1)]))) !== null);
  check("a GIF whose screen is past the side limit is refused",
    decodeDataImageUrl(url(gif(MAX_DATA_IMAGE_SIDE + 1, 1, [frame(1, 1)]))) === null);
  check("a GIF whose screen is past the pixel limit is refused",
    decodeDataImageUrl(url(gif(65535, 65535, []))) === null);
  check("a GIF behind another media type is held to the same limit",
    decodeDataImageUrl(url(gif(65535, 65535, []), "image/png")) === null);
  check("a GIF frame past the side limit is refused",
    decodeDataImageUrl(url(gif(1, 1, [frame(65535, 65535)]))) === null);
  const side = 4096;
  const many = Math.floor(MAX_DATA_IMAGE_PIXELS / (side * side)) + 1;
  check("GIF frames are held to the pixel limit together",
    decodeDataImageUrl(url(gif(side, side, Array.from({ length: many }, () => frame(side, side))))) === null);
  check("GIF frames within the pixel limit together decode",
    decodeDataImageUrl(url(gif(side, side, Array.from({ length: many - 1 }, () => frame(side, side))))) !== null);
  // A GIF's extensions are walked past, so a frame after one is still read.
  const extension = [0x21, 0xf9, 4, 0, 0, 0, 0, 0];
  check("a GIF frame after an extension is still held to the limit",
    decodeDataImageUrl(url(gif(1, 1, [extension, frame(65535, 65535)]))) === null);
  const be32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const png = (w: number, h: number): Buffer => Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...Buffer.from("IHDR"),
    ...be32(w), ...be32(h), 8, 6, 0, 0, 0, 0, 0, 0, 0,
  ]);
  check("a PNG within the limits decodes", decodeDataImageUrl(url(png(64, 64), "image/png")) !== null);
  check("a PNG whose header is past the side limit is refused", decodeDataImageUrl(url(png(100000, 1), "image/png")) === null);

  // Every raster is identified by its signature as the decoders identify it, and has to declare a
  // size within the limits; a payload that is no format the size can be read from is refused.
  check("a payload that is no raster format is refused", decodeDataImageUrl(url(Buffer.from([1, 2, 3, 4]), "image/png")) === null);
  const gif00 = gif(65535, 65535, []);
  gif00.write("GIF00a", 0, "latin1");
  check("any GIF signature is held to the limits, as giflib reads any", decodeDataImageUrl(url(gif00)) === null);
  const jpeg = (w: number, h: number, sof = 0xc0, app: number[] = []): Buffer => Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0, 16, ...Buffer.from("JFIF\0", "latin1"), 1, 1, 0, 0, 1, 0, 1, 0, 0, ...app,
    0xff, sof, 0, 17, 8, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0, 0xff, 0xd9,
  ]);
  check("a JPEG within the limits decodes", decodeDataImageUrl(url(jpeg(16, 16), "image/jpeg")) !== null);
  check("a JPEG whose frame is past the side limit is refused", decodeDataImageUrl(url(jpeg(60000, 60000), "image/jpeg")) === null);
  check("a progressive JPEG's frame is held to the limits too", decodeDataImageUrl(url(jpeg(60000, 16, 0xc2), "image/jpeg")) === null);
  check("a JPEG behind another media type is held to the limits", decodeDataImageUrl(url(jpeg(60000, 60000), "image/gif")) === null);
  // A thumbnail inside an APP segment is passed over by its length, as a decoder passes it over.
  const exif = [0xff, 0xe1, 0, 19, ...Buffer.from("Exif\0\0", "latin1"), 0xff, 0xc0, 0, 9, 8, 0xea, 0x60, 0xea, 0x60, 1, 1];
  check("a JPEG's frame is read past its APP segments", decodeDataImageUrl(url(jpeg(16, 16, 0xc0, exif), "image/jpeg")) !== null);
  check("a JPEG with no frame header is refused",
    decodeDataImageUrl(url(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9]), "image/jpeg")) === null);
  const le32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
  const bmp = (w: number, h: number): Buffer => Buffer.from([...Buffer.from("BM"), ...le32(70), 0, 0, 0, 0, ...le32(54),
    ...le32(40), ...le32(w), ...le32(h), 1, 0, 24, 0, ...le32(0), ...le32(0), ...le32(0), ...le32(0), ...le32(0), ...le32(0), 0, 0, 0, 0]);
  check("a BMP within the limits decodes", decodeDataImageUrl(url(bmp(2, 2), "image/bmp")) !== null);
  check("a BMP past the limits is refused", decodeDataImageUrl(url(bmp(100000, 100000), "image/bmp")) === null);
  const webp = (w: number, h: number): Buffer => Buffer.from([...Buffer.from("RIFF"), ...le32(22), ...Buffer.from("WEBPVP8X"), ...le32(10),
    0, 0, 0, 0, (w - 1) & 255, ((w - 1) >> 8) & 255, ((w - 1) >> 16) & 255, (h - 1) & 255, ((h - 1) >> 8) & 255, ((h - 1) >> 16) & 255]);
  check("a WebP within the limits decodes", decodeDataImageUrl(url(webp(16, 16), "image/webp")) !== null);
  check("a WebP past the limits is refused", decodeDataImageUrl(url(webp(100000, 100000), "image/webp")) === null);
  const ico = (inner: Buffer): Buffer => Buffer.from([0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0, ...le32(inner.length), ...le32(22), ...inner]);
  check("an ICO holding a small PNG decodes", decodeDataImageUrl(url(ico(png(32, 32)), "image/x-icon")) !== null);
  check("an ICO holding a PNG past the limits is refused", decodeDataImageUrl(url(ico(png(100000, 100000)), "image/x-icon")) === null);
  const avif = (w: number, h: number): Buffer => Buffer.from([0, 0, 0, 16, ...Buffer.from("ftypavif"), 0, 0, 0, 0,
    0, 0, 0, 20, ...Buffer.from("ispe"), 0, 0, 0, 0, ...be32(w), ...be32(h)]);
  check("an AVIF within the limits decodes", decodeDataImageUrl(url(avif(64, 64), "image/avif")) !== null);
  check("an AVIF past the limits is refused", decodeDataImageUrl(url(avif(100000, 100000), "image/avif")) === null);
}

// ---------------------------------------------------------------------------------------------
// Checking an SVG's attributes for repeats takes time in proportion to the attributes, not to
// their square: a tag with hundreds of thousands of them is checked at once, and a repeat is still
// refused wherever it is.
{
  const count = 200000;
  const out = bounded(`import { isSvgDocument } from ${JSON.stringify(moduleUrl("../shared/data-image-url.ts"))};`, `
    const attrs = [];
    for (let k = 0; k < ${count}; k++) attrs.push("a" + k + "=''");
    const text = "<svg " + attrs.join(" ") + "/>";
    const repeated = "<svg " + attrs.join(" ") + " a${count - 1}=''/>";
    const enc = new TextEncoder();
    console.log(JSON.stringify([isSvgDocument(enc.encode(text)), isSvgDocument(enc.encode(repeated))]));
  `, 10000);
  check("an SVG with many attributes is checked in linear time", out !== null);
  check("many distinct attributes are accepted and a late repeat is refused", out === "[true,false]", String(out));
  check("a repeated attribute is still refused", !isSvgDocument(new TextEncoder().encode("<svg a='1' b='2' a='3'/>")));
  check("names that share a prefix are distinct", isSvgDocument(new TextEncoder().encode("<svg a='1' ab='2' a:b='3'/>")));
}

// ---------------------------------------------------------------------------------------------
// <use> references draw a bounded amount in all: a depth limit alone lets each level reference
// the one below it many times, which multiplies past any depth limit's reach.
{
  const levels = ["<g id='l0'><rect width='1' height='1' fill='red'/></g>"];
  for (let k = 1; k < 16; k++) levels.push(`<g id='l${k}'>${`<use href='#l${k - 1}'/>`.repeat(10)}</g>`);
  const bomb = join(dir, "use-levels.svg");
  writeFileSync(bomb, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs>${levels.join("")}</defs><use href='#l15'/></svg>`);
  const sheet = join(dir, "use-sheet.svg");
  writeFileSync(sheet, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><symbol id='s'><rect width='1' height='1' fill='red'/></symbol></defs>${"<use href='#s' width='1' height='1'/>".repeat(300)}</svg>`);
  const out = bounded(`
    import { compileSvgImage, MAX_USE_EXPANSION } from ${JSON.stringify(moduleUrl("../compiler/svg-image.ts"))};
    import { Diagnostics } from ${JSON.stringify(moduleUrl("../compiler/diagnostics.ts"))};
  `, `
    const records = (file) => { const image = compileSvgImage(file, new Diagnostics()); return image === null ? -1 : Number(image.program.split(",")[10]); };
    console.log(JSON.stringify([records(${JSON.stringify(bomb)}), records(${JSON.stringify(sheet)}), MAX_USE_EXPANSION]));
  `, 20000);
  check("nested <use> references finish compiling", out !== null);
  if (out !== null) {
    const [bombed, sheetRecords, limit] = JSON.parse(out) as number[];
    check("nested <use> references past the expansion limit leave the image undrawn", bombed === -1 && limit > 0, out);
    check("an icon sheet that reuses a symbol draws every use", sheetRecords === 300, out);
  }

  // Every record carries its own copy of the clip paths it inherits, so nested clips multiply what
  // each shape costs; the program is measured before it is made, and a file past the budget is a
  // broken image. A clip path that many elements name directly is walked for each of them.
  const ring = Array.from({ length: 1000 }, (_, k) => `L${k % 7} ${k % 5}`).join(" ");
  const nested = join(dir, "clip-nest.svg");
  writeFileSync(nested, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><clipPath id='c'><path d='M0 0 ${ring} Z'/></clipPath></defs>` +
    `${"<g clip-path='url(#c)'>".repeat(30)}${"<rect width='1' height='1'/>".repeat(2000)}${"</g>".repeat(30)}</svg>`);
  const shared = join(dir, "clip-shared.svg");
  writeFileSync(shared, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><clipPath id='c'>${"<rect width='1' height='1'/>".repeat(1000)}</clipPath></defs>` +
    `${"<rect width='1' height='1' clip-path='url(#c)'/>".repeat(5000)}</svg>`);
  const modest = join(dir, "clip-modest.svg");
  writeFileSync(modest, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><clipPath id='c'><circle r='5' cx='5' cy='5'/></clipPath></defs>` +
    `<g clip-path='url(#c)'>${"<rect width='1' height='1'/>".repeat(100)}</g></svg>`);
  const budget = bounded(`
    import { compileSvgImage } from ${JSON.stringify(moduleUrl("../compiler/svg-image.ts"))};
    import { Diagnostics } from ${JSON.stringify(moduleUrl("../compiler/diagnostics.ts"))};
  `, `
    const records = (file) => { const image = compileSvgImage(file, new Diagnostics()); return image === null ? -1 : Number(image.program.split(",")[10]); };
    console.log(JSON.stringify([records(${JSON.stringify(nested)}), records(${JSON.stringify(shared)}), records(${JSON.stringify(modest)})]));
  `, 20000);
  check("nested clip paths finish compiling", budget !== null);
  check("a program past the budget leaves the image undrawn, and a modest clipped file draws",
    budget === JSON.stringify([-1, -1, 100]), String(budget));
}

// ---------------------------------------------------------------------------------------------
// A reference walks the element it names again on every use, so what an element holds is work even
// when it draws nothing: a skipped child (`defs`, `title`) and a processing instruction are charged
// as the walk meets them. A file of them, referenced again and again, is refused rather than walked
// through billions of times.
{
  const skipped = join(dir, "use-skipped.svg");
  writeFileSync(skipped, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><g id='a'>` +
    `${"<title/>".repeat(200000)}</g></defs>${"<use href='#a'/>".repeat(15000)}</svg>`);
  const instructions = join(dir, "use-instructions.svg");
  writeFileSync(instructions, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><g id='a'>` +
    `${"<?p?>".repeat(200000)}</g></defs>${"<use href='#a'/>".repeat(15000)}</svg>`);
  const modest = join(dir, "use-skipped-modest.svg");
  writeFileSync(modest, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><g id='a'>` +
    `${"<title/>".repeat(300)}<rect width='1' height='1' fill='red'/></g></defs>${"<use href='#a'/>".repeat(5)}</svg>`);
  const out = await boundedAsync(`
    import { compileSvgImage } from ${JSON.stringify(moduleUrl("../compiler/svg-image.ts"))};
    import { Diagnostics } from ${JSON.stringify(moduleUrl("../compiler/diagnostics.ts"))};
    const records = (file) => { const image = compileSvgImage(file, new Diagnostics()); return image === null ? -1 : Number(image.program.split(",")[10]); };
    console.log(JSON.stringify([records(${JSON.stringify(skipped)}), records(${JSON.stringify(instructions)}),
      records(${JSON.stringify(modest)})]));
  `, 10000);
  check("empty elements drawn through a reference finish compiling", out !== null);
  check("skipped children and processing instructions are charged to the walk, so the image is left undrawn",
    out === "[-1,-1,5]", String(out));
}

// ---------------------------------------------------------------------------------------------
// A raw-text element's close tag is looked for without lowering the whole document for each one:
// a runtime SVG of many empty `style` elements is parsed in time that grows with the document, not
// with its square, and the markup after them is still read.
{
  // Enough elements that lowering the whole document for each one is minutes of work, while
  // reading it once is a second's. The run is watched from outside, so a parse that grows with the
  // square of the document fails its check instead of holding the suite.
  const count = 200000;
  const many = join(dir, "many-styles.svg");
  writeFileSync(many, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'>` +
    `${"<style></style>".repeat(count)}<rect width='4' height='4' fill='red'/></svg>`);
  // A capital whose lowercase is two code units before a raw-text element: finding the close tag in
  // a lowered copy would then point at the wrong place in the document.
  const shifted = join(dir, "shifted-styles.svg");
  writeFileSync(shifted, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><title>İİİİ</title>` +
    `<STYLE>a{}</STYLE><rect width='4' height='4' fill='red'/></svg>`);
  const out = await boundedAsync(`
    import { parseHtml } from ${JSON.stringify(moduleUrl("../compiler/html.ts"))};
    import { Diagnostics } from ${JSON.stringify(moduleUrl("../compiler/diagnostics.ts"))};
    import { readFileSync } from "node:fs";
    const read = (file) => parseHtml(readFileSync(file, "utf8"), file, new Diagnostics(), "svg");
    const find = (node, tag) => {
      for (const kid of node.children) {
        if (kid.kind !== "element") continue;
        if (kid.tag === tag) return kid;
        const hit = find(kid, tag);
        if (hit !== null) return hit;
      }
      return null;
    };
    const start = performance.now();
    const page = read(${JSON.stringify(many)});
    const ms = performance.now() - start;
    const style = find(read(${JSON.stringify(shifted)}), "style");
    const text = style === null ? null : style.children.map((kid) => kid.text ?? "").join("");
    console.log(JSON.stringify([ms, find(page, "rect") !== null, text, style === null ? -1 : style.children.length]));
  `, 10000);
  check("a page of many raw-text elements finishes parsing", out !== null);
  const [ms, rect, text, children] = out === null ? [0, false, null, -1] : JSON.parse(out) as [number, boolean, string | null, number];
  check("many empty style elements parse in linear time and the markup after them is read",
    ms > 0 && rect === true, String(out).slice(0, 200));
  check("a raw-text close tag is found past a capital that lowers to two code units",
    text === "a{}" && children === 1, `${JSON.stringify(text)} ${children}`);
}

// ---------------------------------------------------------------------------------------------
// The runtime's image tables, against a host stub that records what it is asked for.
const hostCalls = {
  canvasCreate: 0, canvasResize: [] as number[][], imageLoad: [] as string[],
  /** Host image ids per path, as a host that keeps one decode per file answers them. */
  loaded: new Map<string, number>(), released: [] as number[], pending: new Set<number>(),
  cursorImage: [] as number[], cursor: [] as number[],
  /** Every canvas's current size, as the host would hold its bitmap. */
  canvasSize: new Map<number, number[]>(),
};
(globalThis as Record<string, unknown>).__dataLimitsHost = hostCalls;
{
  const source = (await import("node:fs")).readFileSync(new URL("../runtime/host.ts", import.meta.url), "utf8");
  const names = [...source.matchAll(/export declare function (\w+)/g)].map((m) => m[1]!);
  const consts = [...source.matchAll(/^export const (\w+) = ([^;\n]+);/gm)].map((m) => `export const ${m[1]} = ${m[2]};`);
  const calls = "globalThis.__dataLimitsHost";
  const lines = names.map((name) => {
    if (name === "hostCanvasCreate") {
      return `let canvases = 0; export function hostCanvasCreate(w, h) { ${calls}.canvasCreate++; ${calls}.canvasSize.set(canvases, [w, h]); return canvases++; }`;
    }
    if (name === "hostCanvasResize") return `export function hostCanvasResize(id, w, h) { ${calls}.canvasResize.push([id, w, h]); ${calls}.canvasSize.set(id, [w, h]); }`;
    if (name === "hostImageLoad") {
      return `let images = 0; export function hostImageLoad(path, oriented) { ${calls}.imageLoad.push(path);
        const key = oriented + ":" + path; const hit = ${calls}.loaded.get(key); if (hit !== undefined) return hit;
        const id = images++; ${calls}.loaded.set(key, id); return id; }`;
    }
    if (name === "hostImageRelease") {
      return `export function hostImageRelease(id) { ${calls}.released.push(id);
        for (const [key, value] of ${calls}.loaded) if (value === id) ${calls}.loaded.delete(key); }`;
    }
    if (name === "hostImageReady") return `export function hostImageReady(id) { return ${calls}.pending.has(id) ? 0 : 1; }`;
    if (name === "hostSetCursorImage") return `export function hostSetCursorImage(id) { ${calls}.cursorImage.push(id); }`;
    if (name === "hostSetCursor") return `export function hostSetCursor(c) { ${calls}.cursor.push(c); }`;
    if (name === "hostBackingScale" || name === "hostDisplayScale") return `export function ${name}() { return 1; }`;
    return `export function ${name}() { return 0; }`;
  });
  const stub = join(dir, "host-stub.mjs");
  writeFileSync(stub, [...lines, ...consts].join("\n"));
  const stubUrl = pathToFileURL(stub).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context) as { url: string };
      if (resolved.url.endsWith("/runtime/host.ts")) return { url: stubUrl, shortCircuit: true };
      return resolved;
    },
  });
}
const images = await import("../runtime/images.ts");
const { assetPath, isAbsolutePath, isRemotePath, setAssetRoot } = await import("../runtime/assets.ts");
const { RUNTIME_DATA_LIMIT, RuntimeDataCache, HANDLE_STRIDE } = await import("../runtime/data-image-cache.ts");
const { spareSvgCanvases } = await import("../runtime/svg-image.ts");
const { beginReleasePaint, flushReleases, pendingReleases } = await import("../runtime/deferred-release.ts");
const { retained } = await import("../runtime/retained.ts");

/**
 * A full paint, as the frame loop runs one: it starts (every box recorded, no range replayed), and
 * when it presents the list the host replays is the one it recorded, so the releases queued before
 * it give their ids back. This run has no frame loop of its own, so a test ends a frame here.
 */
const frame = (): void => {
  beginReleasePaint();
  flushReleases();
};

// A network path never reaches the host: not as a URL a page sets (a backslash reads as a slash,
// so `\\host\share` is `//host/share`), and not as a path handed to the host to open.
{
  for (const remote of ["\\\\host\\share\\a.png", "//host/share/a.png", "\\/host/a.png", "/\\host\\a.png", "\\\\?\\UNC\\host\\a.png", "\\\\.\\pipe\\x"]) {
    check(`${JSON.stringify(remote)} is a remote path`, isRemotePath(remote) && !isAbsolutePath(remote));
    check(`${JSON.stringify(remote)} is never opened`, assetPath(remote) === "");
  }
  setAssetRoot("/bundle");
  check("a remote path is never opened under a bundle either", assetPath("\\\\host\\share\\a.png") === "");
  check("a bundle path still resolves under the bundle", assetPath("img/a.png") === "/bundle/img/a.png");
  check("a local absolute path still passes through", assetPath("/tmp/a.png") === "/tmp/a.png" && assetPath("C:\\Temp\\a.png") === "C:\\Temp\\a.png");
  setAssetRoot("");
  images.setImageFiles(["build.png"]);
  images.setSvgImages([], []);
  images.setImageBase("", true);
  for (const src of ["\\\\host\\share\\a.png", "\\\\host/share/a.png", "/\\host\\share\\a.png", "\t\\\\host\\a.png", "\\/host/a.png", "/\t/host/a.png"]) {
    const resolved = images.resolveImageSource(src);
    check(`an image source ${JSON.stringify(src)} resolves to nothing`, resolved === "", resolved);
    images.imageId(resolved, true);
  }
  check("a bundle-relative image source still resolves", images.resolveImageSource("img\\a.png") === "img/a.png");
  check("no remote path reached the host", hostCalls.imageLoad.every((p) => !isRemotePath(p) && !p.includes("host")),
    JSON.stringify(hostCalls.imageLoad));
}

const pngUrl = (k: number): string => {
  // A distinct, well-formed PNG signature and header per k; the host stub never decodes it.
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0, (k >>> 24) & 255, (k >>> 16) & 255, (k >>> 8) & 255, k & 255]);
  return `data:image/png;base64,${bytes.toString("base64")}`;
};
const svgUrl = (k: number): string =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='4' height='4'><rect width='4' height='4' fill='#${(k & 0xffffff).toString(16).padStart(6, "0")}'/></svg>`)}`;

// A style holds a handle for a data: URL's table entry. Once the URL is dropped, the handle names
// nothing, even after the next URL takes the same entry: a style still holding it must not paint
// that URL's picture.
{
  const tag = process.pid * 1000;
  const first = images.inlineImageId(pngUrl(tag));
  const firstPath = images.imageFilePath(first);
  check("a runtime data: URL gets a handle that names its file", first >= 0 && firstPath !== "", `${first} ${firstPath}`);
  const later: number[] = [];
  for (let k = 1; k <= RUNTIME_DATA_LIMIT; k++) later.push(images.inlineImageId(pngUrl(tag + k)));
  const reused = later.find((h) => h % HANDLE_STRIDE === first % HANDLE_STRIDE);
  check("a later URL takes the entry the dropped one gave back", reused !== undefined);
  check("the later URL's handle is not the dropped URL's", reused !== first, `${reused} ${first}`);
  check("the dropped URL's handle names no file", images.imageFilePath(first) === "", images.imageFilePath(first));
  const before = hostCalls.imageLoad.length;
  check("the dropped URL's handle draws nothing",
    !images.drawImageFile(first, true, 0, 0, 4, 4, 1, 1) && images.imageFileId(first, true) === -1 &&
      images.imageFileSize(first, true).join("x") === "0x0" && images.svgProgramFor(first) === null);
  check("the dropped URL's handle loads nothing", hostCalls.imageLoad.length === before);
  check("the later URL's handle names its own file", reused !== undefined && images.imageFilePath(reused) !== "" &&
    images.imageFilePath(reused) !== firstPath);
  check("a build-time entry is named by its index", images.imageFilePath(0) === "build.png");
  check("a runtime entry's bare index names nothing", reused !== undefined && images.imageFilePath(reused % HANDLE_STRIDE) === "");

  const cache = new RuntimeDataCache(2, () => {});
  const files = ["build.png"];
  const a = cache.add("a", "a.png", files);
  cache.add("b", "b.png", files);
  const c = cache.add("c", "c.png", files);
  check("an entry given back is reused with a new handle", c.index === a.index && c.handle !== a.handle, JSON.stringify([a, c]));
  check("an old handle resolves to nothing and the new one to the entry",
    cache.resolve(a.handle) === -1 && cache.resolve(c.handle) === c.index && cache.resolve(0) === 0 && cache.resolve(c.index) === -1);
}

// A runtime SVG's program draws into a host canvas. A page that keeps setting fresh SVGs drops
// the old ones, and their canvases are handed back and reused rather than the host making one more
// for every picture — but only once a full paint has recorded over the frame that drew them, since
// the host replays that frame's list.
{
  const created = hostCalls.canvasCreate;
  const rounds = 3 * RUNTIME_DATA_LIMIT;
  for (let k = 0; k < rounds; k++) {
    const handle = images.inlineImageId(svgUrl(process.pid + k));
    images.drawImageFile(handle, true, 0, 0, 4, 4, 1, 1);
    frame();
  }
  const made = hostCalls.canvasCreate - created;
  check("SVG canvases are reused once their programs are dropped", made > 0 && made <= 2 * RUNTIME_DATA_LIMIT + 2,
    `${made} canvases for ${rounds} SVGs`);
  const shrunk = hostCalls.canvasResize.some(([, w, h]) => w === 1 && h === 1);
  check("a canvas handed back gives up its pixels", shrunk);
  // A table replacement (a dev reload) drops the URLs set into the old table, and their programs
  // hand their bitmaps back once the frame that drew them is recorded over.
  const spare = spareSvgCanvases();
  images.setImageFiles(["build.png"]);
  const queued = pendingReleases();
  frame();
  check("a replaced table hands its SVG canvases back after a frame", queued > 0 && spareSvgCanvases() > spare,
    `${queued} queued, ${spare} -> ${spareSvgCanvases()}`);
}

// A picture the frame that is being recorded has already drawn keeps its bitmap for that frame:
// the host replays the list, and a canvas resized or handed to another picture before the list is
// replaced would paint the later picture where the earlier one was.
{
  images.setImageFiles(["build.png"]);
  const tag = process.pid * 500;
  const shrunkSince = (id: number, from: number): boolean =>
    hostCalls.canvasResize.slice(from).some(([at, w, h]) => at === id && w === 1 && h === 1);
  const first = images.inlineImageId(svgUrl(tag));
  images.drawImageFile(first, true, 0, 0, 8, 8, 1, 1);
  const firstCanvas = images.svgProgramFor(first)!.canvas;
  const drawnAt = hostCalls.canvasResize.length;
  check("the first picture draws into a canvas of its own", firstCanvas >= 0, String(firstCanvas));
  // The next URLs the page sets push the first out of the cache: its program is dropped while the
  // frame that drew it is still the list the host replays.
  retained.unknown = false;
  for (let k = 1; k <= RUNTIME_DATA_LIMIT; k++) images.inlineImageId(svgUrl(tag + k));
  check("a picture dropped during the frame keeps its bitmap", pendingReleases() > 0 && !shrunkSince(firstCanvas, drawnAt),
    `${pendingReleases()} queued, shrunk ${shrunkSince(firstCanvas, drawnAt)}`);
  const stampedWhole = (retained as { unknown: boolean }).unknown;
  check("the frame that dropped it is recorded whole, so a replayed range cannot name its bitmap", stampedWhole === true);
  const later = images.inlineImageId(svgUrl(tag + 999));
  images.drawImageFile(later, true, 0, 0, 8, 8, 1, 1);
  const laterCanvas = images.svgProgramFor(later)!.canvas;
  check("a picture drawn later in the same frame draws into another canvas",
    laterCanvas >= 0 && laterCanvas !== firstCanvas, `${firstCanvas} ${laterCanvas}`);
  frame();
  check("after a frame its bitmap gives its pixels back", shrunkSince(firstCanvas, drawnAt));
  const reused = images.inlineImageId(svgUrl(tag + 1000));
  images.drawImageFile(reused, true, 0, 0, 8, 8, 1, 1);
  check("the first picture after that frame takes the canvas it gave back",
    images.svgProgramFor(reused)!.canvas === firstCanvas, `${firstCanvas} ${images.svgProgramFor(reused)!.canvas}`);
  images.setImageFiles(["build.png"]);
  frame();
}

// One ownership record per runtime picture. A dropped data: URL's decode is handed back to the
// host once nothing uses it: no owner (an element, the cursor) shows it and no load waits on it,
// a decode still running included. Until then everything that reads the picture reads the record:
// painting a live <img> after its URL was dropped draws the record's decode, never reopens the
// removed file, and so can't keep the decode from being released once the element lets go.
{
  images.setImageFiles(["build.png"]);
  images.setSvgImages([], []);
  const tag = process.pid * 7000;
  const unused = images.imageFileId(images.inlineImageId(pngUrl(tag)), true);
  const heldHandle = images.inlineImageId(pngUrl(tag + 1));
  const held = images.imageFileId(heldHandle, true);
  const owner = {};
  images.holdImagePath(owner, images.imageFilePath(heldHandle));
  const decoding = images.imageFileId(images.inlineImageId(pngUrl(tag + 2)), true);
  hostCalls.pending.add(decoding);
  let decodedOk: boolean | null = null;
  images.whenImageReady(decoding, (ok) => { decodedOk = ok; });
  const { document } = await import("../runtime/dom.ts");
  const img = document.createElement("img") as unknown as { src: string; decodedImageId(): number; imagePath: string };
  img.src = pngUrl(tag + 3);
  const shown = img.decodedImageId();
  const shownPath = img.imagePath;
  check("an element shows a runtime data: URL's decode", shown >= 0 && ![unused, held, decoding].includes(shown), String(shown));
  for (let k = 0; k < RUNTIME_DATA_LIMIT; k++) images.imageFileId(images.inlineImageId(pngUrl(tag + 10 + k)), true);
  frame();
  const released = (id: number): boolean => hostCalls.released.includes(id);
  check("a dropped URL's decode nothing uses is released", unused >= 0 && released(unused), JSON.stringify(hostCalls.released.slice(0, 8)));
  check("a dropped URL's decode an owner holds is kept", !released(held) && !released(shown));
  check("a dropped URL's decode a load waits on is kept", !released(decoding));
  // Painting and laying out the live <img> go by its path: they read the record, and the removed
  // file is never opened again.
  const loads = hostCalls.imageLoad.length;
  const painted = images.drawImagePath(shownPath, true, 0, 0, 4, 4, 1, 1);
  check("a live <img> whose URL was dropped still paints its own decode",
    painted && images.imageId(shownPath, true) === shown && images.imageSize(shownPath, true).length === 2);
  check("painting it opens nothing", hostCalls.imageLoad.length === loads, JSON.stringify(hostCalls.imageLoad.slice(loads)));
  images.holdImagePath(owner, "");
  frame();
  check("a held decode is released once its owner lets it go", released(held));
  img.src = "";
  // Its first load answers on a later turn, and holds the picture until then.
  await new Promise((resolve) => setTimeout(resolve, 5));
  frame();
  check("an <img> that was painted after its URL was dropped still releases the decode when it lets go", released(shown), String(shown));
  hostCalls.pending.delete(decoding);
  images.pumpImages();
  frame();
  check("a load waiting on a dropped URL's decode hears it, then the decode is released",
    decodedOk === true && released(decoding), String(decodedOk));
  check("each decode is released once", new Set(hostCalls.released).size === hostCalls.released.length);
}

// An owner the page lets go of without clearing its source (an <img> it drops, a new Image() it
// never connects) gives its picture back when it is collected. (An owner here is what an element
// holds its picture through; this run has no frame loop, whose layout pass is what lets go of an
// element the page dropped, so the owner stands in for it directly.)
{
  const v8 = await import("node:v8");
  const vm = await import("node:vm");
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  const tag = process.pid * 8000;
  let lost = -1;
  (() => {
    const handle = images.inlineImageId(pngUrl(tag));
    lost = images.imageFileId(handle, true);
    images.holdImagePath({}, images.imageFilePath(handle));
  })();
  for (let k = 1; k <= RUNTIME_DATA_LIMIT; k++) images.inlineImageId(pngUrl(tag + k));
  check("a dropped URL an unreachable owner showed is kept until the owner is collected", lost >= 0 && !hostCalls.released.includes(lost));
  for (let i = 0; i < 20 && !hostCalls.released.includes(lost); i++) {
    gc();
    await new Promise((resolve) => setTimeout(resolve, 10));
    frame();
  }
  check("an owner the page let go of releases its picture once it is collected", hostCalls.released.includes(lost), String(lost));
  check("the runtime holds a bounded number of pictures", images.liveRuntimeImages() <= RUNTIME_DATA_LIMIT + 1, String(images.liveRuntimeImages()));
}

// A load answers on a later turn even when the decode is already over: its picture stays pinned
// until the callback has run, so the id can't be released (and given to another picture) in between.
{
  const tag = process.pid * 8500;
  const id = images.imageFileId(images.inlineImageId(pngUrl(tag)), true);
  let answered: boolean | null = null;
  images.whenImageReady(id, (ok) => { answered = ok; });
  for (let k = 1; k <= RUNTIME_DATA_LIMIT; k++) images.inlineImageId(pngUrl(tag + k));
  frame();
  check("a decode a load will still answer for is not released before it answers", !hostCalls.released.includes(id));
  await new Promise((resolve) => setTimeout(resolve, 5));
  frame();
  check("the load answers, and then the decode is released", answered === true && hostCalls.released.includes(id), String(answered));
}

// What the runtime's pictures hold is bounded by what they really allocate, reserved before it is
// allocated: every host decode (each orientation its own copy, a decode still queued included) and
// every SVG bitmap at the size it is rasterized at, the pictures the cache dropped but something
// still shows included. Past the bound the least recently used URLs go; if what is on show still
// doesn't leave room, the allocation is refused rather than made.
{
  const MiB = 1024 * 1024;
  const big = (k: number): string => {
    // 5120 by 5120 pixels: 100 MiB decoded.
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      0, 0, 0x14, 0x00, 0, 0, 0x14, 0x00, 8, 6, 0, 0, 0, (k >>> 24) & 255, (k >>> 16) & 255, (k >>> 8) & 255, k & 255]);
    return `data:image/png;base64,${bytes.toString("base64")}`;
  };
  images.setImageFiles(["build.png"]);
  images.setSvgImages([], []);
  const tag = process.pid * 9500;
  const bigIds: number[] = [];
  const liveBig = (): number => bigIds.filter((id) => id >= 0 && !hostCalls.released.includes(id)).length * 100 * MiB;
  const load = (handle: number, oriented: boolean): number => {
    const id = images.imageFileId(handle, oriented);
    if (id >= 0 && !bigIds.includes(id)) bigIds.push(id);
    return id;
  };
  const first = images.inlineImageId(big(tag));
  const firstOwner = {};
  images.holdImagePath(firstOwner, images.imageFilePath(first));
  const oriented = load(first, true);
  const raw = load(first, false);
  const second = images.inlineImageId(big(tag + 1));
  const secondOwner = {};
  images.holdImagePath(secondOwner, images.imageFilePath(second));
  const refused = load(second, true);
  check("each orientation of a decode is its own reservation", oriented >= 0 && raw >= 0 && oriented !== raw);
  check("a decode that doesn't fit beside the pictures on show is refused", refused === -1, String(refused));
  check("the decodes held never pass the bound", liveBig() <= 256 * MiB && images.reservedImageBytes() <= 256 * MiB,
    `${liveBig() / MiB} MiB live, ${images.reservedImageBytes() / MiB} MiB reserved`);
  images.holdImagePath(firstOwner, "");
  frame();
  const after = load(second, true);
  check("once the pictures on show let go, the decode fits", after >= 0 && hostCalls.released.includes(oriented) && hostCalls.released.includes(raw));
  images.holdImagePath(secondOwner, "");

  // SVG bitmaps: each one is reserved at the size it is about to be rasterized at.
  frame();
  images.setImageFiles(["build.png"]);
  frame();
  const owners: object[] = [];
  for (let k = 0; k < 5; k++) {
    const handle = images.inlineImageId(svgUrl(tag + 100 + k));
    const owner = {};
    owners.push(owner);
    images.holdImagePath(owner, images.imageFilePath(handle));
    images.drawImageFile(handle, true, 0, 0, 4096, 4096, 1, 1);
  }
  let canvasBytes = 0;
  // A canvas handed back to the pool is shrunk to one pixel and holds nothing worth counting.
  let bitmaps = 0;
  for (const [w, h] of hostCalls.canvasSize.values()) {
    if (w! * h! <= 1) continue;
    canvasBytes += w! * h! * 4;
    bitmaps++;
  }
  check("SVG bitmaps on show never pass the bound, and the ones that fit are drawn", bitmaps === 4 && canvasBytes <= 256 * MiB && images.reservedImageBytes() <= 256 * MiB,
    `${canvasBytes / MiB} MiB of bitmaps, ${images.reservedImageBytes() / MiB} MiB reserved`);
  for (const owner of owners) images.holdImagePath(owner, "");
  images.setImageFiles(["build.png"]);
  check("everything released gives its reservation back", images.reservedImageBytes() === 0, String(images.reservedImageBytes()));
}

// A load a newer source replaces stops waiting at once: the picture it waited on goes as soon as
// nothing else keeps it, and a decode still running for it is cancelled rather than left pinned
// outside the bound until it lands.
{
  images.setImageFiles(["build.png"]);
  const tag = process.pid * 9800;
  const { document } = await import("../runtime/dom.ts");
  const handle = images.inlineImageId(pngUrl(tag));
  const pendingId = images.imageFileId(handle, true);
  hostCalls.pending.add(pendingId);
  const img = document.createElement("img") as unknown as { src: string };
  img.src = pngUrl(tag);
  for (let k = 1; k <= RUNTIME_DATA_LIMIT; k++) images.inlineImageId(pngUrl(tag + k));
  check("a decode a load waits on is kept while it waits", !hostCalls.released.includes(pendingId));
  img.src = pngUrl(tag + 1);
  frame();
  check("a load replaced by a newer source releases the decode it waited on, while it still runs",
    hostCalls.released.includes(pendingId) && hostCalls.pending.has(pendingId));
  hostCalls.pending.delete(pendingId);
  images.pumpImages();
}

// Handles stay unique across a table replacement (a dev reload): a style still holding a handle
// from the old table names nothing in the new one, even where a new URL takes the same entry, and
// the old table's URLs are dropped through the owner, so their decodes are released too.
{
  const cache = new RuntimeDataCache(4, () => {});
  const a = cache.add("a", "a.png", ["build.png"]);
  cache.clear();
  const b = cache.add("b", "b.png", ["build.png"]);
  check("a replaced table's entry gets a new handle", b.index === a.index && b.handle !== a.handle, JSON.stringify([a, b]));
  check("the old table's handle names nothing", cache.resolve(a.handle) === -1 && cache.resolve(b.handle) === b.index);

  const tag = process.pid * 9000;
  images.setImageFiles(["build.png"]);
  const before = images.inlineImageId(pngUrl(tag));
  const beforeId = images.imageFileId(before, true);
  images.setImageFiles(["build.png"]);
  const after = images.inlineImageId(pngUrl(tag + 1));
  check("a URL set after a reload gets a handle no earlier URL had", after !== before && after % HANDLE_STRIDE === before % HANDLE_STRIDE,
    `${before} ${after}`);
  check("a handle from before the reload names nothing", images.imageFilePath(before) === "" && images.imageFileId(before, true) === -1);
  frame();
  check("a reload releases the old table's decodes", hostCalls.released.includes(beforeId));
}

// A cursor image is drawn by the host from its own decode of the file: the style's handle is
// resolved to that decode, and a handle that names nothing falls back to the keyword cursor.
{
  const { updateHover } = await import("../runtime/app/pointer.ts");
  const { document } = await import("../runtime/dom.ts");
  const P = await import("../shared/props.ts");
  images.setImageFiles(["build.png"]);
  const tag = process.pid * 11000;
  const handle = images.inlineImageId(pngUrl(tag));
  const hostId = images.imageFileId(handle, true);
  const el = document.createElement("div") as unknown as { sv: Float64Array };
  (document.body as unknown as { appendChild(n: unknown): void }).appendChild(el);
  // The first hover restyles the element; a move within it only refreshes the cursor, from the
  // style the element holds.
  updateHover(el as never);
  el.sv[P.P_CURSOR_IMAGE] = handle;
  updateHover(el as never);
  const shown = hostCalls.cursorImage[hostCalls.cursorImage.length - 1];
  check("a cursor image reaches the host as the host's own image id", shown === hostId && hostId !== handle, `${shown} ${hostId} ${handle}`);
  for (let k = 1; k <= RUNTIME_DATA_LIMIT; k++) images.inlineImageId(pngUrl(tag + k));
  const cursors = hostCalls.cursor.length;
  const images0 = hostCalls.cursorImage.length;
  updateHover(el as never);
  check("a cursor whose image was dropped falls back to the keyword cursor",
    hostCalls.cursor.length === cursors + 1 && hostCalls.cursorImage.length === images0);
}

// A host that decodes on a thread of its own has no pixels for a cursor until the decode lands:
// the keyword cursor shows meanwhile, and the image once the decode is over.
{
  const { updateHover } = await import("../runtime/app/pointer.ts");
  const { document } = await import("../runtime/dom.ts");
  const P = await import("../shared/props.ts");
  images.setImageFiles(["build.png"]);
  const handle = images.inlineImageId(pngUrl(process.pid * 12000));
  const hostId = images.imageFileId(handle, true);
  hostCalls.pending.add(hostId);
  const el = document.createElement("div") as unknown as { sv: Float64Array };
  (document.body as unknown as { appendChild(n: unknown): void }).appendChild(el);
  updateHover(el as never);
  el.sv[P.P_CURSOR_IMAGE] = handle;
  const cursors = hostCalls.cursor.length;
  const imagesShown = hostCalls.cursorImage.length;
  updateHover(el as never);
  check("a cursor image still decoding shows the keyword cursor", hostCalls.cursorImage.length === imagesShown,
    JSON.stringify(hostCalls.cursorImage.slice(imagesShown)));
  hostCalls.pending.delete(hostId);
  images.pumpImages();
  check("the cursor image shows once its decode lands", hostCalls.cursorImage[hostCalls.cursorImage.length - 1] === hostId &&
    hostCalls.cursor.length >= cursors, JSON.stringify(hostCalls.cursorImage.slice(imagesShown)));
}

// Gradients: one a thousand shapes paint with is read once, its stops capped as they are read,
// and every shape that paints with it is charged the stops the host is handed again for it.
{
  const stops = Array.from({ length: 1000 }, (_, k) => `<stop offset='${k / 1000}' stop-color='#${(k * 997 % 0xffffff).toString(16).padStart(6, "0")}'/>`).join("");
  const capped = join(dir, "gradient-stops.svg");
  writeFileSync(capped, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><linearGradient id='g'>${stops}</linearGradient></defs>` +
    `${"<rect width='1' height='1' fill='url(#g)'/>".repeat(3)}</svg>`);
  const many = join(dir, "gradient-uses.svg");
  writeFileSync(many, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><linearGradient id='g'>${stops}</linearGradient></defs>` +
    `${"<rect width='1' height='1' fill='url(#g)'/>".repeat(20000)}</svg>`);
  const out = bounded(`
    import { compileSvgImage } from ${JSON.stringify(moduleUrl("../compiler/svg-image.ts"))};
    import { Diagnostics } from ${JSON.stringify(moduleUrl("../compiler/diagnostics.ts"))};
  `, `
    const read = (file) => {
      const image = compileSvgImage(file, new Diagnostics());
      if (image === null) return null;
      const d = image.program.split(",").map(Number);
      return { records: d[10], gradients: d[11], stops: d[12 + 13] };
    };
    console.log(JSON.stringify([read(${JSON.stringify(capped)}), read(${JSON.stringify(many)})]));
  `, 20000);
  check("a gradient's uses finish compiling", out !== null);
  check("a gradient is read once and its stops are capped",
    out !== null && JSON.stringify(JSON.parse(out)[0]) === JSON.stringify({ records: 3, gradients: 1, stops: 256 }), String(out));
  check("every shape a gradient paints is charged its stops", out !== null && JSON.parse(out)[1] === null, String(out));

  // The children scanned for stops are charged, stops or not, and the list is read once however
  // many gradients inherit it through href: a stop source with more children than the walk budget
  // leaves the image undrawn, and a thousand gradients that share a modest one compile.
  const huge = join(dir, "gradient-scan.svg");
  writeFileSync(huge, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><linearGradient id='s'>` +
    `${"<g/>".repeat(2_100_000)}<stop offset='0' stop-color='red'/></linearGradient>` +
    `<linearGradient id='g' href='#s'/></defs><rect width='1' height='1' fill='url(#g)'/></svg>`);
  const shared = join(dir, "gradient-shared.svg");
  const refs = Array.from({ length: 1000 }, (_, k) => `<linearGradient id='g${k}' href='#s'/>`).join("");
  const uses = Array.from({ length: 1000 }, (_, k) => `<rect width='1' height='1' fill='url(#g${k})'/>`).join("");
  writeFileSync(shared, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><defs><linearGradient id='s'>` +
    `${"<g/>".repeat(1000)}<stop offset='0' stop-color='red'/><stop offset='1' stop-color='blue'/></linearGradient>${refs}</defs>${uses}</svg>`);
  const scanned = bounded(`
    import { compileSvgImage } from ${JSON.stringify(moduleUrl("../compiler/svg-image.ts"))};
    import { Diagnostics } from ${JSON.stringify(moduleUrl("../compiler/diagnostics.ts"))};
  `, `
    const records = (file) => { const image = compileSvgImage(file, new Diagnostics()); return image === null ? -1 : Number(image.program.split(",")[10]); };
    console.log(JSON.stringify([records(${JSON.stringify(huge)}), records(${JSON.stringify(shared)})]));
  `, 60000);
  check("a stop source scanned past the walk budget leaves the image undrawn, and a shared one is read once",
    scanned === JSON.stringify([-1, 1000]), String(scanned));
}

// An SVG compiled at run time leaves no trace in the tables a page's styles share: its style=""
// attributes are parsed by the page's own CSS parser, which interns what it parses.
{
  const { dashRows } = await import("../shared/css/dasharray.ts");
  const { exprRows } = await import("../shared/css/length-exprs.ts");
  const { transformRows } = await import("../shared/css/transforms.ts");
  const { animNames } = await import("../shared/css/anim.ts");
  const { compileRuntimeSvg } = await import("../runtime/svg-data-url.ts");
  const sizes = (): string => JSON.stringify([dashRows.all().length, exprRows.all().length, transformRows.all().length, animNames.all().length]);
  const before = sizes();
  for (let k = 0; k < 20; k++) {
    const file = join(dir, `interned-${k}.svg`);
    writeFileSync(file, `<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><rect width='4' height='4' ` +
      `style='stroke: red; stroke-dasharray: ${k + 1} ${k + 2} ${k + 3}; stroke-width: calc(${k}px + 1px); ` +
      `transform: rotate(${k}deg); animation-name: spin${k}' stroke-dasharray='${k + 5} 1'/></svg>`);
    compileRuntimeSvg(file);
  }
  check("runtime SVG compiles leave the shared CSS tables as they were", sizes() === before, `${before} -> ${sizes()}`);
}

if (failed > 0) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
