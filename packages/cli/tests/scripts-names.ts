// The scanners that collect a classic script's declarations read a name whole, however long it is:
// the generated aliases and the declared-name set must carry the same name the script wrote.
//   npm test

import { implicitGlobals, inPlaceNames, topLevelDeclarations, windowAliases, windowVarAliases } from "../compiler/scripts.ts";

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
// A pattern with an element it cannot parse declares none of the others: the nested rest target is
// invalid, so the declaration keeps its place instead of being read as bindings of the rest.
check("inPlaceNames fails closed on an invalid nested rest",
  inPlaceNames("const [[first, ...[rest]], sibling] = makePair();") === null);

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
hoists("a for-of source expression's assignment is the page's global",
  "for (const one of (list = make())) {}", ["list"]);
hoists("a for-in source expression's assignment is the page's global",
  "for (const one in (obj = make())) {}", ["obj"]);
hoists("a for-of binding default's assignment is the page's global",
  "for (const { one = (two = 1) } of list) {}", ["two"]);
hoists("a write to a for-of binding in its body is not the page's global",
  "for (const { one } of list) { one = 1; }", []);
// A `let`/`const` loop binding covers the body only, and the head's own declaration is not read
// again as a declarator list: the source's commas are the expression's.
hoists("a let loop binding does not hide the source expression's assignment",
  "for (let item in {}, rhsGlobal = {}) {} item = 1;", ["item", "rhsGlobal"]);
hoists("a let loop binding covers its body but not the code after the loop",
  "for (let item of items) { item = 1; } after = 1;", ["after"]);
// A loop target may spell `of`, and a pattern may mix a member expression with a bare target.
hoists("a loop target that spells of is the target", "for (of in source) {}", ["of"]);
hoists("a declared loop target that spells of is the target", "for (let of of rows) { of = 1; }", []);
hoists("a single-statement loop's binding covers an if block", "for (let item of items) if (ok) { noop(); item = 1; }", []);
hoists("a loop binding ends with the if block of a single-statement body",
  "for (let item of items) if (ok) { noop(); item = 1; } item = 2;", ["item"]);
hoists("an if/else block continues the single-statement loop body",
  "for (let item of items) if (ok) { item = 1; } else { item = 2; } item = 3;", ["item"]);
hoists("a loop declaration needs no space before its pattern", "for (const[k] of rows) {} k = 1;", ["k"]);
hoists("a member entry in a loop pattern leaves the bare target written",
  "for ([sink.value, bareTarget] of rows) {}", ["bareTarget"]);

// Only a plain `=` makes an undeclared name the page's global. An update (`++`/`--`) and a compound
// assignment (`+=`, `*=`, `<<=`, …) read the target before writing it, so a browser throws a
// ReferenceError for an undeclared name; declaring it would turn that error into a silent write.
hoists("a prefix increment declares nothing", "++count;", []);
hoists("a prefix decrement declares nothing", "--count;", []);
hoists("a postfix increment declares nothing", "count++;", []);
hoists("a postfix decrement declares nothing", "count--;", []);
hoists("an addition assignment declares nothing", "x += 1;", []);
hoists("compound assignments declare nothing",
  "mask |= 1; pow **= 2; shift <<= 1; sum += 1; prod *= 2; quot /= 2; rem %= 2; bits &= 1; flip ^= 1; " +
  "right >>= 1; zero >>>= 1; diff -= 1;", []);
hoists("an update of a name a plain write creates declares it once", "count = 0; count++; count += 1;", ["count"]);
// A logical assignment reads its target before it writes, and writes only on the path that does not
// short-circuit, so V8 throws a ReferenceError for an undeclared name instead of creating the
// page's global: the scan counts no write for `&&=`, `||=` or `??=`.
hoists("a logical or assignment declares nothing", "unset ||= 1;", []);
hoists("a logical and assignment declares nothing", "unset &&= 1;", []);
hoists("a nullish assignment declares nothing", "unset ??= 1;", []);
hoists("an assignment after a line break writes its name", "value\r\n  = 1;", ["value"]);

// A destructuring assignment binds the names in its pattern: a shorthand entry and the value after
// a key, not the key itself.
hoists("an array destructuring assignment writes the names it binds", "[a, b] = [1, 2];", ["a", "b"]);
hoists("an object destructuring assignment writes the names it binds", "({ c, d: e } = obj);", ["c", "e"]);
hoists("an array literal that assigns nothing writes nothing", "var pair = [a, b];", []);
// An array pattern in expression position is a destructuring assignment too, so the names it binds
// are the page's; a member bracket after a completed value is not.
hoists("an array pattern in an assignment's value writes its names", "zzA = [zzB] = zzList;", ["zzA", "zzB"]);
hoists("an array pattern after a return writes its names", "function f() { return [zzB] = zzList; }", ["zzB"]);
hoists("an array pattern as a call argument writes its names", "noop([zzB] = zzList);", ["zzB"]);
hoists("a member index in an assignment's value writes nothing", "zzA = zzList[0] = 1;", ["zzA"]);

// A `[` where a statement may begin begins an array destructuring assignment, so a braceless control
// body or a bracket after a block still writes the names its pattern binds; a bracket that follows a
// completed value indexes a member and writes nothing.
hoists("an array pattern as an if body writes its names", "if (true) [zzA] = [1];", ["zzA"]);
hoists("an array pattern after an if body writes its names", "if (zzB) {} [zzA] = [1];", ["zzA"]);
hoists("an array pattern as a while body writes its names", "while (zzB) [zzA] = [1];", ["zzA"]);
hoists("an array pattern as a for body writes its names",
  "for (let i = 0; i < 1; i++) [zzA] = [1];", ["zzA"]);
hoists("an array pattern as a with body writes its names", "with (zzB) [zzA] = [1];", ["zzA"]);
hoists("an array pattern after a bare block writes its names", "{ noop(); } [zzA] = [1];", ["zzA"]);
hoists("an array pattern in an else arm writes its names", "if (zzB) {} else [zzA] = [1];", ["zzA"]);
hoists("an array pattern as a do body writes its names", "do [zzA] = [1]; while (false);", ["zzA"]);
hoists("an array pattern under a label writes its names", "zzLabel: [zzA] = [1];", ["zzA"]);
hoists("an array pattern after a semicolon writes its names", "noop(); [zzA] = [1];", ["zzA"]);
hoists("an object pattern as a parenthesized if body writes its names", "if (zzB) ({ zzA } = zzObj);", ["zzA"]);
hoists("an object pattern in a parenthesized else arm writes its names",
  "if (zzB) {} else ({ zzA } = zzObj);", ["zzA"]);
hoists("a member index after a name writes nothing", "zzArr[0] = 1;", []);
hoists("a member index after a call writes nothing", "getList()[0] = 1;", []);
hoists("a member index after a parenthesized object writes nothing", "({ zzKey: 1 })[0] = 2;", []);
hoists("a member index after an object literal's brace writes nothing", "noop({}[0] = 1);", []);
hoists("a member index after an array element writes nothing", "zzArr[0][1] = 1;", []);

// A class field initializer gives the field its value in the class body. A class body is strict,
// so a write in a method body is a ReferenceError there and no page global: no binding is needed.
hoists("a class field initializer writes nothing", "class C { count = 0; }", []);
hoists("a write in a method body is strict and writes no page global", "class C { m() { written = 1; } }", []);

