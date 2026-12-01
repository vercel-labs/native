// Two SVGs whose patterns share the pattern cell scratch canvas at the same device size: the
// first paints a solid tile, the second an empty one. The first SVG's tile shows its red; the
// second must paint nothing of its own.
//
// These are regression rows for the shared cell: a later pattern must never inherit the previous
// one's pixels. No capture path renders the finding's deferred-clear leak on current builds (the
// scratch cell never has a compositor texture, so its pending clear is replayed on the CPU before
// any tile is taken), so the rows protect the sharing itself rather than reproduce that leak; the
// fix this sits on is the host sync that makes the read safe should the cell ever gain a texture.
// The second SVG is revealed from a frame callback: NATIVE_STEPS runs frame callbacks between
// steps but leaves timers to a real clock, so a setTimeout here would never fire and the second
// tile would never be taken — a vacuous pass.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=64, height=32"><style>
body { margin: 0; background: #ffffff; }
svg { position: absolute; top: 0; width: 32px; height: 32px; }
#a { left: 0; }
#b { left: 32px; display: none; }
</style></head><body>
<svg id="a" viewBox="0 0 8 8">
  <defs><pattern id="red" width="8" height="8" patternUnits="userSpaceOnUse">
    <rect width="8" height="8" fill="#ff2020"/>
  </pattern></defs>
  <rect width="8" height="8" fill="url(#red)"/>
</svg>
<svg id="b" viewBox="0 0 8 8">
  <defs><pattern id="empty" width="8" height="8" patternUnits="userSpaceOnUse"></pattern></defs>
  <rect width="8" height="8" fill="url(#empty)"/>
</svg>
<script>
// The second SVG paints after a frame has been presented, so its pattern is rendered into the
// shared cell in a later frame than the first SVG's.
var n = 0;
function reveal() {
  n++;
  if (n === 2) document.getElementById("b").style.display = "block";
  if (n < 4) requestAnimationFrame(reveal);
}
requestAnimationFrame(reveal);
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-svg-pattern-clear-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}
const shot = join(dir, "frame.png");
const run = spawnSync(exe, [], {
  encoding: "utf8",
  env: {
    ...process.env,
    NATIVE_GPU_CANVAS: "1",
    NATIVE_STEPS: `frame 0 | frame 16 | frame 40 | frame 60 | snapshotnow ${shot}`,
  },
});
if (run.status !== 0) {
  console.error(run.stderr);
  process.exit(1);
}
const img = decodePng(shot);
const scale = img.w / 64;
function at(x: number, y: number): number[] {
  const p = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[p], img.rgba[p + 1], img.rgba[p + 2]];
}
const a = at(16, 16);
const b = at(48, 16);
ok("the first SVG's pattern paints", a[0] > 200 && a[1] < 80 && a[2] < 80, `${a}`);
ok("the second SVG's empty pattern paints nothing of its own",
  b[0] > 200 && b[1] > 200 && b[2] > 200, `${b}`);
if (failed > 0) process.exit(1);
