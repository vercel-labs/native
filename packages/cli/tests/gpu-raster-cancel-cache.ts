// A cancelled GPU frame gives its fallback textures back. A scene that caches a filtered chunk
// and then fails before it commits (an atlas upload or the draw can do that) must not leave the
// textures it inserted: the eviction runs only when a frame ends, so a page that keeps cancelling
// would grow the cache on every frame until the shared texture slots are gone.
//   npm test
//
// NATIVE_GPU_RASTER_FAIL_AFTER_INSTALL makes the failure deterministic: the frame's fallback
// rasters are cached, then the scene build reports the failure a later step would.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU raster path is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const W = 160, H = 100;
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#panel { position: absolute; left: 12px; top: 12px; width: 120px; height: 70px;
  background: #1d4ed8; filter: blur(0.5px); color: #ffffff; font: 14px -apple-system;
  /* A turned text chunk keeps the CoreGraphics raster: the GPU lowering snaps text to an
     axis-aligned map, so this is the filtered chunk whose cached texture the cancel must give
     back. */
  transform: rotate(1deg); }</style>
</head><body><div id="panel">cancelled frame</div><script src="app.ts"></script></body></html>`;

// Every frame changes the chunk's pixels, so its fallback raster has a new key and a cache that
// never gave the old picture back would add an entry per frame.
const SCRIPT = `
const panel = document.getElementById("panel") as HTMLElement;
let n = 0;
const tick = (): void => {
  n++;
  panel.style.left = (12 + (n % 6)) + "px";
  panel.style.backgroundColor = n % 2 === 0 ? "#1d4ed8" : "#b91c1c";
  requestAnimationFrame(tick);
};
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-gpu-cancel-cache-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const png = join(dir, "out.png");
const steps = Array.from({ length: 10 }, (_, i) => `frame ${(i + 1) * 16}`).join(" | ");
const run = spawnSync(exe, [], {
  encoding: "utf8",
  env: {
    ...process.env,
    NATIVE_GPU_RASTER: "1",
    NATIVE_GPU_RASTER_STATS: "1",
    NATIVE_GPU_RASTER_FAIL_AFTER_INSTALL: "1",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_STEPS: steps,
  },
});
ok("the frame still draws through the replay after the cancel", run.status === 0 && existsSync(png),
  (run.stderr ?? "").slice(-800));
if (existsSync(png)) ok("the snapshot is not empty", decodePng(png).w > 0);

const frames: { rasters: number; entries: number; bytes: number }[] = [];
for (const m of (run.stderr ?? "").matchAll(
  /gpu_raster_cancel: rasters=(\d+) fallback_entries=(\d+) fallback_bytes=(\d+)/g)) {
  frames.push({ rasters: Number(m[1]), entries: Number(m[2]), bytes: Number(m[3]) });
}
console.log(`# cancels: ${frames.map((f) => `${f.rasters}/${f.entries}/${f.bytes}`).join(", ")}`);
ok("the page cancelled several GPU frames", frames.length >= 3, `${frames.length} cancels`);
ok("the cancelled frames had cached fallback textures", frames.some((f) => f.rasters > 0),
  frames.map((f) => f.rasters).join(", "));
// With the rollback the cache is empty after each cancel; without it one new texture per frame
// stays, so ten frames would show ten entries.
ok("a cancelled frame gives its inserted textures back",
  frames.every((f) => f.entries <= 4), `max ${Math.max(...frames.map((f) => f.entries))} entries`);
ok("the fallback cache stays under its memory cap across cancels",
  frames.every((f) => f.bytes <= 8 * 1024 * 1024), `max ${Math.max(...frames.map((f) => f.bytes))} bytes`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
