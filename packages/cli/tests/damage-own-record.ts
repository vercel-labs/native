// Damage-limited painting: the record of where the presented list put each box is rebuilt by a
// full paint, not added to forever. A page that replaces a painted subtree every frame must not
// leave the old boxes in that record, or their whole subtrees stay in memory for as long as the
// page runs. The damage stats line reports the record's size (`own=`).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const ROWS = 20;
const FRAMES = 30;

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=320"><style>
html, body { margin: 0; background: #ffffff; }
#panel { position: absolute; left: 10px; top: 10px; width: 200px; height: 260px; background: #ffffff; }
.row { height: 8px; margin: 1px 0; background: #333333; }
</style></head><body>
<div id="panel"><div id="list"></div></div>
<script src="app.ts"></script>
</body></html>`;

// Every frame throws away the painted rows and puts a fresh set in their place: the boxes that
// leave are never painted again, so only a record that starts over can let them go.
const SCRIPT = `
const list = document.getElementById("list")!;
let n = 0;
function tick(): void {
  n++;
  while (list.firstChild !== null) list.removeChild(list.firstChild);
  for (let i = 0; i < ${ROWS}; i++) {
    const row = document.createElement("div");
    row.className = "row";
    list.appendChild(row);
  }
  if (n < ${FRAMES}) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-damage-own-record-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const steps = Array.from({ length: FRAMES + 2 }, () => "frame 20").join(" | ");
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: {
    ...process.env,
    NATIVE_STEPS: steps,
    NATIVE_INCREMENTAL_LAYOUT: "1",
    // The damage stats line prints with the frame timings.
    NATIVE_FRAME_TIMES: "1",
    NATIVE_DAMAGE_STATS: "1",
  },
});
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}\n${r.stdout}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const own: number[] = [];
for (const line of r.stderr.split("\n")) {
  const m = /^native: damage limited=\d+ rects=\d+ reason=\S+ area=\d+(?: region=\S+)? own=(\d+)$/.exec(line);
  if (m !== null) own.push(Number(m[1]));
}

check("the damage stats reported the record's size", own.length >= 10, `${own.length} lines`);
// The page holds the same boxes after every swap, so a record that starts over each frame holds
// the same count every frame; one that only adds holds one more set of rows each frame.
const early = own[4] ?? 0;
const late = own[own.length - 1] ?? 0;
check("the record of the presented list does not grow with the frames",
  late <= early + ROWS / 2, `${early} boxes after five frames, ${late} after ${own.length}`);
check("the record holds the boxes the page has", late > 0 && late <= 4 * ROWS, `${late} boxes`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
