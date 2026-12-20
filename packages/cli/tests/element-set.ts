// The element-interface set: a literal createElement/innerHTML names a tag, a run-time one makes
// the set incomplete, and anything that holds a creating API as a value fails closed. Also the
// build-directory scan: page tags plus the sources' tags, incomplete if any source is.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { ELEMENT_SET_FILE, elementSetFor, scanElementSet, slashDecisionAt, writeElementSet } from "../compiler/element-set.ts";

let failed = 0;
function ok(name: string, cond: boolean): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
}

function tags(text: string): string {
  return [...scanElementSet(text).tags].sort().join(",");
}
function complete(text: string): boolean {
  return scanElementSet(text).complete;
}

ok("a source with no creation names no tags", tags("const el = document.body;") === "" && complete("const el = document.body;"));
ok("a literal createElement names its tag", tags(`document.createElement("div")`) === "div");
ok("a run-time createElement makes the set incomplete", !complete("document.createElement(tag)"));
ok("a concatenated createElement tag makes the set incomplete", !complete(`document.createElement("di" + suffix)`));
ok("a literal createElementNS names its tag", tags(`document.createElementNS("http://www.w3.org/1999/xhtml", "SPAN")`) === "span");
ok("a run-time createElementNS tag makes the set incomplete", !complete("document.createElementNS(ns, tag)"));
ok("literal innerHTML names the tags it holds", tags(`el.innerHTML = "<p>hi</p><b>x</b>"`) === "b,p");
ok("appending literal innerHTML names its tags", tags(`el.innerHTML += "<i>x</i>"`) === "i");
ok("a run-time innerHTML makes the set incomplete", !complete("el.innerHTML = markup"));
ok("a concatenated innerHTML makes the set incomplete", !complete(`el.innerHTML = "<p>" + html`));
ok("a computed innerHTML write makes the set incomplete", !complete(`el["innerHTML"] = markup`));
ok("literal outerHTML names its tags", tags(`el.outerHTML = "<tr><td>x</td></tr>"`) === "td,tr");
ok("literal insertAdjacentHTML names its tags", tags(`el.insertAdjacentHTML("beforeend", "<li>x</li>")`) === "li");
ok("a run-time insertAdjacentHTML makes the set incomplete", !complete(`el.insertAdjacentHTML("beforeend", html)`));
ok("literal DOMParser HTML names its tags", tags(`new DOMParser().parseFromString("<table><tbody></tbody></table>", "text/html")`) === "table,tbody");
ok("a run-time DOMParser source makes the set incomplete", !complete(`new DOMParser().parseFromString(html, "text/html")`));
ok("an XML DOMParser source names no HTML tags", tags(`new DOMParser().parseFromString("<svg/>", "image/svg+xml")`) === "" && complete(`new DOMParser().parseFromString("<svg/>", "image/svg+xml")`));
ok("literal createContextualFragment names its tags", tags(`range.createContextualFragment("<div><span></span></div>")`) === "div,span");
ok("a run-time createContextualFragment makes the set incomplete", !complete("range.createContextualFragment(html)"));
ok("literal document.write names its tags", tags(`document.write("<h1>x</h1>")`) === "h1");
ok("a run-time document.write makes the set incomplete", !complete("document.write(html)"));
ok("a computed document write makes the set incomplete", !complete(`document["write"]("<p>")`));
ok("a computed document writeln makes the set incomplete", !complete(`document["writeln"](html)`));
ok("a computed document property that is not a write stays complete", complete(`document["title"]`));
ok("new Option/Image/Audio name their tags", tags("const a = new Option(); const b = new Image(); const c = new Audio();") === "audio,img,option");
ok("a creating API held as a value makes the set incomplete", !complete("const make = document.createElement;"));
ok("a createElement named in a comment or a string is not a call",
  tags(`// document.createElement("div")\nconst s = "document.createElement('x')";`) === "");
ok("a template substitution that creates an element makes the set incomplete",
  !complete("const s = `${document.createElement(\"em\")}`;"));
ok("a template literal without a substitution is a literal tag",
  tags("document.createElement(`div`)") === "div");
