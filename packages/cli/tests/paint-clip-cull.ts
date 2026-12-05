// Full-paint clip culling: a box whose subtree ink misses the clip paints nothing, so the walk
// skips it and everything under it. The page here is a clipped viewport over a long column of
// rows that only move (no content change), the shape the long-list scene takes; a row's box
// shadow may still reach into the clip, and its ink carries that, so it must keep painting.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const ROWS = 400;

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=400"><style>
body { margin: 0; font: 12px monospace; }
#list { position: absolute; left: 0; top: 0; width: 800px; height: 200px; overflow: hidden; }
#col { position: absolute; left: 0; top: 0; width: 800px; height: ${ROWS * 50}px; }
.row { position: absolute; left: 0; width: 800px; height: 50px; background: #eef; }
.row b { font-size: 14px; }
.row .glow { box-shadow: 0 0 30px 18px rgb(220, 40, 40); }
</style></head><body>
<div id="list"><div id="col"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const ROWS = ${ROWS};
const col = document.getElementById("col") as HTMLElement;
const rows: HTMLElement[] = [];
for (let i = 0; i < ROWS; i++) {
  const row = document.createElement("div");
  row.className = i % 37 === 0 ? "row glow" : "row";
  const b = document.createElement("b");
  b.textContent = "row " + i;
  row.appendChild(b);
  row.style.top = (i * 50) + "px";
  col.appendChild(row);
  rows.push(row);
}
const list = document.getElementById("list") as HTMLElement;
let off = 0;
function tick(): void {
  off += 3;
  for (let i = 0; i < ROWS; i++) rows[i].style.top = (i * 50 - off) + "px";
  // A scroll after the first paints: the boxes the paint skipped are in a scroll container's
  // unchanged content, so the scroll has to paint the page again to show them.
  if (off === 36) list.scrollTop = 150;
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-paint-clip-cull-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const STEPS = Array.from({ length: 20 }, (_, i) => `frame ${(i + 1) * 16}`).join(" | ");

function run(env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: STEPS, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// The same frame, painted with and without the clip cull, must have the same pixels.
const onPng = join(dir, "on.png");
const offPng = join(dir, "off.png");
const on = run({ NATIVE_SNAPSHOT: onPng });
const off = run({ NATIVE_SNAPSHOT: offPng, NATIVE_PAINT_CULL: "0" });
check("both snapshot runs succeed", on.status === 0 && off.status === 0);
const a = decodePng(onPng);
const b = decodePng(offPng);
let differing = 0;
let maxDelta = 0;
for (let i = 0; i < a.rgba.length; i += 4) {
  let d = 0;
  for (let k = 0; k < 4; k++) {
    const x = Math.abs(a.rgba[i + k] - b.rgba[i + k]);
    if (x > d) d = x;
  }
  if (d > 0) differing++;
  if (d > maxDelta) maxDelta = d;
}
check("the cull leaves every pixel as it was", differing === 0 && a.w === b.w && a.h === b.h,
  `${differing} pixels differ, max delta ${maxDelta}`);

// The cull actually skips the off-screen rows, rather than being a no-op that happens to match.
function painted(env: Record<string, string>): number {
  const r = run({ NATIVE_FRAME_TIMES: "1", ...env });
  const counts: number[] = [];
  for (const line of r.stderr.split("\n")) {
    const m = / styled=(\d+) laidOut=\d+ painted=(\d+)/.exec(line);
    if (m !== null && Number(m[1]) > 0) counts.push(Number(m[2]));
  }
  counts.sort((x, y) => x - y);
  return counts.length === 0 ? -1 : counts[Math.floor(counts.length / 2)];
}
const onPainted = painted({});
const offPainted = painted({ NATIVE_PAINT_CULL: "0" });
check("the walk paints far fewer boxes with the cull", onPainted > 0 && onPainted * 2 < offPainted,
  `painted with cull=${onPainted}, without=${offPainted}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
