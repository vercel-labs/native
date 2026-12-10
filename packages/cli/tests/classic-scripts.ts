// A page's classic scripts share one scope, as they share the global object in a browser: a
// function the first declares is callable from the second and from the body's onload handler, a
// var one leaves is the page's, and a const another declares is visible to the first too. A
// module script keeps its own declarations, even one named the same as a classic script's.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; font: 13px monospace; }
</style></head>
<body onload="onLoaded()">
<div id="out"></div>
<script>
var shared = "one";
function greet(who) { return "hi " + who; }
function onLoaded() { console.log("onload " + shared + " " + second + " " + greet("all")); }
window.onerror = function () { console.log("error event"); };
</script>
<script>
const second = "two";
console.log("second " + greet("there"));
throw new Error("boom");
</script>
<script>
console.log("after throw " + shared + " " + second);
</script>
<script>
var tag = "p";
const labelled = tag + "-one";
console.log("ordered " + labelled);
</script>
<script type="module">
const shared = "module";
console.log("module " + shared);
</script>
</body></html>`;

const EXPECTED = [
  // The second script calls the first script's function.
  "second hi there",
  // Its throw is reported to the window, and the script after it still runs.
  "error event",
  "after throw one two",
  // A const's initializer runs where it is written, after the statement that gives it its input.
  "ordered p-one",
  // The module script keeps its own `shared`.
  "module module",
  // The onload handler — attached in the scripts' scope — sees a var, a const and a function.
  "onload one two hi all",
];

// Two scripts of the page's own, both TypeScript and neither with an import of its own: the
// scope they share keeps the first's interface and var, and the second's function is callable
// from the body's onload handler.
const TS_LIB = `interface Item { name: string }
function label(item: Item): string { return "item " + item.name }
var fromLib = "lib";
`;

const TS_APP = `const item: Item = { name: "box" };
console.log("app " + label(item) + " " + fromLib);
function onLoaded(): void { console.log("loaded " + label(item)); }
`;

const TS_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; font: 13px monospace; }
</style></head>
<body onload="onLoaded()">
<script src="lib.ts"></script>
<script src="app.ts"></script>
</body></html>`;

const TS_EXPECTED = [
  // The second script sees the first's function, its interface and the var it assigned.
  "app item box lib",
  "loaded item box",
];

// A classic script's bare `onload = …` and `onresize = …` are window handler properties, not
// implicit globals of the page's own; the handlers have to fire.
const HANDLER_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body><script>
onload = function () { console.log("bare onload"); };
onresize = function () { console.log("bare onresize"); };
</script></body></html>`;

// A `nomodule` script is the fallback a browser without module support runs; this runtime always
// has modules, so these never run or compile. The missing external one is skipped before its file
// is looked for, as a module-capable browser never fetches it either.
const NOMODULE_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body>
<script nomodule>
console.log("legacy inline");
</script>
<script nomodule src="missing.js"></script>
<script nomodule>throw new Error("legacy boom");</script>
<script>console.log("modern one");</script>
<script>console.log("modern two");</script>
</body></html>`;

// Minified code puts the next declarator right after a function or object expression. The split
// keeps the declaration whole, and the page still runs and prints what it declared.
const MINIFIED_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body><script>var make=Object.create||function(){return {}},label="ok",box={n:41};console.log("minified "+label+" "+make(null).x+" "+box.n);</script>
<script>var re=/[;{}]/g,t=\`a;\${ {b:1}.b }c}d\`,n=1;console.log("literals "+re.test("{}")+" "+t+" "+n);</script>
</body></html>`;

// A function declaration followed by an IIFE: a browser reads them as two statements, so the
// IIFE throws inside its own script's error boundary (reported, the rest of that script stops)
// and the next script still runs. Merging them would hoist the IIFE out of the boundary.
const BOUNDARY_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body onload="onLoaded()"><script>
window.onerror = function () { console.log("error event"); };
function f() {}
(function () { throw new Error("iife boom"); })();
console.log("same script after iife");
</script>
<script>
console.log("later script runs");
function onLoaded() { console.log("onload runs"); }
</script></body></html>`;

// A division inside a function body after `a++` used to open a pattern that skipped the function's
// closing brace, merging the trailing throw into the function declaration; hoisted as a
// declaration, the throw then ran outside the script's error boundary. Chrome declares the
// function, prints the call's result, reports the throw and runs the next script.
const DIVISION_ESCAPE_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body><script>
window.onerror = function () { console.log("error event"); };
function f() { var a = 1, b = 2; return a++ / b; }
console.log("declared " + f());
throw new Error("division escape");
</script>
<script>
console.log("later script runs");
</script></body></html>`;