// An arrow binds its identifier, in a braced body and in an expression body.
hoists("a one-identifier arrow binds its param", "x => { x = 1; };", []);
hoists("a parenthesized arrow binds its param in an expression body", "(x) => (x = 1);", []);
hoists("a param list's default writes the names it does not declare", "function f(a = (b = 1)) {}", ["b"]);

// A regex literal may hold a quote or a slash in a character class; neither starts a string, so the
// code after the literal is still scanned.
hoists("a quote inside a regex literal starts no string", "var re = /['\"]/; writable = 1;", ["writable"]);
hoists("a slash inside a regex character class ends no regex", "var re = /[/'\"]/; writable = 1;", ["writable"]);
hoists("a division after a value is not a regex literal", "var half = total / 2; writable = 1;", ["writable"]);

// A destructured param and a default value with a call or an object keep the params in the body's
// scope: a write to one of them is the function's own, not the page's.
hoists("a destructured param is the function's own", "function f({ a }) { a = 1; }", []);
hoists("an array destructured param is the function's own", "function f([a]) { a = 1; }", []);
hoists("a default object literal keeps the param in the body", "function f(a = { x: 1 }) { a = 2; }", []);
hoists("a default call keeps the param in the body", "function f(a = g(1)) { a = 2; }", []);
hoists("a nested function default keeps the outer param in the body",
  "function f(a = function (x) { x = 1; }) { a = 2; }", []);
hoists("a destructured param's default writes the name it does not declare",
  "function f({ a = (b = 1) }) { a = 2; }", ["b"]);
// An expression-bodied arrow in a default ends with the param list, and a `var` declared in the
// body must not hide a write that stood in a default.
hoists("an expression-bodied arrow in a default does not cover the body",
  "function f(a = x => x) { x = 1; } a = 1;", ["a", "x"]);
hoists("an arrow body after a param default's arrow is the page's global",
  "(a = x => x) => (x = 1);", ["x"]);
hoists("a var in the body does not hide a default's write",
  "function f(a = (escapedDefault = 1)) { var escapedDefault; }", ["escapedDefault"]);

// A `/` after a value divides: a property name that spells a keyword, a postfix increment, and a
// control head are not the tokens that allow a regex there.
hoists("a division after a property named of is not a regex",
  "obj.of / (divided = 2) / 3;", ["divided"]);
hoists("a comment between a dot and a property name still divides",
  "obj. /* comment */ of / (divided = 2) / 3;", ["divided"]);
hoists("a division after a postfix increment leaves the rest of the line code",
  "counter++ / 2; afterPostfix = 1;", ["afterPostfix"]);
// A regex after a comparison or a control head is a regex: its quotes open no string.
hoists("a regex after a comparison keeps the code after it",
  "n > /'/.source.length; afterCompare = 1;", ["afterCompare"]);
hoists("a regex after a control head keeps the code after it",
  "if (ok) /'/.test(s); afterHead = 1;", ["afterHead"]);

// A member write is one however the dot is spaced, and a `;` in a `for` head keeps the head's `in`
// the operator rather than a for-in.
hoists("a member write after a line break writes nothing", "obj\n  .prop = 1;", []);
hoists("an in inside a three-clause for head writes nothing", "for (let i = 0; 'k' in obj && (j = 1); i++) {}", ["j"]);

// A class static block is a `var` scope of its own: the name it declares is the block's, so a
// write to that name after the class is the page's global.
hoists("a class static block's var does not cover a write after the class",
  "class Block { static { var blockScoped = 1; } } blockScoped = 3;", ["blockScoped"]);
hoists("a write to a class static block's var inside the block writes the block's name",
  "class Block { static { var blockScoped = 1; blockScoped = 2; } }", []);
// A static block is strict like the rest of its class body, so the write throws rather than
// making a page global.
hoists("a write in a class static block to a name it does not declare writes no page global",
  "class Block { static { openedInBlock = 1; } }", []);

// A named function or class expression binds its name in its own body, not where the expression
// stands: a write to the name outside is the page's global.
hoists("a named function expression's name does not cover a write after it",
  "(function zzAlpha() {}); zzAlpha = 1;", ["zzAlpha"]);
hoists("a write to a named function expression's own name is the body's",
  "(function zzAlpha() { zzAlpha = 1; });", []);
hoists("a named class expression's name does not cover a write after it",
  "(class ZzBeta {}); ZzBeta = 1;", ["ZzBeta"]);
hoists("a write to a named class expression's own name is the body's",
  "(class ZzBeta { m() { ZzBeta = 1; } });", []);
hoists("a function declaration still binds its name where it stands",
  "function zzAlpha() {} zzAlpha = 1;", []);

// A parenthesized target writes the names it holds, as the target without its parens would.
hoists("a parenthesized assignment target writes its name", "(zzAlpha) = 1;", ["zzAlpha"]);
hoists("a nested parenthesized assignment target writes its name", "((zzAlpha)) = 1;", ["zzAlpha"]);
hoists("a parenthesized entry in an array pattern writes its name", "[(zzAlpha), zzBeta] = [1, 2];", ["zzAlpha", "zzBeta"]);
hoists("a parenthesized for-of target writes its name", "for ((zzAlpha) of rows) {}", ["zzAlpha"]);
hoists("a parenthesized for-in target writes its name", "for ((zzAlpha) in rows) {}", ["zzAlpha"]);
hoists("a parenthesized member target writes nothing", "(zzAlpha.count) = 1;", []);
hoists("a parenthesized target after a control head writes its name", "if (ok) (zzAlpha) = 1;", ["zzAlpha"]);

// A prefix update of a member writes the member, not a global of the name before the dot.
hoists("a prefix increment of a member writes nothing", "++holder.count;", []);
hoists("a prefix decrement of a computed member writes nothing", "--holder[key];", []);
hoists("a prefix increment of a name declares nothing", "++holder;", []);

// A single-statement loop body that is an `if` keeps its binding through the `else` arm.
hoists("a loop binding covers the else arm of an unbraced if",
  "for (let item of items) if (ok) item = 1; else { item = 2; }", []);
hoists("a loop binding covers the else arm of an unbraced if/else chain",
  "for (let item of items) if (ok) item = 1; else if (other) item = 2; else item = 3;", []);
hoists("a loop binding still ends after the whole if/else statement",
  "for (let item of items) if (ok) item = 1; else item = 2; item = 3;", ["item"]);

// A comma or a bracket inside a call or an array an expression-bodied arrow holds is part of the
// body, so the params stay in scope across it.
hoists("a comma inside a call in an arrow body keeps the params",
  "(x) => (log(x), x = 1);", []);
hoists("a comma inside an array in an arrow body keeps the params",
  "(x) => [x, x = 1];", []);
hoists("a comma inside a nested call in an arrow body keeps the params",
  "(x) => f(g(1), x = 1);", []);
hoists("an object an arrow body returns keeps the params",
  "(x) => ({ kept: x, written: x = 1 });", []);
hoists("an arrow body still ends at the comma that follows it",
  "call((x) => (log(x), x = 1), 2);", []);
hoists("an arrow body still ends at the statement's semicolon",
  "(x) => (x = 1); afterArrow = 1;", ["afterArrow"]);

// A closer belongs to the expression it closes: the `)` of a call or the `]` of a member in an
// arrow's expression body shuts that operand and not the body that holds it.
hoists("a call operand closing before a local write keeps the params",
  "(zzParam) => f(1) + (zzParam = 2);", []);
