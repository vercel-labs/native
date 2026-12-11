// A page's classic scripts share one scope, as they share the global object in a browser: a
// function the first declares is callable from the second and from the body's onload handler, a
// var one leaves is the page's, and a const another declares is visible to the first too. A
// module script keeps its own declarations, even one named the same as a classic script's. The
// statement-splitting and implicit-global cases live in classic-scripts-parsing.ts and
// classic-scripts-globals.ts; the shared page runner is classic-scripts-harness.ts.
//   npm test

import { finish, run } from "./classic-scripts/runner.ts";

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

// A handler's return value survives the script boundary: `window.onerror` is the web's legacy
// handler (five arguments, any result), so the function object's own result is what the next
// classic script and the page's module read back, as Chrome's function object keeps it.
const HANDLER_RETURN_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"></head>
<body><script>
window.onerror = function (message) { return "ret:" + message; };
</script>
<script>
console.log("script " + window.onerror("first"));
</script>
<script type="module" src="app.ts"></script>
</body></html>`;

const HANDLER_RETURN_APP = `const page: any = window;
console.log("module " + page.onerror("second"));
`;

run("inline", { "index.html": PAGE }, EXPECTED, "Uncaught Error: boom");
run("typescript", { "index.html": TS_PAGE, "lib.ts": TS_LIB, "app.ts": TS_APP }, TS_EXPECTED);

run("handler-return", { "index.html": HANDLER_RETURN_PAGE, "app.ts": HANDLER_RETURN_APP }, [
  "script ret:first",
  "module ret:second",
]);

run("bare-handlers", { "index.html": HANDLER_PAGE }, ["bare onload", "bare onresize"], "",
  "resize 200 150 | frame 1");

finish();
