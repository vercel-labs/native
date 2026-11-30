// A drawImage whose rectangle is huge, negative, or not a number must fall back to the engine's own
// copy instead of reaching the direct tile blit, whose arithmetic assumes a rectangle inside both
// bitmaps. The page asks for each of those, then the snapshot has to be the untouched background.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

// Only the macOS host has the direct tile blit this covers; the other hosts clip a blit their
// own way, so their pixels are not this test's to judge.
if (process.platform !== "darwin") {
  console.log("skip the tile blit bounds on a host without the direct blit");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=160"><style>
body { margin: 0; background: #ffffff; }
canvas { position: absolute; left: 0; top: 0; }
</style></head><body>
<canvas id="c" width="200" height="160"></canvas>
<script>
const c = document.getElementById("c");
const ctx = c.getContext("2d");
ctx.fillStyle = "#ffffff";
ctx.fillRect(0, 0, 200, 160);
const tile = document.createElement("canvas");
tile.width = 40; tile.height = 40;
const tctx = tile.getContext("2d");
tctx.fillStyle = "#ff0000";
tctx.fillRect(0, 0, 40, 40);
for (const v of [1e18, -1e18, 9.2e18, -9.2e18, NaN, Infinity, -Infinity]) {
  ctx.drawImage(tile, v, 10);
  ctx.drawImage(tile, 10, v);
  ctx.drawImage(tile, 10, 10, v, 40);
  ctx.drawImage(tile, 10, 10, 40, v);
}
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-tile-bounds-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (built.status !== 0) {
  console.error(built.stdout + built.stderr);
  process.exit(1);
}
const out = join(dir, "shot.png");
const run = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env as Record<string, string>, NATIVE_STEPS: "frame 0 | frame 16", NATIVE_SNAPSHOT: out },
});
ok("a page of out-of-range drawImage rectangles still runs", run.status === 0, (run.stdout || "") + (run.stderr || ""));
if (run.status === 0) {
  const img = decodePng(out);
  let painted = 0;
  let worst = 0;
  for (let i = 0; i < img.rgba.length; i += 4) {
    const a = img.rgba[i + 3];
    const r = Math.round((img.rgba[i] * a + 255 * (255 - a)) / 255);
    const g = Math.round((img.rgba[i + 1] * a + 255 * (255 - a)) / 255);
    const b = Math.round((img.rgba[i + 2] * a + 255 * (255 - a)) / 255);
    const d = Math.max(255 - r, 255 - g, 255 - b);
    if (d > 2) painted++;
    if (d > worst) worst = d;
  }
  ok("none of those rectangles painted", painted === 0, `${painted} pixels, worst ${worst} off white`);
}
if (failed > 0) process.exit(1);