hoists("a member operand closing before a local write keeps the params",
  "(zzParam) => [1][0] + (zzParam = 2);", []);
hoists("an array operand closing before a local write keeps the params",
  "(x) => [x, 1].length + (x = 2);", []);
hoists("a write to the same param after the arrow is the page's",
  "(zzParam) => f(1) + (zzParam = 2); zzParam = 3;", ["zzParam"]);
hoists("a write to the same param after the arrow's body is the page's",
  "(zzParam) => f(1) + 1; zzParam = 3;", ["zzParam"]);

// A ternary's `:` ends the bodies its `?` opened in the consequent, and no body that stood before.
hoists("a ternary alternate ends an inner arrow",
  "(outer) => flag ? zzInner => zzInner : (zzInner = 2);", ["zzInner"]);
hoists("a ternary alternate keeps the outer arrow's params",
  "(outer) => flag ? (x) => x : (outer = 2);", []);
hoists("a ternary consequent writes the outer arrow's param",
  "(outer) => flag ? (outer = 1) : 0;", []);

// A class expression's name waits for its own body, through a heritage expression's calls and
// through a class nested in that heritage.
hoists("a class heritage call leaves the class name to its body",
  "const C = class ZzName extends mixin(Base) { m() { ZzName = 1; } };", []);
hoists("a class heritage call leaves the class name out of the page",
  "const C = class ZzName extends mixin(Base) { m() {} }; ZzName = 1;", ["ZzName"]);
hoists("a class nested in a heritage keeps both names in their bodies",
  "const C = class ZzOuter extends (class ZzInner { m() { ZzInner = 1; } }) { n() { ZzOuter = 2; } };", []);

// A same-line `async` modifies the `function` that follows, and the token before the modifier is
// the one that says whether that function declares.
hoists("an async function expression's name is not a declaration",
  "const f = async function zzName() {}; zzName = 1;", ["zzName"]);
hoists("a starred async function expression's name is not a declaration",
  "const f = async function* zzName() {}; zzName = 1;", ["zzName"]);
hoists("an async function declaration still binds its name", "async function zzName() {} zzName = 1;", []);

// A statement keyword before a parenthesized target does not make it a call's argument.
hoists("a parenthesized target after else writes its name", "if (ok) {} else (zzTarget) = 1;", ["zzTarget"]);
hoists("a parenthesized target after do writes its name", "do (zzTarget) = 1; while (false);", ["zzTarget"]);
hoists("a parenthesized compound assignment declares nothing", "(zzTarget) += 1;", []);
hoists("a parenthesized logical assignment declares nothing", "(zzTarget) ??= 1;", []);
hoists("a parenthesized prefix update declares nothing", "++(zzTarget);", []);
hoists("a parenthesized postfix update declares nothing", "(zzTarget)--;", []);
hoists("a parenthesized argument of a call is not a target", "obj(zzTarget) = 1;", []);

// The paren peel matches the enclosing pairs in one pass, whatever their depth.
hoists("a deeply parenthesized target writes its name", "(((((zzAlpha))))) = 1;", ["zzAlpha"]);
hoists("a deeply parenthesized entry writes its name", "[[[[(zzAlpha)]]]] = [[[[1]]]];", ["zzAlpha"]);
hoists("a deeply parenthesized group that closes early names nothing", "((((a)) + b)) = 1;", []);
hoists("a parenthesized entry with a default inside writes its name", "[((zzAlpha) = 1)] = [];", ["zzAlpha"]);

// A prefix update of a call's member writes the member, not the name it calls.
hoists("a prefix increment of a call's member writes nothing", "++zzHolder().value;", []);

// A block inside an unbraced loop body is not the body's end.
hoists("an unbraced if arm holding a function expression keeps the loop binding",
  "for (let item of items) if (ok) f(function () {}); else { item = 2; }", []);
hoists("an unbraced if arm assigning a function expression keeps the loop binding",
  "for (let item of items) if (ok) item = function () {}; else { item = 2; }", []);
hoists("an unbraced if arm assigning an object literal keeps the loop binding",
  "for (let item of items) if (ok) item = { a: 1 }; else { item = 2; }", []);
// A `while` after the loop body is a statement of its own, not the `while` of a `do`: the binding
// ends with the body, and the `while` condition is the page's.
hoists("an independent while after an unbraced if/else body writes the page's global",
  "for (let item of [1]) if (true) item = 1; else { item = 2; } while (item = 0) {}", ["item"]);
hoists("an independent while after a function expression arm writes the page's global",
  "for (let item of [1]) if (true) item = function () {}; else { item = 2; } while (item = 0) {}", ["item"]);
// A do-while's `while` continues the statement the loop body holds, so the binding stays open.
hoists("a do-while statement body keeps the loop binding through its while",
  "for (let item of [1]) do item = 1; while (item = 0);", []);
hoists("a do-while block body keeps the loop binding through its while",
  "for (let item of [1]) do { item = 1; } while (item = 0);", []);
hoists("a do-while body still ends the loop binding after its while",
  "for (let item of [1]) do item = 1; while (other); item = 2;", ["item"]);

// A parenthesized update rejects a call suffix: the group is a callee, and the member written
// belongs to the call's result.
hoists("a parenthesized prefix update of a call's member writes nothing", "++(zzHolder)().value;", []);
hoists("a parenthesized prefix update of a member writes nothing", "++(zzHolder).value;", []);
// A postfix `++` cannot cross a line terminator, so the one after the break is a prefix update,
// which declares nothing either.
hoists("a prefix update after a line break declares nothing", "f(zzArg)\n++zzTarget;", []);
hoists("a postfix update of a call's result writes nothing", "f(zzArg)++;", []);

// An object or function operand's `}` ends that operand, not the expression-bodied arrow holding
// it, so the params stay in scope through the rest of the body.
hoists("an object operand closing before a local write keeps the arrow's params",
  "(x) => typeof { a: 1 } + (x = 1);", []);
hoists("a function operand closing before a local write keeps the arrow's params",
  "(x) => typeof function () {} + (x = 1);", []);
// A `case` colon begins a statement: a function or class written there declares its name in the
// switch block, so a write to it there reaches that declaration.
hoists("a function declared under a case colon binds in the switch block",
  "switch (0) { case 0: function zzCase() {} zzCase = 1; }", []);
hoists("a class declared under a case colon binds in the switch block",
  "switch (0) { case 0: class ZzCase {} ZzCase = 1; }", []);

// A `do…while` need not end with a `;`: the statement ends at its condition's `)`, so a `while`
// that follows is a statement of its own and its condition is the page's global.
hoists("a do-while without a trailing semicolon ends before an independent while",
  "for (let item of [1]) do item = 1; while (false) while (item = 0) {}", ["item"]);
hoists("a do-while without a trailing semicolon still reads its own condition in the binding",
  "for (let item of [1]) do item = 1; while (item = 0) item = 2;", ["item"]);
// The `while` of a `do` continues the loop the `do` is the body of, not a loop begun inside it.
hoists("a do-while whose body is a loop keeps only the outer loop's binding open",
  "for (let item of [1]) do for (let inner of [2]) inner = 1; while (inner = 0);", ["inner"]);
hoists("a do whose body is a loop keeps that loop's own binding until its while",
  "do for (let item of [1]) item = 1; while (item = 0);", ["item"]);
