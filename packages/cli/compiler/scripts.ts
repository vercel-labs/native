// Turning the page's classic scripts into modules scriptc can compile: the browser globals a
// script names become imports, and the window's handler properties it assigns bare become
// `window.on…`, as a classic script's implicit global would.

import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { GLOBALS, WORKER_GLOBALS } from "./globals.ts";
import { ROOT } from "./root.ts";
import { NODE_SUPPLIED } from "./dom-globals.ts";
import { rewriteWorkerConstructions } from "./worker-entries.ts";

const RUNTIME = join(ROOT, "runtime");

/** A source file scriptc compiles as JavaScript: no type checking, no type positions. */
export function isJs(path: string): boolean {
  return /\.[cm]?jsx?$/.test(path);
}

/** A module specifier for `target` as seen from `fromDir`: a URL, so forward slashes everywhere. */
export function importPath(fromDir: string, target: string): string {
  let p = relative(fromDir, target).split("\\").join("/");
  if (!p.startsWith(".")) p = "./" + p;
  return p;
}

/** True when `text` uses `name` as a global. A file that declares the name itself shadows the
 *  global, as it would in a browser, so no import is needed — and importing it would collide. */
export function mentions(text: string, name: string): boolean {
  if (!new RegExp(`\\b${name}\\b`).test(text)) return false;
  // A declaration may be indented (inside a function, say): only the keyword has to start the
  // line once its leading whitespace is allowed for. `export default class` and `abstract class`
  // bind at the top level too.
  return !new RegExp(
    `^\\s*(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:async\\s+)?(?:abstract\\s+)?(?:function\\s*\\*?|class|const|let|var|interface|type|enum)\\s+${name}\\b`, "m",
  ).test(text);
}

/** The ECMAScript line terminators: a `++`/`--` cannot cross one, a postfix update cannot follow
 *  one, and a line break continues a statement only where the grammar allows it. U+2028 and U+2029
 *  are terminators as much as CR and LF are. */
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

// One-character tests the scanners run at every character, read from the character code rather
// than through a regular expression. Each answers as the expression it stands for would, a missing
// character included: `/[\w$]/.test(undefined)` reads the string "undefined", so it is true.

/** `/\s/.test(c)`: whitespace or a line terminator. */
function isSpace(c: string | undefined): boolean {
  return c !== undefined && isSpaceCode(c.charCodeAt(0));
}

/** `isSpace`, from a character code. */
function isSpaceCode(n: number): boolean {
  return n === 32 || (n >= 9 && n <= 13) || (n >= 160 && (n === 160 || n === 5760 || (n >= 8192 && n <= 8202) ||
    n === 8232 || n === 8233 || n === 8239 || n === 8287 || n === 12288 || n === 65279));
}

/** `isNameChar`, from a character code. */
function isNameCode(n: number): boolean {
  return (n >= 97 && n <= 122) || (n >= 65 && n <= 90) || (n >= 48 && n <= 57) || n === 95 || n === 36;
}

/** `LINE_TERMINATOR.test(c)`. */
function isLineTerminator(c: string | undefined): boolean {
  if (c === undefined) return false;
  const n = c.charCodeAt(0);
  return n === 10 || n === 13 || n === 8232 || n === 8233;
}

/** `/[A-Za-z_$]/.test(c)`: a character an identifier may start with. */
function isNameStart(c: string | undefined): boolean {
  if (c === undefined) return true;
  const n = c.charCodeAt(0);
  return (n >= 97 && n <= 122) || (n >= 65 && n <= 90) || n === 95 || n === 36;
}

/** `/[0-9]/.test(c)`. */
function isDigit(c: string | undefined): boolean {
  if (c === undefined) return false;
  const n = c.charCodeAt(0);
  return n >= 48 && n <= 57;
}

/** `/[\w$]/.test(c)`: a character an identifier may hold. */
function isNameChar(c: string | undefined): boolean {
  return isNameStart(c) || isDigit(c);
}

/** `/[\w$.]/.test(c)`: a name's character or a dot. */
function isNameCharOrDot(c: string | undefined): boolean {
  return isNameChar(c) || c === ".";
}

/**
 * The program text with comments blanked and the inside of string literals blanked, keeping the
 * quotes and the code a template literal's `${…}` holds, so a scan for statements sees only code.
 * A line terminator a comment holds is kept where it stood, because a `;` a line break inserts, and
 * a postfix `++` a line break forbids, depend on it; one inside a string or template literal's
 * content is text, not a break, so it is blanked with the rest. An `import` written in a comment or
 * a string is not an import.
 */
function codeOnly(text: string): string {
  const n = text.length;
  // How each character is blanked: 0 keeps it, 1 blanks it unless it is a line terminator, 2
  // blanks it whatever it is. The text is copied once at the end, with its marks applied.
  const blanked = new Uint8Array(n);
  // `keepLines` holds the line terminators a comment leaves in place, since a `;` a line break
  // inserts depends on them. A string or template literal's content has none: a `\`-newline there
  // is a line continuation, and a newline in a template is text, so both blank whole and the scan
  // sees no statement break.
  const blank = (from: number, to: number, keepLines = true): void => {
    const kind = keepLines ? 1 : 2;
    for (let k = from; k < to && k < n; k++) if (blanked[k] < kind) blanked[k] = kind;
  };
  // 0 = code, 1 = template literal content. `braces` counts the open braces of the `${…}` on top.
  const stack: number[] = [0];
  const braces: number[] = [];
  // Where the last significant token leaves the scanner: a `/` after one of these starts a regular
  // expression rather than dividing. A regex body may hold a quote, and read as a string it would
  // blank the code after it, so the body is read here and blanked whole.
  let prev = "";
  let prevWord = "";
  // A `)` that closes an `if`/`while`/`for`/`with`/`switch`/`catch` head ends a value, but a `/`
  // after it starts a regex: `if (ok) /re/.test(s)`. The word a `.` qualifies (`obj.of`) is a
  // property name, not the keyword `of`, so it allows no regex after it either.
  const heads: boolean[] = [];
  // A `{` opens a statement block (after a control head, `else`, `do`, `try`, `finally`, at the
  // start of a statement, or after a `case`/label colon) or an expression's own braces (an object
  // literal, a function's or class's body). Only a statement block's `}` completes a statement, so
  // a `/` right after it starts a regular expression; after an expression's `}` the slash divides.
  const blockBraces: boolean[] = [];
  // The nesting each waiting `?` stood at, and whether the last `:` belonged to an expression — a
  // ternary's alternate or an object literal's key — rather than to a `case` or a label.
  const ternaries: number[] = [];
  let colonExpr = false;
  let nest = 0;
  // A function or class declaration's body `}` completes a statement, so a regex may follow it,
  // while an expression's body `}` ends a value and a `/` there divides. `pendingFn` is the
  // `function` keyword just read, waiting for the `(` that opens its params; `fnParams` tracks
  // those groups, `fnBodies` and `classBodies` the depth each declaration's body opens at.
  let pendingFn: boolean | null = null;
  const fnParams: { depth: number; declares: boolean }[] = [];
  const fnBodies: { depth: number; declares: boolean }[] = [];
  const classBodies: { depth: number; declares: boolean }[] = [];
  // The token before a same-line `async`, so the token before the modifier decides whether the
  // `function` after it declares or is an expression. `broke` is whether a line terminator stood
  // before that token, which ends a `return` ahead of it.
  let asyncBefore: { before: string; beforeWord: string; end: number; broke: boolean } | null = null;
  /** Whether a `function`/`class` keyword here begins a statement, whose body `}` completes it,
   *  rather than an expression, whose body `}` ends a value. */
  const declaresHere = (before: string, beforeWord: string): boolean =>
    before === ":" ? !colonExpr :
      before === "" || ("([,?=!&|+-*/%^~<>".indexOf(before) < 0 &&
        !/^(?:return|typeof|in|of|case|delete|void|throw|new|yield|await|instanceof)$/.test(beforeWord));
  // A `return`, `yield` or `throw` ends its statement at a line terminator (a restricted
  // production), so the `function` or `class` on the line below begins a statement and declares
  // its name. Without that break `return function () {}` is the keyword's operand instead.
  const ASI_WORDS = /^(?:return|throw|yield)$/;
  const declaresToken = (before: string, beforeWord: string, broke: boolean): boolean =>
    declaresHere(before, beforeWord) || (broke && ASI_WORDS.test(beforeWord));
  /** Whether only whitespace and comments stand between `from` and `to`, so a same-line `async`
   *  still modifies the `function` after it. A line terminator in that span — inside a comment
   *  too — ends the modifier's reach: `async\nfunction () {}` is no async function. */
  const onlyTrivia = (from: number, to: number): boolean => {
    let k = from;
    while (k < to) {
      const c = text[k];
      if (isLineTerminator(c)) return false;
      if (isSpace(c)) {
        k++;
        continue;
      }
      if (c === "/" && text[k + 1] === "/") return false;
      if (c === "/" && text[k + 1] === "*") {
        const close = text.indexOf("*/", k + 2);
        if (close < 0 || close + 2 > to || LINE_TERMINATOR.test(text.slice(k, close + 2))) return false;
        k = close + 2;
        continue;
      }
      return false;
    }
    return true;
  };
  let broke = false;
  const exprStart = (): boolean =>
    prev === "" || prev === "=>" || prev === "head)" || prev === "block}" ||
    "([{,;:=!&|?+-*%^~<>".indexOf(prev) >= 0 ||
    /^(return|typeof|case|in|of|delete|void|throw|new|do|else|yield|await|instanceof)$/.test(prevWord);
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (stack[stack.length - 1] === 1) {
      if (c === "\\") {
        blank(i, i + 2, false);
        i += 2;
      } else if (c === "`") {
        stack.pop();
        prev = "`";
        prevWord = "";
        i++;
      } else if (c === "$" && text[i + 1] === "{") {
        stack.push(0);
        braces.push(0);
        prev = "{";
        prevWord = "";
        nest++;
        i += 2;
      } else {
        blank(i, i + 1, false);
        i++;
      }
      continue;
    }
    // Whitespace leaves the last token in place: a `/` on the next line still follows it.
    if (isSpace(c)) {
      const run = spaceRun(text, i);
      if (run % 2 === 1) broke = true;
      i = Math.floor(run / 2);
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      // A line comment ends at any line terminator, not only at `\n`: U+2028 and U+2029 end one
      // too, and a `\r` alone does as well.
      let end = i;
      while (end < n && !isLineTerminator(text[end])) end++;
      blank(i, end);
      broke = true;
      i = end;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close < 0 ? n : close + 2;
      blank(i, end);
      if (LINE_TERMINATOR.test(text.slice(i, end))) broke = true;
      i = end;
      continue;
    }
    // A token begins here: the break recorded since the previous one is what a restricted
    // production after `return` or `yield` sees.
    const lineStart = broke;
    broke = false;
    if (c === "/" && exprStart()) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      for (; j < n; j++) {
        const d = text[j];
        if (d === "\n") break;
        if (d === "\\") {
          j++;
          continue;
        }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) {
          closed = true;
          break;
        }
      }
      if (!closed) {
        // A lone slash divides; the body was never a regex.
        prev = "/";
        prevWord = "";
        i++;
        continue;
      }
      // Keep the slashes and blank the body: a quote or a brace in it is not code.
      blank(i + 1, j);
      i = j + 1;
      prev = "w";
      prevWord = "";
      continue;
    }
    if (c === "'" || c === '"') {
      let k = i + 1;
      let closed = false;
      while (k < n) {
        if (text[k] === "\\") {
          // A `\`-newline is a line continuation inside the string, CRLF included, not a break.
          k += text[k + 1] === "\r" && text[k + 2] === "\n" ? 3 : 2;
          continue;
        }
        if (text[k] === c) {
          closed = true;
          break;
        }
        // A raw CR or LF ends a quoted string, but U+2028 and U+2029 are valid in one (ES2019), so
        // they are literal content and blank with the rest, not a statement break.
        if (text[k] === "\n" || text[k] === "\r") break;
        k++;
      }
      blank(i + 1, k, false);
      // Step past the closing quote: left on it, it would open a second string and blank the
      // code between the two quotes, a brace included.
      i = closed ? k + 1 : k;
      prev = c;
      prevWord = "";
      continue;
    }
    if (c === "`") {
      stack.push(1);
      prev = "`";
      prevWord = "";
      i++;
      continue;
    }
    if (c === "(") {
      heads.push(/^(?:if|while|for|with|switch|catch)$/.test(prevWord));
      // The `(` that follows a `function` keyword opens its params; the `)` that closes them is
      // where its body, and whether that body's `}` completes a statement, is known.
      if (pendingFn !== null) {
        fnParams.push({ depth: nest + 1, declares: pendingFn });
        pendingFn = null;
      }
      nest++;
      prev = "(";
      prevWord = "";
      i++;
      continue;
    }
    if (c === ")") {
      const head = heads.length > 0 && heads.pop() === true;
      if (fnParams.length > 0 && fnParams[fnParams.length - 1].depth === nest) {
        const group = fnParams.pop();
        if (group !== undefined) fnBodies.push({ depth: nest - 1, declares: group.declares });
      }
      if (nest > 0) nest--;
      prev = head ? "head)" : ")";
      prevWord = "";
      i++;
      continue;
    }
    if (c === "{") {
      if (braces.length > 0) braces[braces.length - 1]++;
      // A declaration's body is the `{` at the depth its params named; a heritage expression's
      // object literal or a type's braces is not the body. Everything else follows the statement's
      // own structure: after a control head, `else`, `do`, `try` or `finally`, at the start of a
      // statement, or after a `case`/label colon a block begins; otherwise these are an
      // expression's braces.
      let block: boolean;
      if (fnBodies.length > 0 && fnBodies[fnBodies.length - 1].depth === nest) {
        block = fnBodies.pop()?.declares === true;
      } else if (classBodies.length > 0 && classBodies[classBodies.length - 1].depth === nest &&
        prevWord !== "extends" && "([,:?=!&|+-*/%^~<>".indexOf(prev) < 0) {
        block = classBodies.pop()?.declares === true;
      } else {
        block = prev === "head)" || prev === "" || prev === ";" || prev === "{" ||
          prev === "}" || prev === "block}" || (prev === ":" && !colonExpr) ||
          /^(?:else|do|try|catch|finally)$/.test(prevWord);
      }
      blockBraces.push(block);
      nest++;
      prev = "{";
      prevWord = "";
      i++;
      continue;
    }
    if (c === "}") {
      if (braces.length > 0) {
        if (braces[braces.length - 1] === 0) {
          // This `}` closes a template literal's `${…}`: its braces were never a block of code.
          braces.pop();
          stack.pop();
          if (nest > 0) nest--;
          prev = "}";
          prevWord = "";
          i++;
          continue;
        }
        braces[braces.length - 1]--;
      }
      const block = blockBraces.pop() === true;
      if (nest > 0) nest--;
      prev = block ? "block}" : "}";
      prevWord = "";
      i++;
      continue;
    }
    if (isNameStart(c) && (i === 0 || !isNameChar(text[i - 1]))) {
      let k = i + 1;
      while (k < n && isNameChar(text[k])) k++;
      // A property name after a `.` is not the keyword it spells (`obj.of`). The last token
      // survives whitespace and comments, so `obj. /* c */ of` counts as a property too.
      const qualified = prev === ".";
      const before = prev;
      const beforeWord = prevWord;
      const word = text.slice(i, k);
      prev = "w";
      prevWord = qualified ? "" : word;
      if (!qualified) {
        if (word === "async") asyncBefore = { before, beforeWord, end: k, broke: lineStart };
        else if (word === "class") {
          classBodies.push({ depth: nest, declares: declaresToken(before, beforeWord, lineStart) });
        } else if (word === "function") {
          // A same-line `async` modifies the function that follows, and the token before the
          // modifier is the one that decides: `const f = async function () {}` is a value.
          let declaresBefore = before;
          let declaresWord = beforeWord;
          let declaresBroke = lineStart;
          if (beforeWord === "async" && asyncBefore !== null && onlyTrivia(asyncBefore.end, i)) {
            declaresBefore = asyncBefore.before;
            declaresWord = asyncBefore.beforeWord;
            declaresBroke = asyncBefore.broke;
          }
          pendingFn = declaresToken(declaresBefore, declaresWord, declaresBroke);
        }
      }
      i = k;
      continue;
    }
    if (isDigit(c) || (c === "." && isDigit(text[i + 1] ?? ""))) {
      let k = i + 1;
      while (k < n && isNameCharOrDot(text[k])) k++;
      prev = "w";
      prevWord = "";
      i = k;
      continue;
    }
    // A postfix `++`/`--` ends a value, so the next slash divides; a prefix one starts an
    // expression, and the name after it is read next.
    if ((c === "+" || c === "-") && text[i + 1] === c) {
      prev = "w";
      prevWord = "";
      i += 2;
      continue;
    }
    // An arrow's `>` starts the expression body; a comparison's `>` ends a value.
    if (c === "=" && text[i + 1] === ">") {
      prev = "=>";
      prevWord = "";
      i += 2;
      continue;
    }
    // A `[` opens a nested expression and a `]` closes it, so a `?` and its `:` are matched at the
    // nesting they stood at: `a[b ? c : d]` holds both inside the brackets.
    if (c === "[") nest++;
    else if (c === "]" && nest > 0) nest--;
    // A `?` waits for the `:` that ends its consequent; the `:` of an expression is a ternary's
    // alternate or an object literal's key, while one that begins a statement is a `case` or label.
    if (c === "?" && text[i + 1] !== "?" && text[i + 1] !== "." && (i === 0 || text[i - 1] !== "?")) {
      ternaries.push(nest);
    } else if (c === ":") {
      const ternary = ternaries.length > 0 && ternaries[ternaries.length - 1] === nest;
      if (ternary) ternaries.pop();
      colonExpr = ternary || (blockBraces.length > 0 && blockBraces[blockBraces.length - 1] === false);
    } else colonExpr = false;
    // Only a `*` and a name may stand between a `function` keyword and its params `(`; any other
    // token there means the keyword spelled a property name and no declaration follows it.
    if (pendingFn !== null && c !== "*") pendingFn = null;
    prev = c;
    prevWord = "";
    i++;
  }
  return blankedText(text, blanked);
}

