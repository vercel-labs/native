// The scanners that collect a classic script's declarations read a name whole, however long it is:
// the generated aliases and the declared-name set must carry the same name the script wrote.
//   npm test

import { implicitGlobals, topLevelDeclarations, windowAliases, windowVarAliases } from "../compiler/scripts.ts";

const LONG = "aFunctionNamedWithAVeryLongIdentifierForTheHarnessTest";
const LONGER = "anotherFunctionWithAnEvenLongerIdentifierNameThatRunsWellPastSixtyCharacters";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

check("the test names are longer than a sixty-character window", LONG.length + 9 > 60 && LONGER.length + 9 > 60,
  `${LONG.length}, ${LONGER.length}`);
check("a long function is a top-level declaration", topLevelDeclarations(`function ${LONG}() {}`).has(LONG));
check("a long const is a top-level declaration", topLevelDeclarations(`const ${LONG} = 1;`).has(LONG));
check("a long class is a top-level declaration", topLevelDeclarations(`class ${LONGER} {}`).has(LONGER));
check("a long async function is a top-level declaration",
  topLevelDeclarations(`async function ${LONGER}() {}`).has(LONGER));

const aliases = windowVarAliases(`function ${LONG}(a, b) { return a + b; }`);
check("a long function's alias is whole", aliases === `window.${LONG} = ${LONG};\n`, JSON.stringify(aliases));
const varAliases = windowVarAliases(`var ${LONGER} = 1;`);
check("a long var's alias is whole", varAliases === `window.${LONGER} = ${LONGER};\n`, JSON.stringify(varAliases));
const shortAliases = windowVarAliases("var abc = 1;");
check("a short name is unchanged", shortAliases === "window.abc = abc;\n", JSON.stringify(shortAliases));

// The names a classic script writes without declaring them: each one gets a module binding that is
// copied onto the window, so the write reaches the page's global. A write that a scope the write
// stands in declares reaches that declaration, and no binding is needed.
const globalsOf = (text: string): string[] => implicitGlobals(text, new Set<string>(), new Set<string>()).sort();
const hoists = (name: string, text: string, want: string[]): void => {
  const got = globalsOf(text);
  const sorted = [...want].sort();
  check(name, JSON.stringify(got) === JSON.stringify(sorted), `got ${JSON.stringify(got)}`);
};

// A parameter is the function body's own, not the whole script's: a write outside the function is
// the page's global, and a write inside it is not.
hoists("a write outside the function that declares the param is the page's global",
  "function f(container) { return container; } container = 1;", ["container"]);
hoists("a write to the function's own param is not the page's global",
  "function f(container) { container = 1; return container; }", []);
hoists("a write to another function's local is the page's global",
  "function f() { let localOnly = 1; localOnly = 2; } localOnly = 3;", ["localOnly"]);
hoists("a function's own local is not the page's global",
  "function f() { let localOnly = 1; localOnly = 2; }", []);
hoists("a write inside a function to an undeclared name is the page's global",
  "function f() { shared = 1; }", ["shared"]);

// Comments and strings are not code, and a declaration written in one declares nothing.
hoists("a comment does not declare a name", "// var container\ncontainer = 1;", ["container"]);
hoists("a string does not write a name", 'var text = "container = 1";', []);

// A `for` head writes the name it stands on, unless it declares it.
hoists("a for-of loop writes the name it stands on", "for (oneTestCase of list) {}", ["oneTestCase"]);
hoists("a for-in loop writes the name it stands on", "for (i in obj) {}", ["i"]);
hoists("a for-of loop that declares its name writes nothing", "for (const one of list) {}", []);

// The operators that assign: the prefix increments and every compound form.
hoists("a prefix increment writes its name", "++count;", ["count"]);
hoists("a prefix decrement writes its name", "--count;", ["count"]);
hoists("a postfix increment writes its name", "count++;", ["count"]);
hoists("compound assignments write their names", "mask |= 1; pow **= 2; val ??= 3; shift <<= 1; both &&= true;",
  ["mask", "pow", "val", "shift", "both"]);
hoists("an assignment after a line break writes its name", "value\r\n  = 1;", ["value"]);

// A destructuring assignment binds the names in its pattern: a shorthand entry and the value after
// a key, not the key itself.
hoists("an array destructuring assignment writes the names it binds", "[a, b] = [1, 2];", ["a", "b"]);
hoists("an object destructuring assignment writes the names it binds", "({ c, d: e } = obj);", ["c", "e"]);
hoists("an array literal that assigns nothing writes nothing", "var pair = [a, b];", []);

// A class field initializer gives the field its value in the class body; a write in a method body
// is the page's own.
hoists("a class field initializer writes nothing", "class C { count = 0; }", []);
hoists("a write in a method body is the page's global", "class C { m() { written = 1; } }", ["written"]);

// An arrow binds its identifier, in a braced body and in an expression body.
hoists("a one-identifier arrow binds its param", "x => { x = 1; };", []);
hoists("a parenthesized arrow binds its param in an expression body", "(x) => (x = 1);", []);
hoists("a param list's default writes the names it does not declare", "function f(a = (b = 1)) {}", ["b"]);

// A member write is one however the dot is spaced, and a `;` in a `for` head keeps the head's `in`
// the operator rather than a for-in.
hoists("a member write after a line break writes nothing", "obj\n  .prop = 1;", []);
hoists("an in inside a three-clause for head writes nothing", "for (let i = 0; 'k' in obj && (j = 1); i++) {}", ["j"]);

// The page's own global object carries a name the next script reaches as a bare global.
const globalAliases = windowAliases("self.subsetTestByKey = fn; globalThis.helper = 1;", new Set<string>(), new Set<string>());
check("windowAliases reads self and globalThis",
  globalAliases === "var subsetTestByKey = window.subsetTestByKey;\nvar helper = window.helper;\n",
  JSON.stringify(globalAliases));
const commentAlias = windowAliases("// window.commented = 1;\n/* window.quoted = 1; */", new Set<string>(), new Set<string>());
check("windowAliases skips a name a comment writes", commentAlias === "", JSON.stringify(commentAlias));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