// A nested `do` whose inner body ends by ASI before the first `while` still closes: the outer `do`'s
// condition closes the loop binding, and the write after it is the page's.
hoists("a nested do whose body ends by ASI closes the outer loop binding after its while",
  "for (let item of [1]) do do item = 1\nwhile (false) while (item = 0); item = 2;", ["item"]);
hoists("a do body ended by ASI keeps the loop binding through its while condition",
  "for (let item of [1]) do item = 1\nwhile (item = 0);", []);
hoists("a do body ended by ASI ends the loop binding after its while",
  "for (let item of [1]) do item = 1\nwhile (item = 0); item = 2;", ["item"]);
hoists("a do-while as an if arm keeps the loop binding through the else arm",
  "for (let item of [1]) if (ok) do item = 1; while (item = 0); else { item = 2; }", []);
// A `)` closing a control head is not a completed value: in `do if (ok)\nwhile (…)` the `while`
// begins the `if` body, so the `do` body ends later and the loop binding stays open through the
// outer condition.
hoists("a while after a control head begins the if body, not the do condition",
  "for (let item of [1]) do do if (true)\nwhile (false) item = 1\nwhile (false) while (item = 0);", []);
// The ASI before a `do`'s `while` ends an unbraced loop body the `do` body holds as well, so the
// inner `for` binding does not cover the write in the condition.
hoists("ASI before a do while ends an unbraced inner for binding",
  "for (let item of [1]) do do for (let inner of [2]) inner = 1\nwhile (inner = 0) while (item = 0);",
  ["inner"]);

// U+2028 and U+2029 are line terminators: a postfix update cannot cross one, so the next `++` is
// a prefix update of the name after it, and neither update declares a name.
hoists("a prefix update after U+2028 declares nothing", "f(zzArg)\u2028++zzTarget;", []);
hoists("a prefix update after U+2029 declares nothing", "f(zzArg)\u2029++zzTarget;", []);
hoists("a parenthesized update across U+2028 declares nothing", "(zzTarget)\u2028++zzOther;", []);
hoists("a parenthesized update across U+2029 declares nothing", "(zzTarget)\u2029++zzOther;", []);
// A raw U+2028 or U+2029 inside a quoted string is literal content, not a statement break: the
// code after the string is still code, so the write it holds is the page's.
hoists("a U+2028 inside a quoted string is literal content",
  "const f = (param) => 'a\u2028b' && (written = 1);", ["written"]);
hoists("a U+2029 inside a quoted string is literal content",
  "const f = (param) => 'a\u2029b' && (written = 1);", ["written"]);

// A `case` colon nested inside a parameter default's function body is still a statement colon:
// a function or class declared there binds in the switch block, so the name is not the page's.
hoists("a function under a case colon in a parameter default binds in the switch block",
  "function g(arg = function () { switch (0) { case 0: function zzCase() {} zzCase = 1; } }) {}", []);
hoists("a class under a case colon in a parameter default binds in the switch block",
  "function g(arg = function () { switch (0) { case 0: class ZzCase {} ZzCase = 1; } }) {}", []);
// A `: type` annotation at the parameter list's own level stays expression context.
hoists("a function type after a parameter colon is not a declaration",
  "function g(cb: function zzType() {}) { zzType = 1; }", ["zzType"]);

// A nested `do do … while … while` keeps the outer loop's binding open until the outer condition:
// the inner `do` is the outer `do`'s body, not the loop's, so it must not claim the binding early.
hoists("a nested do-while keeps the outer loop binding through the outer while",
  "for (let item of [1]) do do item = 1; while (false) while (item = 0);", []);
hoists("a nested do-while with a semicolon keeps the outer loop binding",
  "for (let item of [1]) do do item = 1; while (false); while (item = 0);", []);
hoists("a nested do-while ends the outer loop binding after its outer while",
  "for (let item of [1]) do do item = 1; while (false) while (item = 0); item = 2;", ["item"]);

// A postfix `++`/`--` cannot follow a line terminator, so the name before it is only read and the
// update is a prefix of the name after it; through both comment forms the update still declares
// nothing, while a plain write after it is code and the page's.
hoists("a prefix update after U+2028 leaves the write after it", "readOnly\u2028++updated; written = 1;", ["written"]);
hoists("a prefix update after U+2029 leaves the write after it", "readOnly\u2029++updated; written = 1;", ["written"]);
hoists("a prefix update after a CR leaves the write after it", "readOnly\r++updated; written = 1;", ["written"]);
hoists("a block comment holding U+2028 leaves the update as code", "(readOnly)/*\u2028*/++updated; written = 1;", ["written"]);
hoists("a block comment holding U+2029 leaves the update as code", "(readOnly)/*\u2029*/++updated; written = 1;", ["written"]);
hoists("a line comment ended by U+2028 leaves the update as code", "f(arg)//comment\u2028++updated; written = 1;", ["written"]);
hoists("a line comment ended by U+2029 leaves the update as code", "f(arg)//comment\u2029++updated; written = 1;", ["written"]);

// A bare write or update immediately after a statement colon nested in a parameter default's
// function body is the page's; only a `: type` at the parameter list's own level names a type.
hoists("a bare write after a case colon in a parameter default is the page's",
  "function g(arg = function () { switch (0) { case 0: written = 1; } }) {}", ["written"]);
hoists("a postfix update after a case colon in a parameter default declares nothing",
  "function g(arg = function () { switch (0) { case 0: written++; } }) {}", []);
hoists("a compound write after a case colon in a parameter default declares nothing",
  "function g(arg = function () { switch (0) { case 0: written += 1; } }) {}", []);

// Automatic semicolon insertion ends a `return` at a line break, so a `function` or `class` on the
// next line declares where it stands and covers a later write; a same-line one stays an expression.
hoists("a function after a return line break declares", "function g() { return\nfunction local() {} local = 1; }", []);
hoists("a class after a return line break declares", "function g() { return\nclass Local {} Local = 1; }", []);
hoists("an async function after a return line break declares",
  "function g() { return\nasync function local() {} local = 1; }", []);
hoists("a function on the return's own line stays an expression",
  "function g() { return function local() {}; } local = 1;", ["local"]);
// ASI also ends an expression-bodied arrow at a line break the value cannot cross, so the params do
// not cover a same-named write on the next line.
hoists("an expression-bodied arrow ends at a line break before a new statement",
  "const f = (param) => (param = 1)\nparam = 2;", ["param"]);
hoists("a bare expression-bodied arrow ends at a line break before a new statement",
  "const f = (param) => param\nconst q = (param = 2);", ["param"]);
// A `{` after a completed value cannot continue its expression either, so a line break there ends
// the arrow body and the brace begins a statement block of its own.
hoists("an expression-bodied arrow ends at a line break before a statement block",
  "const f = (param) => 0\n{ param = 2; }", ["param"]);
hoists("a function body brace on the next line keeps an expression-bodied arrow open",
  "const f = (param) => function ()\n{ param = 2; };", []);
hoists("a class body brace on the next line keeps an expression-bodied arrow open",
  "const f = (param) => class extends Object\n{ m() { param = 2; } };", []);
// A prefix `++`/`--` after a line break cannot update the value above it, so it begins a new
// statement and the arrow's params do not cover its write; `in` and `instanceof` are binary
// operators, so the body runs on through them and its params stay in scope.
hoists("an expression-bodied arrow ends at a line break before a prefix update",
  "const f = (param) => 0\n++param + (param = 1);", ["param"]);
