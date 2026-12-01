// The dev reload stage log: NATIVE_DEV_TRACE prints each stage with the ms since the edit, and a
// reload queued too long says so even without it.
//
//   node tests/dev-trace.ts

import { RELOAD_STALL_MS, reloadStallWatchdog, reloadTracer } from "../compiler/dev-trace.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Stages, behind NATIVE_DEV_TRACE

const quiet: string[] = [];
reloadTracer({}, (line) => quiet.push(line))("queued", performance.now());
check("the stage log says nothing without NATIVE_DEV_TRACE", quiet.length === 0, quiet.join(" | "));

const said: string[] = [];
const trace = reloadTracer({ NATIVE_DEV_TRACE: "1" }, (line) => said.push(line));
const queuedAt = performance.now();
trace("queued", queuedAt);
await sleep(25);
trace("flush-start", queuedAt);
trace("openApp", queuedAt);
const stages = said.map((line) => /^dev trace: (\S+) (\d+)ms$/.exec(line));
check("a stage prints its name and the ms since the edit",
  stages.length === 3 && stages.every((match) => match !== null), said.join(" | "));
check("the first stage is the queue, at once", stages[0]?.[1] === "queued" && Number(stages[0]?.[2]) < 25, said[0]);
check("a later stage carries the elapsed time", stages[1]?.[1] === "flush-start" && Number(stages[1]?.[2]) >= 20, said[1]);
check("every stage is timed from the same edit", Number(stages[2]?.[2] ?? -1) >= Number(stages[1]?.[2] ?? 0), said.join(" | "));

// ---------------------------------------------------------------------------
// The stall line, which prints with or without NATIVE_DEV_TRACE

const stalls: string[] = [];
const stalledAt = performance.now() - 10_000;
reloadStallWatchdog(stalledAt, (line) => stalls.push(line), 20);
await sleep(250);
check("a reload queued for ten seconds says so",
  stalls.length === 1 && /^stall: a reload has been queued for 10 s without finishing$/.test(stalls[0]),
  stalls.join(" | "));
check("the default stall time is ten seconds", RELOAD_STALL_MS === 10_000, String(RELOAD_STALL_MS));

const finished: string[] = [];
const timer = reloadStallWatchdog(performance.now(), (line) => finished.push(line), 20);
clearTimeout(timer);
await sleep(100);
check("a reload that finishes says nothing", finished.length === 0, finished.join(" | "));

process.exit(failed === 0 ? 0 : 1);
