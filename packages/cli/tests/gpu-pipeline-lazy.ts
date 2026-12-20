// Metal pipelines are built on first use: the first frame compiles the quad pipeline every frame
// draws with, and a page's blur, mask, backdrop, canvas or GPU-raster pipelines are compiled by
// the pass that first needs them. The mask pipeline lives behind `mt_mask_composite_available`,
// which every full compositor frame asks; that question must stay a capability check rather than
// a build, or a page without masks compiles the mask pipeline on its first-frame critical path.
//   npm test
//
// The backend prints `native: metal pipeline <name> built` under NATIVE_METAL_DEBUG when it
// compiles one, so this runs a plain page and a masked page and checks which pipelines each
// compiled.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the Metal backend is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const W = 240, H = 160;
const dir = mkdtempSync(join(tmpdir(), "native-gpu-pipeline-lazy-"));

const PLAIN = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#a { position: absolute; left: 20px; top: 20px; width: 80px; height: 60px; background: #1d4ed8; }
#b { position: absolute; left: 120px; top: 60px; width: 80px; height: 60px; background: #dc2626; }
</style></head><body><div id="a"></div><div id="b"></div></body></html>`;

const MASKED = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#m { position: absolute; left: 20px; top: 20px; width: 160px; height: 100px;
  -webkit-mask-image: linear-gradient(90deg, #000, transparent);
  mask-image: linear-gradient(90deg, #000, transparent);
  background-image: linear-gradient(#059669, #065f46); }
</style></head><body><div id="m"></div></body></html>`;

function run(name: string, html: string): string {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "index.html"), html);
  writeFileSync(join(d, "app.ts"), "console.log('ready');\n");
  const exe = join(d, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", d, "-o", exe], { encoding: "utf8" });
  ok(`${name}: the page builds`, b.status === 0, (b.stderr ?? "").slice(-600));
  const png = join(d, "shot.png");
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_METAL_DEBUG: "1", NATIVE_STEPS: "frame 1 | frame 2 | frame 3",
  } });
  if (r.status !== 0) {
    console.error(`${name} did not render\n${r.stderr}`);
    process.exit(1);
  }
  return `${r.stdout}${r.stderr}`;
}

function built(log: string, pipeline: string): number {
  return log.split("\n").filter((l) => l.includes(`metal pipeline ${pipeline} built`)).length;
}

const plain = run("plain", PLAIN);
const masked = run("masked", MASKED);

// A mask lowers as the GPU rasterizer's ui_mask pipeline when the frame draws on the GPU, or the
// compositor's mask pipeline when it comes from the CPU raster; both are built on first use.
const plainMasks = built(plain, "mask") + built(plain, "ui_mask");
const maskedMasks = built(masked, "mask") + built(masked, "ui_mask");
console.log(`# plain built: mask=${built(plain, "mask")} ui_mask=${built(plain, "ui_mask")}`);
console.log(`# masked built: mask=${built(masked, "mask")} ui_mask=${built(masked, "ui_mask")}`);
// The quad pipeline is built at startup by mt_build_startup_pipelines, not by the lazy builder,
// so it has no build line; the masked page's mask build is the check that lazily-built pipelines
// still appear when a pass needs them.
ok("the plain page does not compile a mask pipeline", plainMasks === 0, `${plainMasks} mask builds`);
ok("the masked page compiles the mask pipeline when it draws", maskedMasks >= 1,
  "no mask build line");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