ok("code after a template literal is still scanned",
  tags("const a = `${x}`; document.createElement(\"div\");") === "div");
ok("an escaped literal tag is decoded", tags(`document.createElement("d\\u0069v")`) === "div");
ok("escaped HTML is decoded", tags(`el.innerHTML = "<d\\u0069v>x</d\\u0069v>"`) === "div");
ok("an escaped MIME type is decoded", tags(`new DOMParser().parseFromString("<p>x</p>", "text/ht\\u006dl")`) === "p");
ok("a computed creating property makes the set incomplete", !complete(`document["createElement"]("div")`));
ok("a computed creating property with escapes makes the set incomplete", !complete(`document["cre\\u0061teElement"]("div")`));
ok("a quote inside a regex literal is not a string delimiter",
  tags(`const re = /["']/; document.createElement("dialog");`) === "dialog");
ok("a quote inside a character-class regex is skipped",
  tags(`const re = /[/']/; document.createElement("section");`) === "section");
ok("a regex with escaped slashes is skipped",
  tags('const re = /a\\/\\/b/; el.innerHTML = "<p>x</p>";') === "p");
ok("a division is not taken for a regex", complete('const ratio = a / b; document.createElement("div");'));
ok("a regex after an if condition is a regex",
  tags(`if (ok) /x/.test(s); document.createElement("dialog");`) === "dialog" &&
  complete(`if (ok) /x/.test(s); document.createElement("dialog");`));
ok("a regex after a for header is a regex, quotes included",
  tags(`for (;;) /['"]/.test(s); el.innerHTML = "<p>x</p>";`) === "p" &&
  complete(`for (;;) /['"]/.test(s); el.innerHTML = "<p>x</p>";`));
ok("a semicolon inside a condition does not change the regex decision",
  tags(`if (a; b) /x/.test(s); document.createElement("section");`) === "section" &&
  complete(`if (a; b) /x/.test(s); document.createElement("section");`));
ok("a slash after a call divides", tags(`f() / 2; document.createElement("div");`) === "div");
ok("a slash after an object literal divides", tags(`x = {} / 2; document.createElement("span");`) === "span");
ok("a regex after a ternary question mark is a regex", tags(`x ? /x/.test(s) : y; document.createElement("div");`) === "div");
ok("a slash after a class body is undecidable and stays incomplete", !complete(`class A {} /x/.test(s); document.createElement("div");`));
ok("a non-null assertion ends an expression, so a slash divides",
  tags(`const y = x! / 2; document.createElement("dialog"); const re = /x/;`) === "dialog");
ok("a prefix not opens an expression, so a slash is a regex",
  tags(`if (!x) /['"]/.test(s); el.innerHTML = "<p>x</p>";`) === "p");
ok("a slash after an as-cast divides", tags(`const y = x as number / 2; document.createElement("div");`) === "div");
ok("a slash after an as-const divides", tags(`const y = x as const; document.createElement("span");`) === "span");
ok("a slash after a generic call divides", tags(`f<T>(x) / 2; document.createElement("div");`) === "div");
ok("a slash after optional chaining divides", tags(`x?.y / 2; document.createElement("div");`) === "div");
ok("a slash after a type-assertion cast divides", tags(`const y = <number>x / 2; document.createElement("div");`) === "div");
ok("a decorator does not hide a later creation", tags(`@dec class A {}; document.createElement("div");`) === "div");
ok("a keyword property after a dot ends an expression", tags(`x.return / 2; document.createElement("dialog"); const re = /x/;`) === "dialog");
ok("a keyword property after a dot divides", tags(`a.if / b; document.createElement("section"); const re = /y/;`) === "section");
ok("a typeof property after a dot divides", tags(`obj.typeof / 2; document.createElement("p"); const re = /z/;`) === "p");
ok("a keyword property after optional chaining divides", tags(`x?.return / 2; document.createElement("span"); const re = /q/;`) === "span");
ok("a method named like a condition keyword is a call, so a slash divides",
  tags(`x.if() / 2; document.createElement("dialog"); const re = /x/;`) === "dialog");
