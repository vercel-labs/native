// Starting the dev command's executable, and how that launch ends. Kept apart from the dev
// command so both ways a launch can fail are exercised without a compiler: a launch can throw
// before it produces a process, and a child that cannot start or cannot be terminated reports
// `error` and never `exit`.

import type { ChildProcess } from "node:child_process";

/** The end of one launch: its exit code, and the error when it never produced a running
 *  process. */
export interface LaunchEnd {
  code: number;
  error?: unknown;
}

/** How long a relaunch waits for the old process to hand over before terminating it. */
const HAND_OVER_MS = 2000;

/** One dev session's process: the executable it runs, and the relaunch that replaces it with a
 *  newly built one. `ended` runs once when the session ends, whether the process exited, the
 *  launch threw before starting, or the child reported `error` — Node emits no `exit` for a
 *  process that never started, so a handler on `exit` alone would leave a session that never
 *  cleans up. */
export class DevSession {
  private readonly launch: () => ChildProcess;
  private readonly ended: (end: LaunchEnd) => void;
  private readonly handOverMs: number;
  /** The running process and the switch that detaches this session from it. */
  private running: { child: ChildProcess; release: () => void } | null = null;

  constructor(launch: () => ChildProcess, ended: (end: LaunchEnd) => void, handOverMs = HAND_OVER_MS) {
    this.launch = launch;
    this.ended = ended;
    this.handOverMs = handOverMs;
  }

  /** The running process, or null before the first launch and after a launch that failed. */
  get child(): ChildProcess | null {
    return this.running === null ? null : this.running.child;
  }

  /** Starts the session's first process. */
  start(): void {
    this.running = this.watch();
  }

  /** Asks the running process to hand over with `writeHandOver`, waits for it to end, and starts
   *  the replacement. A process still running after the timeout is terminated; a replacement
   *  that cannot start ends the session like any other launch. */
  relaunch(writeHandOver: () => void): void {
    const old = this.running;
    if (old === null) {
      this.start();
      return;
    }
    // The old process's end is the relaunch, not the end of the session, so its reporting is
    // switched off before the replacement takes over.
    old.release();
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      this.start();
    };
    old.child.once("exit", finish);
    // A process that fails without an exit status reports `error`; the relaunch must not wait
    // for an `exit` event that will not come.
    old.child.once("error", finish);
    // The running build watches this file; a token it hasn't seen means "save and exit".
    writeHandOver();
    setTimeout(() => {
      if (!done) old.child.kill("SIGTERM");
    }, this.handOverMs);
  }

  /** Starts one process and reports its end once, however that end arrives. */
  private watch(): { child: ChildProcess; release: () => void } | null {
    let child: ChildProcess;
    try {
      child = this.launch();
    } catch (error) {
      // A launch that threw before producing a process ends the session the way an exit does,
      // so the caller's cleanup still runs.
      this.ended({ code: 1, error });
      return null;
    }
    let reported = false;
    const report = (end: LaunchEnd): void => {
      if (reported) return;
      reported = true;
      this.ended(end);
    };
    const onError = (error: Error): void => report({ code: 1, error });
    const onExit = (code: number | null): void => report({ code: code ?? 0 });
    child.once("error", onError);
    child.once("exit", onExit);
    return {
      child,
      // Detaching leaves the process to the relaunch that switched this session off it.
      release: () => {
        reported = true;
        child.off("error", onError);
        child.off("exit", onExit);
      },
    };
  }
}
