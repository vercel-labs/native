// The picture a damaged frame patches is the whole frame, not the damaged list.
//   npm test
//
// A host with no compositor keeps the last frame as a picture: a damaged frame replays its
// commands over it. A frame that only moves a transform or opacity carries no damage rectangles,
// so it has to keep the whole picture; the snapshots that follow (at the snapshot's scale, and
// the composited one) must show the whole current frame, never the damaged regions alone.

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
<html><head><meta charset="utf-8"><meta name="native-window" content="width=340, height=240"><style>
html, body { margin: 0; background: #ffffff; font: 13px/1.4 sans-serif; }
/* A transform already recorded by the first paint, so a later matrix is a compositor frame. */
#move { position: absolute; left: 10px; top: 10px; width: 160px; height: 40px; background: #3366cc;
  transform: translateX(0px); will-change: transform; }
#t { position: absolute; left: 10px; top: 200px; color: #222222; }
.key { position: absolute; left: 210px; width: 70px; height: 24px; background: #eeeeee;
  border: 1px solid #999999; }
#stop { top: 70px; }
#paint { top: 100px; }
#edit { top: 130px; }
</style></head><body>
<div id="move"></div>
<div id="t">first text</div>
<div id="stop" class="key">stop</div>
<div id="paint" class="key">paint</div>
<div id="edit" class="key">edit</div>
<script>
  const move = document.getElementById("move");
  // A transform-only change: the compositor moves the box's layer, with no damage rectangles.
  document.getElementById("stop").addEventListener("click", () => {
    move.style.transform = "translateX(70px)";
  });
  // A paint change inside the box's layer: the damage is the box's own rectangle.
  document.getElementById("paint").addEventListener("click", () => {
    move.style.backgroundColor = "#cc6633";
  });
  // A paint change outside the layer: the damage is the text.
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

function run(extra: NodeJS.ProcessEnv, label: string): void {
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1", ...extra,
  } });
  if (r.status !== 0) {
    console.error(`${label} failed\n${r.stderr}`);
    process.exit(1);
  }
}

// A snapshot after a sequence: the retained-picture path (snapshotnow), and the flat paint the
// same steps leave (NATIVE_SNAPSHOT paints the whole page first).
function picture(steps: string[], name: string): { rgba: Uint8Array; w: number; h: number } {
  const png = join(dir, `${name}.png`);
  run({ NATIVE_STEPS: [...steps, `snapshotnow ${png}`].join(" | ") }, name);
  return decodePng(png);
}
function flat(steps: string[], name: string): { rgba: Uint8Array; w: number; h: number } {
  const png = join(dir, `${name}.png`);
  run({ NATIVE_STEPS: steps.join(" | "), NATIVE_SNAPSHOT: png }, name);
  return decodePng(png);
}
function differ(a: { rgba: Uint8Array }, b: { rgba: Uint8Array }): number {
  let d = 0;
  for (let i = 0; i < a.rgba.length && i < b.rgba.length; i++) {
    if (a.rgba[i] !== b.rgba[i]) d++;
  }
  return d;
}
function sameSize(a: { w: number; h: number }, b: { w: number; h: number }): boolean {
  return a.w === b.w && a.h === b.h;
}

// The compositor moves the box, then a paint changes text outside its layer: the snapshot must be
// the whole frame, and the composited one too.
{
  const steps = ["frame 16", "wait 60", "click #stop", "wait 80", "click #edit", "wait 80"];
  const f = flat(steps, "flat");
  const n = picture(steps, "now");
  ok("snapshots have the same size", sameSize(f, n), `${f.w}x${f.h} vs ${n.w}x${n.h}`);
  const d = differ(f, n);
  ok("the snapshot after damage is the whole frame", sameSize(f, n) && d === 0, `${d} channels differ (in ${dir})`);
  if (process.platform !== "darwin") {
    const comp = join(dir, "composited.png");
    run({ NATIVE_STEPS: [...steps, `snapshotcomposited ${comp}`].join(" | ") }, "composited");
    const c = decodePng(comp);
    const cd = differ(f, c);
    ok("the composited snapshot after damage is the whole frame", sameSize(f, c) && cd === 0, `${cd} channels differ (in ${dir})`);
  }
}

// The other order: a damaged frame inside the box's own layer, then a transform-only frame. The
// host's list holds only that damage afterwards, so the transform frame must never replace the
// picture with it: it keeps the whole frame and paints what it moved.
{
  const steps = ["frame 16", "wait 60", "click #paint", "wait 80", "click #stop", "wait 80"];
  const f = flat(steps, "flat2");
  const n = picture(steps, "now2");
  const d = differ(f, n);
  ok("a move after a damaged frame keeps the whole frame", sameSize(f, n) && d === 0,
    `${f.w}x${f.h} vs ${n.w}x${n.h}, ${d} channels differ (in ${dir})`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
