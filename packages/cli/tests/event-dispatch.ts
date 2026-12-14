// The DOM dispatch lifecycle a page depends on: a listener that throws is reported and the ones
// after it still run, a listener removed during a dispatch no longer runs, initEvent does nothing
// while the event is being dispatched, stopPropagation() before dispatch keeps the event from every
// listener, and a dispatch at the window has the window on its composed path. An error listener
// that throws while a report is running is printed rather than reported again, so the error
// listeners hear each report — reportError() or an uncaught script error — exactly once.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=100"></head><body>
<div id="box"></div>
<script src="app.ts"></script>
<script src="crash.ts"></script>
<script src="after.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };

// A listener that throws is reported to the page, and the listeners after it still run.
const order: string[] = [];
let errorEvents = 0;
let errorMessage = "";
window.addEventListener("error", (e: Event): void => {
  errorEvents++;
  errorMessage = String((e as any).message);
  e.preventDefault();
});
const throwing = document.createElement("div");
throwing.addEventListener("boom", (): void => { order.push("first"); throw new Error("from listener"); });
throwing.addEventListener("boom", (): void => { order.push("second"); });
throwing.dispatchEvent(new Event("boom"));
log("throw order " + order.join(","));
log("throw reported " + String(errorEvents) + " " + errorMessage);

// A listener removed by an earlier listener of the same dispatch doesn't run.
const removedBox = document.createElement("div");
let secondRan = false;
const second = (): void => { secondRan = true; };
removedBox.addEventListener("go", (): void => { removedBox.removeEventListener("go", second); });
removedBox.addEventListener("go", second);
removedBox.dispatchEvent(new Event("go"));
log("removed during dispatch " + String(secondRan));

// A once listener is removed as it runs, so a dispatch it re-enters doesn't run it again.
const onceTarget = new EventTarget();
let onceRuns = 0;
onceTarget.addEventListener("tick", (): void => {
  onceRuns++;
  onceTarget.dispatchEvent(new Event("tick"));
}, { once: true });
onceTarget.dispatchEvent(new Event("tick"));
log("once re-entered " + String(onceRuns));

// A window listener removed by an earlier listener of the same dispatch doesn't run.
let windowSecondRan = false;
const windowSecond = (): void => { windowSecondRan = true; };
window.addEventListener("win", (): void => { window.removeEventListener("win", windowSecond); });
window.addEventListener("win", windowSecond);
window.dispatchEvent(new Event("win"));
log("window removed during dispatch " + String(windowSecondRan));

// A wire removal that happens while the event bubbles from the document to the window counts too.
let bubbledSecondRan = false;
const bubbledSecond = (): void => { bubbledSecondRan = true; };
window.addEventListener("bubbled", bubbledSecond);
const box = document.getElementById("box") as HTMLElement;
box.addEventListener("bubbled", (): void => { window.removeEventListener("bubbled", bubbledSecond); });
box.dispatchEvent(new Event("bubbled", { bubbles: true }));
log("window removed while bubbling " + String(bubbledSecondRan));

// initEvent does nothing while the event is being dispatched.
const initializing = document.createEvent("Event");
initializing.initEvent("type", false, false);
const typeBox = document.createElement("div");
let typeSeen = "";
let bubblesSeen = "";
typeBox.addEventListener("type", (): void => {
  initializing.initEvent("changed", true, true);
  typeSeen = initializing.type;
  bubblesSeen = String(initializing.bubbles);
});
typeBox.dispatchEvent(initializing);
log("initEvent during dispatch " + typeSeen + " " + bubblesSeen);

// The type argument is required, as WebIDL says of it.
let threw = false;
try { initializing.initEvent(); } catch (e) { threw = e instanceof TypeError; }
log("initEvent without a type throws " + String(threw));

// stopPropagation() in the capture listener at the target keeps the target's bubble listener from
// running: inner invoke checks the flag before each listener list it is given.
const cancelBox = document.createElement("div");
let bubbleRan = false;
cancelBox.addEventListener("cancel", (e: Event): void => { e.stopPropagation(); }, true);
cancelBox.addEventListener("cancel", (): void => { bubbleRan = true; });
cancelBox.dispatchEvent(new MouseEvent("cancel", { bubbles: true }));
log("capture stop at target " + String(bubbleRan));