const SURROGATE = /[\uD800-\uDFFF]/;
// A Uint16Array holds its codes in the platform's byte order, so the decoder reads that order; it keeps
// a leading U+FEFF, so the text stays as long as the one it was made from.
const UTF16 = new TextDecoder(new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? "utf-16le" : "utf-16be", { ignoreBOM: true });

/** `text` with the characters `blanked` marks turned to spaces: a 1 keeps a line terminator where
 *  it stands, a 2 blanks it too. The characters are copied as codes and turned back into one
 *  string, so no string is made per character. */
function blankedText(text: string, blanked: Uint8Array): string {
  const n = text.length;
  const codes = new Uint16Array(n);
  for (let k = 0; k < n; k++) {
    const c = text.charCodeAt(k);
    const kind = blanked[k];
    codes[k] = kind === 0 || (kind === 1 && (c === 10 || c === 13 || c === 8232 || c === 8233)) ? c : 32;
  }
  // A decoder turns a lone surrogate into U+FFFD, so a text that holds a surrogate at all is
  // turned back a chunk of codes at a time instead, which keeps every code as it was.
  if (!SURROGATE.test(text)) return UTF16.decode(codes);
  const parts: string[] = [];
  const CHUNK = 8192;
  for (let k = 0; k < n; k += CHUNK) {
    const end = Math.min(n, k + CHUNK);
    let chunk = "";
    for (let j = k; j < end; j++) chunk += String.fromCharCode(codes[j]);
    parts.push(chunk);
  }
  return parts.join("");
}

/** The index of the quote that closes the string starting at `quote`, or -1. */
function stringEnd(code: string, quote: number): number {
  const q = code[quote];
  for (let k = quote + 1; k < code.length; k++) {
    if (code[k] === "\\") {
      k++;
      continue;
    }
    if (code[k] === q) return k;
  }
  return -1;
}

/** True when the directive prologue that begins at `at` holds a `"use strict"` directive: the
 *  leading string-literal statements, with the comments and blank lines allowed before and
 *  between them. A function body or a whole script that has one is strict, so an undeclared
 *  assignment in it throws instead of writing the page's global object. */
function useStrictAt(text: string, at: number): boolean {
  // The first index at or after `from` that holds no whitespace or comment, and whether a line
  // terminator stood among them; `at` is -1 when a block comment never closes. A line comment
  // ends at the line terminator it runs to, so one always leaves a break behind.
  const skipTrivia = (from: number): { at: number; broke: boolean } => {
    let i = from;
    let broke = false;
    for (;;) {
      const c = text[i];
      if (c === undefined) return { at: i, broke };
      if (isSpace(c)) {
        if (isLineTerminator(c)) broke = true;
        i++;
        continue;
      }
      if (c === "/" && text[i + 1] === "/") {
        let end = i;
        while (end < text.length && !isLineTerminator(text[end])) end++;
        broke = true;
        i = end;
        continue;
      }
      if (c === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end < 0) return { at: -1, broke };
        if (LINE_TERMINATOR.test(text.slice(i, end))) broke = true;
        i = end + 2;
        continue;
      }
      return { at: i, broke };
    }
  };
  // A token that continues the expression a string literal opened: an operator, a call's or an
  // index's bracket, a tagged template, a member, a ternary, or an `in`/`instanceof`. A line break
  // before any other token lets ASI end the statement, and the string is then a directive of its own.
  // A `++`/`--` cannot continue it: a postfix update cannot follow a string literal or a line
  // terminator, so the pair is a prefix update that begins a new statement.
  const continues = (at: number): boolean => {
    const c = text[at];
    if (c === undefined) return false;
    if ("([`+-*/%&|^<>=?:,.".indexOf(c) >= 0) return !((c === "+" || c === "-") && text[at + 1] === c);
    if (c === "i" || c === "o") {
      let end = at;
      while (end < text.length && isNameChar(text[end])) end++;
      const word = text.slice(at, end);
      return word === "in" || word === "instanceof";
    }
    return false;
  };
  let i = at;
  for (;;) {
    const start = skipTrivia(i);
    if (start.at < 0) return false;
    i = start.at;
    const quote = text[i];
    if (quote !== "'" && quote !== '"') return false;
    const close = stringEnd(text, i);
    if (close < 0) return false;
    const directive = text.slice(i + 1, close) === "use strict";
    const after = skipTrivia(close + 1);
    if (after.at < 0) return false;
    const next = text[after.at];
    // The string stands as a directive only when its statement ends after it: at a `;`, at the
    // block's `}` or the end of the text, or at a line break whose next token cannot continue the
    // expression. `"use strict" + 1` and `"use strict"\n+ 1` are one expression, not a directive.
    const ends = next === undefined || next === ";" || next === "}" || (after.broke && !continues(after.at));
    if (!ends) return false;
    if (directive) return true;
    if (next === undefined || next === "}") return false;
    i = next === ";" ? after.at + 1 : after.at;
  }
}

/** The bindings of the import declaration that starts after `import` at `at`, and where the
 *  declaration ends: a side-effect import stops at its specifier, so the next statement's `from`
 *  is never read as its own. */
function readImport(code: string, at: number): { bound: string[]; end: number } | null {
  const rest = code.slice(at);
  const bound: string[] = [];
  const sideEffect = /^\s*(["'])/.exec(rest);
  if (sideEffect !== null) {
    const close = stringEnd(code, at + sideEffect[0].length - 1);
    return close < 0 ? null : { bound, end: close + 1 };
  }
  const equals = /^\s*([A-Za-z_$][\w$]*)\s*=/.exec(rest);
  if (equals !== null) {
    bound.push(equals[1]);
    return { bound, end: at + equals[0].length };
  }
  const clause = /^\s*(?:type\s+)?([^;]*?)\s+from\s*(["'])/.exec(rest);
  if (clause === null) return null;
  const text = clause[1];
  // `import * as N from` and `import d, * as N from` both bind N.
  const star = /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(text);
  if (star !== null) bound.push(star[1]);
  const def = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(text.trim());
  if (def !== null) bound.push(def[1]);
  const named = /\{([\s\S]*)\}/.exec(text);
  if (named !== null) {
    for (const raw of named[1].split(",")) {
      const spec = raw.trim().replace(/^type\s+/, "");
      const local = /(?:^|\bas\s+)([A-Za-z_$][\w$]*)$/.exec(spec);
      if (local !== null) bound.push(local[1]);
    }
  }
  const close = stringEnd(code, at + clause[0].length - 1);
  return { bound, end: close < 0 ? at + clause[0].length : close + 1 };
}

/**
 * The names a file's own import statements bind: a default binding, a namespace
 * (`import * as Option`), named bindings with or without `as`, and `import X = require(...)`.
 * A module that imports a name shadows the global of that name, exactly as a browser's module
 * does, so the build must not inject an import for it — doing so put two bindings of one name in
 * the module and stopped the compile (SC0001 "Duplicate identifier"), as effect's modules that
 * import their own `Option` did.
 *
 * The text is scanned, not matched: comments and the inside of string literals are blanked first,
 * so an `import` written in a comment or a template string binds nothing; a template literal's
 * `${…}` is code and is kept; a side-effect import ends at its own specifier, so a following
 * statement's `from` is never read as its clause; and brace depth skips a declaration inside
 * `declare module` or any other block, which doesn't shadow a page global either.
 */
export function importBindings(text: string): Set<string> {
  const bound = new Set<string>();
  const code = codeOnly(text);
  const n = code.length;
  let depth = 0;
  let lineStart = true;
  let i = 0;
  while (i < n) {
    const c = code[i];
    if (c === "\n") {
      lineStart = true;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (c === "{") {
      depth++;
      lineStart = false;
      i++;
      continue;
    }
    if (c === "}") {
      if (depth > 0) depth--;
      lineStart = false;
      i++;
      continue;
    }
    if (depth === 0 && lineStart && code.startsWith("import", i) && !isNameCharOrDot(code[i + 6] ?? "")) {
      // `import(` is a dynamic import and `import.meta` is the module record: expressions, not
      // declarations, so neither binds a name however the statement ends.
      // A newline or a comment may sit between `import` and its argument, as in a token stream:
      // skip all whitespace (the comments are already spaces) before asking what follows.
      let k = i + 6;
      while (k < n && isSpace(code[k])) k++;
      if (code[k] !== "(" && code[k] !== ".") {
        const parsed = readImport(code, i + 6);
        if (parsed !== null) {
          for (const name of parsed.bound) bound.add(name);
          i = parsed.end;
          lineStart = false;
          continue;
        }
      }
    }
    lineStart = false;
    i++;
  }
  return bound;
}
/**
 * True when every use of `name` in `text` is a type position — an annotation, a cast, a generic
 * argument or a union — so the name needs no value binding and the type world the program checks
 * against supplies it.
 */
export function typeOnlyUse(text: string, name: string): boolean {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `extends` is a value use: a class that extends the runtime's class needs its constructor.
  const rest = text
    .replace(new RegExp(`(?::|\\bas|\\bimplements)\\s*${n}\\b`, "g"), "")
    .replace(new RegExp(`[<|&]\\s*${n}\\b`, "g"), "")
    .replace(new RegExp(`\\b${n}\\s*\\[\\]`, "g"), "");
  return !new RegExp(`\\b${n}\\b`).test(rest);
}

/** True when the source has a top-level import or export, so it is a module rather than a classic
 *  script: its declarations stay its own and never become the page's. */
export function isModuleText(text: string): boolean {
  return /^\s*(?:import|export)\b/m.test(text);
}

/** The window's event handler properties, which a classic script may assign as implicit globals. */
const WINDOW_HANDLERS = [
  "onload", "onresize", "onscroll", "onerror", "onunload", "onbeforeunload", "onhashchange",
  "onpopstate", "onmessage", "onpagehide", "onpageshow", "onfocus", "onblur", "onclick",
  "ondblclick", "onstorage", "onrejectionhandled", "onunhandledrejection", "onbeforeprint",
  "onafterprint", "onlanguagechange", "onoffline", "ononline",
];

/**
 * A classic script's bare `onload = …` assigns a window property. In a module it has to name the
 * window, so a statement that starts with one of the handler names is pointed at `window`.
 */
export function classicGlobals(text: string): string {
  const names = WINDOW_HANDLERS.join("|");
  return text.replace(new RegExp(`(^[ \\t]*|[;{}][ \\t]*)(?:\\.\\.\\.)?(${names})([ \\t]*=(?!=))`, "gm"),
    (_m, lead: string, name: string, eq: string) => `${lead}window.${name}${eq}`);
}

/** JavaScript's reserved words: an element can't lend one of these to the window. */
const RESERVED = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
  "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import",
  "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield", "let", "static", "await", "implements",
  "interface", "package", "private", "protected", "public", "arguments", "eval", "undefined",
]);

/** Window properties named access never reaches: the name is the window's own already, so the
 *  element with that id doesn't appear under it (HTML's named access on the window object). */
const WINDOW_OWNED = new Set([
  "window", "self", "document", "top", "parent", "location", "history", "name", "status", "length",
  "closed", "opener", "frames", "origin", "event", "external", "screen", "navigator", "console",
  "performance", "localStorage", "sessionStorage", "indexedDB", "caches", "crypto", "customElements",
  "devicePixelRatio", "innerWidth", "innerHeight", "outerWidth", "outerHeight", "scrollX", "scrollY",
  "pageXOffset", "pageYOffset", "locationbar", "menubar", "personalbar", "scrollbars", "statusbar",
  "toolbar", "frameElement", "visualViewport", "speechSynthesis", "getSelection", "getComputedStyle",
  "matchMedia", "reportError", "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout",
  "setInterval", "clearInterval", "queueMicrotask", "fetch", "alert", "confirm", "prompt", "print",
  "focus", "blur", "open", "close", "stop", "postMessage", "addEventListener",
  "removeEventListener", "dispatchEvent", "scroll", "scrollTo", "scrollBy", "structuredClone",
]);

/**
 * HTML's named access on the window: an element with an id is also a global of that name, so a
 * classic script can write `child.style` for `<div id="child">`. The engine binds the names the
 * scripts actually use, once, after the DOM is built — the ones that aren't already a global or
 * the script's own.
 */
export function namedAccess(text: string, ids: string[]): string {
  let out = "";
  const seen = new Set<string>();
  // A name a script declares at its top level shadows the element's: a declaration inside a
  // function doesn't, though, and the script after it still reaches the element by its id.
  const declared = topLevelDeclarations(text);
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(id)) continue;
    if (RESERVED.has(id) || WINDOW_OWNED.has(id) || declared.has(id)) continue;
    if (GLOBALS.some((g) => g.values.indexOf(id) >= 0 || g.types.indexOf(id) >= 0)) continue;
    // The element is reachable only if some script names it; whether a script declares it at the
    // top level is the check above.
    if (!new RegExp("\\b" + id + "\\b").test(text)) continue;
    out += `var ${id} = document.getElementById(${JSON.stringify(id)});\n`;
  }
  return out;
}

/** One top-level statement of a classic script, and whether it declares a name. */
export interface ScriptStatement {
  text: string;
  decl: boolean;
  /** Where the statement starts in the script's text, so a copy of it can be reported against
   *  the line the script wrote. */
  at: number;
}

/** The next word after `i`, for the tokens that continue a statement past its closing brace. */
function nextWord(text: string, i: number): string {
  let j = i;
  while (j < text.length && isSpace(text[j])) j++;
  const m = /^[A-Za-z]+/.exec(text.slice(j, j + 10));
  return m === null ? "" : m[0];
}

/** The next character that isn't whitespace or a comment, or "" at the end. */
function nextSignificant(text: string, i: number): string {
  let j = i;
  for (;;) {
    while (j < text.length && isSpace(text[j])) j++;
    if (text[j] === "/" && text[j + 1] === "/") {
      const nl = text.indexOf("\n", j);
      j = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (text[j] === "/" && text[j + 1] === "*") {
      const close = text.indexOf("*/", j + 2);
      j = close < 0 ? text.length : close + 2;
      continue;
    }
    return text[j] ?? "";
  }
}

/** Characters that, right after a top-level `}`, continue the same expression rather than
 *  starting a new statement. A closing brace ends a function or object expression as often as
 *  it ends a block, and minified code puts the next declarator or operator right after it
 *  (`var f = function(){}, g = 1;`); ending the statement there would emit the rest as a
 *  statement beginning with `,`, which is not JavaScript. */
const CONTINUES_EXPRESSION = new Set([",", ".", "?", ":", "+", "-", "*", "/", "%", "&", "|", "^", "<", ">", "=", "!", "~", ")", "]", "}", "(", "[", "`"]);

/** The index of the quote that closes the string literal starting at `start`, or the end of its
 *  line: a string a script never closes stops there in a browser too. */
function literalStringEnd(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i;
    if (text[i] === "\n") return i;
    i++;
  }
  return text.length;
}

/** The index of the backtick that closes the template literal starting at `start`. An
 *  interpolation is code: its braces, strings and nested templates are scanned, so a `}` inside
 *  `${…}` is not read as the statement's. */
function templateLiteralEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") return i;
    if (c === "$" && text[i + 1] === "{") {
      i = interpolationClose(text, i + 2) + 1;
      continue;
    }
    i++;
  }
  return text.length;
}

/** The index of the `}` that closes the interpolation whose code starts at `start`. */
function interpolationClose(text: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i = literalStringEnd(text, i) + 1;
      continue;
    }
    if (c === "`") {
      i = templateLiteralEnd(text, i) + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return text.length;
}

/** The index of the last character of the regular expression literal starting at `start`. A `/`
 *  divides as often as it opens a pattern, so the scanner only reads a regex where a value can
 *  begin; a pattern's `;`, `{` or `}` must not look like the statement's. */
function regexLiteralEnd(text: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      i++;
      while (i < text.length && /[a-z]/i.test(text[i])) i++;
      return i - 1;
    } else if (c === "\n" && !inClass) break;
    i++;
  }
  return i - 1;
}

/**
 * A classic script's top-level statements, in order. Depth is tracked so a `;` or a `}` inside a
 * block, an object literal or a for-header doesn't end the statement; a closing brace ends one
 * unless `else`, `catch`, `finally`, a do-while's `while` or the rest of an expression follows
 * it. Strings, template literals (interpolations included) and regular expressions are skipped
 * whole, so their contents can't end a statement either.
 */
