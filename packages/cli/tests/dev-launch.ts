// The dev command's launch supervision: how the end of a launch is reported, so a session that
// ends runs its cleanup and a relaunch that cannot start does not leave the hand-over behind.
// Node reports a launch that never produced a process with `error` alone — no `exit` — and a
// launch can also throw before it returns a child.
//
//   node tests/dev-launch.ts

import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevSession } from "../compiler/dev-launch.ts";
import type { LaunchEnd } from "../compiler/dev-launch.ts";
import { removeDevState, writeDevState } from "../shared/dev-state.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** A stand-in for a spawned process: only the events and calls the session uses. */
type FakeChild = EventEmitter & { killed: string[]; kill(signal?: string): boolean };

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.killed = [];
  child.kill = (signal?: string): boolean => {
    child.killed.push(signal ?? "SIGTERM");
    return true;
  };
  return child;
}

const asProcess = (child: EventEmitter): ChildProcess => child as unknown as ChildProcess;
const reason = (end: LaunchEnd): string => (end.error instanceof Error ? end.error.message : String(end.error));

// --- A process that exits ends the session once ---------------------------------------------

{
  const ends: LaunchEnd[] = [];
  const child = fakeChild();
  const session = new DevSession(() => asProcess(child), (end) => ends.push(end), 20);
  session.start();
  check("the session runs the process it started", session.child === asProcess(child));
  child.emit("exit", 3);
  check("the exit ends the session with its code", ends.length === 1 && ends[0].code === 3 && ends[0].error === undefined, JSON.stringify(ends));
  child.emit("error", new Error("reported after the exit"));
  check("a report after the end is ignored", ends.length === 1, String(ends.length));
}

// --- A child that reports `error` and never `exit` ------------------------------------------

{
  const ends: LaunchEnd[] = [];
  const child = fakeChild();
  const session = new DevSession(() => asProcess(child), (end) => ends.push(end), 20);
  session.start();
  child.emit("error", new Error("spawn ENOENT"));
  check("the child's error ends the session", ends.length === 1 && ends[0].code === 1 && reason(ends[0]).includes("ENOENT"), JSON.stringify(ends));
  child.emit("exit", 0);
  check("the end after an error is ignored", ends.length === 1, String(ends.length));
}

// --- A launch that throws before it returns a process --------------------------------------

{
  const ends: LaunchEnd[] = [];
  const session = new DevSession(() => {
    throw new Error("spawn EACCES");
  }, (end) => ends.push(end), 20);
  session.start();
  check("a launch that throws ends the session", ends.length === 1 && ends[0].code === 1 && reason(ends[0]).includes("EACCES"), JSON.stringify(ends));
  check("a launch that threw leaves no process", session.child === null);
}

// --- A relaunch whose replacement cannot start ---------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "native-dev-launch-"));

{
  // The build directory the dev command makes before it prepares its state, and the state file
  // inside it.
  const throwingDir = join(dir, "throwing");
  mkdirSync(throwingDir);
  const stateFile = join(throwingDir, ".dev-state", "state.json");
  check("the hand-over is written before the relaunch", writeDevState(stateFile, { inputs: ["field", "kept", "0"], scroll: [], focus: "", caret: "" }));
  const old = fakeChild();
  const ends: LaunchEnd[] = [];
  let launches = 0;
  const session = new DevSession(
    () => {
      launches++;
      if (launches === 1) return asProcess(old);
      throw new Error("the replacement cannot start");
    },
    (end) => {
      ends.push(end);
      // What the dev command does when the session ends: the hand-over is not left for a later
      // process.
      removeDevState(stateFile);
    },
    20,
  );
  session.start();
  let handedOver = 0;
  // The old process saves its state and exits; the replacement is the launch that throws.
  session.relaunch(() => handedOver++);
  check("the relaunch asks the old process to hand over", handedOver === 1);
  old.emit("exit", 0);
  check("a replacement that cannot start ends the session", ends.length === 1 && ends[0].code === 1 && reason(ends[0]).includes("cannot start"), JSON.stringify(ends));
  check("the failed relaunch removed the hand-over", !existsSync(stateFile));
  check("the failed relaunch leaves no process", session.child === null);
}

// --- A relaunch whose replacement reports `error` without `exit` ---------------------------

{
  const erroringDir = join(dir, "erroring");
  mkdirSync(erroringDir);
  const stateFile = join(erroringDir, ".dev-state", "state.json");
  check("the hand-over is written before the second relaunch", writeDevState(stateFile, { inputs: [], scroll: [], focus: "", caret: "" }));
  const old = fakeChild();
  const replacement = fakeChild();
  const ends: LaunchEnd[] = [];
  let launches = 0;
  const session = new DevSession(
    () => {
      launches++;
      return asProcess(launches === 1 ? old : replacement);
    },
    (end) => {
      ends.push(end);
      removeDevState(stateFile);
    },
    20,
  );
  session.start();
  session.relaunch(() => {});
  old.emit("exit", 0);
  check("the replacement is the session's process", session.child === asProcess(replacement) && launches === 2);
  replacement.emit("error", new Error("spawn ENOENT"));
  check("a replacement's error ends the session", ends.length === 1 && ends[0].code === 1 && reason(ends[0]).includes("ENOENT"), JSON.stringify(ends));
  check("the replacement's error removed the hand-over", !existsSync(stateFile));
}

// --- A relaunch whose old process dies without an exit status ------------------------------

{
  const old = fakeChild();
  const replacement = fakeChild();
  const ends: LaunchEnd[] = [];
  let launches = 0;
  const session = new DevSession(
    () => {
      launches++;
      return asProcess(launches === 1 ? old : replacement);
    },
    (end) => ends.push(end),
    20,
  );
  session.start();
  session.relaunch(() => {});
  // A process that fails without an exit status reports only `error`; the replacement still runs.
  old.emit("error", new Error("the process failed"));
  check("an old process's error still starts the replacement", launches === 2 && session.child === asProcess(replacement));
  check("the old process's error does not end the session", ends.length === 0, JSON.stringify(ends));
}

// --- A relaunch whose old process ignores the hand-over ------------------------------------

{
  const old = fakeChild();
  const replacement = fakeChild();
  const ends: LaunchEnd[] = [];
  let launches = 0;
  const session = new DevSession(
    () => {
      launches++;
      return asProcess(launches === 1 ? old : replacement);
    },
    (end) => ends.push(end),
    20,
  );
  session.start();
  session.relaunch(() => {});
  await new Promise<void>((resolve) => setTimeout(() => resolve(), 60));
  check("a process that does not hand over is terminated", old.killed.includes("SIGTERM"), JSON.stringify(old.killed));
  old.emit("exit", null);
  check("the terminated process still starts the replacement", launches === 2 && session.child === asProcess(replacement), String(launches));
}

console.log(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