// `a++ / b / c` is division: a postfix increment leaves a value, so the `/` does not open a
// pattern that would swallow the next statement boundary.
const DIVISION_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body><script>
var a = 1, b = 8, c = 2;
console.log("divided " + (a++ / b / c));
console.log("a is " + a);
console.log("still in script");
</script>
<script>
var d = 10, e = 2;
console.log("second " + (d-- / e));
console.log("later script runs");
</script></body></html>`;

// A classic script's undeclared writes are the page's globals, and a name a scope of its own holds
// is not one: a named function expression's name, a parenthesized target, the target of a
// parenthesized assignment or update after `else`/`do`, a loop binding an `if`/`else` body keeps,
// and the params of an expression-bodied arrow. Each write below has to reach the window, and no
// name below may be created on it by the copy-back.
const IMPLICIT_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body>
<script>
(function namedExpression() {});
namedExpression = 1;
</script>
<script>
(parenTarget) = 1;
[(nestedTarget)] = [2];
</script>
<script>
if (window.missingFlag) {} else (parenElse) = 1;
do (parenDo) = 1; while (false);
(parenPlus) = 1;
(parenPlus) += 2;
(parenPrefix) = 1;
++(parenPrefix);
</script>
<script>
window.holder = { count: 41 };
</script>
<script>
++holder.count;
--holder.count;
</script>
<script>
const arrowBody = (x) => (x + 0, x = 1);
window.arrowResult = arrowBody(5);
</script>
<script>
for (let item of [1]) if (item) item = 1; else { item = 2; }
</script>
<script>
console.log("named expression " + window.namedExpression);
console.log("parenthesized " + window.parenTarget + " " + window.nestedTarget);
console.log("parenthesized statements " + window.parenElse + " " + window.parenDo + " " +
  window.parenPlus + " " + window.parenPrefix);
console.log("prefix member " + window.holder.count);
console.log("unbraced else " + ("item" in window));
console.log("arrow body " + window.arrowResult + " " + ("x" in window));
</script>
</body></html>`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** Builds a page directory and runs it one frame, checking its log lines. */
function run(name: string, files: Record<string, string>, expected: string[], stderrHas = "",
  steps: string = "frame 1"): void {
  const dir = mkdtempSync(join(tmpdir(), `native-classic-scripts-${name}-`));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  const exe = join(dir, "app");
  const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (build.status !== 0) throw new Error(`${name}: build failed\n${build.stderr}`);
  const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: steps };
  delete env.NATIVE_SNAPSHOT;
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`${name}: render failed\n${r.stderr}`);
  const got = r.stdout.split("\n").slice(0, -1);
  for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
  if (stderrHas !== "") check(`${name}: the throw reaches the console`, r.stderr.includes(stderrHas), JSON.stringify(r.stderr));
  check(`${name}: log lines (${expected.length})`, got.length === expected.length, `got ${got.length}`);
  for (let i = 0; i < Math.min(got.length, expected.length); i++) {
    check(`${name}: ${expected[i]}`, got[i] === expected[i], `got ${JSON.stringify(got[i])}`);
  }
}

run("inline", { "index.html": PAGE }, EXPECTED, "Uncaught boom");
run("typescript", { "index.html": TS_PAGE, "lib.ts": TS_LIB, "app.ts": TS_APP }, TS_EXPECTED);

run("bare-handlers", { "index.html": HANDLER_PAGE }, ["bare onload", "bare onresize"], "",
  "resize 200 150 | frame 1");

run("nomodule", { "index.html": NOMODULE_PAGE }, ["modern one", "modern two"]);

run("minified", { "index.html": MINIFIED_PAGE }, [
  "minified ok undefined 41",
  "literals true a;1c}d 1",
]);

run("boundary", { "index.html": BOUNDARY_PAGE }, [
  "error event",
  "later script runs",
  "onload runs",
], "iife boom");

run("division", { "index.html": DIVISION_PAGE }, [
  "divided 0.0625",
  "a is 2",
  "still in script",
  "second 5",
  "later script runs",
]);

run("division-escape", { "index.html": DIVISION_ESCAPE_PAGE }, [
  "declared 0.5",
  "error event",
  "later script runs",
], "division escape");

run("implicit-globals", { "index.html": IMPLICIT_PAGE }, [
  "named expression 1",
  "parenthesized 1 2",
  "parenthesized statements 1 1 3 2",
  "prefix member 41",
  "unbraced else false",
  "arrow body 1 false",
]);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
