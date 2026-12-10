// A value the animation loop writes is "paint-only" only when layout cannot see it. A filter makes
// the box a containing block for fixed and absolute descendants, so it moves them; and a paint-only
// frame that shrinks what it painted (a shadow, an outline) has to cover the old pixels too.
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
    const at = y * stride;
    const filter = raw[at];
    const cur = new Uint8Array(w * bpp);
    for (let x = 0; x < w * bpp; x++) {
      const v = raw[at + 1 + x];
      const a = x >= bpp ? cur[x - bpp] : 0;
      const up = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      if (filter === 0) cur[x] = v;
      else if (filter === 1) cur[x] = (v + a) & 0xff;
      else if (filter === 2) cur[x] = (v + up) & 0xff;
      else if (filter === 3) cur[x] = (v + ((a + up) >> 1)) & 0xff;
      else {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        cur[x] = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c)) & 0xff;
      }
    }
    out.set(cur, y * w * bpp);
    prev = cur;
  }
  return { w, h, rgba: out };
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// --- a filter moves the boxes it contains -----------------------------------
const FILTER_PAGE = `<!doctype html>
<html><head><title>filter box</title><style>
body { margin: 0; }
#box { position: static; width: 200px; height: 100px; margin: 40px; background: #eeeeee; }
#kid { position: absolute; left: 50%; top: 0; width: 10px; height: 10px; background: #000000; }
@keyframes veil { from { filter: none; } to { filter: blur(0px); } }
/* The negative delay puts the run in its active phase at t=0, so the first flush shows
     the filtered state, not the from-value. */
#box.run { animation: veil 1000ms linear both; animation-delay: -500ms; }
#cbox { position: static; width: 200px; height: 100px; margin: 40px; }
#ckid { position: absolute; left: 50%; top: 0; width: 10px; height: 10px; }
@keyframes clip { from { clip-path: none; } to { clip-path: inset(0px); } }
#cbox.run { animation: clip 1000ms linear both; animation-delay: -500ms; }
#mbox { position: static; width: 200px; height: 100px; margin: 40px; }
#mkid { position: absolute; left: 50%; top: 0; width: 10px; height: 10px; }
#mbox.move { mask-image: linear-gradient(#000, #000); }
#sbox { width: 200px; }
#sbox.sz { contain: size; }
#sbox.ly { contain: layout; }
#wbox { position: static; width: 200px; height: 60px; margin: 20px 0; }
#wkid { position: absolute; left: 50%; top: 0; width: 10px; height: 10px; }
#wbox.op { will-change: opacity; }
#wbox.tr { will-change: transform; }
#ibox { display: inline-block; }
#ibox.isz { contain: inline-size; }
#ibox.bsz { contain: block-size; }
</style></head><body>
<div id="box"><div id="kid"></div></div>
<div id="cbox"><div id="ckid"></div></div>
<div id="mbox"><div id="mkid"></div></div>
<div id="sbox"><span>Hello</span></div>
<div id="wbox"><div id="wkid"></div></div>
<div id="ibox">Hello</div>
<script>
const box = document.getElementById("box")!;
const kid = document.getElementById("kid")!;
const cbox = document.getElementById("cbox")!;
const ckid = document.getElementById("ckid")!;
const mbox = document.getElementById("mbox")!;
const mkid = document.getElementById("mkid")!;
const sbox = document.getElementById("sbox")!;
const wbox = document.getElementById("wbox")!;
const wkid = document.getElementById("wkid")!;
const ibox = document.getElementById("ibox")!;
const size = (e: Element) => {
  const r = e.getBoundingClientRect();
  return Math.round(r.width) + "x" + Math.round(r.height);
};
const span = (b: Element, k: Element) =>
  Math.round(k.getBoundingClientRect().left) + "+" + Math.round(k.getBoundingClientRect().left - b.getBoundingClientRect().left);
console.log("static " + span(box, kid));
console.log("clip static " + span(cbox, ckid));
console.log("mask static " + span(mbox, mkid));
box.classList.add("run");
cbox.classList.add("run");
mbox.classList.add("move");
void document.documentElement.offsetTop;
console.log("filtered " + span(box, kid));
console.log("clipped " + span(cbox, ckid));
console.log("masked " + span(mbox, mkid));
// Neither property interpolates in this engine, so the effect is proved through a write: what
// matters is that a containment change lays the box out again.
sbox.classList.add("sz");
wbox.classList.add("op");
void document.documentElement.offsetTop;
console.log("contain static " + Math.round(sbox.getBoundingClientRect().height));
console.log("willchange static " + span(wbox, wkid));
sbox.classList.remove("sz");
sbox.classList.add("ly");
wbox.classList.remove("op");
wbox.classList.add("tr");
void document.documentElement.offsetTop;
console.log("contain moved " + Math.round(sbox.getBoundingClientRect().height));
console.log("willchange moved " + span(wbox, wkid));
ibox.classList.add("isz");
void document.documentElement.offsetTop;
console.log("inline-size " + size(ibox));
ibox.classList.remove("isz");
ibox.classList.add("bsz");
void document.documentElement.offsetTop;
console.log("block-size " + size(ibox));
</script>
</body></html>`;