// The same, from an ancestor's capture listener: the target hears nothing.
const outer = document.createElement("div");
const inner = document.createElement("div");
outer.appendChild(inner);
document.body.appendChild(outer);
let innerRan = false;
outer.addEventListener("cancel2", (e: Event): void => { e.stopPropagation(); }, true);
inner.addEventListener("cancel2", (): void => { innerRan = true; });
inner.dispatchEvent(new MouseEvent("cancel2", { bubbles: true }));
log("capture stop on ancestor " + String(innerRan));

// stopPropagation() before dispatch keeps the event from every listener, and the dispatch that
// follows is a new one with the flags clear.
const stopped = document.createEvent("Event");
stopped.initEvent("stopped", true, false);
stopped.stopPropagation();
const stopBox = document.createElement("div");
let stopRan = false;
stopBox.addEventListener("stopped", (): void => { stopRan = true; });
stopBox.dispatchEvent(stopped);
log("stopped before dispatch " + String(stopRan) + " " + String(stopped.cancelBubble));
stopBox.dispatchEvent(stopped);
log("redispatch after stop " + String(stopRan));

const stopTarget = new EventTarget();
let stopTargetRan = false;
const stopTargetEvent = new Event("stopped");
stopTargetEvent.stopPropagation();
stopTarget.addEventListener("stopped", (): void => { stopTargetRan = true; });
stopTarget.dispatchEvent(stopTargetEvent);
log("event target stopped before dispatch " + String(stopTargetRan));

// A dispatch at the window puts the window on the composed path, and the path is empty after it.
let insidePath = -1;
let insideIsWindow = false;
window.addEventListener("path", (e: Event): void => {
  const path = e.composedPath();
  insidePath = path.length;
  insideIsWindow = path.length > 0 && path[0] === window;
});
const pathEvent = new Event("path");
window.dispatchEvent(pathEvent);
log("window composedPath " + String(insidePath) + " " + String(insideIsWindow) + " " + String(pathEvent.composedPath().length));

// An error listener that throws while the error event of a report is running is printed, not
// reported again: the listeners handling the running report would otherwise hear the error event
// of their own exception, for as long as one of them keeps throwing. Each report reaches both
// listeners once, the one that throws and the one after it.
let throwingErrorRuns = 0;
let followingErrorRuns = 0;
window.addEventListener("error", (): void => { throwingErrorRuns++; throw new Error("from error listener"); });
window.addEventListener("error", (e: Event): void => { followingErrorRuns++; e.preventDefault(); });
window.reportError(new Error("reported"));
log("error listener runs for reportError " + String(throwingErrorRuns) + " " + String(followingErrorRuns));

/** The error listeners' runs, read by the script after the one that throws uncaught. */
function errorListenerRuns(): string {
  return String(throwingErrorRuns) + " " + String(followingErrorRuns);
}
`;

/** A script that throws at its top level: the runtime reports the uncaught error, and the page's
 *  next script still runs. Its error listeners are the ones app.ts added. */
const CRASH = `
throw new Error("uncaught boom");
`;

/** The counts after the uncaught error, from the page's shared classic-script scope. */
const AFTER = `
console.log("error listener runs for uncaught error " + errorListenerRuns());
`;

const EXPECTED = [
  "throw order first,second",
  "throw reported 1 Uncaught Error: from listener",
  "removed during dispatch false",
  "once re-entered 1",
  "window removed during dispatch false",
  "window removed while bubbling false",
  "initEvent during dispatch type false",
  "initEvent without a type throws true",
  "capture stop at target false",
  "capture stop on ancestor false",
  "stopped before dispatch false false",
  "redispatch after stop true",
  "event target stopped before dispatch false",
  "window composedPath 1 true 0",
  // A report reaches each error listener once, even though the first one throws: the exception it
  // throws is printed, not dispatched to the listeners again.
  "error listener runs for reportError 1 1",
  "error listener runs for uncaught error 2 2",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-event-dispatch-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
writeFileSync(join(dir, "crash.ts"), CRASH);
writeFileSync(join(dir, "after.ts"), AFTER);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 0" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}
// The report of a throwing error listener is printed rather than dispatched again.
check("the throwing error listener is printed", r.stderr.includes("Uncaught Error: from error listener"),
  JSON.stringify(r.stderr));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
