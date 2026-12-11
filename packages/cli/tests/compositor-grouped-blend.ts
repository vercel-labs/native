// A mix-blend-mode group in a page the nested walk cannot split: the grouped fallback must not
// raster the group on its own (its colours come from the page behind it). The composited frame
// must match the flat replay, which is the browser's result: red behind a multiply of blue is
// dark, not blue.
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

const dir = mkdtempSync(join(tmpdir(), "native-compositor-grouped-blend-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=240, height=160">
<style>
html, body { margin: 0; width: 240px; height: 160px; background: #ff0000; }
#blend { position: absolute; left: 10px; top: 10px; width: 100px; height: 60px;
         background: #0000ff; mix-blend-mode: multiply; }
#other { position: absolute; left: 10px; top: 90px; width: 100px; height: 40px;
         background: #00aa00; }
</style></head><body><div id="blend"></div><div id="other"></div>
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
// Device pixels: the snapshot is 2x, so the blend box's centre is (120, 80).
const c = at(composited, 120, 80);
const f = at(flat, 120, 80);
ok("the blended box is the flat replay's colour", c.every((v, i) => Math.abs(v - f[i]) <= 1),
  `${c.slice(0, 3).join(",")} vs ${f.slice(0, 3).join(",")}`);
ok("multiply against the red page is dark, not the box's own blue",
  c[0] < 64 && c[2] < 64, `${c.slice(0, 3).join(",")}`);
// The untouched sibling proves the frame was not simply empty.
const o = at(composited, 40, 220);
ok("the rest of the page still paints", o[0] === 0 && o[1] === 170 && o[2] === 0,
  o.slice(0, 3).join(","));
// With the grouped fallback on, the page must still not come out as a chunked frame whose blend
// was rastered alone: its whole picture is the replay's.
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
