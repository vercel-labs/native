// How a page's inline script text is split into statements: a `nomodule` script never runs, a
// minified one keeps its declarations whole, and a statement boundary between a function
// declaration and an IIFE is kept. Each page is a scriptc compile; see classic-scripts-harness.ts.
//   npm test

import { finish, run } from "./classic-scripts-harness.ts";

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

finish();