export function scriptStatements(text: string): ScriptStatement[] {
  const out: ScriptStatement[] = [];
  let depth = 0;
  let start = -1;
  const push = (end: number): void => {
    if (start < 0) return;
    const at = start;
    const s = text.slice(at, end).trim();
    start = -1;
    if (s === "") return;
    out.push({ text: s, decl: isDeclaration(s), at });
  };
  const begin = (at: number): void => {
    if (start < 0) start = at;
  };
  // Where the last significant token left the scanner, so a `/` can be told apart from a regex.
  let prev = "";
  let prevWord = "";
  const regexAllowed = (): boolean =>
    prev === "" || "([{,;:=!&|?+-*%^~<>".includes(prev) ||
    /^(return|typeof|case|in|of|delete|void|throw|new|do|else|yield|await|instanceof)$/.test(prevWord);
  const literal = (): void => {
    prev = "w";
    prevWord = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 1;
      continue;
    }
    if (c === "/" && regexAllowed()) {
      begin(i);
      i = regexLiteralEnd(text, i);
      literal();
      continue;
    }
    if (c === '"' || c === "'") {
      begin(i);
      i = literalStringEnd(text, i);
      literal();
      continue;
    }
    if (c === "`") {
      begin(i);
      i = templateLiteralEnd(text, i);
      literal();
      continue;
    }
    if (start < 0 && !isSpace(c)) start = i;
    if ((c === "+" && text[i + 1] === "+") || (c === "-" && text[i + 1] === "-")) {
      // An increment or decrement leaves a value where a value can stand, so a `/` after it
      // divides (`a++ / b / c`) instead of opening a pattern, as it does after any other value.
      i++;
      prev = "w";
      prevWord = "";
      continue;
    }
    if (c === "{" || c === "(" || c === "[") {
      depth++;
      prev = c;
      prevWord = "";
      continue;
    }
    if (c === "}" || c === ")" || c === "]") {
      depth--;
      prev = c;
      prevWord = "";
      if (depth === 0 && c === "}") {
        const word = nextWord(text, i + 1);
        if (word === "else" || word === "catch" || word === "finally" || word === "while") continue;
        // A `}` can close a function, class or object expression inside a larger statement.
        // When the next token continues that expression, the statement goes on — but a `(` or
        // `[` after a declaration or a block starts a new statement: a browser reads
        // `function f() {}\n(function () { … })()` as a declaration followed by a call of the
        // IIFE, and merging the two would hoist the IIFE out of the script's error boundary.
        const next = nextSignificant(text, i + 1);
        if (next === "(" || next === "[") {
          const written = start < 0 ? "" : text.slice(start, i + 1).trimStart();
          if (/^(?:(?:async\s+)?function\b|class\b|abstract\s+class\b|if\b|for\b|while\b|switch\b|try\b|do\b|with\b|\{)/.test(written)) {
            push(i + 1);
            continue;
          }
        }
        if (next !== "" && CONTINUES_EXPRESSION.has(next)) continue;
        if (word === "instanceof" || word === "in") continue;
        push(i + 1);
      }
      continue;
    }
    if (!isSpace(c)) {
      prev = isNameStart(c) ? "w" : c;
      prevWord = "";
      if (isNameStart(c)) {
        let j = i;
        while (j < text.length && isNameChar(text[j])) j++;
        prevWord = text.slice(i, j);
        i = j - 1;
      }
    } else {
      continue;
    }
    if (depth === 0 && c === ";" && start >= 0) push(i + 1);
  }
  push(text.length);
  return out;
}

/**
 * True when a statement is a declaration of a name rather than code that runs. Type-side ones
 * count too: a TypeScript script's interface or type alias has to sit beside the functions that
 * name it, not inside the block its statements run in.
 */
function isDeclaration(s: string): boolean {
  return /^(?:(?:async\s+)?function\b|class\b|abstract\s+class\b|var\b|let\b|const\b|interface\b|type\b|enum\b|declare\b|namespace\b)/.test(s);
}

/**
 * A `var`, `let` or `const` statement with simple names, as the declaration to put at a module's
 * top level and the assignments to run where it stood: `const a = 1, b;` becomes `let a, b;` and
 * `a = 1;`. The initializer stays where it stood, so the statements before it run first, as a
 * browser's script order has them. An annotation moves with the name (`const a: T = v` becomes
 * `let a: T;` and `a = v;`). Null when a declarator isn't a plain name (a destructuring pattern),
 * which keeps the statement whole.
 */
export function splitVar(s: string, untypedAsAny: boolean = false): { decl: string; inits: string; names: string[] } | null {
  const m = /^(var|let|const)\s+([\s\S]*?);?\s*$/.exec(s);
  if (m === null) return null;
  const parts = splitDeclarators(m[2]);
  const decls: string[] = [];
  const inits: string[] = [];
  const names: string[] = [];
  for (const part of parts) {
    const name = /^\s*([A-Za-z_$][\w$]*)/.exec(part);
    if (name === null) return null;
    const rest = part.slice(name[0].length);
    // A type annotation runs to the initializer's `=`; without one, nothing may come between the
    // name and it.
    const eq = initializerAt(rest);
    const head = eq < 0 ? rest : rest.slice(0, eq);
    const init = eq < 0 ? "" : rest.slice(eq + 1);
    const annotation = /^\s*:\s*([\s\S]*?)\s*$/.exec(head);
    if (annotation === null && head.trim() !== "") return null;
    // A TypeScript page gets an explicit `any` on a binding it couldn't infer: the split leaves
    // the name used before its assignment (a class method), where tsc refuses to infer it.
    const type = annotation === null ? (untypedAsAny ? "any" : "") : annotation[1];
    names.push(name[0].trim());
    decls.push(type === "" ? name[0].trim() : `${name[0].trim()}: ${type}`);
    if (eq >= 0) inits.push(`${name[0].trim()} = ${init.trim()}`);
  }
  const keyword = m[1] === "var" ? "var" : "let";
  return {
    decl: `${keyword} ${decls.join(", ")};`,
    inits: inits.length === 0 ? "" : inits.join(", ") + ";",
    names,
  };
}

/**
 * The names a top-level declaration introduces: the declarators of a var, let or const, the name
 * of a function, class, interface, type alias, enum or namespace. A destructuring pattern gives
 * every identifier before its initializer, which is more than it binds — a key named in the
 * pattern counts too — and that only ever asks for one more name to be a module binding.
 */
export function declNames(s: string): string[] {
  const split = splitVar(s);
  if (split !== null) return split.names;
  const m = /^(?:(?:async\s+)?function\s*\*?|class|abstract\s+class|interface|type|enum|namespace|declare\s+(?:const|let|var|function|class))\s+([A-Za-z_$][\w$]*)/.exec(s);
  if (m !== null) return [m[1]];
  const eq = s.indexOf("=");
  return identifiersOf(eq < 0 ? s : s.slice(0, eq));
}

/** The identifiers a piece of code names, strings and comments aside. */
export function identifiersOf(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      i = j;
      continue;
    }
    if (!isNameStart(c) || (i > 0 && isNameChar(text[i - 1]))) continue;
    let j = i + 1;
    while (j < text.length && isNameChar(text[j])) j++;
    const id = text.slice(i, j);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
    i = j - 1;
  }
  return out;
}

/**
 * A declaration's declarators, split at the commas between them. A comma inside brackets or a
 * string doesn't split, and neither does one inside a type's angle brackets before its
 * initializer (`Map<string, number>` is one declarator).
 */
function splitDeclarators(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let angle = 0;
  let inType = false;
  let inInit = false;
  let quote = "";
  let at = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "\\") i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(" || c === "{" || c === "[") {
      depth++;
      continue;
    }
    if (c === ")" || c === "}" || c === "]") {
      depth--;
      continue;
    }
    if (depth !== 0) continue;
    if (!inInit) {
      if (c === ":" && !inType) inType = true;
      else if (c === "<" && inType) angle++;
      else if (c === ">" && inType && angle > 0) angle--;
      else if (c === "=" && angle === 0 && !isOperator(body, i)) inInit = true;
      continue;
    }
    if (c === ",") {
      parts.push(body.slice(at, i));
      at = i + 1;
      inType = false;
      inInit = false;
    }
  }
  parts.push(body.slice(at));
  return parts;
}

/** True for an `=` that belongs to `=>`, `==`, `<=` and the like rather than a declarator. */
function isOperator(text: string, i: number): boolean {
  const prev = i > 0 ? text[i - 1] : "";
  const next = i + 1 < text.length ? text[i + 1] : "";
  return next === ">" || next === "=" || "=!<>".indexOf(prev) >= 0;
}

/** Index of the top-level `=` that starts a declarator's initializer, or -1 if it has none. */
function initializerAt(text: string): number {
  let depth = 0;
  let angle = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "\\") i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (depth !== 0) continue;
    else if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (c === "=" && angle === 0 && !isOperator(text, i)) return i;
  }
  return -1;
}

/** Splits text at the given separator, leaving quoted and bracketed separators alone. */
function splitTopLevelText(text: string, sep: string): string[] | null {
  const parts: string[] = [];
  let depth = 0;
  let at = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "\\") i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") {
      depth--;
      if (depth < 0) return null;
    } else if (c === sep && depth === 0) {
      parts.push(text.slice(at, i));
      at = i + 1;
    }
  }
  if (depth !== 0 || quote !== "") return null;
  parts.push(text.slice(at));
  return parts;
}

/** The first index of `ch` outside quotes and brackets, or -1. */
function topLevelIndex(text: string, ch: string): number {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "\\") i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (c === ch && depth === 0) return i;
  }
  return -1;
}

/** The offset of the `=` that gives a declarator its value, or -1. `=>`, `==` and `<=` aren't it. */
function assignAt(text: string): number {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "\\") i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (c === "=" && depth === 0) {
      const prev = i > 0 ? text[i - 1] : "";
      const next = i + 1 < text.length ? text[i + 1] : "";
      if (next === "=" || next === ">" || prev === "=" || prev === "<" || prev === ">" || prev === "!") {
        if (next === "=") i++;
        continue;
      }
      return i;
    }
  }
  return -1;
}

/** A binding target without its `= default`, when it has one. */
function withoutDefault(text: string): string {
  const at = assignAt(text);
  return at < 0 ? text : text.slice(0, at);
}

/** Whether an assignment target is a member (`a.b`, `a[b]`, `a.b[c]`) rather than a name. */
function memberTarget(text: string): boolean {
  return /^[A-Za-z_$][\w$]*\s*(?:\.|\[)/.test(text.trim());
}

/**
 * The names a binding target gives to variables: an identifier, an object pattern
 * (`{a, b: c, d = 1, ...rest}`), or an array pattern (`[x, , ...rest]`). A `: type` annotation is
 * dropped. Null when the target isn't one of those, so a declaration with one bad element is not
 * read as a binding of the others. An assignment target may write a member (`[a.b, c] = …`), and
 * `allowMembers` lets that entry name nothing while the bound ones still count.
 */
function patternNames(target: string, allowMembers = false): string[] | null {
  const colon = topLevelIndex(target, ":");
  let text = (colon < 0 ? target : target.slice(0, colon)).trim();
  if (text === "") return null;
  // A parenthesized target is the target it holds: `(x) = 1`, `[(x)] = [1]`. The scan below pairs
  // every bracket once, so peeling the pairs that enclose the whole target — however many layers
  // there are — is one pass with no recursion and no rescan per layer. A pair that closes before
  // the end, as in `(a) + b`, is no target.
  if (text[0] === "(") {
    // Each `(` matched to its `)`, and the first `=` and `:` at each bracket depth: a default or a
    // `: type` inside a peeled pair belongs to the target before it, as `((x) = 1)` holds `(x)`.
    const pairs = new Map<number, number>();
    const defaults = new Map<number, number>();
    const colons = new Map<number, number>();
    const open: number[] = [];
    const depthAt: number[] = [];
    let depth = 0;
    for (let at = 0; at < text.length; at++) {
      const c = text[at];
      depthAt.push(depth);
      if (c === "(" || c === "{" || c === "[") {
        if (c === "(") open.push(at);
        depth++;
      } else if (c === ")" || c === "}" || c === "]") {
        depth--;
        if (c === ")" && open.length > 0) pairs.set(open.pop() as number, at);
      } else if (c === "=" && !isOperator(text, at)) {
        if (!defaults.has(depth)) defaults.set(depth, at);
      } else if (c === ":") {
        if (!colons.has(depth)) colons.set(depth, at);
      }
    }
    let start = 0;
    let end = text.length;
    for (;;) {
      while (start < end && isSpace(text[start])) start++;
      while (end > start && isSpace(text[end - 1])) end--;
      if (start >= end || text[start] !== "(" || pairs.get(start) !== end - 1) break;
      start += 1;
      end -= 1;
      // A `: type` or a `= default` at this level ends the target it annotates.
      const level = depthAt[start] ?? 0;
      for (const map of [colons, defaults]) {
        const at = map.get(level);
        if (at !== undefined && at > start && at < end) end = at;
      }
    }
    if (start === 0) return null;
    text = text.slice(start, end);
  }
  if (text[0] === "{") {
    if (text[text.length - 1] !== "}") return null;
    const inner = text.slice(1, -1);
    const entries = splitTopLevelText(inner, ",");
    if (entries === null) return null;
    const out: string[] = [];
    for (const entry of entries) {
      const e = entry.trim();
      if (e === "") continue;
      if (e.startsWith("...")) {
        const rest = e.slice(3).trim();
        if (!/^[A-Za-z_$][\w$]*$/.test(rest)) {
          if (allowMembers && memberTarget(rest)) continue;
          return null;
        }
        out.push(rest);
        continue;
      }
      // `key: value` binds through the value; a `=` before the colon means the colon belongs to a
      // default value, and the entry is the shorthand `key = default`.
      const c = topLevelIndex(e, ":");
      const eq = assignAt(e);
      if (c >= 0 && (eq < 0 || c < eq)) {
        const value = withoutDefault(e.slice(c + 1));
        const ns = patternNames(value, allowMembers);
        if (ns !== null) for (const n of ns) out.push(n);
        else if (!allowMembers || !memberTarget(value)) return null;
        continue;
      }
      const name = withoutDefault(e).trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
      out.push(name);
    }
    return out;
  }
  if (text[0] === "[") {
    if (text[text.length - 1] !== "]") return null;
    const entries = splitTopLevelText(text.slice(1, -1), ",");
    if (entries === null) return null;
    const out: string[] = [];
    for (const entry of entries) {
      const e = entry.trim();
      if (e === "") continue;
      if (e.startsWith("...")) {
        const rest = e.slice(3).trim();
        if (!/^[A-Za-z_$][\w$]*$/.test(rest)) {
          if (allowMembers && memberTarget(rest)) continue;
          return null;
        }
        out.push(rest);
        continue;
      }
      const value = withoutDefault(e);
      const ns = patternNames(value, allowMembers);
      if (ns !== null) for (const n of ns) out.push(n);
      else if (!allowMembers || !memberTarget(value)) return null;
    }
    return out;
  }
  return /^[A-Za-z_$][\w$]*$/.test(text) ? [text] : null;
}

/** Whether a comma-separated piece of a declaration begins a declarator rather than a type list. */
function startsDeclarator(piece: string): boolean {
  const t = piece.trim();
  if (t === "") return false;
  if (t[0] === "{" || t[0] === "[") {
    // A binding pattern is followed by its `: type`, its `=` or the declaration's end.
    const close = t[0] === "{" ? "}" : "]";
    let depth = 0;
    let quote = "";
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (quote !== "") {
        if (c === quote) quote = "";
        else if (c === "\\") i++;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{" || c === "[" || c === "(") depth++;
      else if (c === "}" || c === "]" || c === ")") {
        depth--;
        if (depth === 0) return c === close && /^\s*(?::|=|$)/.test(t.slice(i + 1));
      }
    }
    return false;
  }
  return /^[A-Za-z_$][\w$]*\s*(,|=|:|$)/.test(t);
}

/**
 * The names a `let`, `const` or `class` statement binds, when the statement has to keep its place
 * in the script: its initializer runs where it is written, not ahead of the statements it may
 * depend on. Null for a declaration with nothing to run (a plain `let a;` can stay hoisted) and
 * for every other kind of statement.
 */
export function inPlaceNames(s: string): string[] | null {
  const cls = /^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(s);
  if (cls !== null) return [cls[1]];
  const m = /^(?:const|let)\s+([\s\S]*?);?\s*$/.exec(s);
  if (m === null) return null;
  const split = splitTopLevelText(m[1], ",");
  if (split === null) return null;
  // A comma inside a generic type argument list (`new Map<string, number>()`) looks top-level
  // here; a piece that doesn't begin a declarator belongs to the piece before it.
  const parts: string[] = [];
  for (const piece of split) {
    if (parts.length > 0 && !startsDeclarator(piece)) parts[parts.length - 1] += "," + piece;
    else parts.push(piece);
  }
  const names: string[] = [];
  let initializes = false;
  for (const part of parts) {
    const at = assignAt(part);
    if (at >= 0) initializes = true;
    const ns = patternNames(at < 0 ? part : part.slice(0, at));
    if (ns === null) return null;
    for (const n of ns) if (names.indexOf(n) < 0) names.push(n);
  }
  return initializes && names.length > 0 ? names : null;
}

/**
 * The names a piece of code reads as variables. `identifiersOf` reports every identifier, so a
 * property access (`console.log` names `log`) and an object literal's key would look like
 * references to a script's own bindings; those are skipped here.
 */
function freeNames(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let brace = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "\\") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "{") {
      brace++;
      continue;
    }
    if (c === "}") {
      brace--;
      continue;
    }
    if (!isNameStart(c) || (i > 0 && isNameChar(text[i - 1]))) continue;
    let j = i + 1;
    while (j < text.length && isNameChar(text[j])) j++;
    const id = text.slice(i, j);
    let before = i - 1;
    while (before >= 0 && isSpace(text[before])) before--;
    let after = j;
    while (after < text.length && isSpace(text[after])) after++;
    i = j - 1;
    // `a.b` reads `a`; `{ b: 1 }` names a key. A bare `{ b }` reads `b`.
    if (before >= 0 && text[before] === ".") continue;
    if (brace > 0 && after < text.length && text[after] === ":") continue;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Whether a let or const declaration can move to the top of the script whole. Its initializers
 * must name nothing the script declares at its top level: then running them early can't read a
 * binding before its own statement gives it a value, and the declaration keeps its inferred types
 * instead of being split into a bare `let` and an assignment.
 */
export function hoistableDecl(s: string, declared: Set<string>): boolean {
  const m = /^(?:const|let)\s+([\s\S]*?);?\s*$/.exec(s);
  if (m === null) return false;
  const parts = splitTopLevelText(m[1], ",");
  if (parts === null) return false;
  for (const part of parts) {
    const eq = initializerAt(part);
    if (eq < 0) continue;
    for (const id of freeNames(part.slice(eq + 1))) if (declared.has(id)) return false;
  }
  return true;
}

/**
 * The names a script declares at the top level of its own text. A page's scripts run in one module
 * here, so a name one of them leaves on the window must not be rebound if another declares it.
 */
/** A declaration's keyword and name where the scan stands. The match is sticky and reads the name
 *  whole: a fixed-width window of the text cut a name off after sixty characters, and the cut
 *  name went into the generated code. */
const DECL_AT_SITE = /(const|let|var|function|class)(?:\s*\*)?\s+([A-Za-z_$][\w$]*)/y;
/** The same for the names a classic script leaves on the window: `var` and `function` only. */
const VAR_FUNCTION_AT_SITE = /(var|function)(?:\s*\*)?\s+([A-Za-z_$][\w$]*)/y;

export function topLevelDeclarations(text: string): Set<string> {
  const names = new Set<string>();
  let depth = 0;
  // Where the last significant token left the scan, so a `/` opens a pattern only where a value
  // can begin: a grammar's regex may hold `{`, `}` or `;`, which would otherwise move the depth
  // and hide every declaration after it (webidl2's parser does).
  let prev = "";
  let prevWord = "";
  const regexAllowed = (): boolean =>
    prev === "" || "([{,;:=!&|?+-*%^~<>".includes(prev) ||
    /^(return|typeof|case|in|of|delete|void|throw|new|do|else|yield|await|instanceof)$/.test(prevWord);
  const literal = (): void => {
    prev = "w";
    prevWord = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === "/" && regexAllowed()) {
      i = regexLiteralEnd(text, i);
      literal();
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      i = j;
      literal();
      continue;
    }
    if ((c === "+" && text[i + 1] === "+") || (c === "-" && text[i + 1] === "-")) {
      // An increment or decrement leaves a value where a value can stand, so a `/` after it
      // divides (`a++ / b`) instead of opening a pattern that would swallow what follows.
      i++;
      literal();
      continue;
    }
    if (c === "{" || c === "(" || c === "[") {
      depth++;
      prev = c;
      prevWord = "";
      continue;
    }
    if (c === "}" || c === ")" || c === "]") {
      depth--;
      prev = c;
      prevWord = "";
      continue;
    }
    if (depth === 0 && isNameStart(c) && (i === 0 || !isNameChar(text[i - 1]))) {
      DECL_AT_SITE.lastIndex = i;
      const m = DECL_AT_SITE.exec(text);
      if (m !== null && (i === 0 || !isNameCharOrDot(text[i - 1]))) {
        names.add(m[2]);
        i += m[0].length - 1;
        literal();
        continue;
      }
      // The word still decides whether a regex may follow it (`return /x/`).
      let j = i + 1;
      while (j < text.length && isNameChar(text[j])) j++;
      prevWord = text.slice(i, j);
      prev = "w";
      i = j - 1;
      continue;
    }
    if (!/\s/.test(c)) {
      prev = c;
      if (!isNameChar(c)) prevWord = "";
    }
  }
  return names;
}

/**
 * The names a script leaves on the window (`window.assert_equals = assert_equals`), which a later
 * classic script reaches as a bare global in a browser. The page's scripts share one module here,
 * so a name a script has just written gets a module binding of its own: the next script can then
 * call it by name, as it would through the window.
 */
/**
 * The names a classic script declares with `var` or `function` at the top level, as statements
 * that put each on the window. A browser's classic script makes those properties of the global
 * object, so a later script — or a test that reads a fixture through `window[name]` — finds
 * them there; the page's scripts share one module here, so each name is module-scoped and needs
 * the window write.
 */
export function windowVarNames(text: string): string[] {
  const names: string[] = [];
  const add = (name: string): void => {
    if (names.indexOf(name) >= 0) return;
    if (RESERVED.has(name) || WINDOW_OWNED.has(name)) return;
    if (GLOBALS.some((g) => g.values.indexOf(name) >= 0 || g.types.indexOf(name) >= 0)) return;
    names.push(name);
  };
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      i = j;
      continue;
    }
    if (c === "{" || c === "(" || c === "[") {
      depth++;
      continue;
    }
    if (c === "}" || c === ")" || c === "]") {
      depth--;
      continue;
    }
    if (depth !== 0 || !isNameStart(c) || (i > 0 && isNameChar(text[i - 1]))) continue;
    VAR_FUNCTION_AT_SITE.lastIndex = i;
    const m = VAR_FUNCTION_AT_SITE.exec(text);
    if (m === null || (i > 0 && isNameCharOrDot(text[i - 1]))) continue;
    add(m[2]);
    let j = i + m[0].length;
    if (m[1] === "var") {
      // The rest of the declaration list: a name, then a comma for the next one, with the end of
      // the statement after it. A name may have an initializer whose brackets hold commas.
      let inner = 0;
      for (; j < text.length; j++) {
        const d = text[j];
        if (d === '"' || d === "'" || d === "`") {
          let k = j + 1;
          while (k < text.length && text[k] !== d) k += text[k] === "\\" ? 2 : 1;
          j = k;
          continue;
        }
        if (d === "/" && text[j + 1] === "/") {
          const nl = text.indexOf("\n", j);
          j = nl < 0 ? text.length : nl;
          continue;
        }
        if (d === "/" && text[j + 1] === "*") {
          const e = text.indexOf("*/", j + 2);
          j = e < 0 ? text.length : e + 1;
          continue;
        }
        if (d === "(" || d === "[" || d === "{") { inner++; continue; }
        if (d === ")" || d === "]" || d === "}") { inner--; continue; }
        if (inner === 0 && d === ",") {
          const after = /^\s*([A-Za-z_$][\w$]*)/.exec(text.slice(j + 1, j + 60));
          if (after !== null) add(after[1]);
          continue;
        }
        if (inner === 0 && d === ";") break;
      }
      i = j;
    } else {
      i = j - 1;
    }
  }
  return names;
}

