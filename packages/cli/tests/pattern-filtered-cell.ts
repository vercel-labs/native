// A pattern whose cell holds a filtered shape: the filter's region must be clamped to the cell's
// bitmap, not to the root SVG's. The cell here is larger than the parent viewport (a 200x200
// userSpaceOnUse tile in a 64x64 SVG), and the blurred circles sit at the tile's corner and at its
// centre, so anything clamping the region to the parent's size truncates it.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=64, height=64"><style>
body { margin: 0; background: #ffffff; }
#s { position: absolute; left: 0; top: 0; width: 64px; height: 64px; }
</style></head><body>
<svg id="s" viewBox="0 0 64 64">
  <defs>
    <pattern id="big" width="200" height="200" patternUnits="userSpaceOnUse">
      <circle cx="20" cy="20" r="12" fill="#3d3bf3" filter="url(#soft)"/>
      <circle cx="100" cy="100" r="40" fill="#ff6a3d" fill-opacity=".8" filter="url(#soft)"/>
    </pattern>
    <filter id="soft" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="6"/>
    </filter>
  </defs>
  <rect x="0" y="0" width="64" height="64" fill="url(#big)"/>
</svg>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-pattern-cell-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (built.status !== 0) {
  console.error(built.stdout + built.stderr);
  process.exit(1);
}

function shot(tile: string, out: string): string {
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    NATIVE_STEPS: "frame 0 | frame 16",
    NATIVE_SNAPSHOT: out,
  };
  if (tile === "0") env.NATIVE_PATTERN_TILE = "0";
  else delete env.NATIVE_PATTERN_TILE;
  const run = spawnSync(exe, [], { encoding: "utf8", env });
  if (run.status !== 0) {
    console.error(run.stdout + run.stderr);
    process.exit(1);
  }
  return createHash("md5").update(readFileSync(out)).digest("hex");
}

const perTile = shot("0", join(dir, "per-tile.png"));
const cell = shot("1", join(dir, "cell.png"));
ok("a filtered pattern cell paints the same pixels as the per-tile path", perTile === cell,
  `per-tile ${perTile} cell ${cell}`);

if (failed > 0) process.exit(1);
