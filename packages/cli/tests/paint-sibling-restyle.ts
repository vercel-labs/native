// A restyle that a sibling selector reaches (`+`, `~`) must record every box it restyled: the
// element whose class moved is stamped dirty, and so is each sibling whose rules the change
// flipped, or a retained frame replays the sibling's stale commands.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng, type Image } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-paint-sibling-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=240">
<style>
body { margin: 0; background: #101014; color: #d8d8dc; font: 12px/1.4 monospace; }
#a, #b, #c { position: absolute; left: 8px; width: 200px; height: 40px; }
#a { top: 8px; background: #2a7cff; }
#b { top: 56px; background: #6dffb0; }
#c { top: 104px; background: #ffd166; }
#a.on + #b { background: #ff3b30; }
#a.on ~ #c { background: #3d3bf3; }
#b span { color: #101014; }
</style></head><body>
<div id="a"></div><div id="b"><span>sibling</span></div><div id="c"></div>
<script type="module" src="app.ts"></script>
</body></html>`);
// Every frame flips the class the sibling rules test, so every frame restyles #b and #c.
writeFileSync(join(dir, "app.ts"), `const a = document.getElementById("a")!;
let k = 0;
function tick(): void {
  k++;
  if (k % 2 === 0) a.classList.add("on");
  else a.classList.remove("on");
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

function run(extra: Record<string, string>, png: string): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_FRAME_TIMES: "1", ...extra,
      NATIVE_STEPS: `frame 16 | frame 32 | frame 48 | frame 64 | snapshotcomposited ${png}` },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return r.stderr;
}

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

const plain = join(dir, "plain.png");
const retain = join(dir, "retain.png");
run({ NATIVE_RETAIN: "0" }, plain);
run({}, retain);
const a = decodePng(plain);
const b = decodePng(retain);
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
ok("a restyle a sibling selector reached records the sibling's boxes",
  a.w === b.w && a.h === b.h && diff(a, b) === 0, `${diff(a, b)} pixels differ`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