/** The statements that put a classic script's top-level var and function names on the window. */
export function windowVarAliases(text: string): string {
  let out = "";
  for (const name of windowVarNames(text)) out += `window.${name} = ${name};\n`;
  return out;
}

/** A top-level index of `ch` in `text`, outside brackets, or -1. */
function scopeIndex(text: string, ch: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (depth === 0 && c === ch) return i;
  }
  return -1;
}

/** The names a binding pattern binds: `a`, `{b, c: d, e = 1, ...f}`, `[g, , h]`. */
function scopeBindingNames(pattern: string): string[] {
  const text = pattern.trim();
  if (text === "") return [];
  if (text.startsWith("...")) return scopeBindingNames(text.slice(3));
  if ((text.startsWith("{") && text.endsWith("}")) || (text.startsWith("[") && text.endsWith("]"))) {
    const out: string[] = [];
    const open = text[0];
    for (const part of splitTopLevelText(text.slice(1, -1), ",") ?? []) {
      const piece = part.trim();
      if (piece === "") continue;
      const eq = scopeIndex(piece, "=");
      const binding = (eq < 0 ? piece : piece.slice(0, eq)).trim();
      const colon = open === "{" ? scopeIndex(binding, ":") : -1;
      out.push(...(colon < 0 ? scopeBindingNames(binding) : scopeBindingNames(binding.slice(colon + 1))));
    }
    return out;
  }
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text) ? [text] : [];
}

/** Whether a parameter list binds `name`, destructuring and defaults included. */
function paramsBind(params: string, name: string): boolean {
  for (const part of splitTopLevelText(params, ",") ?? []) {
    const piece = part.trim();
    if (piece === "") continue;
    const eq = scopeIndex(piece, "=");
    if (scopeBindingNames((eq < 0 ? piece : piece.slice(0, eq)).trim()).includes(name)) return true;
  }
  return false;
}

/** The keywords whose parenthesised head is not a parameter list. */
const SCOPE_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "with", "function", "return",
  "typeof", "delete", "void", "new", "in", "instanceof", "do", "else", "yield", "await", "case", "throw"]);

/** Every span of `body` in which `name` is a binding of its own scope: a function's, arrow's,
 *  method's, getter's, setter's or constructor's parameters (block or expression body), a catch
 *  clause, a for-in/of head's declaration, and let/const/var at the block or function they stand
 *  in. One scan over the text, so a form this misses is a gap in the scanner rather than in a
 *  pattern for one form. */