hoists("an expression-bodied arrow ends at a line break before a prefix decrement",
  "const f = (param) => 0\n--param + (param = 1);", ["param"]);
hoists("an in operator continues an expression-bodied arrow",
  "const f = (param) => param\nin Object && (param = 1);", []);
hoists("an instanceof operator continues an expression-bodied arrow",
  "const f = (param) => param\ninstanceof Object && (param = 1);", []);
// A `\`-newline inside a quoted string is a line continuation, and a newline in a template literal is
// its content: neither ends the statement above, so an arrow body keeps its params across them.
hoists("a backslash-newline in a string operand keeps an expression-bodied arrow open",
  "const f = (param) => 'a\\\nb' && (param = 1);", []);
hoists("a newline in a template operand keeps an expression-bodied arrow open",
  "const f = (param) => `a\n${param = 1}`;", []);

// The page's own global object carries a name the next script reaches as a bare global.
const globalAliases = windowAliases("self.subsetTestByKey = fn; globalThis.helper = 1;", new Set<string>(), new Set<string>());
check("windowAliases reads self and globalThis",
  globalAliases === "var subsetTestByKey = window.subsetTestByKey;\nvar helper = window.helper;\n",
  JSON.stringify(globalAliases));
const commentAlias = windowAliases("// window.commented = 1;\n/* window.quoted = 1; */", new Set<string>(), new Set<string>());
check("windowAliases skips a name a comment writes", commentAlias === "", JSON.stringify(commentAlias));
// A `/` after a property named `of` divides, so the operand is still code.
const arrowExpression = windowAliases("(function(root){ const f = root => root.hidden = 1; root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores an expression-bodied arrow's shadowing parameter",
  !arrowExpression.includes("hidden") && arrowExpression.includes("var real = window.real;"), JSON.stringify(arrowExpression));
const objectMethod = windowAliases("(function(root){ const o = { m(root) { root.hidden = 1; } }; root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores an object method's shadowing parameter",
  !objectMethod.includes("hidden") && objectMethod.includes("var real = window.real;"), JSON.stringify(objectMethod));
const accessor = windowAliases("(function(root){ const o = { set value(root) { root.hidden = 1; } }; root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores a setter's shadowing parameter",
  !accessor.includes("hidden") && accessor.includes("var real = window.real;"), JSON.stringify(accessor));
const classMethod = windowAliases("(function(root){ class C { m(root) { root.hidden = 1; } } root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores a class method's shadowing parameter",
  !classMethod.includes("hidden") && classMethod.includes("var real = window.real;"), JSON.stringify(classMethod));
const loopBinding = windowAliases("(function(root){ for (const root of [1]) { root.hidden = 1; } root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores a for-of binding of the parameter's name",
  !loopBinding.includes("hidden") && loopBinding.includes("var real = window.real;"), JSON.stringify(loopBinding));
const closureWrite = windowAliases("(function(root){ function inner() { root.fromClosure = 1; } root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases keeps a nested function's write to the IIFE parameter",
  closureWrite.includes("var fromClosure = window.fromClosure;") && closureWrite.includes("var real = window.real;"), JSON.stringify(closureWrite));

const arrowBare = windowAliases("(function(root){ const f = root => { root.hidden = 1; }; root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores an unparenthesized arrow's shadowing parameter",
  !arrowBare.includes("hidden") && arrowBare.includes("var real = window.real;"), JSON.stringify(arrowBare));
const arrowParens = windowAliases("(function(root){ const f = (root) => { root.hidden = 1; }; root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores a parenthesized arrow's shadowing parameter",
  !arrowParens.includes("hidden") && arrowParens.includes("var real = window.real;"), JSON.stringify(arrowParens));
const destructured = windowAliases("(function(root){ function inner({root}) { root.hidden = 1; } root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores a destructured shadowing parameter",
  !destructured.includes("hidden") && destructured.includes("var real = window.real;"), JSON.stringify(destructured));
const caught = windowAliases("(function(root){ try { throw {}; } catch (root) { root.hidden = 1; } root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores a catch clause's shadowing parameter",
  !caught.includes("hidden") && caught.includes("var real = window.real;"), JSON.stringify(caught));
const outerArrow = windowAliases("((root) => { root.helper = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases reads a write through an arrow IIFE's window parameter",
  outerArrow.includes("var helper = window.helper;"), JSON.stringify(outerArrow));
const outerArrowBare = windowAliases("(root => { root.helper = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases reads a write through an unparenthesized arrow IIFE",
  outerArrowBare.includes("var helper = window.helper;"), JSON.stringify(outerArrowBare));

const adjacentFunction = windowAliases("(function(root){ function inner(root){root.hidden = 1;} root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores a shadowing write that starts right after the brace",
  !adjacentFunction.includes("hidden") && adjacentFunction.includes("var real = window.real;"), JSON.stringify(adjacentFunction));

const shadowedFunction = windowAliases("(function(root){ function inner(root){ root.hidden = 1; } root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores a write to a shadowing function parameter",
  !shadowedFunction.includes("hidden") && shadowedFunction.includes("var real = window.real;"), JSON.stringify(shadowedFunction));
const shadowedBlock = windowAliases("(function(root){ { let root = {}; root.hidden = 1; } root.real = 1; })(window);", new Set<string>(), new Set<string>());
check("windowAliases ignores a write to a block-scoped shadow",
  !shadowedBlock.includes("hidden") && shadowedBlock.includes("var real = window.real;"), JSON.stringify(shadowedBlock));

const iifeAlias = windowAliases("(function(root){\n  root.harness = async function() {};\n})(window);\n", new Set<string>(), new Set<string>());
check("windowAliases reads a write through an IIFE's window parameter",
  iifeAlias.includes("var harness = window.harness;"), JSON.stringify(iifeAlias));
const notWindow = windowAliases("(function(root){ root.harness = 1; })(obj);", new Set<string>(), new Set<string>());
check("windowAliases ignores a parameter called with something else", notWindow === "", JSON.stringify(notWindow));

const memberDivision = windowAliases("obj.of / (window.sharedAlias = 2) / 3", new Set<string>(), new Set<string>());
check("windowAliases reads a name written after a division by a property named of",
  memberDivision === "var sharedAlias = window.sharedAlias;\n", JSON.stringify(memberDivision));
const commentedDivision = windowAliases("obj. /* comment */ of / (window.sharedAlias = 2) / 3",
  new Set<string>(), new Set<string>());
check("windowAliases reads a division by a property with a comment after the dot",
  commentedDivision === "var sharedAlias = window.sharedAlias;\n", JSON.stringify(commentedDivision));

// A semicolon-free declaration ends where automatic semicolon insertion ends it: the comma of the
// next statement's comma expression is that statement's, not another declarator of the declaration
// above it, so the names that statement writes stay the page's.
hoists("an ASI-ended var declaration leaves the next statement's comma expression alone",
  "var zzA = 1\nzzB = 2, zzC = 3;", ["zzB", "zzC"]);
hoists("an ASI-ended let declaration leaves the next statement's comma expression alone",
  "let zzA = 1\nzzB = 2, zzC = 3;", ["zzB", "zzC"]);
