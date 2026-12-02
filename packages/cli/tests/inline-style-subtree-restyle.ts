// An inline style write that sets a layout property (a row's `top`) restyles only the element:
// its descendants' own cascades cannot see a property they don't inherit, so they must not be
// restyled. A write of an inherited property (colour) still reaches them. This is the list
// scene's per-frame `style.top` write on every row, which used to style each row's whole subtree.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const ROWS = 30;

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=640, height=480"><style>
body { margin: 0; font: 12px sans-serif; }
#col { position: relative; width: 600px; height: 400px; }
.row { position: absolute; left: 0; width: 600px; height: 40px; }
.row .thumb { width: 30px; height: 30px; float: left; }
.row .text { display: inline-block; }
.row .meta { color: #666; }
</style></head><body>
<div id="col"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const ROWS = ${ROWS};
const col = document.getElementById("col") as HTMLElement;
const rows: HTMLElement[] = [];
const spans: HTMLElement[] = [];
for (let i = 0; i < ROWS; i++) {
  const row = document.createElement("div");
  row.className = "row";
  const thumb = document.createElement("div");
  thumb.className = "thumb";
  const text = document.createElement("div");
  text.className = "text";
  const b = document.createElement("b");
  b.textContent = "Row " + i;
  const sp = document.createElement("span");
  sp.textContent = "subtitle " + i;
  text.appendChild(b);
  text.appendChild(sp);
  const meta = document.createElement("div");
  meta.className = "meta";
  meta.textContent = "meta " + i;
  row.appendChild(thumb);
  row.appendChild(text);
  row.appendChild(meta);
  row.style.top = (i * 40) + "px";
  col.appendChild(row);
  rows.push(row);
  spans.push(sp);
}
let frame = 0;
function tick(): void {
  frame++;
  // A layout-only write on every row, every frame, as the list scene scrolls.
  for (let i = 0; i < ROWS; i++) rows[i].style.top = (i * 40 - frame) + "px";
  // An inherited property, written once: it has to reach the descendants.
  if (frame === 8) rows[0].style.color = "rgb(200, 0, 0)";
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
(globalThis as any).dump = () => {
  const g = (el: Element): string => getComputedStyle(el).color;
  console.log("changed " + g(spans[0]) + " unchanged " + g(spans[1]));
  console.log("top " + rows[0].style.top + " " + rows[ROWS - 1].style.top);
};
window.addEventListener("keydown", () => (globalThis as any).dump());
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-inline-style-subtree-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const steps: string[] = [];
for (let i = 1; i <= 20; i++) steps.push(`frame ${i * 16}`);
steps.push("key a");

function run(extra: Record<string, string>): { stdout: string; stderr: string } {
  const env: Record<string, string> = { ...process.env, NATIVE_STEPS: steps.join(" | "), NATIVE_FRAME_TIMES: "1", ...extra };
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  return { stdout: r.stdout, stderr: r.stderr };
}

const base = run({});
const styled: number[] = [];
for (const line of base.stderr.split("\n")) {
  const m = / styled=(\d+) laidOut=(\d+) painted=(\d+)/.exec(line);
  if (m !== null && Number(m[1]) > 0) styled.push(Number(m[1]));
}
styled.sort((a, b) => a - b);
const median = styled.length === 0 ? -1 : styled[Math.floor(styled.length / 2)];
const worst = styled.length === 0 ? -1 : styled[styled.length - 1];
// Only the ROWS elements written are styled; a row's descendants would multiply this by ~6.
check("a layout-only inline style write restyles only its element", styled.length > 0 && median <= ROWS + 6,
  `styled median=${median} worst=${worst} (rows=${ROWS})`);

// The inherited write did reach the descendant of the changed row, and not another row's.
const colors = /changed (.+?) unchanged (.+)/.exec(base.stdout);
check("an inherited inline style write still reaches descendants",
  colors !== null && colors[1].includes("200") && colors[1] !== colors[2], base.stdout.trim());

// The fast path leaves the same computed values and geometry as a full subtree restyle.
const full = run({ NATIVE_INHERITED_ONLY: "0" });
check("the styles read back the same with the fast path off", base.stdout === full.stdout && full.stdout.length > 0,
  `${base.stdout.trim()} vs ${full.stdout.trim()}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
