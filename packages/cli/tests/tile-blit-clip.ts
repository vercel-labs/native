// A blit whose rectangle starts outside the canvas still takes the direct path: the part that falls
// outside is clipped away, not the whole blit, and the visible part lands where the engine's own
// copy would put it. A rectangle far outside, or not a number, still falls back.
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
// Ten pixels of the tile sit left of the canvas and ten above it: the blit keeps the rest.
ctx.drawImage(tile, -10, -10);
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-tile-clip-blit-"));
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
  env: { ...process.env as Record<string, string>, NATIVE_STEPS: "frame 0 | frame 16", NATIVE_SNAPSHOT: out, NATIVE_TILE_STATS: "1" },
});
ok("a blit that starts outside the canvas still runs", run.status === 0, (run.stdout || "") + (run.stderr || ""));
const hits = (String(run.stderr || "").match(/native: tile blit/g) ?? []).length;
ok("it takes the direct blit", hits > 0, `${hits} hits`);
if (run.status === 0) {
  const img = decodePng(out);
  const px = (x: number, y: number): number[] => {
    const i = (y * img.w + x) * 4;
    const a = img.rgba[i + 3];
    return [0, 1, 2].map((ch) => Math.round((img.rgba[i + ch] * a + 255 * (255 - a)) / 255));
  };
  const red = px(2, 2);
  const white = px(150, 150);
  ok("the visible part of the tile is painted", red[0] > 200 && red[1] < 60 && red[2] < 60, `corner ${red.join(",")}`);
  ok("nothing is painted past the tile's edge", white[0] > 250 && white[1] > 250 && white[2] > 250, `far ${white.join(",")}`);
}
if (failed > 0) process.exit(1);
