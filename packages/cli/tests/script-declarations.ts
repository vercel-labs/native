// The top-level declaration scan behind the classic-script scope: a regular expression is skipped
// whole, so a grammar's `/}/` or `/)/` doesn't move the bracket depth and hide every declaration
// after it (webidl2's parser has such patterns, and the idlharness page needs idl_test from after
// them). A `/` that divides is still division.
//   npm test

import { topLevelDeclarations } from "../compiler/scripts.ts";

let failed = 0;
function check(name: string, ok: boolean): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
}

check("a declaration before a regex is found", topLevelDeclarations("function first() {}\nconst re = /x/;\n").has("first"));
check("a declaration after a regex holding } is found", topLevelDeclarations("const re = /}/;\nfunction later() {}\n").has("later"));
check("a declaration after a regex holding ) is found", topLevelDeclarations("const re = /)/;\nfunction later() {}\n").has("later"));
check("a declaration after a regex holding { is found", topLevelDeclarations("const re = /{/;\nfunction later() {}\n").has("later"));
check("a class after a regex is found", topLevelDeclarations("const re = /[{}]/g;\nclass Later {}\n").has("Later"));
check("a declaration after division is found", topLevelDeclarations("const x = a / b;\nfunction later() {}\n").has("later"));
check("a declaration after a template is found", topLevelDeclarations("const t = `a${ {b: 1}.b }c}`;\nfunction later() {}\n").has("later"));
check("a declaration after a string holding } is found", topLevelDeclarations("const s = \"}\";\nfunction later() {}\n").has("later"));
check("a declaration after an IIFE holding a regex is found",
  topLevelDeclarations("(function () { const re = /}/; })();\nfunction later() {}\n").has("later"));
check("a declaration inside a function is not top level", !topLevelDeclarations("function outer() { const inner = 1; }\n").has("inner"));
check("a declaration in a for header is not top level", !topLevelDeclarations("for (let i = 0; i < 1; i++) {}\n").has("i"));
check("a declaration after a regex with an escaped slash is found",
  topLevelDeclarations("const re = /a\\/b}/;\nfunction later() {}\n").has("later"));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
