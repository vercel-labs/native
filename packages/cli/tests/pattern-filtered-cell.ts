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

// The opposite shape: a small cell whose filtered content overflows it, in a large viewport. The
// filter region is several times the cell, so a region clamped to the parent bitmap lets the blur
// read and write content that belongs outside the cell; clamped to the cell, the tile repeats
// cleanly. This is the shape the review thread asks for.
const SMALL = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
body { margin: 0; background: #ffffff; }
#s { position: absolute; left: 0; top: 0; width: 200px; height: 200px; }
</style></head><body>
<svg id="s" viewBox="0 0 200 200">
  <defs>
    <pattern id="small" width="24" height="24" patternUnits="userSpaceOnUse">
      <circle cx="6" cy="6" r="5" fill="#3d3bf3" filter="url(#big)"/>
      <circle cx="18" cy="18" r="5" fill="#ff6a3d" filter="url(#big)"/>
    </pattern>
    <filter id="big" x="-200%" y="-200%" width="500%" height="500%">
      <feGaussianBlur stdDeviation="3"/>
    </filter>
  </defs>
  <rect x="0" y="0" width="200" height="200" fill="url(#small)"/>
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
// The small cell with a region larger than the cell: the two paths must also agree here, which is
// the case where a region clamped to the parent bitmap lets the blur spill out of the cell.
const dir2 = mkdtempSync(join(tmpdir(), "native-pattern-cell-small-"));
writeFileSync(join(dir2, "index.html"), SMALL);
const exe2 = join(dir2, "app");
const built2 = spawnSync("node", ["compiler/cli.ts", "build", dir2, "-o", exe2], { encoding: "utf8" });
if (built2.status !== 0) {
  console.error(built2.stdout + built2.stderr);
  process.exit(1);
}
function shot2(tile: string, out: string): string {
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    NATIVE_STEPS: "frame 0 | frame 16",
    NATIVE_SNAPSHOT: out,
  };
  if (tile === "0") env.NATIVE_PATTERN_TILE = "0";
  else delete env.NATIVE_PATTERN_TILE;
  const run = spawnSync(exe2, [], { encoding: "utf8", env });
  if (run.status !== 0) {
    console.error(run.stdout + run.stderr);
    process.exit(1);
  }
  return createHash("md5").update(readFileSync(out)).digest("hex");
}
const perTile2 = shot2("0", join(dir2, "per-tile.png"));
const cell2 = shot2("1", join(dir2, "cell.png"));
ok("a small cell with a larger filter region paints the same pixels on both paths", perTile2 === cell2,
  `per-tile ${perTile2} cell ${cell2}`);

if (failed > 0) process.exit(1);
