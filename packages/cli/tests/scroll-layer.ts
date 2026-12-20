// A scroller promotes its content to a layer: a scroll step moves the recorded transform without
// painting, and the newly exposed rows are already in the display list, so the composited frame
// shows them. Compared with the full paint at the same offsets, the composited picture has to be
// the same pixels, including the band each scroll reveals.
//   npm test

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

const dir = mkdtempSync(join(tmpdir(), "native-scroll-layer-"));
const ROWS = 180;
const ROW_H = 20;
const VIEW = 200;
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>scroll layer</title><style>
html, body { margin: 0; background: #ffffff; font: 13px/${ROW_H}px sans-serif; color: #1f2937; }
#pane { height: ${VIEW}px; overflow-y: scroll; }
.row { height: ${ROW_H}px; padding: 0 8px; white-space: nowrap; }
.mark { float: left; width: 40px; height: 40px; background: #ff0000; }
</style></head><body>
<div id="pane"></div>
<script type="module" src="app.ts"></script>
</body></html>`);
writeFileSync(join(dir, "app.ts"), `const pane = document.getElementById("pane")!;
for (let i = 0; i < ${ROWS}; i++) {
  const row = document.createElement("div");
  row.className = "row";
  row.textContent = "Row " + String(i + 1) + " of ${ROWS} — the rows a scroll reveals";
  pane.appendChild(row);
}
// A float at content y=700: at scrollTop 600 it sits 100px into the scrollport, and a scroll
// must move it with the in-flow rows. The floats-only pass paints it outside the content
// transform, so it needs a transform of its own in the scroll record.
const mark = document.createElement("div");
mark.className = "mark";
pane.insertBefore(mark, pane.children[35]);
// The page opens already scrolled: the first paint has to raster the part the scroll shows, not
// the top of the content.
pane.scrollTop = 600;
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

// The first scroll step paints (a new bar may show), the next ones composite. The second and
// third move far enough to expose rows that were outside the first frame.
const steps = `frame 16 | wheel #pane 800 | frame 16 | wheel #pane 1200 | frame 16`;
const composed = join(dir, "composed.png");
const flat = join(dir, "flat.png");

function run(extra: Record<string, string>): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: {
      ...process.env,
      NATIVE_COMPOSITOR_LIVE: "1",
      NATIVE_COMPOSITOR_STATS: "1",
      NATIVE_DAMAGE_STATS: "1",
      ...extra,
    },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return String(r.stderr);
}

const composedRun = run({ NATIVE_STEPS: `${steps} | snapshotcomposited ${composed}` });
// The opening frame, before any scroll: the float at content y=700 sits at 100 CSS px in the
// scrollport. A floats-only pass without the scroller's transform would paint it at y=700,
// outside the scrollport entirely.
const initial = join(dir, "initial.png");
run({ NATIVE_STEPS: `frame 0 | frame 16 | snapshotcomposited ${initial}` });
const flatRun = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_STEPS: steps, NATIVE_SNAPSHOT: flat },
});
if (flatRun.status !== 0) {
  console.error(flatRun.stderr);
  process.exit(1);
}

if (process.platform === "darwin") {
  // The scroll frames found the layer's chunks where the paint left them and rastered only the
  // cells the viewport exposed, not the whole scrollport.
  const frames = composedRun.split("\n").filter((l) => l.startsWith("native: composite chunks="));
  ok("the scrolled frames went through the window's compositor", frames.length >= 2,
    `${frames.length} composited frames`);
  const last = frames.length > 0 ? frames[frames.length - 1] : "";
  const m = /chunks=(\d+) .*kept=(\d+) rastered=(\d+)/.exec(last);
  ok("a scroll keeps the scroller's tiles", m !== null && Number(m[2]) > 0, last);
}

const opening = decodePng(initial);
// SNAPSHOT_SCALE is 2: the float's top-left is at CSS (0, 100), so device (8, 208) is inside it.
const mi = (208 * opening.w + 8) * 4;
ok("a float in a scroller paints at the scrolled offset",
  opening.rgba[mi] > 200 && opening.rgba[mi + 1] < 60 && opening.rgba[mi + 2] < 60,
  `pixel ${opening.rgba[mi]},${opening.rgba[mi + 1]},${opening.rgba[mi + 2]}`);

const a = decodePng(composed);
const b = decodePng(flat);
ok("both snapshots have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differing = 0;
let worst = 0;
let firstAt = "";
let inked = 0;
const n = Math.min(a.rgba.length, b.rgba.length);
// The overlay scrollbar's thumb is drawn at a fractional offset by the compositor and rounded by
// the full paint; its 20 CSS px strip is not the scroller's content.
const contentW = a.w - 40;
for (let i = 0; i < n; i += 4) {
  const x = (i / 4) % a.w;
  if (x >= contentW) continue;
  const d = Math.max(
    Math.abs(a.rgba[i] - b.rgba[i]),
    Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
    Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
    Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
  );
  if (d > 1) {
    differing++;
    if (firstAt === "") firstAt = `${x},${Math.floor(i / 4 / a.w)}`;
  }
  if (d > worst) worst = d;
  if (a.rgba[i] !== 255 || a.rgba[i + 1] !== 255 || a.rgba[i + 2] !== 255) inked++;
}
ok("the composited frame drew the scrolled rows", inked > 1000, `${inked} pixels are not white`);
ok("a scroll exposes the rows it moved to, as the full paint draws them", differing === 0,
  `${differing} pixels differ by more than one step, first at ${firstAt}, worst ${worst}`);

if (failed > 0) {
  console.error(`\nthe snapshots are in ${dir}`);
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