hoists("an ASI-ended const declaration leaves the next statement's comma expression alone",
  "const zzA = 1\nzzB = 2, zzC = 3;", ["zzB", "zzC"]);
hoists("an ASI-ended declaration without an initializer leaves the next comma expression alone",
  "var zzA\nzzB = 2, zzC = 3;", ["zzB", "zzC"]);
hoists("a declaration continues across a line break before its comma",
  "var zzA = 1\n, zzB = 2; zzC = 3;", ["zzC"]);
hoists("a declaration continues across a line break before an operator",
  "var zzA = 1\n+ 2; zzB = 3;", ["zzB"]);
hoists("a declaration continues across a line break before a call",
  "var zzA = f\n(zzB = 2), zzC = 3;", ["zzB"]);
hoists("a declaration without an initializer continues across a line break before its equals",
  "var zzA\n= 1; zzB = 2;", ["zzB"]);
hoists("a multi-line initializer's own commas still start declarators",
  "var zzA = f(\n1,\n2), zzB = 3; zzC = 4;", ["zzC"]);
// Whether a line break ends a declaration depends on the token before it: an operator waiting for
// its operand continues the initializer, while a completed value lets the next statement begin.
hoists("an initializer whose line breaks right after its equals continues the declaration",
  "var zzA =\n1, zzB = 2;", []);
hoists("an initializer whose line breaks on a binary operator continues the declaration",
  "var zzA = 1 +\n2; zzB = 3;", ["zzB"]);
hoists("an initializer that a completed value ends keeps the next comma expression out",
  "var zzA = 1\n!0, zzB = 2;", ["zzB"]);
// A token that waits for its operand continues the declaration however it is spelled: an operator
// keyword is a whole word, not its last character, and a regex literal ends an operand where its
// closing slash would divide.
hoists("an initializer that breaks after typeof continues the declaration",
  "function f() { var zzA = typeof\n1, zzB = 2; } f()", []);
hoists("an initializer that breaks after new continues the declaration",
  "function f() { var zzA = new\nObject(), zzB = 2; } f()", []);
hoists("an initializer that breaks after delete continues the declaration",
  "function f() { var zzA = delete\n({}).k, zzB = 2; } f()", []);
hoists("an initializer that breaks after in continues the declaration",
  "function f() { var zzA = 'k' in\n({}), zzB = 2; } f()", []);
hoists("an initializer that breaks after a regex literal ends the declaration",
  "var zzA = /x/\n!0, zzB = 2;", ["zzB"]);
hoists("an initializer that breaks after a regex holding a quote ends the declaration",
  "var zzA = /['\"]/\n!0, zzB = 2;", ["zzB"]);
hoists("a property that spells typeof ends an operand",
  "var zzA = ({}).typeof\n0, zzB = 2;", ["zzB"]);

// A regex after a statement block's `}` is a regex literal: its body is not code, and a quote in
// it opens no string that would hide the writes after it. A `/` after an expression's `}` divides.
hoists("a regex after an if block's closing brace is not code",
  "if (true) {} /zzA = 1/.test(s);", []);
hoists("a quote inside a regex after a block hides no write",
  "if (true) {} /'/.test(s); zzB = 1;", ["zzB"]);
hoists("a bare block's closing brace ends before a regex",
  "{ } /zzA = 1/.test(s);", []);
hoists("a regex after an else block's closing brace is not code",
  "if (zzC) {} else {} /zzA = 1/.test(s);", []);
hoists("a regex after a loop block's closing brace is not code",
  "for (; false;) {} /zzA = 1/.test(s);", []);
hoists("a regex after a switch block's closing brace is not code",
  "switch (zzC) {} /zzA = 1/.test(s);", []);
hoists("a regex after a try/catch block's closing brace hides no write",
  "try {} catch {} /'/.test(s); zzB = 1;", ["zzB"]);
hoists("a regex after a function declaration's body hides no write",
  "function zzF() {} /zzA = 1/.test(s);", []);
hoists("a regex after a class declaration's body hides no write",
  "class ZzC {} /zzA = 1/.test(s);", []);
hoists("a quote in a regex after a function declaration's body hides no write",
  "function zzF() {} /don't/.test(s); zzB = 1;", ["zzB"]);
hoists("a quote in a regex after a class declaration's body hides no write",
  "class ZzC {} /don't/.test(s); zzB = 1;", ["zzB"]);
hoists("an async function declaration's body ends before a regex",
  "async function zzF() {} /don't/.test(s); zzB = 1;", ["zzB"]);
hoists("a slash after a function expression's body divides without parens",
  "const f = function () {} / 2; zzB = 1;", ["zzB"]);
hoists("a slash after a class expression's body divides without parens",
  "const C = class {} / 2; zzB = 1;", ["zzB"]);
// A `function` keyword's position decides whether its body completes a statement, and a comment
// between a same-line `async` and `function` changes nothing: the function is still an expression
// there, so the slash after its body divides. A line break after `return` ends that statement, so
// the function below declares and the slash after its body starts a regex.
hoists("a comment between async and function keeps the function an expression",
  "const f = async/**/function () {} / (zzB = 2) / 2;", ["zzB"]);
hoists("a function declared on the line after a return ends before a regex",
  "function f(){return\nfunction g() {} /'/;} f(); zzB = 2;", ["zzB"]);
hoists("a line break between async and function makes the function a declaration",
  "const f = async\nfunction zzG() {} zzB = 1;", ["zzB"]);
hoists("a slash after a parenthesized arrow body divides",
  "const f = (() => {}) / 2; zzB = 1;", ["zzB"]);
hoists("a slash after an object literal's closing brace divides",
  "({ valueOf() { return 6 } }) / 2; zzB = 1;", ["zzB"]);
hoists("a slash after a function expression's closing brace divides",
  "(function () {}) / 2; zzB = 1;", ["zzB"]);
hoists("a slash after a class expression's closing brace divides",
  "(class {}) / 2; zzB = 1;", ["zzB"]);

// A class body is strict throughout: a method, getter, setter, constructor, static block, or field
// initializer — and every function nested in one of them — inherits it, so an undeclared assignment
// there throws and writes no page global, while code after the class is sloppy again.
hoists("a write in a class method is strict and writes no page global",
  "class C { m() { zzA = 1; } }", []);
hoists("a write in a class getter is strict and writes no page global",
  "class C { get p() { zzA = 1; return 0; } }", []);
hoists("a write in a class setter is strict and writes no page global",
  "class C { set p(v) { zzA = 1; } }", []);
hoists("a write in a class constructor is strict and writes no page global",
  "class C { constructor() { zzA = 1; } }", []);
hoists("a write in a class static block is strict and writes no page global",
  "class C { static { zzA = 1; } }", []);
hoists("a write in a class field initializer is strict and writes no page global",
  "class C { x = (zzA = 1); }", []);
hoists("a write in an arrow field initializer is strict and writes no page global",
  "class C { x = () => { zzA = 1; }; }", []);
hoists("a write in a function nested in a method is strict and writes no page global",
  "class C { m() { function g() { zzA = 1; } g(); } }", []);
hoists("a write in a class expression's method is strict and writes no page global",
  "const C = class { m() { zzA = 1; } };", []);
hoists("a write after a class declaration is sloppy again",
  "class C { m() {} } zzA = 1;", ["zzA"]);

