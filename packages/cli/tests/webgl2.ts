// WebGL 2: the multisample / blit / readback family. The probe page logs every row it checks into
// #log and the minimal MSAA page from the ns-app-c report writes its result into #out, so the same
// pages run in Chrome (where the DOM is dumped) and in the native app give the same lines; the
// expected lines below are what Chrome 158 prints. The page's snapshot then checks the resolved
// canvas pixel for pixel.
//   node tests/suite.ts webgl2

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "native-webgl2-"));
mkdirSync(join(dir, "bin"));

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function fixture(name: string): string {
  const copy = join(dir, name);
  cpSync(join(HERE, "fixtures", name), copy, { recursive: true });
  return copy;
}

function build(appDir: string, name: string): string {
  const exe = join(dir, "bin", name);
  const r = spawnSync("node", ["compiler/cli.ts", "build", appDir, "-o", exe], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`build of ${appDir} failed\n${r.stderr}`);
  return exe;
}

interface Run {
  out: string[];
  img: Image;
}

function run(exe: string, name: string, steps: string, env: NodeJS.ProcessEnv = {}): Run {
  const png = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: steps, ...env },
  });
  if (r.status !== 0) throw new Error(`run ${name} failed (exit ${r.status})\n${r.stderr}`);
  const out = r.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  return { out, img: decodePng(png) };
}

function pixel(img: Image, cx: number, cy: number): number[] {
  const o = (cy * 2 * img.w + cx * 2) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
}

// --- The API rows -----------------------------------------------------------------------------
//
// Each line is what Chrome 158 answers for the same page; a mismatch is named field by field.

const rows = [
  "context true 0",
  "maxsamples true",
  "msstorage 0 64x64 true 4",
  "msoversamples 1282",
  "msnegative true",
  "mstarget true",
  "mscomplete true 0",
  "msattach true true",
  "blitok 0",
  "blitsamesame true",
  "blitmask0 0",
  "blitfilter true",
  "blitdepthfilter true",
  "blitresize true",
  "invalidate 0",
  "invalidatebad true",
  "blended true",
  "mrtcomplete true",
  "clearbuffers 0",
  "readbuffer1 0 255 0 0",
  "readbuffer0 255 0 0",
  "readbufferback true",
  "readbufferdefault true",
  "readbufferreset 0",
  "attachtype true true 0",
  "attachdefault null null",
  "internalsamples true true true",
  "internalcounts null 1280",
  "internaltarget true",
  "internalpname true",
  "rbparamunbound true",
  "copytexsub 0",
  "copysamplercomplete true",
  "copied 0 255 0",
  "copytexsubnegative true",
  "binduniformrange 0",
  "bindtfbase 0",
  "getbuffersub 3,4,5,6",
  "sync true true",
  "synccondition true 0",
  "syncdel true",
  "end 0",
];

const probeRun = run(build(fixture("webgl2-probe"), "probe"), "probe", "frame 0 | print #log");
// The rows print once while the page's script runs and once when #log is printed; the printed copy
// is the authoritative one.
const gotRows = probeRun.out.slice(-rows.length);
const mismatch = rows.findIndex((want, i) => gotRows[i] !== want);
check("every WebGL 2 row answers as Chrome does", mismatch < 0,
  `row ${mismatch}: got ${JSON.stringify(gotRows[mismatch])} want ${JSON.stringify(rows[mismatch])}`);

// --- The ns-app-c minimal MSAA page ----------------------------------------------------------

const msaaRun = run(build(fixture("webgl2-msaa"), "msaa"), "msaa", "frame 0 | print #out");
const msaaLine = msaaRun.out[msaaRun.out.length - 1];
check("the MSAA page answers as Chrome does",
  msaaLine === "samples 4, complete true, blended edge pixels yes, error 0", `got ${JSON.stringify(msaaLine)}`);

// Chrome 158's own pixels of that page: the off-white clear and the near-black triangle.
const background = pixel(msaaRun.img, 4, 4);
check("the resolved buffer's clear colour is Chrome's", background.join(",") === "240,237,235",
  `got ${background.join(",")}`);
const inside = pixel(msaaRun.img, 160, 100);
check("the triangle is Chrome's colour", inside.join(",") === "20,20,20", `got ${inside.join(",")}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
