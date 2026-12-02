// A promoted scroller keeps the cells a scroll exposes and fills only the new ones. Two host
// invariants make that safe: a fill's chunk is pending until its pixels are installed, so the
// frame cannot draw the old tiles alone; and a retained chunk that the fill takes over the tile
// budget leaves the counter when it becomes transient, so dropping it does not leave phantom
// tiles behind. The fast-scroll frame is also compared with a full paint at the same offset.
//   node tests/scroll-tile-cache.ts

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

if (process.platform !== "darwin") {
  console.log("ok   the tile cache is the macOS host's: skipped on " + process.platform);
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-scroll-tile-"));
const ROWS = 240;
const ROW_H = 20;
const PANE = 200;
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>scroll tiles</title><style>
html, body { margin: 0; background: #ffffff; font: 13px/${ROW_H}px sans-serif; color: #1f2937; }
#pane { height: ${PANE}px; overflow-y: scroll; }
.row { height: ${ROW_H}px; padding: 0 6px; white-space: nowrap; }
.row:nth-child(3n) { background: #f3f4f6; }
.row:nth-child(5n) { background: #e5e7eb; }
</style></head><body><div id="pane"></div>
<script type="module" src="app.ts"></script></body></html>`);
writeFileSync(join(dir, "app.ts"), `const pane = document.getElementById("pane")!;
for (let i = 0; i < ${ROWS}; i++) {
  const row = document.createElement("div");
  row.className = "row";
  row.textContent = "Row " + String(i + 1) + " of ${ROWS}";
  pane.appendChild(row);
}
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function run(extra: Record<string, string>): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: {
      ...process.env,
      NATIVE_COMPOSITOR_LIVE: "1",
      NATIVE_COMPOSITOR_STATS: "1",
      NATIVE_TILE_CHECK: "1",
      NATIVE_TILE_BUDGET: "8",
      ...extra,
    },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return String(r.stderr);
}

// Three scroll steps move through several screens. The small budget makes a retained chunk cross
// it, and the check runs on each composited frame.
const steps = `frame 16 | wheel #pane 600 | frame 16 | wheel #pane 600 | frame 16 | wheel #pane 600 | frame 16`;
const checked = run({ NATIVE_STEPS: steps });
const counters = checked.split("\n").filter((l) => /^native: tile counter (counted|mismatch)/.test(l));
const transients = checked.split("\n").filter((l) => /^native: tile chunk transient entry=/.test(l));
ok("the tile counter check ran on composited frames", counters.length > 0, `${counters.length} checks`);
ok("a retained chunk crossed the tile budget", transients.length > 0,
  `${transients.length} transient chunks`);
ok("a fill's chunk is pending before the frame draws",
  !checked.includes("native: tile fill pending unset"), checked.slice(0, 800));
ok("the budget counter matches the tiles the retained chunks hold",
  counters.length > 0 && counters.every((l) => !l.includes("mismatch")),
  counters.filter((l) => l.includes("mismatch")).slice(0, 5).join("\n"));

// The wheel is the frame under test: take its composited picture before another frame can draw
// the tiles the fill installed, and hold it to the full paint at the same offset.
const fast = join(dir, "fast.png");
const fastRun = run({
  NATIVE_STEPS: `frame 16 | wheel #pane 1000 | frame 16 | snapshotcomposited ${fast}`,
  NATIVE_TILE_BUDGET: "2048",
});
const frames = fastRun.split("\n").filter((l) => l.startsWith("native: composite chunks="));
ok("the fast scroll went through the compositor", frames.length > 0, `${frames.length} frames`);
ok("the fast scroll filled cells a retained chunk was missing",
  fastRun.includes("native: tile fill pending checked="), fastRun.slice(-800));
ok("the fast fill's chunk was pending before the draw",
  !fastRun.includes("native: tile fill pending unset"), fastRun.slice(-800));

const flat = join(dir, "flat.png");
const flatRun = spawnSync(exe, [], {
  encoding: "utf8",
  env: {
    ...process.env,
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_STEPS: "frame 16 | wheel #pane 1000 | frame 16",
    NATIVE_SNAPSHOT: flat,
  },
});
if (flatRun.status !== 0) {
  console.error(flatRun.stderr);
  process.exit(1);
}

const a = decodePng(fast);
const b = decodePng(flat);
ok("both fast-scroll pictures have the same size", a.w === b.w && a.h === b.h,
  `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differing = 0;
let firstAt = "";
const n = Math.min(a.rgba.length, b.rgba.length);
// The tiles are transparent where the page shows through, so a glyph's antialiasing can round a
// step differently from the flat paint. The row backgrounds are solid: a missing or stale tile
// leaves a whole band blank there. Compare the left padding, which no row text reaches.
for (let i = 0; i < n; i += 4) {
  const x = (i / 4) % a.w;
  const y = Math.floor(i / 4 / a.w);
  if (x < 4 || x > 10 || y >= a.h) continue;
  const d = Math.max(
    Math.abs(a.rgba[i] - b.rgba[i]),
    Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
    Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
    Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
  );
  if (d > 1) {
    differing++;
    if (firstAt === "") firstAt = `${x},${y}`;
  }
}
ok("a fast scroll exposes the rows the full paint draws", differing === 0,
  `${differing} pixels differ, first at ${firstAt}`);

if (failed > 0) {
  console.error(`\nthe pictures are in ${dir}`);
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
