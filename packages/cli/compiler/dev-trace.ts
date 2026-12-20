// The stage log of a dev reload. NATIVE_DEV_TRACE prints when each stage of a queued reload ran,
// timed from the edit that queued it, so a first edit that never applied says where it stopped.
// A reload still queued after ten seconds says so even without the variable: that case is
// launch-visible, and the loaded machine it happened on is not one a quiet machine reproduces.

/** How long a queued reload may go unfinished before its stall line prints. */
export const RELOAD_STALL_MS = 10_000;

/** Where a trace or stall line goes: the dev command's own output. */
export type Say = (line: string) => void;

/**
 * The stage log a queued reload prints when NATIVE_DEV_TRACE is set: one line per stage, with
 * the elapsed ms since the edit that queued the reload. Without the variable it says nothing.
 */
export function reloadTracer(env: NodeJS.ProcessEnv, say: Say): (stage: string, queuedAt: number) => void {
  if (env["NATIVE_DEV_TRACE"] !== "1") return () => {};
  return (stage: string, queuedAt: number): void => {
    say(`dev trace: ${stage} ${Math.round(performance.now() - queuedAt)}ms`);
  };
}

/**
 * Arms the stall line for a reload queued at `queuedAt`, and answers the timer the caller
 * clears when the reload finishes. This line prints with or without NATIVE_DEV_TRACE.
 */
export function reloadStallWatchdog(queuedAt: number, say: Say, ms: number = RELOAD_STALL_MS): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    say(`stall: a reload has been queued for ${Math.round((performance.now() - queuedAt) / 1000)} s without finishing`);
  }, ms);
  timer.unref();
  return timer;
}
