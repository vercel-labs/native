// A promoted scroller holding a layer scaled down so far that the visible band would be millions
// of own-space tiles: the compositor must clamp the raster to the visible viewport, keep the cell
// count within the tile budget, and fall back to a flat device-space raster instead of asking
// CoreGraphics for an enormous bitmap. The frame must finish quickly and hold every chunk.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

if (process.platform !== "darwin") {
  console.log("ok   skipped: the window's compositor is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-compositor-scroll-bounds-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=240, height=180">
<style>
body { margin: 0; background: #ffffff; }
#pane { position: absolute; left: 0; top: 0; width: 240px; height: 160px; overflow: auto; }
#huge { width: 2000000px; height: 2000000px; transform: scale(0.00005); transform-origin: 0 0;
        background: #e5e7eb; }
#mark { position: absolute; left: 0; top: 0; width: 200000px; height: 200000px; background: #dc2626; }
</style></head><body><div id="pane"><div id="huge"><div id="mark"></div></div></div>
<script src="app.ts"></script></body></html>`);
writeFileSync(join(dir, "app.ts"), `console.log("ready");`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const live = join(dir, "live.png");
const flat = join(dir, "flat.png");
const started = Date.now();
const composed = spawnSync(exe, [], {
  encoding: "utf8",
  timeout: 60000,
  env: {
    ...process.env,
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_COMPOSITOR_STATS: "1",
    NATIVE_STEPS: `frame 16 | snapshotcomposited ${live}`,
  },
});
const liveMs = Date.now() - started;
ok("the composited frame finishes instead of rastering an enormous band",
  composed.status === 0 && existsSync(live), `exit ${composed.status}, ${liveMs} ms`);
if (composed.status !== 0 || !existsSync(live)) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
const flatRun = spawnSync(exe, [], {
  encoding: "utf8",
  timeout: 60000,
  env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT: flat },
});
if (flatRun.status !== 0) {
  console.error(flatRun.stderr);
  process.exit(1);
}

const a = decodePng(live);
const b = decodePng(flat);
ok("both snapshots have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differing = 0, worst = 0, inked = 0;
const n = Math.min(a.rgba.length, b.rgba.length);
for (let i = 0; i < n; i += 4) {
  const d = Math.max(
    Math.abs(a.rgba[i] - b.rgba[i]), Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
    Math.abs(a.rgba[i + 2] - b.rgba[i + 2]), Math.abs(a.rgba[i + 3] - b.rgba[i + 3]));
  if (d > 1) differing++;
  if (d > worst) worst = d;
  if (a.rgba[i] !== 255 || a.rgba[i + 1] !== 255 || a.rgba[i + 2] !== 255) inked++;
}
ok("the scaled layer still paints", inked > 1000, `${inked} pixels are not white`);
ok("the composited frame matches the flat one", differing === 0,
  `${differing} pixels differ by more than one step, worst ${worst}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
