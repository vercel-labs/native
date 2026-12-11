// A promoted scroller whose rows change every frame, on the window's compositor: the composited
// frame must hold every chunk of the paint, both the rows inside the scroller's layer and the
// header painted before it, and the frames after the first must keep the layer's tiles.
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

if (process.platform !== "darwin") {
  console.log("ok   skipped: the window's compositor is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-compositor-live-scroll-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=360">
<style>
body { margin: 0; background: #ffffff; font: 13px/18px sans-serif; color: #1f2937; }
header { height: 24px; padding: 3px 8px; background: #111827; color: #f9fafb; }
#list { height: 260px; overflow-y: auto; }
.row { padding: 2px 8px; border-bottom: 1px solid #e5e7eb; }
#status { height: 20px; padding: 2px 8px; background: #f3f4f6; }
</style></head><body>
<header>Live scroll</header>
<div id="list"></div>
<div id="status">frames <span id="count">0</span></div>
<script src="app.ts"></script>
</body></html>`);
writeFileSync(join(dir, "app.ts"), `
const list = document.getElementById("list")!;
const rows: HTMLElement[] = [];
for (let i = 0; i < 40; i++) {
  const row = document.createElement("div");
  row.className = "row";
  row.textContent = "row " + i;
  list.appendChild(row);
  rows.push(row);
}
const count = document.getElementById("count")!;
let n = 0;
function tick(): void {
  n++;
  // A row inside the scroller changes every frame, so its layer's content changes too.
  const row = rows[n % rows.length];
  row.textContent = "row " + (n % rows.length) + " frame " + n;
  count.textContent = String(n);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const steps: string[] = [];
for (let i = 1; i <= 12; i++) steps.push(`frame ${i * 16}`);
const live = join(dir, "live.png");
const flat = join(dir, "flat.png");
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: {
    ...process.env,
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_COMPOSITOR_STATS: "1",
    NATIVE_STEPS: [...steps, `snapshotcomposited ${live}`].join(" | "),
  },
});
if (r.status !== 0) {
  console.error(r.stderr);
  process.exit(1);
}
const flatRun = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_STEPS: steps.join(" | "), NATIVE_SNAPSHOT: flat },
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
ok("the page drew something", inked > 10000, `${inked} pixels are not white`);
ok("the composited frame holds every chunk, header and scroller alike", differing === 0,
  `${differing} pixels differ by more than one step, worst ${worst}`);

const frames = r.stderr.split("\n").filter((l) => l.startsWith("native: composite chunks="));
ok("the frames went through the window's compositor", frames.length >= 2, `${frames.length} frames`);
const last = frames.length > 0 ? frames[frames.length - 1] : "";
const m = /chunks=(\d+) .*kept=(\d+) rastered=(\d+)/.exec(last);
ok("the last frame was chunked", m !== null && Number(m[1]) > 0, last);
if (m !== null) {
  ok("an unchanged chunk keeps its tiles while a scroller row changes", Number(m[2]) > Number(m[3]), last);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
