// The GPU blur pads its region and rounds each texture dimension up to a multiple of the factor
// its halvings shrink by, so the padded size is never divided by a step that isn't exactly two
// and fine stripes still contribute. This page is a striped CSS blur and a striped SVG blur on
// dimensions that aren't multiples of four; each GPU picture must match the portable kernel's.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng, type Image } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-gpu-blur-padding-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=731, height=421">
<style>
html, body { margin: 0; width: 731px; height: 421px; background: #ffffff; overflow: hidden; }
#stripes { position: absolute; left: 13px; top: 11px; width: 701px; height: 300px;
  background: repeating-linear-gradient(90deg, #101010 0 2px, #f0f0f0 2px 4px);
  filter: blur(24px); }
</style></head><body>
<div id="stripes"></div>
<svg width="731" height="61" style="position:absolute;left:0;top:315px">
  <defs>
    <pattern id="p" width="4" height="4" patternUnits="userSpaceOnUse">
      <rect width="4" height="4" fill="#f0f0f0"/><rect width="2" height="4" fill="#101010"/>
    </pattern>
    <filter id="f"><feGaussianBlur stdDeviation="12"/></filter>
    <filter id="big"><feGaussianBlur stdDeviation="200"/></filter>
  </defs>
  <rect width="731" height="61" fill="url(#p)" filter="url(#f)"/>
  <rect y="61" width="731" height="41" fill="url(#p)" filter="url(#big)"/>
</svg>
</body></html>`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function shot(name: string, extra: Record<string, string>): Image {
  const path = join(dir, name + ".png");
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: path, ...extra } });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  if (!existsSync(path)) {
    ok(`${name} wrote a picture`, false);
    process.exit(1);
  }
  return decodePng(path);
}

function compare(name: string, a: Image, b: Image): void {
  ok(`${name}: same size`, a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
  let max = 0;
  let over = 0;
  const n = Math.min(a.rgba.length, b.rgba.length);
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a.rgba[i] - b.rgba[i]);
    if (d > max) max = d;
    if (d > 8) over++;
  }
  ok(`${name}: GPU matches the portable kernel`, max <= 8 && over === 0, `max=${max} over8=${over}`);
}

// The CSS blur: GPU (the default for a wide blur) against the portable kernel.
compare("css blur", shot("css-gpu", {}), shot("css-cpu", { NATIVE_CPU_BLUR: "1" }));

// The SVG blur: the same picture through the GPU passes and the portable engine, with the
// downsample setting that isn't a power of two (the pass derives 4 for the divisor and halvings).
const svgGpu = shot("svg-gpu", { NATIVE_SVG_BLUR_FACTOR: "3" });
const svgCpu = shot("svg-cpu", { NATIVE_SVG_FILTER_GPU: "0" });
compare("svg blur with factor 3", svgGpu, svgCpu);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
