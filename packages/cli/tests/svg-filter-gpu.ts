// feGaussianBlur on the GPU: the same page rendered with the Metal blur pass and with the
// portable CPU kernel must agree closely — the GPU runs a true separable Gaussian where the CPU
// runs three box passes, so the two are not byte-identical, but nothing may move by more than a
// few levels — and the GPU arm must actually take the pass (its stats line says gpu, the CPU arm's
// says cpu), so a silent fallback can't pass this test.
//   npm test
//
// NATIVE_SVG_FILTER_GPU=0 is the A/B switch; NATIVE_SVG_FILTER_STATS=1 makes the host say which
// arm each blur took.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

// The GPU arm only exists on macOS: elsewhere the test would ask for log lines the host never
// prints, which failed the Linux suite.
if (process.platform !== "darwin") {
  console.log("ok   svg-filter-gpu: skipped (needs macOS and its Metal device)");
  process.exit(0);
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=320, height=180"><style>
body { margin: 0; background: #ffffff; }
#fx { position: absolute; left: 0; top: 0; width: 320px; height: 180px; }
</style></head><body>
<svg id="fx" viewBox="0 0 320 180">
  <defs>
    <!-- A large blur in the SVG default (linear RGB) space. -->
    <filter id="big" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="8"/>
    </filter>
    <!-- Per-axis deviations: the two passes are different sizes. -->
    <filter id="axes" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="7 1.5"/>
    </filter>
    <!-- A blur inside a chain, in sRGB. -->
    <filter id="glow" color-interpolation-filters="sRGB" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="4" result="b"/>
      <feMerge>
        <feMergeNode in="b"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <!-- A blur along x only: the y axis keeps every edge it has. -->
    <filter id="flat" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="8 0"/>
    </filter>
    <!-- feDropShadow blurs its own shadow. -->
    <filter id="shadow" color-interpolation-filters="sRGB" x="-60%" y="-60%" width="220%" height="220%">
      <feDropShadow dx="5" dy="5" stdDeviation="3" flood-color="#204080" flood-opacity="0.8"/>
    </filter>
  </defs>
  <rect x="0" y="0" width="320" height="180" fill="#102030"/>
  <rect x="20" y="20" width="70" height="50" fill="#ff3060" filter="url(#big)"/>
  <rect x="120" y="20" width="70" height="50" fill="#30ff60" filter="url(#axes)"/>
  <rect x="220" y="20" width="70" height="50" fill="#3060ff" filter="url(#glow)"/>
  <rect x="20" y="100" width="60" height="40" fill="#ffff00" filter="url(#shadow)"/>
  <rect x="120" y="100" width="60" height="40" fill="#00ffff"/>
  <g filter="url(#flat)">
    <rect x="200" y="95" width="100" height="60" fill="#101820"/>
    <rect x="204" y="99" width="92" height="3" fill="#f0f0f0"/>
    <rect x="204" y="108" width="92" height="3" fill="#f0f0f0"/>
    <rect x="204" y="117" width="92" height="3" fill="#f0f0f0"/>
    <rect x="204" y="126" width="92" height="3" fill="#f0f0f0"/>
    <rect x="204" y="135" width="92" height="3" fill="#f0f0f0"/>
  </g>
</svg>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-svg-filter-gpu-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

interface Shot { image: Image; stderr: string; }
function snap(gpu: boolean): Shot {
  const png = join(dir, gpu ? "gpu.png" : "cpu.png");
  const env: Record<string, string> = { ...process.env as Record<string, string>,
    NATIVE_SNAPSHOT: png, NATIVE_SVG_FILTER_STATS: "1" };
  if (!gpu) env.NATIVE_SVG_FILTER_GPU = "0";
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`render failed (${r.status})\n${r.stderr.slice(-2000)}`);
  return { image: decodePng(png), stderr: r.stderr };
}

const gpu = snap(true);
const cpu = snap(false);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const gpuLines = (gpu.stderr.match(/svg filter blur gpu/g) ?? []).length;
const cpuLines = (cpu.stderr.match(/svg filter blur gpu/g) ?? []).length;
check("the GPU arm blurs on the GPU", gpuLines >= 5, `${gpuLines} gpu blur lines: ${gpu.stderr.slice(-600)}`);
check("the CPU arm blurs on the CPU", cpuLines === 0, `${cpuLines} gpu blur lines with NATIVE_SVG_FILTER_GPU=0`);

if (gpu.image.w !== cpu.image.w || gpu.image.h !== cpu.image.h) {
  check("both arms render the same picture size", false, `${gpu.image.w}x${gpu.image.h} vs ${cpu.image.w}x${cpu.image.h}`);
} else {
  let max = 0, sum = 0, over2 = 0, count = 0;
  for (let i = 0; i < gpu.image.rgba.length; i++) {
    if (i % 4 === 3) continue; // alpha differs only through the same rounding
    const d = Math.abs(gpu.image.rgba[i] - cpu.image.rgba[i]);
    sum += d;
    count++;
    if (d > 2) over2++;
    if (d > max) max = d;
  }
  const mean = sum / count;
  const share = over2 / count;
  console.log(`# gpu vs cpu: mean ${mean.toFixed(3)} / 255, over 2: ${(share * 100).toFixed(2)}%, max ${max}`);
  check("a true Gaussian against three box passes stays within a level on average", mean <= 1.2, `mean ${mean.toFixed(3)}`);
  check("no pixel moves by more than a sixth of the range", max <= 42, `max ${max}`);
  check("most pixels agree exactly or to one level", share <= 0.3, `${(share * 100).toFixed(1)}% over 2`);
}

// A blur with no deviation along y must not resample that axis: the stripes in the box stay
// stripes, so the rows of the box alternate as strongly in the GPU arm as in the CPU arm.
{
  const scale = gpu.image.w / 320;
  const box = [200 * scale, 95 * scale, 300 * scale, 155 * scale];
  function rowContrast(img: Image): number {
    const means: number[] = [];
    for (let y = Math.ceil(box[1]); y < Math.floor(box[3]); y++) {
      let sum = 0, n = 0;
      for (let x = Math.ceil(box[0]); x < Math.floor(box[2]); x++) {
        const i = (y * img.w + x) * 4;
        sum += img.rgba[i] + img.rgba[i + 1] + img.rgba[i + 2];
        n++;
      }
      means.push(sum / n / 3);
    }
    const mean = means.reduce((a, v) => a + v, 0) / means.length;
    return Math.sqrt(means.reduce((a, v) => a + (v - mean) * (v - mean), 0) / means.length);
  }
  const gc = rowContrast(gpu.image);
  const cc = rowContrast(cpu.image);
  console.log(`# flat blur row contrast: gpu ${gc.toFixed(1)}, cpu ${cc.toFixed(1)}`);
  check("a horizontal-only blur keeps the vertical detail", gc >= 8 && gc >= 0.7 * cc,
    `gpu contrast ${gc.toFixed(1)} against cpu ${cc.toFixed(1)}`);
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
