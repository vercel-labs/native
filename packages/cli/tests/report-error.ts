// reportError: HTML's way for a framework to hand an exception to the page. React 19's default
// onUncaughtError calls globalThis.reportError, so a missing or silent reportError turns every
// render error into a blank window with exit 0. The rows check the error event Chrome fires
// (message, the thrown value itself, non-bubbling, cancelable), that window.onerror and an
// addEventListener listener both run, that preventDefault() takes the report over silently, the
// message for non-Error values, and that the console gets Chrome's line. Chrome 158 measured the
// same page: message/filename/lineno/colno ("", 0 and 0 here: the runtime has no script URLs or
// source positions), error identity, bubbles=false, cancelable=true, and the console text.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body><script>
var LOG = [];
function rec(tag, e) {
  LOG.push(tag + "|" + e.type + "|" + e.message + "|" + e.filename + "|" + e.lineno + "|" + e.colno +
    "|" + (e.error === window.__last ? "same" : e.error === undefined ? "undefined" : typeof e.error) +
    "|" + e.bubbles + "|" + e.cancelable + "|" + e.defaultPrevented);
}
window.addEventListener("error", function (e) { rec("ev", e); });
window.onerror = function (m, f, l, c, err) {
  // The receiver is the window, as a browser calls it.
  LOG.push("onerror|" + m + "|" + f + "|" + l + "|" + c + "|" + (err === window.__last ? "same" : typeof err) +
    "|this=" + (this === window));
  return false;
};
var boom = new Error("boom");
window.__last = boom;
reportError(boom);
reportError("plain string");
var obj = { code: 42 };
window.__last = obj;
reportError(obj);
reportError(42);

// preventDefault() in a capture listener takes the report over: the event still dispatches and
// nothing reaches the console.
window.addEventListener("error", function (e) {
  if (e.message === "Uncaught Error: quiet") { e.preventDefault(); LOG.push("prevented|" + e.defaultPrevented); }
}, true);
reportError(new Error("quiet"));

// ErrorEvent is a page global, as it is in a browser, not only a window property.
var made = new ErrorEvent("boom", {message: "made", cancelable: true});
LOG.push("ctor|" + (made instanceof ErrorEvent) + "|" + made.type + "|" + made.message + "|" + made.cancelable +
  "|" + (made.error === undefined));


// A React 19 root's default onUncaughtError hands the caught render error to reportError; the
// error must reach the console and the page must keep running.
function Root(render) { this.render = render; }
Root.prototype.start = function () {
  try { this.render(); } catch (e) { reportError(e); }
};
new Root(function render() { throw new Error("scheduler boom"); }).start();
LOG.push("after-start");
console.log(LOG.join("\\n"));
</script></body></html>`;

const EXPECTED = [
  "ev|error|Uncaught Error: boom||0|0|same|false|true|false",
  "onerror|Uncaught Error: boom||0|0|same|this=true",
  "ev|error|Uncaught plain string||0|0|string|false|true|false",
  "onerror|Uncaught plain string||0|0|string|this=true",
  "ev|error|Uncaught #<Object>||0|0|same|false|true|false",
  "onerror|Uncaught #<Object>||0|0|same|this=true",
  "ev|error|Uncaught 42||0|0|number|false|true|false",
  "onerror|Uncaught 42||0|0|number|this=true",
  "ev|error|Uncaught Error: quiet||0|0|object|false|true|false",
  "onerror|Uncaught Error: quiet||0|0|object|this=true",
  // The capture listener that prevents the quiet report runs last, in registration order.
  "prevented|true",
  "ctor|true|boom|made|true|true",
  "ev|error|Uncaught Error: scheduler boom||0|0|object|false|true|false",
  "onerror|Uncaught Error: scheduler boom||0|0|object|this=true",
  "after-start",
];

function buildAndRun(dir: string): { out: string; err: string; status: number | null } {
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) return { out: "", err: `build failed\n${b.stderr}`, status: b.status };
  const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 0" };
  delete env.NATIVE_SNAPSHOT;
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  return { out: r.stdout, err: r.stderr, status: r.status };
}

// rows 1-5: the reportError surface and the vendored scheduler-like root, no dependencies.
{
  const dir = mkdtempSync(join(tmpdir(), "native-report-error-"));
  writeFileSync(join(dir, "index.html"), PAGE);
  const r = buildAndRun(dir);
  if (r.status !== 0) throw new Error(`report-error: render failed\n${r.err}`);
  const got = r.out.split("\n").slice(0, -1);
  for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
  check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
  for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
    check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
  }
  check("the scheduler's error reaches stderr as Chrome writes it",
    r.err.includes("Uncaught Error: scheduler boom"), JSON.stringify(r.err));
  check("the first reportError reaches stderr too", r.err.includes("Uncaught Error: boom"), JSON.stringify(r.err));
  check("a prevented report prints nothing", !r.err.includes("quiet"), JSON.stringify(r.err));
}

// row 6: window.onerror's result and arguments. HTML calls the handler with the legacy five
// arguments and the window as `this`, and its `true` cancels the event, so reportError prints
// nothing. A handler that declares a single parameter is still called (the rest are ignored, as
// Chrome ignores them) without a parameter-type throw. A bare ErrorEvent's `error` is undefined,
// as Chrome 158 reports it.
const CANCEL_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body><script>
var seen = [];
window.onerror = function (message) {
  seen.push("handler|" + message + "|" + (this === window));
  return true;
};
window.addEventListener("error", function (e) { seen.push("listener|" + e.defaultPrevented); });
reportError(new Error("cancelled"));
var bare = new ErrorEvent("bare");
seen.push("bare|" + (bare.error === undefined ? "undefined" : String(bare.error)));
seen.push("after");
console.log(seen.join("\\n"));
</script></body></html>`;