ok("a while-named method divides", tags(`obj.while() / 2; document.createElement("section"); const re = /y/;`) === "section");
ok("a for-named method with an argument divides", tags(`a.for(1) / b; document.createElement("p"); const re = /z/;`) === "p");
ok("a return-named method divides", tags(`x.return() / 2; document.createElement("span"); const re = /q/;`) === "span");
ok("a delete-named method with an argument divides", tags(`a.delete(k) / b; document.createElement("dialog"); const re = /x/;`) === "dialog");
ok("a function-named method is a call, not a parameter list", tags(`x.function() / 2; document.createElement("div"); const re = /x/;`) === "div");
ok("a function property divides", tags(`x.function / 2; document.createElement("span"); const re = /y/;`) === "span");
ok("keyword-named methods divide", tags(`x.class() / 2; x.new() / 2; x.get() / 2; x.static() / 2; document.createElement("p"); const re = /z/;`) === "p");
// yield and await are operators only inside a generator or an async function; whether a slash
// after them is a regex depends on that enclosing function, which the scan does not track, so it
// keeps the full set instead of guessing.
ok("a slash right after yield keeps the full set", !complete(`yield /re/; document.createElement("div");`));
ok("a slash right after await keeps the full set", !complete(`await /re/; document.createElement("div");`));
ok("a for await header is a condition, so a slash after it is a regex",
  tags(`for await (const x of y) /['"]/.test(s); document.createElement("div");`) === "div" &&
  complete(`for await (const x of y) /['"]/.test(s); document.createElement("div");`));
ok("an unterminated regex makes the set incomplete", !complete("const re = /abc\n document.createElement(\"div\");"));

// The classifier must agree with the TypeScript parser wherever it commits: a regex read as a
// division (or the reverse) can hide element creation. The parser is the oracle; an "unknown"
// decision is allowed (it keeps the full set) and is counted, not failed.
function parserSaysRegex(source: string, at: number): boolean {
  const sf = ts.createSourceFile("probe.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let regex = false;
  const walk = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node) && node.getStart(sf) <= at && node.getEnd() > at) regex = true;
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return regex;
}

const keywords = ["function", "class", "new", "delete", "typeof", "void", "in", "of", "instanceof",
  "yield", "await", "async", "get", "set", "static", "if", "else", "for", "while", "do", "switch",
  "case", "default", "break", "continue", "return", "throw", "try", "catch", "finally", "var", "let",
  "const", "enum", "import", "export", "extends", "super", "this", "true", "false", "null",
  "undefined", "arguments", "eval", "with", "debugger", "implements", "interface", "package",
  "private", "protected", "public", "abstract", "declare", "type", "namespace", "module", "as",
  "satisfies", "is", "keyof", "infer", "unique", "readonly", "global", "from", "require"];
const fragments = ["x", "x.y", "x.if", "x.if()", "obj.while()", "a.for(1)", "if (x)", "if (a; b)",
  "while (x)", "for (;;)", "for await (const x of y)", "a ? b :", "a +", "a /", "return", "typeof",
  "void", "delete x.y", "new X", "x in y", "x as number", "x as const", "x satisfies T", "f<T>(x)",
  "x?.y", "x?.if()", "(a, b)", "a = b", "a =>", "a,", "!x", "x!", "x++", "++x", "{ a: 1 }",
  "[1, 2]", "`t`", "'s'", "1e3", "0x1f", "case 1:", "do", "else", "yield", "await x", "<T>x",
  "class A {}", "function g() {}", "x = function () {}",
  // Every reserved and contextual word in the property, method-call, optional-call and
  // computed/string-key positions.
  ...keywords.flatMap((word) => [`x.${word}`, `x.${word}()`, `x.${word}(a)`, `x?.${word}`,
    `x?.${word}()`, `({ ${word}: 1 })`, `x["${word}"]`, `x?.["${word}"]`]),
  "x[k]", "x?.[k]", "x[0]", "x?.[0]", "x?.(a)", "x?.[\"k\"]"];