function shadowingSpans(body: string, name: string): [number, number][] {
  const spans: [number, number][] = [];
  const braces: { open: number; close: number }[] = [];
  const opening: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "{") opening.push(i);
    else if (body[i] === "}") {
      const start = opening.pop();
      if (start !== undefined) braces.push({ open: start, close: i });
    }
  }
  const blockAt = (at: number): { open: number; close: number } | undefined => braces.find((b) => b.open === at);
  const containing = (at: number): { open: number; close: number } | null => {
    let best: { open: number; close: number } | null = null;
    for (const b of braces) if (b.open < at && at < b.close && (best === null || b.close - b.open < best.close - best.open)) best = b;
    return best;
  };
  const expressionEnd = (from: number): number => {
    let depth = 0;
    for (let i = from; i < body.length; i++) {
      const c = body[i];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) return i;
        depth--;
      } else if ((c === ";" || c === ",") && depth === 0) return i;
    }
    return body.length;
  };
  const fnBodies: [number, number][] = [];
  const addBlockBody = (params: string, from: number): void => {
    const at = body.indexOf("{", from);
    if (at < 0) return;
    const block = blockAt(at);
    if (block === undefined) return;
    fnBodies.push([block.open, block.close]);
    if (paramsBind(params, name)) spans.push([block.open, block.close]);
  };
  const addArrowBody = (params: string, from: number): void => {
    const arrow = body.indexOf("=>", from);
    if (arrow < 0) return;
    let at = arrow + 2;
    while (at < body.length && /\s/.test(body[at])) at++;
    if (body[at] === "{") return addBlockBody(params, at);
    const end = expressionEnd(at);
    fnBodies.push([at, end]);
    if (paramsBind(params, name)) spans.push([at, end]);
  };
  // Functions and methods: a parameter list followed by a block body (return types may sit
  // between them, so the block is the next `{`).
  const fn = /function\s*(?:[A-Za-z_$][A-Za-z0-9_$]*\s*)?\(([^()]*)\)/g;
  for (let m = fn.exec(body); m !== null; m = fn.exec(body)) addBlockBody(m[1], m.index + m[0].length);
  const method = /(?:^|[{,;}])\s*(?:(?:static|async|get|set|public|private|protected|readonly)\s+)*\*?\s*#?([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^()]*)\)/g;
  for (let m = method.exec(body); m !== null; m = method.exec(body)) {
    if (SCOPE_KEYWORDS.has(m[1])) continue;
    addBlockBody(m[2], m.index + m[0].length);
  }
  // Arrows, parenthesised and bare, block-bodied and expression-bodied.
  const arrowParen = /(?:^|[^A-Za-z0-9_$.])\(([^()]*)\)\s*=>/g;
  for (let m = arrowParen.exec(body); m !== null; m = arrowParen.exec(body)) addArrowBody(m[1], m.index + m[0].length - 2);
  const arrowBare = /(?:^|[^A-Za-z0-9_$.])([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g;
  for (let m = arrowBare.exec(body); m !== null; m = arrowBare.exec(body)) {
    if (SCOPE_KEYWORDS.has(m[1])) continue;
    addArrowBody(m[1], m.index + m[0].length - 2);
  }
  // catch, over the block after its parameter list.
  const caught = /\bcatch\s*\(([^()]*)\)/g;
  for (let m = caught.exec(body); m !== null; m = caught.exec(body)) addBlockBody(m[1], m.index + m[0].length);
  // A for-in/of head that declares its binding.
  const loop = /\bfor\s*\(/g;
  for (let m = loop.exec(body); m !== null; m = loop.exec(body)) {
    let depth = 1;
    let end = m.index + m[0].length;
    for (; end < body.length; end++) {
      const c = body[end];
      if (c === "(") depth++;
      else if (c === ")") { depth--; if (depth === 0) break; }
    }
    const head = body.slice(m.index + m[0].length, end);
    const decl = /^\s*(?:let|const)\s+([\s\S]*?)\s+(?:of|in)\b/.exec(head);
    if (decl === null || !declarationBinds(decl[1], name)) continue;
    let at = end + 1;
    while (at < body.length && /\s/.test(body[at])) at++;
    if (body[at] === "{") {
      const block = blockAt(at);
      if (block !== undefined) spans.push([block.open, block.close]);
    } else {
      let depth2 = 0;
      let stop = at;
      for (; stop < body.length; stop++) {
        const c = body[stop];
        if (c === "(" || c === "[" || c === "{") depth2++;
        else if (c === ")" || c === "]" || c === "}") depth2--;
        else if (c === ";" && depth2 === 0) break;
      }
      spans.push([at, stop]);
    }
  }
  // let/const/var: the binding part of each declarator, in the block or function it binds to.
  const keyword = /\b(let|const|var)\s+/g;
  for (let m = keyword.exec(body); m !== null; m = keyword.exec(body)) {
    let depth = 0;
    let end = m.index + m[0].length;
    for (; end < body.length; end++) {
      const c = body[end];
      if (c === "{" || c === "[" || c === "(") depth++;
      else if (c === "}" || c === "]" || c === ")") {
        if (depth === 0) break;
        depth--;
      } else if ((c === ";" || c === "\n") && depth === 0) break;
    }
    // A declaration the for-head carries is the loop's; the for-in/of scan above handles it.
    if (body[end] === ")") continue;
    if (!declarationBinds(body.slice(m.index + m[0].length, end), name)) continue;
    if (m[1] === "var") {
      let best: [number, number] | null = null;
      for (const b of fnBodies) if (b[0] < m.index && m.index < b[1] && (best === null || b[1] - b[0] < best[1] - best[0])) best = b;
      spans.push(best ?? [0, body.length]);
    } else {
      const block = containing(m.index);
      // A let/const in the body's own block binds from its declaration on, not the whole body.
      spans.push(block === null ? [m.index, body.length] : [block.open, block.close]);
    }
  }
  return spans;
}

/** Whether a declaration list (the text after let/const/var, up to its terminator) binds `name`:
 *  the binding part of each top-level declarator, before its initializer. `const f = root => …`
 *  binds `f`, not `root`; `{a: root}` and `[root]` do bind `root`. */
function declarationBinds(list: string, name: string): boolean {
  const re = new RegExp(`(?:^|[^A-Za-z0-9_$])${name}(?:[^A-Za-z0-9_$]|$)`);
  let depth = 0;
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (c === "," && depth === 0) {
      parts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(list.slice(start));
  for (const part of parts) {
    let d = 0;
    let eq = -1;
    for (let i = 0; i < part.length; i++) {
      const c = part[i];
      if (c === "{" || c === "[" || c === "(") d++;
      else if (c === "}" || c === "]" || c === ")") d--;
      else if (c === "=" && d === 0) {
        eq = i;
        break;
      }
    }
    if (re.test(eq < 0 ? part : part.slice(0, eq))) return true;
  }
  return false;
}

export function windowAliases(text: string, bound: Set<string>, declared: Set<string>): string {
  let out = "";
  const code = codeOnly(text);
  const add = (name: string): void => {
    if (bound.has(name)) return;
    bound.add(name);
    if (RESERVED.has(name) || WINDOW_OWNED.has(name) || declared.has(name)) return;
    if (GLOBALS.some((g) => g.values.indexOf(name) >= 0 || g.types.indexOf(name) >= 0)) return;
    out += `var ${name} = window.${name};\n`;
  };
  // A name written on the page's own global object, which the scripts of a page reach as a bare
  // global; comments and strings are not code, so their `window.x = …` is no write.
  const re = /\b(?:window|self|globalThis)\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)/g;
  for (let m = re.exec(code); m !== null; m = re.exec(code)) add(m[1]);
  // A support script that wraps itself — `(function (root) { … root.x = … })(window)` — writes the
  // page's global through its parameter, which a browser resolves as a bare `x` in a later script
  // just the same. The parameter is the window only where the call passes one, so the closing
  // brace's call is what decides it.
  const iife = /function\s*(?:[A-Za-z_$][A-Za-z0-9_$]*\s*)?\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*\{|(?:^|[^A-Za-z0-9_$.])\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*=>\s*\{|(?:^|[^A-Za-z0-9_$.])([A-Za-z_$][A-Za-z0-9_$]*)\s*=>\s*\{/g;
  for (let f = iife.exec(code); f !== null; f = iife.exec(code)) {
    const bodyStart = f.index + f[0].length;
    let depth = 1;
    let at = bodyStart;
    for (; at < code.length && depth > 0; at++) {
      const c = code[at];
      if (c === "{") depth++;
      else if (c === "}") depth--;
    }
    if (depth !== 0) continue;
    const call = /^\s*\)?\s*\(\s*(?:window|self|globalThis)\s*\)/.exec(code.slice(at));
    if (call === null) continue;
    const paramName = f[1] ?? f[2] ?? f[3];
    const param = paramName.replace(/\$/g, "\\$");
    const body = code.slice(bodyStart, at - 1);
    // A scope of its own that binds the same name takes the write; only a write that binds to
    // the parameter is the page's window write.
    const shadowed = shadowingSpans(body, paramName);
    // The write's own offset, not the match's: the match carries the character before the
    // parameter, which is the opening brace itself for a write that starts a scope's body.
    const write = new RegExp(`(^|[^A-Za-z0-9_$.])${param}\\.([A-Za-z_$][A-Za-z0-9_$]*)\\s*=(?!=)`, "g");
    for (let m = write.exec(body); m !== null; m = write.exec(body)) {
      const at = m.index + m[1].length;
      // A span's start is inclusive: an expression-bodied arrow's body starts at its first token,
      // which can be the write itself.
      if (shadowed.some(([from, to]) => from <= at && at < to)) continue;
      add(m[2]);
    }
  }
  return out;
}

/** The index of the first character at or after `at` that is not whitespace. */
function nextCode(code: string, at: number): number {
  let i = at;
  while (i < code.length && isSpaceCode(code.charCodeAt(i))) i++;
  return i;
}

// The scans below step over a name, a number or a run of whitespace through these helpers rather
// than with a loop of their own: a short loop inside a long scan's loop gets compiled on its own
// and thrown away at each exit, which costs more than the step it takes.

/** The index just past the name characters that start at `at`. */
function nameEnd(code: string, at: number): number {
  let i = at;
  while (i < code.length && isNameCode(code.charCodeAt(i))) i++;
  return i;
}

/** The index just past the name characters and dots that start at `at`. */
function nameOrDotEnd(code: string, at: number): number {
  let i = at;
  while (i < code.length && isNameCharOrDot(code[i])) i++;
  return i;
}

/** The run of whitespace that starts at `at`: twice the index just past it, plus one when the run
 *  holds a line terminator. */
function spaceRun(code: string, at: number): number {
  let i = at;
  let broke = 0;
  for (; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if (!isSpaceCode(c)) break;
    if (c === 10 || c === 13 || c === 8232 || c === 8233) broke = 1;
  }
  return i * 2 + broke;
}

/** The index of the last character at or before `at` that is not whitespace, or -1. */
function prevCode(code: string, at: number): number {
  let i = at;
  while (i >= 0 && isSpaceCode(code.charCodeAt(i))) i--;
  return i;
}

/** The identifier that follows `at`, or "" when the next token is not one. */
function nextWordAfter(code: string, at: number): string {
  const from = nextCode(code, at);
  if (from >= code.length || !isNameStart(code[from])) return "";
  return code.slice(from, nameEnd(code, from));
}

/** Pairs every `(`, `[` and `{` of `code` with its close in one pass: the index of the close each
 *  open bracket's index pairs with, or -1 for none (and for an index that holds no open bracket).
 *  Each pair is matched on its own, as counting that pair alone would: a `(` closes at the first
 *  `)` that brings its own count back to zero, whatever `[` or `{` stand between. */
function matchBrackets(code: string): Int32Array {
  const close = new Int32Array(code.length).fill(-1);
  const parens: number[] = [];
  const squares: number[] = [];
  const braces: number[] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if (c === 40) parens.push(i);
    else if (c === 91) squares.push(i);
    else if (c === 123) braces.push(i);
    else if (c === 41) { const open = parens.pop(); if (open !== undefined) close[open] = i; }
    else if (c === 93) { const open = squares.pop(); if (open !== undefined) close[open] = i; }
    else if (c === 125) { const open = braces.pop(); if (open !== undefined) close[open] = i; }
  }
  return close;
}

/** The index of the bracket that closes the one at `open`, or -1. The text read here has no
 *  bracket inside a string or a comment, so counting the one pair is enough. `closes` is the
 *  text's `matchBrackets`, matched once for the whole scan, so a lookup at every bracket keeps the
 *  scan linear in the text's length. */
function closingBracket(code: string, closes: Int32Array, open: number, openChar: string, closeChar: string): number {
  if (code[open] !== openChar) return -1;
  const close = closes[open];
  return close >= 0 && code[close] === closeChar ? close : -1;
}

/** Whether a plain `=` assignment stands at `at`. Only it makes an undeclared name the page's
 *  global: a compound form (`+=`, `<<=`, `**=`, …) and a logical one (`&&=`, `||=`, `??=`) read the
 *  target before writing it, as `++`/`--` do, so for an undeclared name V8 throws a `ReferenceError`
 *  instead, and declaring the name would turn that error into a silent write. A comparison and an
 *  arrow assign nothing, so `x == 1`, `x === 1` and `x => 1` write nothing either. */
function assignsAt(code: string, at: number): boolean {
  return code[at] === "=" && code[at + 1] !== "=" && code[at + 1] !== ">";
}

/** The names a parameter list or a binding target gives to variables: `[a, { b, c: d }, ...e]`
 *  binds `a`, `b`, `d` and `e`. A key before its `:` and a `: type` annotation name nothing. An
 *  assignment target may write a member (`[a.b, c] = …`); with `allowMembers` that entry names
 *  nothing while the bound ones still do. */
function bindingNames(text: string, allowMembers = false): string[] {
  const names: string[] = [];
  const parts = splitTopLevelText(text, ",");
  if (parts === null) return names;
  for (const part of parts) {
    let piece = part.trim();
    if (piece.startsWith("...")) piece = piece.slice(3).trim();
    const at = assignAt(piece);
    const target = at < 0 ? piece : piece.slice(0, at);
    if (allowMembers && memberTarget(target)) continue;
    for (const name of patternNames(target, allowMembers) ?? []) {
      if (names.indexOf(name) < 0) names.push(name);
    }
  }
  return names;
}

/** The words whose own parenthesized head follows them: `if (…) {` holds no params. */
const NO_PARAMS = /^(?:if|for|while|switch|catch|with|function|return|typeof|new|delete|void|in|of|do|else|case|throw|instanceof|yield|await|super|import|class|extends|this|null|true|false|undefined)$/;

/** The index of the `of` or `in` a `for` head is built on, or -1 for its three-clause form. */
function forSeparator(code: string, from: number, to: number): number {
  // The first token of the target is the separator's left side, even when it spells `of` or `in`;
  // a declaration in front of it is not the target, so `for (let of of rows)` binds `of`.
  let first = nextCode(code, from);
  const decl = /^(?:var|let|const)\b/.exec(code.slice(first, to));
  if (decl !== null) first = nextCode(code, first + decl[0].length);
  let depth = 0;
  for (let i = from; i < to; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    // A `;` at the head's own depth starts the second clause: the loop counts, so an `in` after it
    // is the operator and not the head's.
    else if (depth === 0 && c === ";") return -1;
    else if (depth === 0 && isNameStart(c) && (i === from || !isNameCharOrDot(code[i - 1]))) {
      const word = /^[A-Za-z_$][\w$]*/.exec(code.slice(i, to));
      if (word !== null && i > first && (word[0] === "of" || word[0] === "in")) return i;
    }
  }
  return -1;
}

/**
 * A scope the scan keeps open: the names declared in it, whether it is a function body (where a
 * `var` binds), and whether it is a class body (where an unqualified `count = 0` initializes a
 * field rather than writing the page).
 */
type NameScope = { names: Set<string>; fn: boolean; classBody?: boolean; strict?: boolean };

/**
 * The names a classic script writes without declaring them — `tests = [...]`, which a browser
 * makes a property of the global object. A browser's classic script runs in sloppy mode, where an
 * undeclared assignment writes the global; the page's scripts share one ES module here, and a
 * module is strict, so the same write is a `ReferenceError` (and scriptc refuses to compile it).
 * Bridging the two is this writer's job, not scriptc's: the caller declares these names at the top
 * and copies them back onto the window after each script, so a script that reads one by name or
 * through the window sees what the last one wrote.
 *
 * An assignment to a name the script declares is harmless: the declaration is in a scope the write
 * stands in, so the write reaches it. A parameter of the function the write is in, or a local of
 * that function, is one of those; a local of another function is not, and the write is the page's.
 */
export function implicitGlobals(text: string, declared: Set<string>, bound: Set<string>): string[] {
  // Comments and the inside of strings are not code, so a name written in one is no write. The
  // code a template literal's `${…}` holds is code, and stays.
  const code = codeOnly(text);
  const closes = matchBrackets(code);
  const names = new Set<string>();
  // A scope the scan keeps open: the names declared in it, whether it is a function body (where a
  // `var` binds), and whether it is a class body (where `count = 0` gives a field its value).
  // A script whose directive prologue says `"use strict"` is strict as a whole: no undeclared
  // assignment in it makes a page global, and a block function declares in its block alone.
  const scopes: NameScope[] = [{ names: new Set<string>(), fn: true, strict: useStrictAt(text, 0) }];
  // Every write, with the scopes open where it stood. Those sets fill as the scan goes, so a write
  // ahead of a declaration of its scope is covered, as hoisting covers it.
  const writes: { name: string; scopes: NameScope[] }[] = [];
  // The params of the function whose body comes next, and whether the group being read is one.
  let params: NameScope | null = null;
  let paramGroup: boolean | null = null;
  // Whether the `function` whose params follow declares a name where it stands (so its body's `}`
  // completes a statement), and whether the body scope waiting in `params` is such a body's.
  let pendingFnDecl = false;
  let paramsDecl = false;
  // Whether the body scope waiting in `params` belongs to a function (or method or arrow) rather
  // than to a `catch` clause, whose block is no function body and takes no directive prologue.
  let paramsFn = false;
  // Whether the body scope waiting in `params` is an arrow's. An arrow is a whole assignment
  // expression, so nothing can index or call its block body: a `[` after that `}` begins the next
  // statement (by ASI across a line break), and `() => {}\n[x] = [1]` destructures into `x`.
  let paramsArrow = false;
  // Whether each open `{` is an arrow's body, and where the last such body closed.
  const arrowBraces: boolean[] = [];
  let arrowCloseAt = -1;
  // The name of a named function expression, which binds in the parameter list and body that follow
  // and not where the expression stands: `(function f() {})` leaves no `f` outside itself.
  let fnName: string | null = null;
  // The token before a same-line `async`, so `const f = async function f() {}` reads as an
  // expression: the `=` before the modifier, not the modifier's own word, decides. `broke` is
  // whether a line terminator stood before that token, which ends a `return` ahead of it.
  let asyncBefore: { before: string; beforeWord: string; end: number; broke: boolean } | null = null;
  // A class whose body has not opened yet. Its name, when it has one, binds in that body alone, and
  // an `extends` heritage may hold calls, object literals and classes of its own, so each entry
  // remembers the nesting its `class` keyword stood at and matches the `{` that opens its body.
  const classes: { name: string | null; nest: number; declares: boolean }[] = [];
  // The `var`/`let`/`const` of a `for` head this scan already bound.
  let headDeclAt = -1;
  // How many `{` blocks are open: a single-statement loop body ends at a `;` at its own depth,
  // not at one inside an `if` block the statement holds.
  let braceDepth = 0;
  // How many brackets — `(`, `[` or `{` — are open: an expression-bodied arrow runs to the end of
  // its own expression, so a comma or a closer inside a call or an array it holds is not its end.
  let nest = 0;
  // An arrow's expression body runs in the scope of its params until the expression ends, and a
  // param list is scanned in a scope of its own until its `)`. A braced body's scope waits in the
  // list's entry for the `)`: a destructuring `{` or a call's `(` inside the list, as in
  // `function f({ a }, b = g()) { … }`, is not the body and must not take its scope. An expression
  // body ends at a `,`, a `;` or a bracket closing at its own nesting, so the comma of a call or an
  // array inside it is not the end: `nest` counts the brackets open around the body.
  const expressions: { scope: NameScope; nest: number }[] = [];
  const lists: {
    close: number; nest: number; scope: NameScope | null; body: NameScope | null;
    declares: boolean; fnBody: boolean; arrow: boolean;
  }[] = [];
  /** Whether the scan stands at a parameter list's own level — the level a `: type` stands at — as
   *  opposed to somewhere nested in a default. A colon there names a type, not a statement label:
   *  `function f(a: number)` does, while a `case` colon inside a body nested in a default does not. */
  const atParamListLevel = (): boolean => lists.some((list) => nest === list.nest + 1);
  // A `?` waiting for its `:`, with the nesting it stood at and how many expression bodies were
  // open before its consequent: the matching `:` ends the bodies the consequent opened, and no body
  // that stood before the `?` — `(outer) => flag ? inner => inner : (outer = 2)` keeps the outer.
  const ternaries: { nest: number; at: number }[] = [];
  // A `let`/`const` loop binding lives in a scope of its own, which ends with the loop's body.
  const loopHeads: { close: number; scope: NameScope }[] = [];
  const loopEnds: { at: number; scope: NameScope }[] = [];
  const loopSemis: { after: number; depth: number; nest: number; scope: NameScope }[] = [];
  // Whether each open `{` begins a statement block (a loop or `if` body, a bare block) or an
  // expression's own braces (an object literal, a function body). Only a statement block's `}`
  // can end a single-statement loop body; an expression's `}` ends an operand, not the statement.
  const braceKinds: ("block" | "expr")[] = [];
  // Whether a `/` after each open `{`'s `}` starts a regex rather than dividing: a statement
  // block's `}` completes a statement, and so does a function or class declaration's body `}`,
  // while an object literal's or expression's `}` ends a value.
  const regexBrace: boolean[] = [];
  // A `do` statement whose `while (…)` has not come yet: its body's `}` or `;` does not end the
  // statement that holds it, so a loop body's scope stays open through the `while`. `kept` is the
  // loop scopes the `do` was the body of, which stay open until the condition ends. `directChild` is
  // set when this `do` is itself the body of the enclosing `do` (`do do … while … while …`), so that
  // when this one's `while` closes, the enclosing `do`'s own body has ended and its `while` follows.
  const dos: { depth: number; nest: number; closed: boolean; kept: NameScope[]; directChild: boolean }[] = [];
  // A `do` whose `while` has come but whose condition has not closed yet: the scopes its condition
  // still keeps open end at the condition's `)`, even when no `;` follows the statement.
  const doEnds: { close: number; scopes: NameScope[] }[] = [];
  // Whether the last `:` stood where an expression runs — an object literal's key, a ternary's
  // alternate, a type annotation — rather than where a statement begins, as a `case` label does.
  let colonExpr = false;
  // Whether the last `:` matched a ternary's `?`: inside a parameter default it begins the
  // alternate expression, never a `: type` annotation, so it names no type.
  let colonTernary = false;
  // Whether the scan stands inside a parameter's type annotation, and the nesting the annotation
  // owns. A `?` there belongs to a conditional type (`a: 1 extends 2 ? 3 : number`), not to a
  // runtime ternary, so it opens no alternate expression. The type ends at the parameter's default
  // `=`, its `,`, or the `)` that closes the list. `angles` counts the type argument lists the
  // annotation has open, where an `=` is a type default rather than the parameter's.
  let typeContext: { level: number; angles: number } | null = null;
  const dropScope = (scope: NameScope): void => {
    const at = scopes.lastIndexOf(scope);
    if (at > 0) scopes.splice(at, 1);
  };

  const declare = (name: string, fnScoped: boolean): void => {
    if (fnScoped) {
      for (let at = scopes.length - 1; at >= 0; at--) {
        if (scopes[at].fn) {
          scopes[at].names.add(name);
          return;
        }
      }
    }
    scopes[scopes.length - 1].names.add(name);
  };
  // Whether a token at `at` continues the expression that ends before it, so a line break there is
  // not ASI. A `.`, a call's or an index's bracket, a tagged template, a binary or assignment
  // operator, a `?:` or a `,` continues the expression; a prefix `++`/`--` begins a new statement.
  const continuesExpression = (at: number): boolean => {
    const c = code[at];
    if (c === "(" || c === "[" || c === "`" || c === ".") return true;
    if ("+-*/%&|^<>=?:,".indexOf(c) >= 0) return !((c === "+" || c === "-") && code[at + 1] === c);
    if (c === "i" || c === "o") {
      let end = at;
      end = nameEnd(code, end);
      const word = code.slice(at, end);
      return word === "in" || word === "instanceof";
    }
    return false;
  };
  // Whether a token ends an operand, so a line break after it may be ASI: a name, a literal or a
  // closer does, while an operator or an opening bracket waits for what follows it.
  const endsOperand = (c: string): boolean =>
    c === ")" || c === "]" || c === "}" || c === "'" || c === '"' || c === "`" || isNameChar(c);
  // A keyword that is an operator and not a value: a line break after it leaves its operand still
  // to come, so the initializer runs on. A property name that spells one (`obj.typeof`) is a value.
  // `yield` is left out: its operand is a restricted production, so a line break ends it.
  const OPERAND_WORDS = /^(?:typeof|new|delete|void|in|instanceof|await)$/;
  // The names a `var`, `let` or `const` statement binds, from the text after its keyword.
  const declareNames = (at: number, fnScoped: boolean): void => {
    for (;;) {
      const from = nextCode(code, at);
      let end = from;
      if (code[from] === "{" || code[from] === "[") {
        const close = closingBracket(code, closes, from, code[from], code[from] === "{" ? "}" : "]");
        if (close < 0) return;
        end = close + 1;
      } else if (isNameStart(code[from] ?? "")) {
        end = nameEnd(code, end);
      } else return;
      for (const name of bindingNames(code.slice(from, end))) declare(name, fnScoped);
      // The initializer ends at the comma that starts the next declarator, or the statement's end.
      // A line break where the next token cannot continue the declarator or its initializer is ASI:
      // the declaration ends there, so the comma of a following statement's comma expression
      // (`a = 1, b = 2`) never reads as another declarator of this one.
      let depth = 0;
      let initializer = false;
      // Whether the token just read ends an operand: ASI applies only at a line break that follows
      // one. `var a =` leaves an operator waiting for its operand, so the break there continues
      // the declaration, while a completed `var a = 1` lets the next statement's `!0, b = 2` begin.
      let operand = true;
      let lineBreak = false;
      for (; end < code.length; end++) {
        const c = code[end];
        if (isLineTerminator(c)) {
          if (depth === 0) lineBreak = true;
          continue;
        }
        if (isSpace(c)) continue;
        if (depth === 0 && lineBreak) {
          lineBreak = false;
          // A declarator that has no initializer yet continues only at its `=`; an initializer
          // continues where it cannot end, or where this token continues the expression.
          const continues = initializer ? !operand || continuesExpression(end) : c === "=";
          if (!continues) break;
        }
        if (c === "(" || c === "[" || c === "{") {
          // Nothing inside a bracket ends the declarator, so the scan steps to the matching close,
          // which ends an operand, rather than reading the bracket's whole content a second time.
          const close = depth === 0 ? closes[end] : -1;
          if (close >= 0) {
            end = close;
            operand = true;
            continue;
          }
          depth++;
          operand = false;
        } else if (c === ")" || c === "]" || c === "}") {
          if (depth === 0) return;
          depth--;
          operand = true;
        } else if (depth === 0 && (c === "," || c === ";")) break;
        else if (depth === 0 && c === "=" && code[end + 1] !== "=" && code[end + 1] !== ">") {
          initializer = true;
          operand = false;
        } else if (/[A-Za-z_$0-9]/.test(c)) {
          // A name is a whole token: an operator keyword such as `typeof` or `new` waits for its
          // operand, so a line break after one continues the initializer, while a plain name, a
          // number or a property name ends an operand.
          let word = end;
          word = nameEnd(code, word);
          let before = end - 1;
          before = prevCode(code, before);
          const property = before >= 0 && code[before] === ".";
          operand = property || !OPERAND_WORDS.test(code.slice(end, word));
          end = word - 1;
        } else if (c === "/" && !operand) {
          // A slash where an operand belongs opens a regular expression, whose closing slash ends
          // a value: `var a = /x/\n!0, b = 2` ends the declaration at the break. A regex body may
          // hold quotes, so it is skipped rather than read as tokens.
          let close = end + 1;
          let inClass = false;
          for (; close < code.length; close++) {
            const d = code[close];
            if (d === "\\") {
              close++;
              continue;
            }
            if (isLineTerminator(d)) break;
            if (d === "[") inClass = true;
            else if (d === "]") inClass = false;
            else if (d === "/" && !inClass) break;
          }
          if (close < code.length && code[close] === "/") {
            close++;
            while (close < code.length && /[a-z]/i.test(code[close])) close++;
            operand = true;
            end = close - 1;
          } else operand = false;
        } else if (!((c === "+" || c === "-") && code[end + 1] === c)) operand = endsOperand(c);
      }
      if (code[end] !== ",") return;
      at = end + 1;
    }
  };
  // Annex B.3.3: in sloppy code a `function` declared in a block also creates a var-scoped binding
  // in the enclosing function, so a write to its name after the block reaches that binding rather
  // than the page. The binding is not created when a lexical declaration of the name stands in an
  // intermediate block, inside strict code, or at a script's top level (where the declaration is
  // the page's own, not a function's).
  // A lexical declaration of the name may stand later in an intermediate block, so the hoist is
  // recorded with the scopes that stand between the declaration and its function, and applied once
  // the whole script has been read and every block's names are known.
  const annexBPending: { name: string; target: NameScope; between: NameScope[] }[] = [];
  const annexBHoist = (name: string): void => {
    if (scopes[scopes.length - 1].fn) return;
    let fnAt = -1;
    for (let k = scopes.length - 1; k >= 1; k--) {
      if (scopes[k].strict === true) return;
      if (scopes[k].fn) {
        fnAt = k;
        break;
      }
    }
    if (fnAt < 1) return;
    annexBPending.push({ name, target: scopes[fnAt], between: scopes.slice(fnAt + 1, scopes.length - 1) });
  };
  const write = (name: string): void => {
    if (name === "") return;
    // A class's heritage (`class C extends (mixin = Object) {}`) is strict code like its body, so an
    // undeclared assignment there throws: a class whose body has not opened yet is pending here.
    if (classes.length > 0) return;
    // A field initializer written straight in a class body gives the field its value: it is not a
    // write of the page's, and the copy-back would make one of it. A class body is strict, and a
    // strict scope anywhere around the write throws on an undeclared assignment instead of making
    // a page global, so no binding is needed for it.
    if (scopes[scopes.length - 1].classBody === true) return;
    if (scopes.some((scope) => scope.strict === true)) return;
    writes.push({ name, scopes: scopes.slice() });
  };
  // An arrow's expression body keeps its params in scope until the expression ends.
  const expression = (names: Set<string>): void => {
    const scope: NameScope = { names, fn: true };
    scopes.push(scope);
    expressions.push({ scope, nest });
  };
  // An expression body is over once the scan reaches a `,`, a `;` or a closing bracket at the
  // nesting the body started at. `outermost` is the shallowest nesting that token may stand at, so
  // a param list's `)` ends the bodies of its defaults and not the body of its own arrow, and `at`
  // keeps the bodies that stood before a ternary's `?` open through its `:`.
  const endExpressionsAbove = (at: number, outermost: number): void => {
    while (expressions.length > at && expressions[expressions.length - 1].nest >= outermost) {
      const last = expressions.pop();
      const index = last === undefined ? -1 : scopes.lastIndexOf(last.scope);
      if (index > 0) scopes.splice(index, 1);
    }
  };
  const endExpressions = (outermost: number): void => endExpressionsAbove(0, outermost);
  /** The loop scopes a `do` keeps open when its `while` follows the body that ends here. The `do`
   *  whose body ended is marked closed for the pop its `while` causes, and the scopes it was the
   *  body of — the ones open when it stood — are returned so only they survive the body's end. A
   *  body that ends without a `while` after it, or a loop begun inside the `do`, keeps none. */
  const continuingDo = (following: string): NameScope[] | null => {
    if (following !== "while" || dos.length === 0) return null;
    const top = dos[dos.length - 1];
    if (top.depth !== braceDepth || top.nest !== nest) return null;
    top.closed = true;
    return top.kept;
  };
  /** Whether the statement that ends here goes on into an `else`, `catch` or `finally` arm, past an
   *  optional `;`. */
  const continuesAfter = (at: number): boolean => {
    let look = nextCode(code, at);
    if (code[look] === ";") look = nextCode(code, look + 1);
    const word = /^[A-Za-z_$][\w$]*/.exec(code.slice(look, look + 64));
    return word !== null && /^(?:else|catch|finally)$/.test(word[0]);
  };
  /** A single-statement loop body ends where the statement holding it does — at a `;`, a statement
   *  block's `}`, or the ASI before a `do`'s `while` — and its binding's scope ends there too. A
   *  scope any open `do` still keeps stays open until that `do`'s condition closes. */
  const endSingleStatementLoops = (at: number): void => {
    if (loopSemis.length === 0) return;
    const openKept = new Set<NameScope>();
    for (const open of dos) for (const scope of open.kept) openKept.add(scope);
    for (let k = loopSemis.length - 1; k >= 0; k--) {
      if (loopSemis[k].after >= at || loopSemis[k].depth !== braceDepth || loopSemis[k].nest !== nest) continue;
      if (openKept.has(loopSemis[k].scope)) continue;
      const end = loopSemis[k];
      loopSemis.splice(k, 1);
      dropScope(end.scope);
    }
  };

  // Where the last significant token leaves the scanner: a `/` after one of these starts a regular
  // expression rather than dividing, and a regex body must not be read as code. A `)` that closes
  // an `if`/`while`/`for`/`with`/`switch`/`catch` head allows one, as `if (ok) /re/.test(s)` asks.
  // The heads stack makes that `)` distinct.
  let prev = "";
  let prevWord = "";
  const heads: boolean[] = [];
  // Whether a `{` after this token, at a pending class's nesting, opens the class body. After an
  // operator it begins an object literal in the heritage instead; a `>` there closes the type
  // parameters or arguments of `class A<T> {` and `class A extends B<T> {`, so the body follows.
  const CLASS_BODY_AFTER = (token: string): boolean => "([,:?=!&|+-*/%^~<".indexOf(token) < 0;
  // A class's heritage cannot hold a `;` or close the brackets around its `class` keyword, so a
  // class still pending there never opened a body the scan saw, and its heritage is over.
  const dropStaleClasses = (from: number): void => {
    while (classes.length > 0 && classes[classes.length - 1].nest >= from) classes.pop();
  };
  const exprStart = (): boolean =>
    prev === "" || prev === "head)" || prev === "block}" ||
    "([{,;:=!&|?+-*%^~<>".indexOf(prev) >= 0 ||
    /^(return|typeof|case|in|of|delete|void|throw|new|do|else|yield|await|instanceof)$/.test(prevWord);
  // Whether a statement may begin where the scan stands: at the start of the code, after a control
  // head, a `;`, a `{`, a statement block's `}`, a label's `:`, or `else`/`do`/`try`/`finally`. A `[`
  // there begins a statement, so `[a] = b` is an array destructuring assignment; after a completed
  // value — a name, a call's `)`, an object literal's or function expression's `}` — it indexes a
  // member instead, and `obj[a] = b` writes no bare name.
  const startsStatement = (): boolean =>
    prev === "" || prev === ";" || prev === "{" || prev === "block}" || prev === "head)" ||
    (prev === ":" && !colonExpr) || /^(?:else|do|try|finally)$/.test(prevWord);
  // A token that ends a value: `a[b] = 1` writes a member of what came before it, not a pattern.
  const AFTER_KEYWORD = /^(?:var|let|const|return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await|instanceof|default)$/;
  /** Whether a token, and the word it spells, ends a value. A `}` that closes a statement block
   *  also allows a regex after it, but it still completes the statement, so it ends a value. */
  const endsValue = (token: string, word: string): boolean =>
    token === ")" || token === "head)" || token === "]" || token === "}" || token === "block}" ||
    token === "'" || token === '"' || token === "`" || (token === "w" && !AFTER_KEYWORD.test(word));
  const valueEnd = (): boolean => endsValue(prev, prevWord);
  // Whether a `(` here is the call of what came before it. A name, a `)` or a `]` is a callee; a
  // statement keyword is not, so the `(` of `else (x) = 1` and `do (x) = 1` begins a target.
  const callBefore = (): boolean =>
    prev === ")" || prev === "]" || (prev === "w" && !AFTER_KEYWORD.test(prevWord));
  // The words after which a `function` or a `class` keyword starts an expression rather than a
  // statement. A name in an expression binds in the expression's own body, not where it stands.
  const EXPRESSION_WORDS = /^(?:return|typeof|in|of|case|delete|void|throw|new|yield|await|instanceof)$/;
  // The keywords after which a line terminator ends the statement (ASI), so a `function`/`class`
  // begun on the next line is a declaration and not the keyword's operand: `return\nfunction f(){}`.
  const ASI_WORDS = /^(?:return|throw|yield)$/;
  /** Whether a `function`/`class` keyword here begins a statement, whose name binds where the
   *  statement stands, rather than an expression, whose name binds in its own body only. */
  const declaresHere = (before: string, beforeWord: string): boolean =>
    before === ":" ? !colonExpr :
      before === "" || ("([,?=!&|+-*/%^~<>".indexOf(before) < 0 && !EXPRESSION_WORDS.test(beforeWord));

  // Whether a line terminator stands between the last token and this one: a `return`, `throw` or
  // `yield` ends its statement there, and a value completed on the line above does too.
  let lineBreak = false;
  // The index is declared outside the loop: a closure in its body would otherwise give every
  // iteration a binding of its own, and the copying that takes slows the whole scan.
  let i = 0;
  for (; i < code.length; i++) {
    const c = code[i];
    if (isSpace(c)) {
      // A run of whitespace is stepped over whole; it holds a line break if any of it is one.
      const run = spaceRun(code, i);
      if (run % 2 === 1) lineBreak = true;
      i = Math.floor(run / 2) - 1;
      continue;
    }
    const broke = lineBreak;
    lineBreak = false;
    // A line break between a completed value and a token that cannot continue an expression inserts
    // a `;` (automatic semicolon insertion), so the expression-bodied arrows open at this nesting end
    // here too: the params of `(param) => (param = 1)\nparam = 2` must not cover the second `param`.
    // A prefix `++`/`--` cannot be the postfix update of the value above it, so it begins a new
    // statement as well. `in` and `instanceof` are binary operators that continue the expression the
    // value ended, so the arrow body of `(param) => param\nin obj` still holds `param`.
    if (broke && valueEnd()) {
      const prefixUpdate = (c === "+" || c === "-") && code[i + 1] === c;
      let continuesExpression = false;
      if (isNameStart(c)) {
        let end = i;
        end = nameEnd(code, end);
        const word = code.slice(i, end);
        continuesExpression = word === "in" || word === "instanceof";
      }
      // A `{` after a value cannot continue its expression either unless it opens a pending
      // function or class body (`() => function ()\n{ ... }`, `() => class extends Object\n{ ... }`):
      // on the next line a standalone `{` begins a statement block, ending the arrow body above.
      const pendingBody = params !== null || (classes.length > 0 && classes[classes.length - 1].nest === nest);
      if (!continuesExpression &&
        (/[A-Za-z_$0-9'"]/.test(c) || (c === "{" && !pendingBody) || prefixUpdate)) endExpressions(nest);
    }
    if (c === "/" && exprStart()) {
      let j = i + 1;
      let inClass = false;
      for (; j < code.length; j++) {
        if (code[j] === "\\") {
          j++;
          continue;
        }
        if (code[j] === "[") inClass = true;
        else if (code[j] === "]") inClass = false;
        else if (code[j] === "/" && !inClass) break;
        else if (code[j] === "\n" && !inClass) break;
      }
      i = j;
      prev = "w";
      prevWord = "";
      continue;
    }
    if (c === "+" || c === "-") {
      if (code[i + 1] === c) {
        // A prefix `++x` or a postfix `x++` reads its target before writing it, so an undeclared
        // target throws a `ReferenceError` in a browser rather than making the page's global: the
        // update records no write.
        // Both forms end a value: a `/` after `counter++` divides.
        prev = "w";
        prevWord = "";
        i++;
        continue;
      }
      prev = c;
      prevWord = "";
      continue;
    }
    if (c === "{") {
      braceDepth++;
      nest++;
      // A statement block begins after a control head, `else`, `do`, `try` or `finally`, at the
      // start of a statement, after a `case`/label colon, or after an ASI line break following a
      // completed value (when not opening a function/arrow/class body); anything else — an object
      // literal, a function or class body — is an expression's own braces.
      // A function or arrow body waiting in `params` takes this `{` even at a pending class's
      // nesting: in `class C extends function () {} {` the first `{` is the heritage function's.
      const pendingClass = params === null && classes.length > 0 && classes[classes.length - 1].nest === nest - 1 &&
        prevWord !== "extends" && CLASS_BODY_AFTER(prev);
      const valueEnd = prev === "w" || prev === ")" || prev === "]";
      const statementBlock = prev === "head)" || prev === "" || prev === ";" || prev === "{" ||
        prev === "}" || prev === "block}" || (prev === ":" && !colonExpr) ||
        /^(?:else|do|try|catch|finally)$/.test(prevWord) ||
        (broke && valueEnd && params === null && !pendingClass);
      braceKinds.push(statementBlock ? "block" : "expr");
      // A function or class declaration's body `}` completes a statement too, so a regex may follow
      // it, while an expression's body ends a value and a `/` after it divides.
      const bodyDeclares = params !== null && paramsDecl;
      regexBrace.push(statementBlock || bodyDeclares);
      arrowBraces.push(params !== null && paramsArrow);
      paramsArrow = false;
      const close = closingBracket(code, closes, i, "{", "}");
      const after = close < 0 ? -1 : nextCode(code, close + 1);
      // `({ a, b: c } = …)` binds `a` and `c`; an object literal is not followed by an `=`, and an
      // object type inside a parameter annotation binds nothing.
      if (typeContext === null && close >= 0 && after >= 0 && code[after] === "=" && code[after + 1] !== "=" &&
        code[after + 1] !== ">" && (prev === "(" || prev === "[" || prev === "," || prev === "=" || prev === ":")) {
        for (const name of bindingNames(code.slice(i, close + 1), true)) write(name);
      }
      // A `{` at the nesting its `class` keyword stood at opens that class's body, not a heritage
      // expression's object literal, and the class entries of a nested heritage stay untouched.
      const pending: { name: string | null; nest: number; declares: boolean } | null =
        pendingClass ? classes.pop() ?? null : null;
      if (pending !== null) {
        // The class body's own scope: a field initializer here gives the field its value, and a
        // class body is strict, so an undeclared assignment anywhere inside it throws rather than
        // writing the page. A class expression's name is bound here, inside the body and nowhere else.
        scopes.push({
          names: pending.name === null ? new Set<string>() : new Set([pending.name]),
          fn: false,
          classBody: true,
          strict: true,
        });
        regexBrace[regexBrace.length - 1] = pending.declares;
      } else if (prevWord === "static" && scopes[scopes.length - 1].classBody === true) {
        // A class static block is a var scope of its own: a `var` written there is the block's
        // alone, so a write to that name after the class is the page's, not the block's variable.
        scopes.push({ names: new Set<string>(), fn: true });
      } else {
        const body = params;
        params = null;
        if (body === null) {
          scopes.push({ names: new Set<string>(), fn: false });
        } else {
          // A directive prologue makes the function body strict, as it does a whole script. A
          // `catch` clause's block is not a function body and takes no directive.
          if (paramsFn && useStrictAt(text, i + 1)) body.strict = true;
          scopes.push(body);
          paramsFn = false;
        }
      }
      prev = "{";
      prevWord = "";
      continue;
    }
    if (c === "}") {
      if (braceDepth > 0) braceDepth--;
      nest--;
      dropStaleClasses(nest + 1);
      const blockKind = braceKinds.pop();
      const regexAfter = regexBrace.pop() === true;
      if (arrowBraces.pop() === true) arrowCloseAt = i;
      // An expression-bodied arrow that began inside these braces ends at their `}` even with no
      // `;` before it (`m() { return x => x }`), so its scope is dropped first and the pop below
      // takes the block's own scope, not the arrow's. A body still open at this nesting holds the
      // braces, so an object or function operand's `}` ends that operand and not the arrow.
      endExpressions(nest + 1);
      if (scopes.length > 1) scopes.pop();
      // A `let`/`const` loop's scope ends with its body's closing brace.
      for (let k = loopEnds.length - 1; k >= 0; k--) {
        if (loopEnds[k].at !== i) continue;
        const end = loopEnds[k];
        loopEnds.splice(k, 1);
        dropScope(end.scope);
      }
      // A `do` statement's body ends before the `while` that follows it, and that `while` does not
      // end the statement the body stands in, so a loop body's scope stays open through it.
      const following = nextWordAfter(code, i + 1);
      const elseContinuation = following === "else" || following === "catch" || following === "finally";
      // The `while` of the `do` whose body this `}` ends continues the statement; the scopes the
      // `do` was the body of stay open, while a loop begun inside the `do` ends with its own body.
      if (following === "while") continuingDo(following);
      // A single-statement body that ends with a block — `for (…) if (…) { … }` — ends here too,
      // unless the block continues the statement (`else`, `catch`, `finally`, a do-while's `while`).
      // A block opened inside the statement, such as a function expression's body, is not its end:
      // only a statement block's `}` ends it, and only at the nesting its own `;` would stand at. A
      // scope any open `do` still keeps — even an enclosing `do` of a nested `do do … while … while`
      // — stays open until that `do`'s condition closes.
      if (blockKind === "block" && !elseContinuation) endSingleStatementLoops(i);
      params = null;
      while (ternaries.length > 0 && ternaries[ternaries.length - 1].nest > nest) ternaries.pop();
      prev = regexAfter ? "block}" : "}";
      prevWord = "";
      continue;
    }
    if (c === "[") {
      const close = closingBracket(code, closes, i, "[", "]");
      const after = close < 0 ? -1 : nextCode(code, close + 1);
      // `[a, b] = …` binds what the pattern names; `a[b] = …` writes a member, and a tuple type in
      // a parameter annotation binds nothing. Which of the two the bracket is turns on where it
      // stands: where a statement may begin — a braceless control body, a block's `}` — or where an
      // expression is expected, it begins an array destructuring assignment (`if (c) [a] = b`,
      // `{} [a] = b`, `x = [a] = b`), while after a completed value it indexes a member
      // (`obj[a] = b`, `({a: 1})[b] = c`).
      // An arrow's block body is never indexed, so a `[` right after its `}` starts a statement.
      let before = i - 1;
      before = prevCode(code, before);
      const afterArrowBody = before >= 0 && before === arrowCloseAt;
      // That `[` ends the whole expression statement the arrow stood in, so the concise arrows
      // around it end too: in `x => () => {}\n[x] = [1]` the outer arrow's `x` no longer covers it.
      if (afterArrowBody) endExpressions(nest);
      if (typeContext === null && close >= 0 && after >= 0 && code[after] === "=" && code[after + 1] !== "=" &&
        code[after + 1] !== ">" && (!valueEnd() || startsStatement() || afterArrowBody)) {
        for (const name of bindingNames(code.slice(i, close + 1), true)) write(name);
      }
      nest++;
      prev = "[";
      prevWord = "";
      continue;
    }
    if (c === "(") {
      const close = closingBracket(code, closes, i, "(", ")");
      const after = close < 0 ? -1 : nextCode(code, close + 1);
      // A parenthesized assignment target writes the names it holds: `(x) = 1`, `(x) += 1`. An
      // entry that is a member (`(a.b) = 1`) writes nothing. A `(` that follows a value continues a
      // call, which no assignment can target, while one after a statement keyword starts a
      // statement's own target: `else (x) = 1`, `do (x) = 1`.
      if (typeContext === null && close >= 0 && after >= 0 && assignsAt(code, after) && !callBefore()) {
        for (const name of bindingNames(code.slice(i + 1, close), true)) write(name);
      }
      // An `if`/`while`/`for`/`with`/`switch`/`catch` head: its `)` is where the condition ends.
      heads.push(/^(?:if|while|for|with|switch|catch)$/.test(prevWord));
      const arrow = after >= 0 && code[after] === "=" && code[after + 1] === ">";
      // `m(a) { … }` and `m(a): T { … }` hold a method's params; `if (…)` and a call do not.
      // A class's heritage holds no method: at its own nesting `mix(a) {` is a call, and the `{`
      // after it opens the class body. No class keyword takes a `(`, so `class(a) {` is a method.
      const inHeritage = classes.length > 0 && classes[classes.length - 1].nest === nest;
      const method = !arrow && !inHeritage && after >= 0 && (code[after] === "{" || code[after] === ":") &&
        isNameChar(code[i - 1] ?? "") && (!NO_PARAMS.test(prevWord) || prevWord === "class");
      let isParams = paramGroup !== null;
      let fnScoped = paramGroup === true;
      if (paramGroup === null && arrow) {
        isParams = true;
        fnScoped = true;
      } else if (paramGroup === null && method) {
        isParams = true;
        fnScoped = true;
      }
      if (close >= 0 && isParams) {
        const names = new Set(bindingNames(code.slice(i + 1, close)));
        // A named function expression's name is the body's own: `(function f() { f = 1; })` writes
        // that name, not the page's.
        if (fnName !== null) names.add(fnName);
        fnName = null;
        // A `function` in statement position declares its name, so its body's `}` completes a
        // statement; the body scope remembers that for the regex a following `/` may start.
        const declares = paramGroup === true && pendingFnDecl;
        pendingFnDecl = false;
        // A function's, method's or arrow's body may open a directive prologue; a `catch` clause's
        // block may not, so its scope takes no strictness from a string that leads it.
        const fnBody = paramGroup === true || arrow || method;
        // A `"use strict"` prologue makes the whole function strict, its parameter defaults too,
        // so the list's scope carries it while the defaults are scanned.
        const bodyAt = arrow ? nextCode(code, after + 2) : after;
        const strictBody = fnBody && code[bodyAt] === "{" && useStrictAt(text, bodyAt + 1);
        // A default runs with the params in scope: `a = (b = 1)` gives `a` its value and writes `b`
        // to the page, so the list is scanned here and its scope ends with its `)`.
        if (!arrow || code[nextCode(code, after + 2)] === "{") {
          const list: NameScope = { names, fn: false, strict: strictBody };
          scopes.push(list);
          // The body's scope is handed over at the list's `)`, so a destructuring pattern or a
          // call before it cannot take the body's scope for its own. Its names are a copy: a `var`
          // in the body must not hide a write that stood in a default.
          lists.push({
            close, nest, scope: list,
            body: { names: new Set(names), fn: fnScoped, strict: strictBody },
            declares, fnBody, arrow,
          });
        } else {
          // An expression body keeps its params in scope until the expression ends.
          lists.push({ close, nest, scope: null, body: null, declares: false, fnBody: false, arrow: false });
          expression(names);
        }
      } else {
        params = null;
      }
      paramGroup = null;
      nest++;
      prev = "(";
      prevWord = "";
      continue;
    }
    // A numeric literal ends a value the way a name does: a line break after `0` lets ASI end the
    // statement above, and a `++` on the next line is then a prefix update of its own name.
    if (isDigit(c) || (c === "." && isDigit(code[i + 1] ?? ""))) {
      let end = i + 1;
      end = nameOrDotEnd(code, end);
      i = end - 1;
      prev = "w";
      prevWord = "";
      continue;
    }
    if (!isNameStart(c) || (i > 0 && isNameChar(code[i - 1]))) {
      // A closer ends only the bodies it closed over: the `)` of `f(1)` in `(x) => f(1) + (x = 2)`
      // shuts the call, not the arrow body that holds it, so it is compared at the depth it stood
      // at before the close. A `,` or a `;` ends the bodies open at its own depth.
      if (c === ")" || c === "]") {
        nest--;
        dropStaleClasses(nest + 1);
        // A `)` or `]` inside a type closes a group the type opened; only a closer that takes the
        // nesting below the annotation's own ends it, as the list's own `)` does.
        if (typeContext !== null && nest < typeContext.level) typeContext = null;
        while (ternaries.length > 0 && ternaries[ternaries.length - 1].nest > nest) ternaries.pop();
      }
      // A ternary's `:` ends the bodies its `?` opened in the consequent, so an arrow in the
      // consequent — `flag ? x => x : alt` — does not run on into the alternate.
      if (c === "?") {
        // A `?` in a parameter's type is a conditional type's, not a runtime ternary:
        // `function f(a: 1 extends 2 ? 3 : number = 1)` declares its parameter and writes nothing.
        if (typeContext === null && code[i + 1] !== "?" && code[i + 1] !== "." && (i === 0 || code[i - 1] !== "?")) {
          ternaries.push({ nest, at: expressions.length });
        }
      } else if (c === ":") {
        const ternary = ternaries.length > 0 && ternaries[ternaries.length - 1].nest === nest;
        // A `:` a `?` opened runs in an expression, as an object literal's key and a `: type`
        // annotation do; a `case`/label `:` begins a statement, where a `function` declares. Only
        // a parameter list whose own level this `:` stands at is expression context: a statement
        // block nested inside a default — a function body or a `switch` — is not.
        const paramLevel = lists.some((list) => nest <= list.nest + 1);
        colonExpr = ternary || paramLevel ||
          (braceKinds.length > 0 && braceKinds[braceKinds.length - 1] === "expr");
        // A `:` that matches a ternary's `?` begins the alternate expression even inside a
        // parameter default, where the same `:` elsewhere is a `: type` annotation.
        colonTernary = ternary;
        // A `:` at a parameter list's own level begins that parameter's type, which lasts until the
        // default's `=`, the next `,` or the list's `)`. A function type's own parameter list keeps
        // the annotation it stands in: `a: (x: 1) => T` is one type, and its `)` ends no annotation.
        if (!ternary && atParamListLevel() && typeContext === null) typeContext = { level: nest, angles: 0 };
        if (ternary) {
          const open = ternaries.pop();
          if (open !== undefined) endExpressionsAbove(open.at, open.nest);
        }
      }
      // A default value's `=` ends the type before it; a `,` at the list's own level ends the
      // parameter, and so the type too. A `=>` inside a function type keeps the type open, and so
      // does an `=` or a `,` inside a type argument list (`Foo<T = A, U>`): those belong to the
      // type, and the `>` that closes the list clears the way for the parameter's own `=`.
      if (typeContext !== null && nest === typeContext.level && typeContext.angles === 0) {
        if ((c === "=" && code[i + 1] !== ">") || c === ",") typeContext = null;
      } else if (typeContext !== null) {
        if (c === "<") typeContext.angles++;
        else if (c === ">" && typeContext.angles > 0 && code[i - 1] !== "=") typeContext.angles--;
      }
      // The `)` of a param list ends its own scope: the list's `)` is where the function body that
      // follows begins. An expression body the list holds ends here; an arrow's body that begins
      // after the list does not.
      if (lists.length > 0 && lists[lists.length - 1].close === i) {
        const list = lists.pop();
        if (list !== undefined) {
          // An expression body the list holds ends before the list's own scope does.
          endExpressions(list.nest + 1);
          if (list.scope !== null) dropScope(list.scope);
          // The list is over, so the `{` that follows is its function's body.
          if (list.body !== null) {
            params = list.body;
            paramsDecl = list.declares;
            paramsFn = list.fnBody;
            paramsArrow = list.arrow;
          }
        }
      } else if (c === "," || c === ";") {
        endExpressions(nest);
      } else if (c === ")" || c === "]") {
        endExpressions(nest + 1);
      }
      if (c === ";") {
        params = null;
        dropStaleClasses(nest);
        // A single-statement loop body ends at its `;`, and its binding's scope with it — unless
        // the statement is an `if` that goes on into its `else` arm, which is the body's too, or a
        // `do` whose `while` follows, which has not ended either.
        const following = nextWordAfter(code, i + 1);
        const elseContinuation = following === "else" || following === "catch" || following === "finally";
        if (!elseContinuation) continuingDo(following);
        // A scope any open `do` keeps stays open through this `;` — including an enclosing `do` of a
        // nested `do do … while … while` — until that `do`'s condition ends the statement.
        if (!elseContinuation) endSingleStatementLoops(i);
      }
      let head = false;
      if (c === ")") {
        head = heads.length > 0 && heads.pop() === true;
        // The `)` of a `let`/`const` loop head opens the loop's scope over its body.
        for (let k = loopHeads.length - 1; k >= 0; k--) {
          if (loopHeads[k].close !== i) continue;
          const loop = loopHeads[k];
          loopHeads.splice(k, 1);
          const body = nextCode(code, i + 1);
          if (code[body] === "{") {
            const end = closingBracket(code, closes, body, "{", "}");
            if (end >= 0) loopEnds.push({ at: end, scope: loop.scope });
          } else if (code[body] !== undefined) {
            loopSemis.push({ after: i, depth: braceDepth, nest, scope: loop.scope });
          }
        }
        // The `do` whose `while` condition this `)` closes ends the statement its body stood in,
        // unless an `else`, `catch` or `finally` continues it; the scopes it kept close here.
        if (doEnds.length > 0 && doEnds[doEnds.length - 1].close === i) {
          const end = doEnds.pop();
          if (end !== undefined && !continuesAfter(i + 1)) {
            for (const scope of end.scopes) {
              for (let k = loopSemis.length - 1; k >= 0; k--) {
                if (loopSemis[k].scope === scope) loopSemis.splice(k, 1);
              }
              dropScope(scope);
            }
          }
        }
      }
      prev = c === ")" && head ? "head)" : c;
      prevWord = "";
      continue;
    }
    let end = i;
    end = nameEnd(code, end);
    const name = code.slice(i, end);
    // A member write is one however the dot is spaced: `obj\n  .prop = 1` writes `prop` of `obj`.
    const qualified = (i > 0 && code[i - 1] === ".") || prev === ".";
    const afterColon = prev === ":";
    // The token before this word: a `function` or `class` here declares its name only in statement
    // position, and binds it inside its own body after an operator, a comma or a bracket.
    const before = prev;
    const beforeWord = prevWord;
    i = end - 1;
    const at = nextCode(code, end);
    prev = "w";
    // A property name after a `.` is not the keyword it spells (`obj.of`).
    prevWord = qualified ? "" : name;
    // A same-line `async` may modify the `function` that follows, and the token before it is the one
    // that decides whether that function declares: `const f = async function f() {}` is a value.
    if (name === "async" && !qualified) asyncBefore = { before, beforeWord, end, broke };
    if (name === "var" && !qualified && code[at] !== ":") {
      if (end - name.length === headDeclAt) {
        headDeclAt = -1;
        continue;
      }
      declareNames(end, true);
      continue;
    }
    if ((name === "let" || name === "const") && !qualified && code[at] !== ":") {
      if (end - name.length === headDeclAt) {
        headDeclAt = -1;
        continue;
      }
      declareNames(end, false);
      continue;
    }
    // A TypeScript type alias, interface or enum declares the name it writes after its keyword, in
    // the scope it stands in, so the write an annotation of that name makes reaches the declaration
    // rather than the page. The keyword begins a statement, and a name on the same line followed by
    // the declaration's own syntax is what tells it from an identifier that spells the word.
    if ((name === "type" || name === "interface" || name === "enum") && !qualified &&
      (before === "" || before === ";" || before === "{" || before === "}" || beforeWord === "export")) {
      const from = nextCode(code, end);
      let e = from;
      e = nameEnd(code, e);
      const next = nextCode(code, e);
      const extendsName = code.startsWith("extends", next) && !isNameChar(code[next + 7] ?? "");
      if (isNameStart(code[from] ?? "") && !LINE_TERMINATOR.test(code.slice(end, from)) &&
        (code[next] === "=" || code[next] === "{" || code[next] === "<" || extendsName)) {
        declare(code.slice(from, e), false);
      }
    }
    if (name === "function" && !qualified && code[at] !== ":") {
      let k = at;
      // A generator's `*` stands between the keyword and the name.
      const generator = code[k] === "*";
      if (generator) k = nextCode(code, k + 1);
      // A same-line `async` before `function` is a modifier, and the token before it is the one that
      // decides: `const f = async function f() {}` puts an expression here, not a declaration.
      let declareBefore = before;
      let declareWord = beforeWord;
      let declareBroke = broke;
      let asyncFn = false;
      if (beforeWord === "async" && asyncBefore !== null &&
        /^[^\S\n\r\u2028\u2029]*$/.test(code.slice(asyncBefore.end, end - name.length))) {
        asyncFn = true;
        declareBefore = asyncBefore.before;
        declareWord = asyncBefore.beforeWord;
        declareBroke = asyncBefore.broke;
      }
      // A declaration's name binds where the statement stands; an expression's binds only inside
      // its own body, so a write to the name elsewhere is the page's global. A line terminator
      // after a `return` ends that statement, so a `function` on the next line declares.
      const declares = declaresHere(declareBefore, declareWord) ||
        (declareBroke && ASI_WORDS.test(declareWord));
      // The body scope the following params list hands over remembers this for its `}`.
      pendingFnDecl = declares;
      if (isNameStart(code[k] ?? "")) {
        let e = k;
        e = nameEnd(code, e);
        const given = code.slice(k, e);
        if (declares) {
          declare(given, false);
          // Annex B.3.3 gives the extra var binding to an ordinary function declaration alone: a
          // generator or an async function in a block leaves the name to its block.
          if (!generator && !asyncFn) annexBHoist(given);
        } else fnName = given;
      }
      paramGroup = true;
      continue;
    }
    if (name === "catch" && !qualified && code[at] !== ":") {
      paramGroup = false;
      continue;
    }
    // Only a name, `extends` or the body's `{` follows a genuine `class` keyword: an object literal's
    // `class(…) {}` method or `class: …` property, and a member such as `o.class`, open no class.
    if (name === "class" && !qualified && /[A-Za-z_${\\\u0080-\uffff]/.test(code[at] ?? "")) {
      let bodyName: string | null = null;
      let declares = false;
      if (isNameStart(code[at] ?? "") && !/^extends\b/.test(code.slice(at, at + 20))) {
        let e = at;
        e = nameEnd(code, e);
        const given = code.slice(at, e);
        // As for a function: a class declaration's name binds where it stands, while a class
        // expression's is bound in its body alone. A line terminator after a `return` ends that
        // statement, so a `class` on the next line declares.
        declares = declaresHere(before, beforeWord) || (broke && ASI_WORDS.test(beforeWord));
        if (declares) declare(given, false);
        else bodyName = given;
      }
      // The body that a `{` at this nesting opens carries the name; a heritage expression's calls,
      // brackets and classes are read before it and leave this entry in place. Whether the class
      // declares decides whether a `/` after its body's `}` starts a regex.
      classes.push({ name: bodyName, nest, declares });
      continue;
    }
    // A `do` statement's body ends before its `while`. Until that `while` comes, the statement the
    // body stands in has not ended, so a loop whose body holds the `do` keeps its binding open.
    if (name === "do" && !qualified) {
      // The loop scopes open here are the ones the `do` is the body of: its `while` keeps them open
      // through the condition. A loop begun inside the `do` is not among them and ends on its own.
      // A scope an enclosing `do` already keeps is that `do`'s body's: an inner `do` that directly
      // follows it is the enclosing `do`'s body, not the loop's, so it must not claim the scope too.
      const claimed = new Set<NameScope>();
      for (const open of dos) for (const scope of open.kept) claimed.add(scope);
      const kept = loopSemis
        .filter((entry) => entry.depth === braceDepth && entry.nest === nest && !claimed.has(entry.scope))
        .map((entry) => entry.scope);
      dos.push({ depth: braceDepth, nest, closed: false, kept, directChild: beforeWord === "do" });
    }
    if (name === "while" && !qualified && dos.length > 0) {
      const top = dos[dos.length - 1];
      // A `do` body that ends by ASI — `do item = 1\nwhile (…)` — leaves no `}` or `;` to mark the
      // body complete, so the `while` keyword itself does: a `while` there cannot continue the
      // statement above it, and the grammar puts the `do`'s `while` next. A `while` written just
      // after the `do` keyword is the body's own (`do while (…) …`), not this `do`'s. A `)` that
      // closes an `if`/`while`/`for`/… head is no completed value: in `do if (ok)\nwhile (…)` the
      // `while` begins the `if` body, and that body only ends at the statement it holds.
      if (!top.closed && top.depth === braceDepth && top.nest === nest &&
        beforeWord !== "do" && before !== "head)" && endsValue(before, beforeWord)) {
        top.closed = true;
        // The same ASI ends a single-statement loop body the `do` body holds, and its binding's
        // scope with it, before this `while` begins its condition.
        endSingleStatementLoops(end - name.length);
      }
      if (top.closed && top.depth === braceDepth && top.nest === nest) {
        dos.pop();
        // The condition's `)` ends the statement even without a following `;`, so the scopes the
        // `do` kept open are scheduled to close there.
        const close = code[at] === "(" ? closingBracket(code, closes, at, "(", ")") : -1;
        if (close >= 0) doEnds.push({ close, scopes: top.kept });
        // When this `do` was the body of the enclosing `do`, that body ended with the condition's
        // `)`, so the enclosing `do`'s own `while` may follow (through an optional `;`): mark it.
        const parent = dos.length > 0 ? dos[dos.length - 1] : null;
        if (top.directChild && parent !== null && parent.depth === braceDepth && parent.nest === nest) {
          parent.closed = true;
        }
      }
    }
    if (name === "for") {
      const close = code[at] === "(" ? closingBracket(code, closes, at, "(", ")") : -1;
      const sep = close < 0 ? -1 : forSeparator(code, at + 1, close);
      if (sep >= 0) {
        // `for (x of …)` and `for (x in …)` write the name they stand on. With `let` or `const`
        // the loop binds it in a scope of its own, which ends with the loop's body; `var` binds
        // where it stood.
        const decl = /^\s*(var|let|const)\b/.exec(code.slice(at + 1, close));
        const from = decl === null ? at + 1 : at + 1 + decl[0].length;
        // Without a declaration the head is an assignment target, which may write a member.
        const bound = bindingNames(code.slice(from, sep), decl === null);
        if (decl !== null && decl[1] !== "var") {
          scopes.push({ names: new Set(bound), fn: false });
          loopHeads.push({ close, scope: scopes[scopes.length - 1] });
        } else {
          for (const one of bound) {
            if (decl === null) write(one);
            else declare(one, true);
          }
        }
        // The head's declaration is bound already: its initializer scan must not cross the `in`/
        // `of` separator and take the source's commas for declarator commas.
        if (decl !== null) headDeclAt = at + 1 + decl[0].length - decl[0].trimStart().length;
        // The head still runs where it stands: a binding default and the `in`/`of` source can
        // assign, as `for (const k of (list = make()))` writes `list`. Scan the head from its `(`.
        i = at - 1;
      }
      continue;
    }
    // A one-identifier arrow binds its identifier: `x => { x = 1 }` writes the param. A braced
    // body is a function body like any other, so it takes a directive prologue and default.
    if (code[at] === "=" && code[at + 1] === ">") {
      const names = new Set([name]);
      if (code[nextCode(code, at + 2)] === "{") {
        params = { names, fn: true };
        paramsDecl = false;
        paramsFn = true;
        paramsArrow = true;
      } else expression(names);
      continue;
    }
    if (qualified) continue;
    // A `: type` at a parameter list's own level names a type: `a: number = 1` writes `a` alone. A
    // statement colon nested in a default — a `case` label inside a function body — is not at that
    // level, so a bare write after it is the page's. A `:` that matches a ternary's `?` begins the
    // alternate expression, never a type, so the name after it is code and its write counts:
    // `function f(a = false ? 1 : zzA = 1) {}` writes `zzA`.
    if (afterColon && atParamListLevel() && !colonTernary) continue;
    // A name inside a type annotation is a type, not a value: `a: Foo<T = number>` names no global.
    if (typeContext !== null) continue;
    if (assignsAt(code, at)) write(name);
  }

  // The scan has read every block, so a lexical declaration that stands anywhere between a block
  // function and its enclosing function now stops the Annex B var binding.
  for (const hoist of annexBPending) {
    if (hoist.between.some((scope) => scope.names.has(hoist.name))) continue;
    hoist.target.names.add(hoist.name);
  }

  // Whether a name is one the page already owns turns on the name alone, so each name is looked up
  // once: `skip` holds the names that are, `unowned` the ones that are not.
  const skip = new Set<string>();
  const unowned = new Set<string>();
  for (const w of writes) {
    const name = w.name;
    if (names.has(name) || skip.has(name)) continue;
    // A window event handler property is the window's own even when WINDOW_OWNED doesn't list it:
    // classicGlobals rewrites the script's `onload = …` to `window.onload = …`, so a module
    // binding for the name would stay undefined and the copy-back would wipe the handler.
    if (!unowned.has(name)) {
      if (RESERVED.has(name) || WINDOW_OWNED.has(name) || WINDOW_HANDLERS.indexOf(name) >= 0 ||
        declared.has(name) || bound.has(name) || GLOBALS.some((g) => g.values.indexOf(name) >= 0)) {
        skip.add(name);
        continue;
      }
      unowned.add(name);
    }
    let covered = false;
    for (const scope of w.scopes) {
      if (scope.names.has(name)) {
        covered = true;
        break;
      }
    }
    if (!covered) names.add(name);
  }
  return [...names];
}

/** Where code injected at the top of a file has to go: just past the file's directive prologue —
 *  the leading string statements, such as `"use strict"`, that only are directives while nothing
 *  stands before them — and whether the last of them ended with its own semicolon. Comments and
 *  blank lines before or between the directives don't end the prologue; an empty one ends at 0.
 *  A string that an expression continues (a call, a member, an operator) isn't a directive, and
 *  the prologue stops before it. */
function afterDirectives(text: string): { end: number; semicolon: boolean } {
  // The tokens that, after a line break, continue the expression a string opened.
  const continues = "([`+-*/%=<>!~&|^?.,:";
  let end = 0;
  let semicolon = false;
  let i = 0;
  for (;;) {
    let j = i;
    // Whitespace and comments before the next statement.
    for (;;) {
      const c = text[j];
      if (c === undefined) return { end, semicolon };
      if (isSpace(c)) {
        j++;
        continue;
      }
      const lineComment = c === "/" && text[j + 1] === "/";
      if (lineComment || (c === "/" && text[j + 1] === "*")) {
        const close = lineComment ? text.indexOf("\n", j) : text.indexOf("*/", j + 2);
        if (close < 0) return { end, semicolon };
        j = lineComment ? close + 1 : close + 2;
        continue;
      }
      break;
    }
    const quote = text[j];
    if (quote !== "\"" && quote !== "'") return { end, semicolon };
    let k = j + 1;
    let closed = false;
    while (k < text.length) {
      const c = text[k];
      if (c === "\\") {
        k += 2;
        continue;
      }
      if (c === quote) {
        k++;
        closed = true;
        break;
      }
      if (c === "\n") break; // an unterminated string is not a directive
      k++;
    }
    if (!closed) return { end, semicolon };
    let m = k;
    while (text[m] === " " || text[m] === "\t") m++;
    if (text[m] === ";") {
      end = m + 1;
      semicolon = true;
      i = end;
      continue;
    }
    // Without a semicolon the statement ends at a line break or the end of the file, unless the
    // next token continues the expression or brings its own statement with it.
    let n = m;
    while (n < text.length && isSpace(text[n])) n++;
    if (n < text.length) {
      const c = text[n];
      const comment = c === "/" && (text[n + 1] === "/" || text[n + 1] === "*");
      if (!comment && continues.indexOf(c) >= 0) return { end, semicolon };
    }
    end = k;
    semicolon = false;
    i = k;
  }
}

/** A worker's handler properties: `onmessage = …` is `self.onmessage = …` there, since the
 *  worker global object is what holds them (a page's are the window's). */
const WORKER_HANDLERS = "onmessage|onerror|onmessageerror";

export function workerGlobals(text: string): string {
  return text.replace(new RegExp(`(^[ \\t]*|[;{}][ \\t]*)(?:\\.\\.\\.)?(${WORKER_HANDLERS})([ \\t]*=(?!=))`, "gm"),
    (_m, lead: string, name: string, eq: string) => `${lead}self.${name}${eq}`);
}

/** How a build names the helper that gives a native thread the web Worker's API. Unlikely to
 *  collide, and the underscore suffix keeps two rewrites in one file apart. */
function workerAlias(text: string): string {
  let alias = "__nativeWorker";
  while (text.indexOf(alias) >= 0) alias += "_";
  return alias;
}

/** True when the file already binds Worker from worker_threads, so the rewrite can use it. */
function importsNodeWorker(text: string): boolean {
  return /(?:^|\n)\s*import\s+[^;\n]*\bWorker\b[^;\n]*from\s*["'](?:node:)?worker_threads["']/.test(text);
}

export interface InjectOptions {
  /** The file is a worker entry: worker globals instead of the page's, and no window. */
  worker?: boolean;
  /** The app directory, for resolving a worker's URL; absent leaves Worker constructions as
   *  written (a vendored dependency is not the page's scripts). */
  appDir?: string;
  /** The file a worker URL resolves against: the output's own path by default, or the page for
   *  a generated script whose statements came from an inline one. */
  baseFile?: string;
  /** The build checks against a browser's DOM types (a JSX build, or an app whose tsconfig
   *  names the DOM library), so a DOM name left to the type world is the one a dependency's
   *  declarations mean. Otherwise the global names are the runtime's generated interfaces. */
  globalTypes?: boolean;
  /** The build's DOM types come only from a dependency's request for the browser library, and the
   *  page is not JSX: a DOM name used only as a type names the runtime's class, so the page's
   *  annotations and casts and the declarations that reach it are one set of classes. */
  runtimeDomTypes?: boolean;
}

/** Makes the globals an app source refers to importable. scriptc can't yet bind ambient globals,
 *  so they are injected at the top of the file, after any directive prologue: a `"use strict"` that
 *  no longer opens the file means nothing, and the file would compile as sloppy mode. The
 *  injection stays on the directive's own line, so no line moves and a diagnostic still points at
 *  the source. A file that opens with a `// @ts-nocheck` or `// @ts-check` pragma keeps it on line
 *  1 too — scriptc reads the pragma only from the leading comment — and the injected code goes
 *  after it. A classic script (one with no import or export) also gets the window handler rewrite
 *  above. `js` writes for a .js file, which has no type positions: the globals are imported for
 *  their values only. Classic scripts are JavaScript, so a page's scripts are written that way.
 *  A worker entry gets the worker's globals instead, and every `new Worker(...)` in the app's
 *  scripts is wrapped in the web API helper. */
/** The names whose implementation module is optional: a generated features
 * module re-exports them (undefined when the build left the feature out),
 * and the page's scripts import them from there instead of canvas.ts or
 * dom.ts. */
const FEATURE_GLOBALS: ReadonlySet<string> = new Set([
  "WebGL2RenderingContext",
  "CanvasRenderingContext2D",
  "ImageData",
]);

let featureGlobalsFile: string | null = null;

/** The build's generated features module, which re-exports the optional
 * class globals; null keeps the runtime modules' own bindings. */
export function setFeatureGlobalsFile(file: string | null): void {
  featureGlobalsFile = file;
}
/** The global names that mean the app makes network requests: naming one links the cookie jar's
 *  installer (runtime/net-install.ts), which is also the bridge the WebSocket handshake reads. */
const NETWORK_GLOBALS = ["fetch", "XMLHttpRequest", "EventSource", "WebSocket"];

/** The global names that mean the app stores something: naming one opens the app's data
 *  directory under its bundle identifier before the first use. */
const STORAGE_GLOBALS = ["localStorage", "sessionStorage", "indexedDB"];

export function withDomImports(text: string, out: string, classic?: boolean, js?: boolean, opts?: InjectOptions): string {
  const isClassic = classic ?? !isModuleText(text);
  if (opts?.worker) text = workerGlobals(text);
  else if (isClassic) text = classicGlobals(text);
  const dir = dirname(out);
  // A CommonJS file can't hold an import: Node reads `import` there as a syntax error, so its
  // globals are required instead, which keeps the file the kind of module it already is.
  const commonjs = /\.cjs$/.test(out);
  let imports = "";
  let wrapped = false;
  if (opts?.appDir !== undefined) {
    const r = rewriteWorkerConstructions(text, opts.baseFile ?? out, opts.appDir, workerAlias(text),
      importPath(dir, join(RUNTIME, "worker.ts")));
    text = r.text;
    wrapped = r.changed;
    imports += r.imports;
  }
  // A module that imports a name keeps its own binding: the import shadows the global, as it does
  // in a browser. Injecting the runtime's for it as well would be a second binding of one name.
  const shadowed = importBindings(text);
  for (const g of opts?.worker ? WORKER_GLOBALS : GLOBALS) {
    const names: string[] = [];
    // A name a file uses only as a type (`el: HTMLInputElement`, `as HTMLDialogElement`) is left
    // to the type world the program checks against, the way a framework's declarations see it.
    // Importing the runtime's class for it would shadow that type with the runtime's own, and a
    // ref callback or an event target whose type crossed from a framework's declarations would
    // then be the wrong one. A name the file also uses as a value is imported as before. A plain
    // TypeScript page whose DOM types come only from a dependency's library request is the
    // exception: it names the runtime's classes, since a browser interface has no lowering.
    for (const n of g.values) {
      if (!mentions(text, n) || shadowed.has(n)) continue;
      // A name Node's declarations supply keeps the runtime's binding: the global meaning of
      // `Event` there is Node's, not the class the page's listeners carry.
      if (opts?.globalTypes && !opts?.runtimeDomTypes && !js && !opts?.worker && !NODE_SUPPLIED.has(n) && typeOnlyUse(text, n)) continue;
      names.push(n);
    }
    for (const t of g.types) {
      if (js) break;
      if (g.values.indexOf(t) >= 0) continue; // a value names both the class and its type
      if (mentions(text, t) && !shadowed.has(t)) names.push(`type ${t}`);
    }
    if (names.length === 0) continue;
    const fromFeatures = featureGlobalsFile === null ? [] : names.filter((n) => FEATURE_GLOBALS.has(n));
    const local = fromFeatures.length === 0 ? names : names.filter((n) => !FEATURE_GLOBALS.has(n));
    if (local.length > 0) {
      const mod = JSON.stringify(importPath(dir, join(RUNTIME, g.file)));
      imports += commonjs
        ? `const { ${local.join(", ")} } = require(${mod}); `
        : `import { ${local.join(", ")} } from ${mod}; `;
    }
    if (fromFeatures.length > 0) {
      const mod = JSON.stringify(importPath(dir, featureGlobalsFile!));
      imports += commonjs
        ? `const { ${fromFeatures.join(", ")} } = require(${mod}); `
        : `import { ${fromFeatures.join(", ")} } from ${mod}; `;
    }
  }
  // An app that names one of the network APIs links the cookie jar's installer: it makes the
  // runtime's fetch carry and store cookies, gives the WebSocket handshake the jar, and makes
  // document.cookie cookie-averse. These modules are linked only into an app that names one, so an
  // app that makes no request carries none of the jar.
  if (NETWORK_GLOBALS.some((name) => mentions(text, name))) {
    const mod = JSON.stringify(importPath(dir, join(RUNTIME, "net-install.ts")));
    imports += commonjs ? `require(${mod}); ` : `import ${mod}; `;
  }
  // A page that stores something opens the app's data directory under its bundle identifier
  // before its first use, so localStorage and IndexedDB land where the cookie jar does.
  if (!opts?.worker && STORAGE_GLOBALS.some((name) => mentions(text, name))) {
    const mod = JSON.stringify(importPath(dir, join(RUNTIME, "storage-install.ts")));
    imports += commonjs ? `require(${mod}); ` : `import ${mod}; `;
  }
  // The rewritten construction's `new Worker(...)` is scriptc's worker_threads constructor: it
  // is the one lowering that both starts the thread and compiles the entry module it names.
  if (wrapped && !importsNodeWorker(text)) {
    imports += commonjs
      ? `const { Worker } = require("node:worker_threads"); `
      : `import { Worker } from "node:worker_threads"; `;
  }
  if (imports === "") return text;
  const pragma = /^\s*\/\/\s*@ts-(?:nocheck|check)\b[^\n]*\n/.exec(text);
  if (pragma) text = text.slice(pragma[0].length);
  const { end, semicolon } = afterDirectives(text);
  // `;` only when a directive ended without one: dangling relative to it, the injected code would
  // read as a continuation of the string.
  const injected = (end > 0 && !semicolon ? ";" : "") + imports;
  const body = text.slice(0, end) + injected + text.slice(end);
  return pragma ? pragma[0] + body : body;
}
