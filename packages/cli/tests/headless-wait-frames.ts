// A headless `wait <ms>` draws a frame for every 60 Hz period it covers, as a browser keeps
// drawing while time passes: a requestAnimationFrame loop goes on through the wait with the frame
// clock moving one period per frame, and timers due inside the wait still run. Headless Chrome 158
// runs a requestAnimationFrame loop 6 times while a 100 ms timer waits (timestamps about 16.7 ms
// apart); before this a wait ran timers only, and a loop stood still until the next `frame` step.
//   node tests/headless-wait-frames.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html><html><head><meta name="native-window" content="width=200, height=100"></head>
<body><p id="n">0</p><p id="t">-</p><p id="timer">-</p><script src="app.ts"></script></body></html>`;

const SCRIPT = `
const n = document.getElementById("n")!;
const t = document.getElementById("t")!;
let frames = 0;
let first = -1;
function loop(time: number): void {
  if (first < 0) first = time;
  frames++;
  n.textContent = String(frames);
  t.textContent = (time - first).toFixed(1);
  // The second frame, the wait's first, starts a 40 ms timer: it is due inside the wait whatever
  // the steps before it cost in real time.
  if (frames === 2) setTimeout(() => { document.getElementById("timer")!.textContent = "fired " + frames; }, 40);
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-wait-frames-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8", cwd: process.cwd() });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const steps = "frame 0 | print #n | wait 100 | print #n | print #t | print #timer | frame 200 | print #n | print #t";
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
const lines = r.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");

check("the frame step runs the loop once", lines[0] === "1", r.stdout);
// 100 ms is six whole 60 Hz periods: six more frames, the last at 100.0 ms of frame clock.
check("a wait of 100 ms runs six frames", lines[1] === "7", r.stdout);
check("the frame clock moves a period per frame", lines[2] === "100.0", r.stdout);
// The timer is set in the wait's first frame (the loop's second), so it fires after that frame.
// Each later frame of the wait is a timer of its own, set when the frame before it ran: the
// third frame is due 16.7 ms after the second, the fourth 33.3 ms after it, the fifth 50 ms
// after it at the earliest, past the timer's 40 ms. Timers fire in the order they are due, so the
// timer runs before the fifth frame however slowly a loaded machine runs them: the loop has drawn
// two, three or four frames. Headless Chrome 158 fires it after its fourth frame (5 of 5 runs),
// before the fifth, as this order requires.
const fired = /^fired (\d+)$/.exec(lines[3] ?? "");
check("a timer due inside the wait runs between its frames",
  fired !== null && Number(fired[1]) >= 2 && Number(fired[1]) <= 4, r.stdout);
check("a frame step after the wait goes on from the loop", lines[4] === "8" && lines[5] === "200.0", r.stdout);

process.exit(failed === 0 ? 0 : 1);