const joins = [" ", " ", " ", "\n", " // c\n", " /* c */ "];
const tails = ["/re/", "/['\"]/", "/x/g", "/[a/]/"];
let seed = 0x5eed;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed % n;
};
let disagreements = 0, unknowns = 0, sawRegex = false, sawDivision = false;
let first = "";
for (let i = 0; i < 5000; i++) {
  const count = 1 + rnd(3);
  let prefix = "";
  for (let k = 0; k < count; k++) prefix += fragments[rnd(fragments.length)]! + joins[rnd(joins.length)]!;
  const tail = tails[rnd(tails.length)]!;
  const head = `function __f() { ${prefix}`;
  const source = head + tail + `; document.createElement("div"); }`;
  const at = head.length;
  const ours = slashDecisionAt(source, at);
  const oracle = parserSaysRegex(source, at);
  if (ours === "unknown") {
    unknowns++;
    continue;
  }
  if (ours === "regex") sawRegex = true;
  else sawDivision = true;
  if ((ours === "regex") !== oracle) {
    disagreements++;
    if (first === "") first = `${JSON.stringify(prefix)} ${tail}: ours ${ours}, parser ${oracle ? "regex" : "division"}`;
  }
}
if (disagreements > 0) console.log(`  ${disagreements} disagreement(s), ${unknowns} unknown; first: ${first}`);
ok("the slash classifier agrees with the TypeScript parser on random prefixes", disagreements === 0);
ok("the property test saw both regex and division decisions", sawRegex && sawDivision);

const work = mkdtempSync(join(tmpdir(), "native-element-set-"));
mkdirSync(join(work, "src", "deps"), { recursive: true });
writeFileSync(join(work, "src", "app.ts"), `document.createElement("dialog");\n`);
writeFileSync(join(work, "src", "deps", "lib.js"), `export const p = "<div>";\n`);
writeFileSync(join(work, ELEMENT_SET_FILE), "ignored");
const built = elementSetFor(work, ["#doctype:html", "#text", "article", "p"]);
ok("the build scan unions page tags with the sources' tags", built.tags.join(",") === "article,dialog,p");
ok("the build scan is complete when every source is", built.complete);
mkdirSync(join(work, "src", "cache"), { recursive: true });
writeFileSync(join(work, "src", "cache", "mod.js"), `document.createElement("section");\n`);
const withCacheDir = elementSetFor(work, ["p"]);
ok("an app directory named cache is scanned", withCacheDir.tags.includes("section") && withCacheDir.complete);
// A cached build writes the fact into a workspace whose build directory does not exist yet.
mkdirSync(join(work, "fresh"), { recursive: true });
const fresh = join(work, "fresh", ".native");
writeElementSet(fresh, { tags: ["p"], complete: true });
ok("writing the fact creates the build directory", JSON.parse(readFileSync(join(fresh, ELEMENT_SET_FILE), "utf8")).tags.join(",") === "p");

// A project cannot aim the fact write outside its build directory: a linked fact or a linked
// build directory is refused, and the outside file is untouched.
if (process.platform !== "win32") {
  const outside = join(work, "outside-fact.txt");
  writeFileSync(outside, "outside");
  const linked = join(work, "linked-fact");
  mkdirSync(linked, { recursive: true });
  symlinkSync(outside, join(linked, ELEMENT_SET_FILE), "file");
  let refusedFact = false;
  try {
    writeElementSet(linked, { tags: ["p"], complete: true });
  } catch {
    refusedFact = true;
  }
  ok("a linked element-set fact is refused", refusedFact && readFileSync(outside, "utf8") === "outside");
  const linkedDirApp = join(work, "linked-dir");
  mkdirSync(linkedDirApp, { recursive: true });
  symlinkSync(linked, join(linkedDirApp, ".native"), "dir");
  let refusedDir = false;
  try {
    writeElementSet(join(linkedDirApp, ".native"), { tags: ["p"], complete: true });
  } catch {
    refusedDir = true;
  }
  ok("a linked build directory is refused", refusedDir && readFileSync(outside, "utf8") === "outside");
}
writeFileSync(join(work, "src", "deps", "lib.js"), `export const el = document.createElement(name);\n`);
const dynamic = elementSetFor(work, ["p"]);
ok("one dynamic source makes the build scan incomplete", !dynamic.complete && dynamic.tags.join(",") === "dialog,p,section");
rmSync(work, { recursive: true, force: true });

if (failed > 0) process.exit(1);
