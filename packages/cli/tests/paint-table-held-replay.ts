// A collapsing table paints its border grid below its cells' inline content, so a cell's
// inline-level boxes are held back until the grid has painted (paintHeld). A recorded range holds
// only the commands a box painted in place, so a cell that left boxes for paintHeld must not
// record a range, and a range must not be replayed inside that held pass: another part of the
// table changing would otherwise replay the clean cell and drop its held boxes from the frame.
// Every frame here is a full paint, so the retained run would replay whatever it could.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=260, height=100"><style>
html, body { margin: 0; background: #ffffff; }
table { border-collapse: collapse; border: 2px solid #000000; }
td { padding: 2px; font: 12px/1.2 monospace; border: 1px solid #000000; }
.blk { display: inline-block; width: 14px; height: 14px; background: #0000ff; }
#plain { position: absolute; left: 180px; top: 10px; width: 60px; height: 40px; background: #00aa00; }
</style></head><body>
<table><tr><td id="t1">one</td><td id="t2"><span class="blk"></span>two</td></tr></table>
<div id="plain"></div>
<script type="module" src="app.ts"></script></body></html>`;

// Frame two changes the first cell, so the whole table is painted again; the second cell is clean.
const SCRIPT = `
const t1 = document.getElementById("t1")!;
let n = 0;
function tick(): void {
  n++;
  if (n === 2) t1.textContent = "ONE";
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-table-held-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const STEPS = "frame 10 | frame 20 | frame 30";
function shot(path: string, extra: Record<string, string>): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_FRAME_TIMES: "1", NATIVE_STEPS: `${STEPS} | snapshotcomposited ${path}`, ...extra },
  });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  return r.stderr;
}
const onPng = join(dir, "on.png");
const offPng = join(dir, "off.png");
// Full paints every frame, and nothing retained: the reference the retained run must match.
const onErr = shot(onPng, { NATIVE_DAMAGE: "0" });
shot(offPng, { NATIVE_DAMAGE: "0", NATIVE_RETAIN: "0" });

let replayed = 0;
for (const line of onErr.split("\n")) {
  const m = / replayed=(\d+)/.exec(line);
  if (m !== null) replayed += Number(m[1]);
}
check("the retained run had ranges to replay (the page still uses them)", replayed > 0, `${replayed} boxes replayed`);

const a = decodePng(onPng);
const b = decodePng(offPng);
check("both shots have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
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
check("a clean cell beside a changed one keeps the inline boxes it held for the border grid",
  differing === 0, `${differing} pixels differ from the run without retained ranges, worst ${worst}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
