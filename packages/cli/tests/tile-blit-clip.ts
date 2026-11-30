// A filter composite whose region starts outside the canvas still takes the direct path: the part
// that falls outside is clipped away, not the whole blit, and the visible part lands where the
// engine's own copy would put it. A region far outside, or not a number, still falls back. The page
// drives an SVG filter composite because that is the only caller that asks for a 1:1 blit
// (svg.ts passes smooth = 0; a script drawImage goes through canvas.ts with smooth = 1).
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
svg { position: absolute; left: 0; top: 0; width: 200px; height: 160px; }
</style></head><body>
<svg width="200" height="160" viewBox="0 0 200 160">
  <defs>
    <filter id="soft" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur stdDeviation="2"/>
    </filter>
  </defs>
  <!-- The filtered group starts outside the viewport and is small enough to leave background in
       the far corner, so the composite rect the painter hands to the blit has a negative origin,
       its visible part must be painted, and the rest of the canvas stays background. -->
  <g filter="url(#soft)" opacity="0.6" transform="translate(-24 -16)">
    <rect x="0" y="0" width="60" height="60" fill="#ff0000"/>
  </g>
</svg>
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
  ok("the visible part of the filtered shape is painted", red[0] > red[1] + 60 && red[0] > red[2] + 60, `centre ${red.join(",")}`);
  ok("the clipped corner stays background", white[0] > 250 && white[1] > 250 && white[2] > 250, `corner ${white.join(",")}`);
}
if (failed > 0) process.exit(1);
