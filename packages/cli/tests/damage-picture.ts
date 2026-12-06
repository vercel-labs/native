// The picture a damaged frame patches is the whole frame, not the damaged list.
//   npm test
//
// A host with no compositor keeps the last frame as a picture: a damaged frame replays its
// commands over it. A frame that only moves a transform or opacity carries no damage rectangles,
// so it has to refresh that picture from its own list; the snapshots that follow (at the
// snapshot's scale, and the composited one) must show the whole current frame, never the
// damaged regions alone.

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

const dir = mkdtempSync(join(tmpdir(), "native-damage-picture-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=240"><style>
html, body { margin: 0; background: #ffffff; font: 13px/1.4 sans-serif; }
#move { position: absolute; left: 10px; top: 10px; width: 60px; height: 40px; background: #3366cc;
  will-change: transform; }
#t { position: absolute; left: 10px; top: 200px; color: #222222; }
#stop, #edit { position: absolute; top: 80px; width: 60px; height: 24px; }
#stop { left: 200px; }
#edit { left: 200px; top: 110px; background: #eeeeee; border: 1px solid #999999; }
</style></head><body>
<div id="move"></div>
<div id="t">first text</div>
<button id="stop">stop</button>
<button id="edit">edit</button>
<script>
  const move = document.getElementById("move");
  // A transform-only change: the compositor moves the box's layer, with no damage rectangles.
  document.getElementById("stop").addEventListener("click", () => {
    move.style.transform = "translateX(70px)";
    move.style.opacity = "0.5";
  });
  document.getElementById("edit").addEventListener("click", () => {
    document.getElementById("t").textContent = "edited text here";
  });
</script>
</body></html>`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const flat = join(dir, "flat.png");
const now = join(dir, "now.png");
const comp = join(dir, "composited.png");
const steps = ["frame 16", "wait 60", "click #stop", "wait 80", "click #edit", "wait 80"];
const env = { ...process.env, NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1" };

function run(extra: NodeJS.ProcessEnv, label: string): void {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...env, ...extra } });
  if (r.status !== 0) {
    console.error(`${label} failed\n${r.stderr}`);
    process.exit(1);
  }
}

// The flat picture of the page the frames leave, painted whole at the end.
run({ NATIVE_STEPS: steps.join(" | "), NATIVE_SNAPSHOT: flat }, "flat");
// Each snapshot verb ends the run, so each one is a run of its own.
run({ NATIVE_STEPS: [...steps, `snapshotnow ${now}`].join(" | ") }, "snapshotnow");
run({ NATIVE_STEPS: [...steps, `snapshotcomposited ${comp}`].join(" | ") }, "snapshotcomposited");

const a = decodePng(flat);
const b = decodePng(now);
ok("snapshots have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differ = 0;
let worst = 0;
for (let i = 0; i < a.rgba.length; i++) {
  const d = Math.abs(a.rgba[i] - b.rgba[i]);
  if (d > 0) differ++;
  if (d > worst) worst = d;
}
ok("the snapshot after damage is the whole frame", differ === 0, `${differ} channels differ, worst ${worst}`);

if (process.platform !== "darwin") {
  const c = decodePng(comp);
  let cdiffer = 0;
  for (let i = 0; i < a.rgba.length && i < c.rgba.length; i++) {
    if (Math.abs(a.rgba[i] - c.rgba[i]) > 0) cdiffer++;
  }
  ok("the composited snapshot after damage is the whole frame", cdiffer === 0, `${cdiffer} channels differ`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
