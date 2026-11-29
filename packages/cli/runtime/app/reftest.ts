// A reftest page's ready state: its scripts run, then its load events fire, then the page is given
// the event loop until it takes the `reftest-wait` class off the root element, as WPT's runner
// does before it takes the screenshot.

import { setClock } from "../animation.ts";
import { currentPage } from "./page-clock.ts";
import { document } from "../dom.ts";
import { dispatchLoad, dispatchTestRendered, runFrameCallbacks, window } from "../window.ts";
import { frame } from "./mount.ts";

/** How long a page may hold the screenshot back, in ms. WPT's own runner waits five seconds. */
const WAIT_LIMIT = 5000;
/** How long a testharness page has to report its results. A page with dozens of tests, each with
 *  its own style work, reports well after the page itself settles; five seconds cut it off. */
const TESTS_LIMIT = 30000;
/** A guard against a page that reschedules a frame forever without ever clearing the class. */
const MAX_ROUNDS = 1000;

/**
 * The clock a settling frame shows. The engine's clock starts at zero for each page, while
 * performance.now() counts the runner's own uptime, and a batch has been up for minutes by the
 * time its later pages settle; the first frame of a page takes that moment as the origin, so a
 * page starts at zero as a browser's timeline does.
 */
let clockOrigin = 0;
let clockPage = -1;
function settleTime(): number {
  const t = performance.now();
  // The clock starts at zero for each page, so the first frame of a page takes that moment as the
  // origin and every later frame is measured from it.
  const page = currentPage();
  if (page !== clockPage) {
    clockPage = page;
    clockOrigin = t;
  }
  return t - clockOrigin;
}

function nextTask(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(() => resolve(), 1));
}

/**
 * Fires the page's load events and then lets timers, promises and animation frames run, laying out
 * after each round, until the root element's `reftest-wait` class is gone. A page that never
 * removes it runs out of time: it returns false, and the page is reported as a failure rather than
 * compared, as WPT's own runner does when a reftest never becomes ready.
 */
export async function settlePage(): Promise<boolean> {
  const root = document.documentElement;
  // A load listener sees a laid-out page, as it does in a browser.
  frame();
  dispatchLoad();
  // One task and one frame even without reftest-wait: a task the page scheduled at load has run by
  // the time a browser paints, and its change is in the snapshot.
  const first = settleTime();
  setClock(first);
  runFrameCallbacks(first);
  frame();
  await nextTask();
  // A rendered frame has gone by, as WPT gives a page before it says this: a test that starts a
  // transition from the painted state depends on it. Then the page may remove reftest-wait.
  dispatchTestRendered();
  const deadline = Date.now() + WAIT_LIMIT;
  let rounds = 0;
  while (root.classList.contains("reftest-wait") && rounds < MAX_ROUNDS && Date.now() < deadline) {
    const t = settleTime();
    setClock(t);
    runFrameCallbacks(t);
    frame();
    await nextTask();
    rounds++;
  }
  // The final state's frame: the task that removed the class may also have changed the page.
  const last = settleTime();
  setClock(last);
  runFrameCallbacks(last);
  frame();
  return !root.classList.contains("reftest-wait");
}

/**
 * Waits for a testharness page's tests: fires the page's load events, then gives the event loop
 * time until the API leaves its outcome on `window.__nativeTestharness`, or five seconds pass.
 * Returns that JSON, or "" when the page never produced one.
 */
export async function settleTests(): Promise<string> {
  frame();
  dispatchLoad();
  const first = settleTime();
  setClock(first);
  runFrameCallbacks(first);
  frame();
  await nextTask();
  const deadline = Date.now() + TESTS_LIMIT;
  while (Date.now() < deadline) {
    const result = (window as unknown as { __nativeTestharness?: string }).__nativeTestharness;
    if (result !== undefined) return result;
    // The clock keeps moving for the test's whole life, so a run that starts mid-test and an
    // animation still going when the page settled both end, as they would in a browser.
    const t = settleTime();
    setClock(t);
    runFrameCallbacks(t);
    frame();
    await nextTask();
  }
  // A page that never reports is named by the tests it is still waiting on, when the harness can
  // say: a silent "no result" hides which promise never settled.
  const stuck = (window as unknown as { __nativePendingTests?: () => string }).__nativePendingTests;
  const waiting = typeof stuck === "function" ? stuck() : "";
  if (waiting !== "") return JSON.stringify({ status: 1, message: "tests still waiting: " + waiting, tests: [] });
  return "";
}
