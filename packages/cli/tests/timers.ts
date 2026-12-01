// A timer that fired must stop holding its handler: the window's timer table kept every fired
// timer's entry, and with it the handler's closure, for the life of the page. A page that
// schedules timers (a renderer schedules its work through them) grew without bound.
//   npm test
//
// The rows print the table through the headless `timers` step and read the child's RSS from
// /proc while a page schedules 200 timers a frame.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

/** Writes a page and builds it, returning the executable path. */
function build(name: string, html: string, app: string): string {
  const dir = mkdtempSync(join(tmpdir(), `native-${name}-`));
  writeFileSync(join(dir, "index.html"), html);
  writeFileSync(join(dir, "app.ts"), app);
  const exe = join(dir, "app");
  const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (built.status !== 0) {
    console.error(built.stdout + built.stderr);
    throw new Error(`the ${name} page did not build`);
  }
  return exe;
}

const PAGE = `<!doctype html>
<html><head><title>timers</title></head>
<body><div id="out"></div><script type="module" src="app.ts"></script></body></html>`;

// 2,000 timers, none cleared: when the last fires, the table must hold none.
{
  const exe = build("timers-fired", PAGE, `const out = document.getElementById("out")!;
const N = 2000;
let fired = 0;
for (let i = 0; i < N; i++) {
  window.setTimeout(() => {
    fired++;
    if (fired === N) out.textContent = "fired " + String(fired);
  }, 0);
}
`);
  const run = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: "frame 0 | wait 800 | print #out | timers" },
  });
  if (run.status !== 0) {
    console.error(run.stdout + run.stderr);
    throw new Error("the fired-timers page exited");
  }
  const printed = run.stdout.trim();
  const m = /timers (\d+)/.exec(printed);
  ok("a fired timer's entry leaves the window's timer table",
    printed.includes("fired 2000") && m !== null && m[1] === "0",
    printed === "" ? "no output" : printed);
}

// 200 timers a frame for 60 s of frames: the table and the closures behind it must not grow.
{
  const exe = build("timers-heavy", PAGE, `function draw(): void {
  for (let i = 0; i < 200; i++) window.setTimeout(() => {}, 0);
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);
`);
  const steps: string[] = [];
  for (let t = 0; t <= 60000; t += 16) steps.push(`frame ${t}`);
  const started = performance.now();
  const child = spawn(exe, [], {
    env: { ...process.env, NATIVE_STEPS: steps.join(" | ") },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const pid = child.pid;
  const samples: [number, number][] = [];
  const timer = setInterval(() => {
    if (pid === undefined) return;
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const m = /VmRSS:\s+(\d+) kB/.exec(status);
      if (m !== null) samples.push([(performance.now() - started) / 1000, Number(m[1]) / 1024]);
    } catch {
      // The process exited between ticks.
    }
  }, 100);
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  clearInterval(timer);
  const data = samples.filter(([t]) => t >= 3);
  let slope = 0;
  if (code === 0 && data.length > 4) {
    const mt = data.reduce((s, [t]) => s + t, 0) / data.length;
    const mr = data.reduce((s, [, r]) => s + r, 0) / data.length;
    let num = 0;
    let den = 0;
    for (const [t, r] of data) {
      num += (t - mt) * (r - mr);
      den += (t - mt) * (t - mt);
    }
    slope = den === 0 ? 0 : num / den;
  }
  ok("a page that schedules timers every frame is flat over 60 s",
    code === 0 && samples.length > 10 && slope < 0.1,
    code !== 0 ? `app exited ${code}` : `slope ${slope.toFixed(3)} MB/s over ${data.length} samples (want < 0.1)`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
