// A timer that fired must stop holding its handler: the window's timer table kept every fired
// timer's entry, and with it the handler's closure, for the life of the page. A page that
// schedules timers (a renderer schedules its work through them) grew without bound.
//   npm test
//
// The rows print the table through the headless `timers` step and watch the child's resident memory
// while a page schedules 200 timers a frame: /proc on Linux, `ps` on macOS, and the working set on
// Windows.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

/** A running process's resident set size in MB, or null where the platform can't report it. */
function rssMb(pid: number): number | null {
  // Linux reports it in the process's status file, in kB.
  try {
    const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    if (m !== null) return Number(m[1]) / 1024;
  } catch {
    // Not Linux, or the process exited between ticks.
  }
  if (process.platform === "win32") {
    // The working set, in bytes.
    const out = spawnSync("powershell", ["-NoProfile", "-Command",
      `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: "utf8" });
    const bytes = Number(String(out.stdout).trim());
    return out.status === 0 && Number.isFinite(bytes) && bytes > 0 ? bytes / (1024 * 1024) : null;
  }
  // macOS and the other Unixes have ps, whose rss field is kB on both Linux and macOS.
  const out = spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
  const kb = Number(String(out.stdout).trim());
  return out.status === 0 && Number.isFinite(kb) && kb > 0 ? kb / 1024 : null;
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
  // A platform with no way to read a running process's resident memory skips this row and says so,
  // rather than failing on a sampler it cannot have.
  if (rssMb(process.pid) === null) {
    console.log(`ok   skipped: no way to read a running process's resident memory on ${process.platform}`);
  } else {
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
      const rss = rssMb(pid);
      if (rss !== null) samples.push([(performance.now() - started) / 1000, rss]);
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
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
