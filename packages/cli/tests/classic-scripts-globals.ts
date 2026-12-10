// The lexer decisions around `/` (division after a postfix increment) and the globals a classic
// script writes without declaring: a name its own scope holds is not one of the page's, and every
// other write reaches the window. Each page is a scriptc compile; see classic-scripts-harness.ts.
//   npm test

import { finish, run } from "./classic-scripts-harness.ts";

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

finish();