// Annex B.3.3: in sloppy code a block-level function also creates a var-scoped binding in its
// enclosing function, so a write after the block reaches that binding, not the page's global.
hoists("a block function's name is var-scoped in the enclosing function",
  "function f() { { function zzA() {} } zzA = 1; }", []);
hoists("a nested block function's name is var-scoped in the enclosing function",
  "function f() { { { function zzA() {} } } zzA = 1; }", []);
hoists("a block function's name covers a write before its block",
  "function f() { zzA = 1; { function zzA() {} } }", []);
hoists("a var of the same name already covers the block function",
  "function f() { var zzA; { function zzA() {} } zzA = 1; }", []);
hoists("a block function covers a write inside its own block",
  "function f() { { function zzA() {} zzA = 1; } }", []);
hoists("a lexical binding in an intermediate block defeats the Annex B var binding",
  "function f() { { let zzA; { function zzA() {} } } zzA = 1; }", ["zzA"]);
hoists("a lexical binding later in an intermediate block defeats the Annex B var binding",
  "function f() { { { function zzA() {} } let zzA; } zzA = 1; }", ["zzA"]);
hoists("a generator declared in a block makes no Annex B var binding",
  "function f() { { function* zzA() {} } zzA = 1; }", ["zzA"]);
hoists("an async function declared in a block makes no Annex B var binding",
  "function f() { { async function zzA() {} } zzA = 1; }", ["zzA"]);
// The space between an `async` modifier and its `function` may be any whitespace on the same line,
// so a no-break space keeps the function async and its block binding out of the function's scope.
hoists("a no-break space between async and function keeps the block function async",
  "function f() { { async\u00a0function zzA() {} } zzA = 1; }", ["zzA"]);
hoists("a no-break space between async and function still declares the name",
  "async\u00a0function zzA() {} zzB = 1;", ["zzB"]);
hoists("a strict function's block function writes no page global",
  "function f() { \"use strict\"; { function zzA() {} } zzA = 1; }", []);
hoists("a class method's block function is strict and writes no page global",
  "class C { m() { { function zzA() {} } zzA = 1; } }", []);
hoists("a sloppy function expression's block function is var-scoped like a declaration's",
  "const f = function () { { function zzA() {} } zzA = 1; };", []);

// Inside a parameter default, a `:` that matches a ternary's `?` begins the alternate expression,
// never a `: type` annotation, so a write there is the page's global.
hoists("a ternary alternate in a parameter default writes the page's global",
  "function f(a = false ? 1 : zzA = 1) {}", ["zzA"]);
hoists("a nested ternary alternate in a parameter default writes the page's global",
  "function f(a = false ? 1 : zzB ? 2 : zzA = 1) {}", ["zzA"]);
hoists("an arrow parameter default's ternary alternate writes the page's global",
  "const f = (a = false ? 1 : zzA = 1) => {};", ["zzA"]);
hoists("a destructured parameter default's ternary alternate writes the page's global",
  "function f({ a = false ? 1 : zzA = 1 }) {}", ["zzA"]);
hoists("a typed parameter's ternary default writes the page's global",
  "function f(a: number = false ? 1 : zzA = 1) {}", ["zzA"]);
hoists("a write in the body after a ternary default still counts",
  "function f(a = false ? 1 : 2) { zzA = 1; }", ["zzA"]);
hoists("a ternary alternate in a method's parameter default is strict and writes no page global",
  "class C { m(a = false ? 1 : zzA = 1) {} }", []);
hoists("a parameter type annotation still names no page global",
  "function f(a: number = 1) {}", []);
// A conditional type's `?` is part of the annotation, not a runtime ternary, so the name after its
// `:` is still a type; a real ternary in the default that follows writes the page's global.
hoists("a conditional type in a parameter annotation names no page global",
  "function f(a: 1 extends 2 ? 3 : number = 1) {}", []);
hoists("a conditional type before a parameter default keeps the default's write",
  "function f(a: 1 extends 2 ? 3 : number = zzA = 1) {}", ["zzA"]);
// A parenthesized or generic type is still one annotation: the `)` that closes a group inside it,
// and an `=` inside a type argument list, end neither the type nor its `?`/`:` pairing.
hoists("a parenthesized conditional type names no page global",
  "function f(a: (1) extends 2 ? 3 : zzType = 1) {}", []);
hoists("a generic conditional type names no page global",
  "function f(a: Foo<(1) extends 2 ? 3 : zzType> = 1) {}", []);
hoists("a type argument default names no page global",
  "function f(a: Foo<T = zzType> = 1) {}", []);
hoists("a function type's arrow does not end the annotation",
  "function f(a: (x: 1) => (1) extends 2 ? 3 : zzType = 1) {}", []);
hoists("a conditional type inside a parenthesized type still lets the default write",
  "function f(a: (1) extends 2 ? 3 : T = false ? 1 : zzA = 1) {}", ["zzA"]);
// A TypeScript type alias, interface or enum binds its name where it stands, so an annotation that
// spells it reaches that declaration and writes no page global.
hoists("a type alias's name is not a page global",
  "type zzType = number; zzA = 1;", ["zzA"]);
hoists("an interface's name is not a page global",
  "interface zzType { x: number } zzA = 1;", ["zzA"]);
hoists("a type alias with a conditional type annotation names no page global",
  "type zzType = number; function f(a: (1) extends 2 ? 3 : zzType = 1) {} f()", []);
hoists("a ternary default after a simple type annotation writes the page's global",
  "function f(a: T = false ? 1 : zzA = 1) {}", ["zzA"]);

// A `"use strict"` directive makes a script or function body strict, but only as a statement of
// its own: a string an expression continues is no directive, and a bare block takes no directive,
// so only a real one suppresses the page global an undeclared write would otherwise make.
hoists("a top-level use strict directive makes an undeclared write throw",
  "\"use strict\"; zzA = 1;", []);
hoists("a strict function body writes no page global",
  "function f(a) { \"use strict\"; zzA = 1; }", []);
hoists("a string an expression continues is no use strict directive",
  "function f() { \"use strict\" + 1; zzA = 1; }", ["zzA"]);
hoists("a parenthesized use strict string is no directive",
  "function f() { (\"use strict\"); zzA = 1; }", ["zzA"]);
hoists("a bare block takes no use strict directive",
  "{ \"use strict\"; zzA = 1; }", ["zzA"]);
hoists("a catch block takes no use strict directive",
  "try { throw 1; } catch (e) { \"use strict\"; zzA = 1; }", ["zzA"]);
hoists("a comment before a use strict directive's semicolon keeps it a directive",
  "\"use strict\" /* comment */; zzA = 1;", []);
hoists("a use strict string an operator continues on the next line is no directive",
  "\"use strict\"\n+ 1; zzA = 1;", ["zzA"]);
hoists("a use strict string a call continues on the next line is no directive",
  "\"use strict\"\n(function () {})(); zzA = 1;", ["zzA"]);
hoists("a single-parameter arrow body takes a use strict directive",
  "x => { \"use strict\"; zzA = 1; };", []);
// A prefix `++`/`--` after a line terminator begins a new statement, since a postfix update cannot
// follow one, so the string the line before it holds is still a directive — even when the break
// stood inside a comment.
hoists("a prefix increment after a directive's line break keeps the directive",
  "\"use strict\"\n++zzV; var zzV; try { zzA = 1; } catch {}", []);
hoists("a prefix decrement after a directive's line break keeps the directive",
  "\"use strict\"\n--zzV; var zzV; try { zzA = 1; } catch {}", []);
