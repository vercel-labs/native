// A scroll container that is not itself a float is painted a second time by its parent's floats-only
// pass, which walks its floated content under its scroll transform. That pass opens the same
// transform and bookkeeping as the content pass, so it has to close them too: left open, every
// float painted after it in the same pass would be carried by that container's scroll offset.
// The snapshot is read with the second float's own place checked against the shifted one.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=250"><style>
html, body { margin: 0; background: #ffffff; }
#outer { position: absolute; left: 0; top: 0; width: 400px; height: 250px; }
/* A block scroller with a floated child: its floats-only pass opens its scroll transform. */
#a { width: 100px; height: 100px; overflow: auto; background: #cccccc; }
#a .in { float: left; width: 300px; height: 300px; background: #eeeeee; }
/* The float after it, in the same floats-only pass: it must not move with #a's scroll. */
#b { float: left; width: 50px; height: 50px; background: #000000; }
</style></head><body>
<div id="outer"><div id="a"><div class="in"></div></div><div id="b"></div></div>
<script type="module" src="app.ts"></script></body></html>`;

const SCRIPT = `
const a = document.getElementById("a")!;
let n = 0;
function tick(): void {
  n++;
  if (n === 1) a.scrollLeft = 40;
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-scroll-float-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 10 | frame 20 | frame 30", NATIVE_SNAPSHOT: png },
});
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
const img = decodePng(png);
const scale = img.w / 400;
function pixel(x: number, y: number): number[] {
  const at = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[at], img.rgba[at + 1], img.rgba[at + 2], img.rgba[at + 3]];
}
const black = (p: number[]): boolean => p[0] < 40 && p[1] < 40 && p[2] < 40;
// #a is the only block in flow, so #b floats under it at x 0..50, y 100..150.
check("the float after the scroller keeps its own place", black(pixel(25, 125)), `${pixel(25, 125)}`);
check("the float is not carried by the scroller's offset", !black(pixel(70, 125)), `${pixel(70, 125)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
