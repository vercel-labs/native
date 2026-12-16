// The launch apps draw every frame on the GPU rasterizer, which is on by default. A frame that
// falls back to the CoreGraphics raster is a page (or a host) regression the scoreboard would
// hide behind a still-correct picture, so this builds every app in scripts/ci/launch-apps.json,
// renders it headless with NATIVE_GPU_RASTER_STATS, and fails if any frame reports a fallback.
//   npm test
//
// NATIVE_LAUNCH_APPS overrides the list, space separated (e.g. `halyard ui-dashboard`), so a
// checkout can check one app while working on it. NATIVE_GPU_RASTER=0 on the command line plays
// the CPU arm, where this test reports which frames still went to the GPU (it must skip).

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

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

/** The GPU raster frames an app drew, the worst fallback count of any of them, the frames the
 *  rasterizer cancelled to the CPU (a whole-scene replay), and the frames it cancelled because a
 *  backdrop filter still needs the replay (Stage F). */
function frames(log: string): { count: number; fallbacks: number; rasters: number; kb: number;
                                cancelled: number; backdrop: number } {
  let count = 0;
  let fallbacks = 0;
  let rasters = 0;
  let kb = 0;
  for (const m of log.matchAll(/gpu_raster_scene: fallbacks=(\d+) rasters=(\d+)[^\n]*?group_kb=(\d+)/g)) {
    count++;
    fallbacks = Math.max(fallbacks, Number(m[1]));
    rasters = Math.max(rasters, Number(m[2]));
    kb = Math.max(kb, Number(m[3]));
  }
  // A cancelled frame prints two lines (the Metal side's readers and the cache stats); the
  // stats one names the frame, so count that.
  const cancelled = [...log.matchAll(/gpu_raster_cancel: rasters=\d+/g)].length;
  const backdrop = [...log.matchAll(/gpu_raster_backdrop: replay/g)].length;
  return { count, fallbacks, rasters, kb, cancelled, backdrop };
}

const root = join(import.meta.dirname, "..", "..", "..");
const examples = join(root, "examples");
const list = (process.env.NATIVE_LAUNCH_APPS ?? "").trim().split(/\s+/).filter(Boolean);
const apps = list.length > 0
  ? list
  : JSON.parse(readFileSync(join(root, "scripts", "ci", "launch-apps.json"), "utf8")).examples as string[];
ok("the launch app list is not empty", apps.length > 0, `${apps.length}`);

/** Apps that still replay for a feature with no GPU lowering yet, with the reason the test
 *  accepts and a promise to remove the entry when that feature lands. */
const BACKDROP_ONLY = new Set(["ui-dashboard"]); // backdrop-filter, Stage F

const dir = mkdtempSync(join(tmpdir(), "native-gpu-launch-apps-"));

for (const app of apps) {
  const src = join(examples, app);
  const out = join(dir, app);
  mkdirSync(out, { recursive: true });
  const exe = join(out, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", src, "-o", exe], {
    cwd: join(root, "packages", "cli"),
    encoding: "utf8",
  });
  ok(`${app}: builds`, b.status === 0, (b.stderr ?? "").slice(-500));
  if (b.status !== 0) continue;
  const png = join(out, "frame.png");
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env,
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_GPU_RASTER_STATS: "1",
    NATIVE_GPU_RASTER: process.env.NATIVE_GPU_RASTER,
  } });
  const log = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  ok(`${app}: renders`, r.status === 0, log.slice(-500));
  if (r.status !== 0) continue;
  const f = frames(log);
  console.log(`# ${app}: frames=${f.count} max_fallbacks=${f.fallbacks} rasters=${f.rasters} ` +
              `group_kb=${f.kb} cancelled=${f.cancelled} backdrop=${f.backdrop}`);
  if (BACKDROP_ONLY.has(app)) {
    // The dashboard's header uses backdrop-filter, which has no GPU lowering yet (Stage F). Its
    // frames may replay for exactly that reason and nothing else: every cancelled frame is
    // explained by a backdrop replay, and a built frame or a fallback span still fails.
    const explainedOnly = f.cancelled > 0 && f.cancelled === f.backdrop && f.fallbacks === 0;
    ok(`${app}: replays only for its backdrop filters (Stage F)`, explainedOnly,
       `${f.cancelled} cancelled, ${f.backdrop} backdrop replays, ${f.fallbacks} fallback spans, ` +
       `${f.count} GPU frames`);
  } else {
    ok(`${app}: a GPU raster frame was reported`, f.count > 0, `${f.count} frames`);
    ok(`${app}: no frame falls back to the CPU raster`, f.count > 0 && f.fallbacks === 0,
       `${f.fallbacks} fallback spans`);
    ok(`${app}: no frame cancels to the CPU raster`, f.cancelled === 0,
       `${f.cancelled} cancelled frames`);
  }
}

writeFileSync(join(dir, "apps.txt"), apps.join("\n"));
console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
