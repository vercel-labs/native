
// A group's scratch layer is replaced when the next sibling at its depth needs a bigger one. The
// old texture is still owned by the command buffer that sampled it, so its bytes must stay
// charged until that frame has completed; refunding them at once lets a page of growing sibling
// layers allocate past the pool's budget.
//   npm test
//
// macOS only: Metal is the target.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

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

const root = mkdtempSync(join(tmpdir(), "native-gpu-scratch-retire-"));

// Eight overlapping groups at one depth, each larger than the last: the layer is replaced seven
// times in the frame that draws them.
const SIZES = [60, 100, 140, 180, 220, 260, 300, 340];
const W = 420, H = 420;
const PAGE = (() => {
  let boxes = "";
  for (const s of SIZES) {
    boxes += `<div style="position:absolute;left:8px;top:8px;width:${s}px;height:${s}px;opacity:0.6">
      <div style="position:absolute;left:0;top:0;width:${Math.round(s * 0.7)}px;height:${Math.round(s * 0.7)}px;background:#1d4ed8"></div>
      <div style="position:absolute;left:${Math.round(s * 0.3)}px;top:${Math.round(s * 0.3)}px;width:${Math.round(s * 0.7)}px;height:${Math.round(s * 0.7)}px;background:#dc2626"></div>
    </div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
</style></head><body>${boxes}</body></html>`;
})();

const dir = join(root, "grow");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-800));

function shot(name: string, gpu: boolean): { image: Image; stderr: string } {
  const png = join(root, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
  } });
  if (r.status !== 0 || !existsSync(png)) {
    console.error(`${name} did not render\n${(r.stderr ?? "").slice(-1500)}`);
    process.exit(1);
  }
  return { image: decodePng(png), stderr: r.stderr ?? "" };
}

/** The largest pool_kb the stats line reported (the pool's live bytes at the end of a frame). */
function poolKb(stderr: string): number {
  let kb = 0;
  for (const m of stderr.matchAll(/gpu_raster: [^\n]*?pool_kb=(\d+)/g)) {
    kb = Math.max(kb, Number(m[1]));
  }
  return kb;
}

const off = shot("grow-off", false);
const on = shot("grow-on", true);
const kb = poolKb(on.stderr);
// The eight layers are (s + 8) CSS pixels square at 2x: their textures total about 6 MB.
let expected = 0;
for (const s of SIZES) {
  const dev = Math.ceil(s * 2);
  expected += dev * dev * 4;
}
const expectedKb = Math.round(expected / 1024);
console.log(`# growing siblings: pool_kb=${kb} (expected about ${expectedKb} KB charged)`);
ok("a replaced scratch texture stays charged until its frame completes", kb >= Math.floor(expectedKb * 0.6),
   `${kb} KB, expected at least ${Math.floor(expectedKb * 0.6)} KB`);
ok("the frame paints", on.image.w > 0 && off.image.w === on.image.w, "snapshots differ in size");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
