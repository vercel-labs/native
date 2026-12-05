// A frame whose flat raster covers more cells than the tile budget: the chunk is transient (drawn
// this frame and dropped), and its pixels must still reach the frame. A guard that refuses the
// oversized region leaves the chunk blank.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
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

const dir = mkdtempSync(join(tmpdir(), "native-compositor-tile-budget-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=240, height=160">
<style>
html, body { margin: 0; width: 240px; height: 160px; background: #ffffff; }
#box { position: absolute; left: 20px; top: 20px; width: 120px; height: 80px; background: #1d4ed8; }
</style></head><body><div id="box"></div><script src="app.ts"></script></body></html>`);
writeFileSync(join(dir, "app.ts"), `console.log("ready");`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function snapshot(name: string, extra: Record<string, string>): ReturnType<typeof decodePng> {
  const out = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_COMPOSITOR_STATS: "1",
    NATIVE_SNAPSHOT_COMPOSITED: out, NATIVE_TILE_BUDGET: "1", ...extra } });
  if (r.status !== 0 || !existsSync(out)) {
    console.error(r.stderr);
    process.exit(1);
  }
  return decodePng(out);
}

const composited = snapshot("composited", {});
// The flat reference is a full paint of the page, outside the compositor's chunk path: the same
// budgeted frame must hold the box either way.
const flatPath = join(dir, "flat.png");
const flatRun = spawnSync(exe, [], { encoding: "utf8", env: {
  ...process.env, NATIVE_TILE_BUDGET: "1", NATIVE_SNAPSHOT: flatPath } });
if (flatRun.status !== 0 || !existsSync(flatPath)) {
  console.error(flatRun.stderr);
  process.exit(1);
}
const flat = decodePng(flatPath);
const at = (img: ReturnType<typeof decodePng>, x: number, y: number): number[] => {
  const o = (y * img.w + x) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2], img.rgba[o + 3]];
};
ok("both snapshots have the same size", composited.w === flat.w && composited.h === flat.h,
  `${composited.w}x${composited.h} vs ${flat.w}x${flat.h}`);
// Device pixels: the box's centre is (160, 120) at the snapshot's 2x.
const c = at(composited, 160, 120);
ok("the box still paints with a one-cell tile budget", c[0] < 80 && c[2] > 160,
  c.slice(0, 3).join(","));
let differing = 0;
for (let i = 0; i < Math.min(composited.rgba.length, flat.rgba.length); i += 4) {
  const d = Math.max(Math.abs(composited.rgba[i] - flat.rgba[i]),
                     Math.abs(composited.rgba[i + 1] - flat.rgba[i + 1]),
                     Math.abs(composited.rgba[i + 2] - flat.rgba[i + 2]));
  if (d > 1) differing++;
}
ok("the transient chunk's frame matches the flat replay", differing === 0, `${differing} pixels differ`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
