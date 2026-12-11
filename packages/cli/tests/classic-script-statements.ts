// A classic script's top-level statements keep an expression's continuations together. A `}` can
// close a function, class or object expression inside a larger statement, and minified code puts
// the next declarator right after it (`var f = function(){…}, g = 1;`). Ending the statement at
// that brace emitted the rest as a statement beginning with `,`, which is not JavaScript, so the
// build's type check saw a file of syntax errors.
//   npm test

import { scriptStatements } from "../compiler/scripts.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** The top-level statements of `text`, trimmed. */
function statements(text: string): string[] {
  return scriptStatements(text).map((s) => s.text);
}

/** A statement is usable when it doesn't begin with the comma the old splitter left behind. */
function wellFormed(list: string[]): boolean {
  return list.every((s) => !s.startsWith(","));
}

// Minified declarator lists: a function or object expression followed by `,` continues the `var`.
const MINIFIED = "var Ve=Object.create||function(t,e){var r;return t},Ye=Ct.f,Xe=dt('unscopables'),Je=Array.prototype;";
const minified = statements(MINIFIED);
check("a minified var list is one statement", minified.length === 1, JSON.stringify(minified));
check("the minified var list has no leading comma", wellFormed(minified));

const objectList = statements("var a={x:1},b=2;");
check("an object literal in a var list is one statement", objectList.length === 1, JSON.stringify(objectList));

const call = statements("bar(function(){return 1}),baz();");
check("a call after a function expression stays one statement", call.length === 1, JSON.stringify(call));

const member = statements("({a:1}).x=2;");
check("a member access after an object expression stays one statement", member.length === 1, JSON.stringify(member));

const chain = statements("var f=function(){return 1}(),g=2;");
check("an immediately called function expression stays one statement", chain.length === 1, JSON.stringify(chain));

// Statement forms that really do end at a brace keep ending there.
const ifElse = statements("if (x) { y() } else { z() }");
check("if/else is one statement", ifElse.length === 1, JSON.stringify(ifElse));

const tryCatch = statements("try { a() } catch (e) { b() } finally { c() }");
check("try/catch/finally is one statement", tryCatch.length === 1, JSON.stringify(tryCatch));

const blockThenCall = statements("if (x) { a() }\nb()");
check("a block followed by a new statement splits", blockThenCall.length === 2, JSON.stringify(blockThenCall));

const fnThenCall = statements("function f() {}\nf()");
check("a function declaration followed by a call splits", fnThenCall.length === 2, JSON.stringify(fnThenCall));

const comment = statements("var a={x:1} /* one */ ,b=2;");
check("a comment before the comma still continues the statement", comment.length === 1, JSON.stringify(comment));

// Literals that contain statement punctuation: a regex's or template's `;`, `}` or quotes must
// not end the statement, and a template's `${…}` is code whose braces are balanced.
const regex = statements("var re=/[;{}]/g, n=1;");
check("a regex literal stays in its statement", regex.length === 1, JSON.stringify(regex));

const regexDivide = statements("var half=total/2, rest=total%2;");
check("division after a value is not a regex", regexDivide.length === 1, JSON.stringify(regexDivide));

const template = statements("var t=`a;${ {b:1}.b }c}d`, n=2;");
check("a template with an interpolation stays in its statement", template.length === 1, JSON.stringify(template));

const nestedTemplate = statements("var t=`a${`b${ {c:1}.c }d`}e`, n=3;");
check("a nested template stays in its statement", nestedTemplate.length === 1, JSON.stringify(nestedTemplate));

const directive = statements("\"use strict\";\nvar a=1;");
check("a leading directive keeps its own statement", directive.length === 2, JSON.stringify(directive));
check("the directive is kept as written", directive[0] === "\"use strict\";", JSON.stringify(directive[0]));

// ASI: a statement that ends without a semicolon stays parseable, whether or not the next
// statement is split off it.
const asi = statements("var a={x:1}\nfoo()\nvar b=2;");
check("statements without semicolons still split at the brace", asi.length >= 2, JSON.stringify(asi));
check("ASI statements have no leading comma", wellFormed(asi));

// A function or class declaration followed by an IIFE is two statements in a browser: the IIFE
// must keep its own statement (and its script's try), not merge into the declaration, which
// would hoist it out of the script's error boundary.
const boundary = statements("function f(){}\n(function(){ throw new Error('x') })();");
check("a declaration followed by an IIFE splits", boundary.length === 2, JSON.stringify(boundary));
check("the declaration stays a declaration", boundary[0] === "function f(){}", JSON.stringify(boundary[0]));
check("the IIFE is its own statement", boundary[1].startsWith("(function(){"), JSON.stringify(boundary[1]));

const classThenIife = statements("class C {}\n(function(){})();");
check("a class declaration followed by an IIFE splits", classThenIife.length === 2, JSON.stringify(classThenIife));

const blockThenIife = statements("if (x) {}\n(function(){})();");
check("a block followed by an IIFE splits", blockThenIife.length === 2, JSON.stringify(blockThenIife));

// Inside an expression the `(` still continues the statement: an IIFE assigned to a variable.
const expressionIife = statements("var f=function(){}(), g=1;");
check("an expression's IIFE stays in its statement", expressionIife.length === 1, JSON.stringify(expressionIife));

// A postfix increment or decrement leaves a value, so a following `/` divides (`a++ / b / c`)
// instead of opening a pattern that would swallow the rest of the statement.
for (const source of ["a++ / b / c;", "a-- / b / c;", "x = ++a / b;", "x = a++ / b;", "a+++b / c;"]) {
  const got = statements(source);
  check(`division after an increment or decrement stays one statement: ${source}`, got.length === 1, JSON.stringify(got));
}
const divisionStatements = statements("out = a++ / b / c;");
const divisionValue = new Function("var a=1,b=8,c=2,out;" + divisionStatements.join("\n") + "return out;")();
check("a++ / b / c evaluates as division", divisionValue === 0.0625, String(divisionValue));

// Whatever the split, the pieces are JavaScript when put back together.
const SAMPLE = [
  MINIFIED,
  "var re=/[;{}]/g,n=1;",
  "var t=`a;${ {b:1}.b }c}d`,n=2;",
  "\"use strict\";\nvar a={x:1}\nfoo()\nvar b=2;",
  "if(x){y()}else{z()}\ntry{a()}catch(e){b()}finally{c()}",
];
for (const sample of SAMPLE) {
  const joined = statements(sample).join("\n");
  let parses = true;
  try {
    new Function(joined);
  } catch {
    parses = false;
  }
  check(`the split output parses: ${sample.slice(0, 28)}…`, parses, JSON.stringify(joined));
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall classic-script statement checks passed");