const dirA = mkdtempSync(join(tmpdir(), "native-filter-box-"));
writeFileSync(join(dirA, "index.html"), FILTER_PAGE);
const exeA = join(dirA, "app");
const bA = spawnSync("node", ["compiler/cli.ts", "build", dirA, "-o", exeA], { encoding: "utf8" });
if (bA.status !== 0) throw new Error(`build failed\n${bA.stderr}`);
const rA = spawnSync(exeA, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: join(dirA, "s.png") } });
if (rA.status !== 0) throw new Error(`run failed\n${rA.stderr}`);
const spans: Record<string, string> = {};
for (const line of rA.stdout.split("\n")) {
  const m = /^([a-z -]+?) (\S+)$/.exec(line.trim());
  if (m) spans[m[1]] = m[2];
}
// Without the filter the kid's containing block is the initial one; with it, the box is, so the
// kid sits 50% of the box (100px) from the box's left edge instead of 50% of the page.
check("an absolutely positioned child starts at the page's 50%",
  spans.static !== undefined && spans.static.split("+")[0] === "400", `got ${spans.static}`);
check("a filtered box is the child's containing block",
  spans.filtered !== undefined && spans.filtered.split("+")[1] === "100", `got ${spans.filtered}`);
check("a clipped box is the child's containing block",
  spans.clipped !== undefined && spans.clipped.split("+")[1] === "100", `got ${spans.clipped}`);
check("a masked box is the child's containing block",
  spans.masked !== undefined && spans.masked.split("+")[1] === "100", `got ${spans.masked}`);
// Animating between two set `contain` values: size containment gives the box no content height,
// layout containment lets the text size it, and the change has to be laid out.
check("size containment leaves no content height",
  spans["contain static"] !== undefined && Number(spans["contain static"]) === 0, `got ${spans["contain static"]}`);
check("layout containment lays the content out",
  spans["contain moved"] !== undefined && Number(spans["contain moved"]) > 10, `got ${spans["contain moved"]}`);
check("will-change: opacity promises no containing block",
  spans["willchange static"] !== undefined && spans["willchange static"].split("+")[1] === "400", `got ${spans["willchange static"]}`);
check("will-change: transform promises one",
  spans["willchange moved"] !== undefined && spans["willchange moved"].split("+")[1] === "100", `got ${spans["willchange moved"]}`);
// Two non-initial values that contain different axes: inline-size gives the box no width from its
// content, block-size gives it no height, and moving between them has to be laid out.
const dims = (key: string): number[] => (spans[key] ?? "0x0").split("x").map(Number);
check("inline-size containment gives the box no content width",
  dims("inline-size")[0] === 0 && dims("inline-size")[1] > 10, `got ${spans["inline-size"]}`);
check("block-size containment gives the box no content height",
  dims("block-size")[1] === 0 && dims("block-size")[0] > 10, `got ${spans["block-size"]}`);

// --- a paint-only frame covers the pixels it painted before -----------------
const SHADOW_PAGE = `<!doctype html>
<html><head><title>shadow shrink</title><style>
body { margin: 0; background: #ffffff; }
#s { position: absolute; left: 20px; top: 20px; width: 40px; height: 40px; background: #000000;
     animation: shrink 100ms linear both; }
@keyframes shrink {
  from { box-shadow: 0 0 40px 30px rgb(255, 0, 0); }
  to { box-shadow: 0 0 0 0 rgb(255, 0, 0); }
}
</style></head><body><div id="s"></div></body></html>`;

const dirB = mkdtempSync(join(tmpdir(), "native-shadow-shrink-"));
writeFileSync(join(dirB, "index.html"), SHADOW_PAGE);
const exeB = join(dirB, "app");
const bB = spawnSync("node", ["compiler/cli.ts", "build", dirB, "-o", exeB], { encoding: "utf8" });
if (bB.status !== 0) throw new Error(`build failed\n${bB.stderr}`);
function shoot(frame: number, name: string): Image {
  const png = join(dirB, name + ".png");
  const r = spawnSync(exeB, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_INCREMENTAL_LAYOUT: "0", NATIVE_STEPS: `frame ${frame}` },
  });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  return decodePng(png);
}
function redCount(img: Image): number {
  let n = 0;
  for (let o = 0; o < img.rgba.length; o += 4) {
    if (img.rgba[o] > 200 && img.rgba[o + 1] < 120 && img.rgba[o + 2] < 120) n++;
  }
  return n;
}
const big = shoot(0, "big");
const gone = shoot(200, "gone");
const lit = redCount(big);
check("the shadow paints first", lit > 1000, `${lit} red pixels in the first frame`);
check("the frame that shrank it repaints where it was", redCount(gone) === 0, `${redCount(gone)} red pixels left`);

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
