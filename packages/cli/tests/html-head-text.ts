// Text after head content with no <body> tag belongs to the body, as a browser's "in head" tree
// builder mode has it: a page that writes its text after <title>/<link> must not keep it in the
// head, where nothing renders it.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><title>head text</title>
Text that belongs to the body
</head><body><div id="mark">x</div></body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-head-text-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 0|frame 16", NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// The text node must be in the body: sample a pixel where the line paints (the page renders the
// text at the top-left, under the body's 8 px margin).
const img = decodePng(png);
function at(x: number, y: number): number[] {
  const o = (Math.round(y * 2) * img.w + Math.round(x * 2)) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
}
let dark = 0;
for (let y = 8; y < 30; y++) for (let x = 8; x < 200; x++) {
  const p = at(x, y);
  if (p[0] < 160 && p[1] < 160 && p[2] < 160) dark++;
}
check("text after head content paints in the body", dark > 100, `dark pixels ${dark}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