{
  const dir = mkdtempSync(join(tmpdir(), "native-report-error-cancel-"));
  writeFileSync(join(dir, "index.html"), CANCEL_PAGE);
  const r = buildAndRun(dir);
  if (r.status !== 0) throw new Error(`report-error-cancel: render failed\n${r.err}`);
  const got = r.out.split("\n").slice(0, -1);
  const expected = [
    "handler|Uncaught Error: cancelled|true",
    "listener|true",
    "bare|undefined",
    "after",
  ];
  for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
  check(`onerror cancel: log lines (${expected.length})`, got.length === expected.length, `got ${got.length}`);
  for (let i = 0; i < Math.min(got.length, expected.length); i++) {
    check(expected[i], got[i] === expected[i], `got ${JSON.stringify(got[i])}`);
  }
  check("an onerror returning true cancels the console report",
    !r.err.includes("Uncaught Error: cancelled"), JSON.stringify(r.err));
}

// row 7: the real react-dom 19, whose default onUncaughtError calls reportError. The example
// workspace provides it once installed; without any installed example the row says so and skips,
// but when it is installed and the row cannot run, that is a failure, not a skip.
const root = join(import.meta.dirname, "..", "..", "..");
const examples = ["checkout", "data-table", "chat"].map((name) => join(root, "examples", name));
const installed = examples.filter((dir) => existsSync(join(dir, "node_modules", "react-dom")));
if (installed.length === 0) {
  console.log("skip react-dom not installed (no examples/*/node_modules/react-dom)");
} else {
  const example = installed[0];
  const dir = mkdtempSync(join(tmpdir(), "native-report-error-react-"));
  try {
    symlinkSync(join(example, "node_modules"), join(dir, "node_modules"));
  } catch (e) {
    console.log(`note: could not link ${example}/node_modules (${String(e)})`);
  }
  writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body><div id="root"></div><script src="app.ts"></script></body></html>`);
  writeFileSync(join(dir, "app.ts"), `import { createRoot } from "react-dom/client";
function Broken(): any { throw new Error("react render boom"); }
createRoot(document.getElementById("root")!).render(Broken());
`);
  const r = buildAndRun(dir);
  // The line is the row; the exit status is not: React hands the render error to reportError and
  // the error still escapes to the runtime, which exits as Node does for an uncaught exception.
  check("react-dom 19's default onUncaughtError prints the render error",
    r.err.includes("Uncaught Error: react render boom"),
    `status=${r.status} stderr=${JSON.stringify(r.err.slice(0, 500))}`);
}

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall reportError checks passed");
