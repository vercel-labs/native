// A filter group over several draws in a page the nested walk cannot split: the grouped fallback
// must give the chunk the filter's region, not the boxes of its unfiltered draws, or the blur
// outside those boxes is cut. The composited frame must match the flat replay, halo included.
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

const dir = mkdtempSync(join(tmpdir(), "native-compositor-grouped-filter-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=240, height=180">
<style>
html, body { margin: 0; width: 240px; height: 180px; background: #ff0000; }
#group { position: absolute; left: 20px; top: 100px; width: 60px; height: 40px;
         filter: blur(6px); }
#a { position: absolute; left: 0; top: 0; width: 30px; height: 40px; background: #000000; }
#b { position: absolute; left: 30px; top: 0; width: 30px; height: 40px; background: #000000; }
</style></head><body><div id="group"><div id="a"></div><div id="b"></div></div>
<script src="app.ts"></script></body></html>`);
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
    NATIVE_SNAPSHOT_COMPOSITED: out, ...extra } });
  if (r.status !== 0 || !existsSync(out)) {
    console.error(r.stderr);
    process.exit(1);
  }
  return decodePng(out);
}

const composited = snapshot("composited", {});
const flat = snapshot("flat", { NATIVE_COMPOSITOR_GROUPED: "0" });
const at = (img: ReturnType<typeof decodePng>, x: number, y: number): number[] => {
  const o = (y * img.w + x) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2], img.rgba[o + 3]];
};
// The filter region is the border box grown 10% plus 12 device pixels, so the blur shows at
// 5 CSS px left of the box (device 30, y 240), and the flat replay paints it there.
const halo = at(composited, 30, 240);
const haloFlat = at(flat, 30, 240);
ok("the blur shows outside the unfiltered boxes", haloFlat[0] < 240, haloFlat.slice(0, 3).join(","));
ok("the composited halo is the flat replay's", halo.every((v, i) => Math.abs(v - haloFlat[i]) <= 1),
  `${halo.slice(0, 3).join(",")} vs ${haloFlat.slice(0, 3).join(",")}`);

let differing = 0;
for (let i = 0; i < Math.min(composited.rgba.length, flat.rgba.length); i += 4) {
  const d = Math.max(Math.abs(composited.rgba[i] - flat.rgba[i]),
                     Math.abs(composited.rgba[i + 1] - flat.rgba[i + 1]),
                     Math.abs(composited.rgba[i + 2] - flat.rgba[i + 2]));
  if (d > 1) differing++;
}
ok("the whole composited frame matches the flat replay", differing === 0, `${differing} pixels differ`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
