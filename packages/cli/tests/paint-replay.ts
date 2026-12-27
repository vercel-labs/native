// A frame can append the commands the last frame recorded instead of walking the boxes again:
// the replay-all path records the frame once and replays the recorded range on the next ones.
// The presented picture must be unchanged, so this compares the compositor's own frame with and
// without the replay.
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

const rows = Array.from({ length: 24 }, (_, i) =>
  `<div class="row"><span>row ${i}</span><span>tok</span><span>tok</span></div>`).join("");
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=240"><style>
body { margin: 0; background: #101014; color: #d8d8dc; font: 12px/1.4 monospace; }
#l { position: absolute; left: 8px; top: 8px; width: 200px; height: 220px; white-space: pre; }
#b { position: absolute; left: 220px; top: 8px; width: 80px; height: 40px; background: #2a7cff;
  border: 2px solid #ff6a45; }
</style></head><body><div id="l">${rows}</div><div id="b"></div></body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-paint-replay-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const plain = join(dir, "plain.png");
const replay = join(dir, "replay.png");
function run(extra: Record<string, string>): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_COMPOSITOR_STATS: "1", ...extra },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return r.stderr;
}
const steps = "frame 2 | frame 3 | frame 4";
run({ NATIVE_STEPS: `${steps} | snapshotcomposited ${plain}` });
const replayOut = run({
  NATIVE_STEPS: `${steps} | snapshotcomposited ${replay}`,
  NATIVE_REPLAY_ALL: "1",
  NATIVE_FRAME_TIMES: "1",
});
const frames = replayOut.split("\n").filter((l) => l.startsWith("native: frame ")).length;
ok("the replay run painted frames", frames >= 3, `${frames} frames`);

const a = decodePng(plain);
const b = decodePng(replay);
ok("both frames have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differing = 0;
let worst = 0;
const n = Math.min(a.rgba.length, b.rgba.length);
for (let i = 0; i < n; i += 4) {
  const d = Math.max(
    Math.abs(a.rgba[i] - b.rgba[i]),
    Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
    Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
    Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
  );
  if (d > 1) differing++;
  if (d > worst) worst = d;
}
ok("the replayed frame is the frame the walk painted", differing === 0,
  `${differing} pixels differ by more than one step, worst ${worst}`);
if (failed > 0) process.exit(1);
