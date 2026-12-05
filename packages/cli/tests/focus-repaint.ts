// Focusing the element that already has focus changes nothing on the page: a script that calls
// focus() on its own focused control every frame (a slider thumb following its value) must not
// repaint the page each time. Only the boxes that changed are painted, and the focus style stays.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const ROWS = 12;

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; }
#f { position: absolute; left: 30px; top: 30px; width: 100px; height: 60px; background: #ddd; }
#f:focus { outline: 4px solid rgb(0, 170, 0); }
#b { position: absolute; left: 200px; top: 40px; width: 40px; height: 40px; background: rgb(0, 0, 255); }
.row { position: absolute; left: 0; width: 400px; height: 20px; background: #eef; }
</style></head><body>
<div id="f" tabindex="0"></div>
<div id="b"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const ROWS = ${ROWS};
for (let i = 0; i < ROWS; i++) {
  const row = document.createElement("div");
  row.className = "row";
  row.style.top = (140 + i * 20) + "px";
  document.body.appendChild(row);
}
const f = document.getElementById("f") as HTMLElement;
const b = document.getElementById("b") as HTMLElement;
f.focus();
let n = 0;
function tick(): void {
  n++;
  b.style.background = n % 2 === 0 ? "rgb(255, 0, 0)" : "rgb(0, 0, 255)";
  // The focused control asks for focus again, as a slider does when its value moves.
  f.focus();
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-focus-repaint-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const STEPS = Array.from({ length: 14 }, (_, i) => `frame ${(i + 1) * 4}`).join(" | ");

function run(env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: STEPS, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// A focus that did not move asks for no paint: only the box that changed is painted.
const timed = run({ NATIVE_FRAME_TIMES: "1", NATIVE_PAINT_TRACE: "1" });
check("the run succeeds", timed.status === 0);
const lines = timed.stderr.split("\n");
// The first focus paints (the ring appears); every focus after it changes nothing.
let painted = false;
const late = [];
for (const line of lines) {
  if (line.startsWith("native: frame")) { painted = true; continue; }
  if (painted && line.includes("paintmarks")) late.push(line);
}
check("a focus that did not move asks for no paint of the page", late.length === 0,
  `${late.length} frames: ${late.slice(0, 3).join(" | ")}`);

// The focus style is still there: the ring is drawn, and the changed box keeps its own pixels.
const png = join(dir, "page.png");
const shot = run({ NATIVE_SNAPSHOT: png });
check("the snapshot run succeeds", shot.status === 0);
const img = decodePng(png);
const scale = img.w / 400;
function pixel(x: number, y: number): number[] {
  const at = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[at], img.rgba[at + 1], img.rgba[at + 2], img.rgba[at + 3]];
}
function near(at: number[], want: number[]): boolean {
  for (let k = 0; k < 3; k++) if (Math.abs(at[k] - want[k]) > 16) return false;
  return at[3] > 200;
}
check("the focus ring is painted", near(pixel(29, 60), [0, 170, 0]), `${pixel(29, 60)}`);
check("the box still shows its own colour", near(pixel(220, 60), [0, 0, 255]) || near(pixel(220, 60), [255, 0, 0]), `${pixel(220, 60)}`);
check("a row keeps its own background", near(pixel(300, 170), [238, 238, 255]), `${pixel(300, 170)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