hoists("a line break inside a block comment still separates a prefix update",
  "\"use strict\"/*\n*/++zzV; var zzV; try { zzA = 1; } catch {}", []);
hoists("a line comment before a prefix update keeps the directive",
  "\"use strict\"// comment\n++zzV; var zzV; try { zzA = 1; } catch {}", []);

// A `$` or `_` is an identifier like any other: a classic script's `$ = …` sets `window.$`, so the
// name needs its binding.
hoists("a dollar-sign name is the page's global", "$ = 1;", ["$"]);
hoists("a dollar-sign helper is the page's global", "$ = sel => document.querySelector(sel);", ["$"]);
hoists("an underscore name is the page's global", "_ = 1;", ["_"]);
hoists("names with a dollar sign are the page's globals", "$el = 1; a$b = 2; _$ = 3;", ["$el", "_$", "a$b"]);
hoists("a dollar-sign destructuring target is the page's global", "[$, _] = [1, 2];", ["$", "_"]);

// An arrow is a whole assignment expression, so nothing indexes its block body: a `[` after the
// body's `}` begins the next statement, and the pattern there is a destructuring assignment.
hoists("an array pattern after a block-bodied arrow writes its names", "() => {}\n[zzA] = [1];", ["zzA"]);
hoists("an array pattern after a declared block-bodied arrow writes its names",
  "const f = () => {}\n[zzA] = [1];", ["zzA"]);
hoists("an array pattern after a one-parameter block-bodied arrow writes its names",
  "const f = a => { a = 1; }\n[zzA, zzB] = [1, 2];", ["zzA", "zzB"]);
hoists("an array pattern after an async block-bodied arrow writes its names",
  "const f = async (a) => {}\n[zzA] = [1];", ["zzA"]);
hoists("a bracket after a function expression's body still indexes it",
  "const f = function () {}\n[zzA] = [1];", []);
hoists("a bracket after a parenthesized arrow body still indexes it",
  "const f = () => ({})\n[zzA] = 1;", []);

// A class's heritage is strict code like its body, so an undeclared write there throws instead of
// creating the page's global; the class still ends where its body does.
hoists("a write in a class heritage declares nothing", "class C extends (mixin = Object) {}", []);
hoists("a write in a class expression's heritage declares nothing",
  "zzA = class extends (mixin = Object) {}; zzB = 1;", ["zzA", "zzB"]);
hoists("a write in a function inside a class heritage declares nothing",
  "class C extends mix(function () { inner = 1; }) {} outer = 1;", ["outer"]);
hoists("a write after a class with a heritage is the page's",
  "class C extends (mixin = Object) {} after = 1;", ["after"]);
hoists("a write after a generic class is the page's", "class A<T> { m() { return 1; } } zzA = 1;", ["zzA"]);
hoists("a write after a class with generic heritage is the page's", "class A<T> extends B<T> {} zzA = 1;", ["zzA"]);

// A `[` after an arrow's block body ends the statement, so the concise arrows around that arrow
// end with it: the outer `x` no longer covers the destructuring on the next line.
hoists("an array pattern after a nested block-bodied arrow ends the outer arrow's params",
  "const f = x => () => {}\n[x] = [1];", ["x"]);

// A `class` keyword opens a class only when a name, `extends` or a body follows it: an object
// literal's `class` method or property and a member named `class` hide no write.
hoists("an object literal method named class opens no class",
  "const o = { class(x = (outside = 1)) {} }; o.class();", ["outside"]);
hoists("an object literal method named class keeps its params",
  "const o = { class(x) { x = 1; inner = 2; } };", ["inner"]);
hoists("an object literal property named class opens no class",
  "const o = { class: (zzA = 1) }; zzB = 2;", ["zzA", "zzB"]);

// A function, arrow or call in a class heritage is read before the class body: its own `{` does
// not open the body, which is strict, and the write after the class is the page's.
hoists("a function expression in a class heritage does not open the class body",
  "class C extends function () {} { bad() { strict = 1; } } after = 1;", ["after"]);
hoists("an arrow in a class heritage does not open the class body",
  "class C extends (() => {}) { bad() { strict = 1; } } after = 1;", ["after"]);
hoists("a call in a class heritage does not read as a method",
  "class C extends mix(base) { bad() { strict = 1; } } after = 1;", ["after"]);

// An expression-bodied arrow ends at the `}` of the block it stands in, even with no `;` before
// it, so that `}` closes the block's own scope: the class's strict body does not outlive the class.
hoists("a class method returning an expression-bodied arrow ends the class body",
  "class C { m() { return x => x } } after = 1;", ["after"]);
hoists("a function returning an expression-bodied arrow keeps the arrow's params inside",
  "function f() { return x => x = 1 } x = 2;", ["x"]);
hoists("nested expression-bodied arrows end at the block's brace",
  "class C { m() { return a => b => a + b } } zzA = 1;", ["zzA"]);
hoists("an expression-bodied arrow in a static block ends at its brace",
  "class C { static { f = y => y } } zzB = 1;", ["zzB"]);

// A script that starts with a byte order mark keeps it through blanking, so the offsets the scan
// reads stay lined up with the text: the strict function body still ends at its own brace.
hoists("a leading byte order mark does not shift the scan",
  "\uFEFFfunction f() { \"use strict\"; strictOnly = 1; } after = 1;", ["after"]);

// Every bracket is matched once, so a script scans in time linear in its length. Brackets nested
// as deep as the script is long make a rescan from each bracket quadratic: twice the text would
// take four times as long, where one pass takes about two.
//
// The property is the growth rate, not a wall time: a single small/large pair at this size sits at
// the timer's noise floor, and one scheduling hiccup on a loaded runner turns a linear scan into a
// "failure". Each sample here times two scans (well above the timer's resolution), the median of
// three samples is taken, and the check reads the ratio from each size to twice it. A linear scan
// sits near two, a quadratic one near four; one noisy sample cannot move the median past the bound.
{
  const nested = (depth: number): string =>
    `deep = ${"[(".repeat(depth)}0${")]".repeat(depth)};\nafter = 1;\n`;
  const scan = (text: string): number => {
    const samples: number[] = [];
    for (let sample = 0; sample < 3; sample++) {
      const start = performance.now();
      for (let run = 0; run < 2; run++) implicitGlobals(text, new Set<string>(), new Set<string>());
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    return samples[1];
  };
  const depths = [5000, 10000, 20000, 40000];
  const texts = depths.map(nested);
  // Warm the parser and the JIT before the ratios are read.
  implicitGlobals(texts[0], new Set<string>(), new Set<string>());
  const ms = texts.map(scan);
  const ratios = ms.slice(1).map((t, i) => t / Math.max(ms[i], 0.001));
  const median = [...ratios].sort((a, b) => a - b)[Math.floor(ratios.length / 2)];
  const large = texts[texts.length - 1];
  check("a deeply nested script's writes are found",
    JSON.stringify(globalsOf(large)) === '["after","deep"]', JSON.stringify(globalsOf(large)));
  check("the scan grows linearly with deeply nested brackets", median < 2.7,
    `median x${median.toFixed(2)} per doubling (${ratios.map((r) => r.toFixed(2)).join(", ")}) at ${depths.join("/")} levels: ${ms.map((t) => t.toFixed(1)).join("/")} ms`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
