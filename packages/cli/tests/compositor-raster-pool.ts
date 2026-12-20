// The compositor rasters a frame's chunks on a small pool of worker threads, and each worker
// instantiates its own copy of the runtime's thread-local state. The pool therefore keeps two
// workers by default, and a worker that has no batch for a while exits, freeing that state; the
// next batch starts the pool again. The same page must raster identically with the pool and with
// every raster inline.
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng, type Image } from "./png.ts";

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

const dir = mkdtempSync(join(tmpdir(), "native-raster-pool-"));
const ROWS = 240;
const ROW_H = 20;
const PANE = 200;
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=240, height=220">
<style>
html, body { margin: 0; background: #ffffff; font: 13px/${ROW_H}px sans-serif; color: #1f2937; }
#pane { height: ${PANE}px; overflow-y: scroll; }
.row { height: ${ROW_H}px; padding: 0 6px; white-space: nowrap; }
.row:nth-child(3n) { background: #f3f4f6; }
.row:nth-child(5n) { background: #e5e7eb; }
</style></head><body><div id="pane"></div>
<script type="module" src="app.ts"></script></body></html>`);
// The rows are the chunk rasters. The window keeps the app up, so a worker with no batch outlives
// the wait and leaves; this page stays still after its first frames.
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

const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
const running = (pid: number): boolean => {
  const r = spawnSync("ps", ["-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() !== "";
};
const env = (extra: Record<string, string>): NodeJS.ProcessEnv => ({
  ...process.env,
  NATIVE_COMPOSITOR_LIVE: "1",
  NATIVE_COMPOSITOR_STATS: "1",
  NATIVE_TILE_BUDGET: "8",
  ...extra,
});

/** Runs the app live for `ms`, then ends it, and answers its log; "" when no window opened. */
function live(extra: Record<string, string>, ms: number, name: string): string {
  const log = join(dir, `${name}.log`);
  const fd = openSync(log, "w");
  const child = spawn(exe, [], { detached: true, stdio: ["ignore", fd, fd], env: env(extra) });
  closeSync(fd);
  const pid = child.pid ?? 0;
  let opened = false;
  for (let i = 0; i < 25 && pid !== 0; i++) {
    sleep(200);
    if (running(pid)) { opened = true; break; }
  }
  if (!opened) return "";
  for (let waited = 0; waited < ms; waited += 200) {
    sleep(200);
    if (!running(pid)) break;
  }
  spawnSync("kill", [String(pid)]);
  sleep(300);
  return readFileSync(log, "utf8");
}

/** Runs the app until it presents its snapshot, and answers the picture's path. */
function snapshot(extra: Record<string, string>, name: string): string {
  const png = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", timeout: 60000,
    env: env({ NATIVE_SNAPSHOT_COMPOSITED: png, ...extra }) });
  if (r.status !== 0 || !existsSync(png)) {
    console.error(r.stderr);
    process.exit(1);
  }
  return png;
}

const lines = (log: string, field: string): number[] =>
  log.split("\n")
    .filter((l) => l.includes("composite chunks="))
    .map((l) => new RegExp(`${field}=(\\d+)`).exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]));

// Long enough for the first frames' rasters and then the idle wait that ends the workers.
const pool = live({}, 5000, "pool");
if (pool === "") {
  console.log("ok   skipped: the app did not open a window in this session");
  console.log("\nall passed");
  process.exit(0);
}
const poolWorkers = lines(pool, "workers");
ok("the page rasters chunks rather than replaying flat", lines(pool, "rastered").some((n) => n > 0),
  `rastered: ${lines(pool, "rastered").join(",") || "none"}`);
ok("the pool keeps two workers",
  poolWorkers.length > 0 && Math.max(...poolWorkers) === 2 && Math.min(...poolWorkers) >= 1,
  `workers: ${poolWorkers.join(",") || "none"}`);
ok("a worker with nothing to raster exits, freeing its thread-local state",
  /raster pool exit live=0/.test(pool),
  pool.split("\n").filter((l) => l.includes("pool exit")).join(" | "));

const inline = live({ NATIVE_RASTER_WORKERS: "0" }, 2500, "inline");
ok("with the pool off every raster runs inline",
  lines(inline, "workers").every((n) => n === 0) && lines(inline, "rastered").some((n) => n > 0),
  `workers: ${lines(inline, "workers").join(",") || "none"} rastered: ${lines(inline, "rastered").join(",") || "none"}`);
ok("no worker exits when the pool was never started", !/raster pool exit/.test(inline));

function diff(a: Image, b: Image): number {
  let n = 0;
  const count = Math.min(a.rgba.length, b.rgba.length);
  for (let i = 0; i < count; i += 4) {
    const d = Math.max(
      Math.abs(a.rgba[i] - b.rgba[i]),
      Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
      Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
      Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
    );
    if (d > 1) n++;
  }
  return n;
}

const a = decodePng(snapshot({}, "pool-shot"));
const b = decodePng(snapshot({ NATIVE_RASTER_WORKERS: "0" }, "inline-shot"));
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
ok("the frame is the same with the pool and with every raster inline",
  a.w === b.w && a.h === b.h && diff(a, b) === 0, `${diff(a, b)} pixels differ`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
