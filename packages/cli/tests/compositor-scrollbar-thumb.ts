// A composited scroll must leave its scrollbar exactly where a flat paint draws it. The thumb's
// box and the move the compositor gives it are whole pixels, so the host's page-space snapping
// and its device-space snapping land on the same pixels; before that, the painted thumb was a
// device pixel shorter than the composited one.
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

const dir = mkdtempSync(join(tmpdir(), "native-compositor-scrollbar-thumb-"));
const ROWS = Array.from({ length: 9 }, (_, i) => `<div class="row">ROW ${i}</div>`).join("");
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=600">
<style>
html, body { margin: 0; background: #ffffff; }
/* overflow-y: scroll keeps the bar drawn, so the wheel step composites instead of painting for
   the bar to appear. */
#sc { position: absolute; left: 0; top: 0; width: 300px; height: 200px; overflow-y: scroll;
  background: #ffffff; }
.row { height: 100px; box-sizing: border-box; border-bottom: 1px solid #cccccc; background: #eeeeee;
  font: 20px/100px monospace; color: #000000; }
</style></head><body>
<div id="sc">${ROWS}</div>
</body></html>`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function run(extra: NodeJS.ProcessEnv, steps: string[], snapshot?: string): void {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: steps.join(" | "), ...(snapshot === undefined ? {} : { NATIVE_SNAPSHOT: snapshot }), ...extra },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
}

// The same steps twice: the flat snapshot is a full paint of the page they leave, and the
// composited snapshot is the picture the frames themselves left, with no paint in front of it.
const steps = ["frame 16", "wheel #sc 400"];
const flat = join(dir, "flat.png");
const composited = join(dir, "composited.png");
run({}, steps, flat);
run({}, [...steps, `snapshotcomposited ${composited}`]);

const a = decodePng(flat);
const b = decodePng(composited);
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
const scale = a.w / 400;

// Every pixel of the scrollport, the scrollbar included, must be the paint's.
let differing = 0;
let worst = 0;
let first = "";
for (let y = 0; y < Math.round(200 * scale); y++) {
  for (let x = 0; x < Math.round(300 * scale); x++) {
    const o = (y * a.w + x) * 4;
    const d = Math.max(
      Math.abs(a.rgba[o] - b.rgba[o]),
      Math.abs(a.rgba[o + 1] - b.rgba[o + 1]),
      Math.abs(a.rgba[o + 2] - b.rgba[o + 2]),
    );
    if (d > 0) {
      differing++;
      if (first === "") first = `${x},${y}`;
    }
    if (d > worst) worst = d;
  }
}
ok("the composited scrollport is the flat paint, scrollbar and all", differing === 0,
  `${differing} pixels differ, worst ${worst}${first === "" ? "" : `, first at ${first}`}`);

// The thumb itself is in the picture: the bar's column holds its grey below the track's top.
let thumbRows = 0;
const barX = Math.round(294 * scale);
for (let y = 0; y < Math.round(200 * scale); y++) {
  const o = (y * a.w + barX) * 4;
  if (a.rgba[o] < 200) thumbRows++;
}
ok("the scrollbar thumb is drawn", thumbRows > Math.round(40 * scale), `${thumbRows} rows`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
