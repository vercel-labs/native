// Turning the page's classic scripts into modules scriptc can compile: the browser globals a
// script names become imports, and the window's handler properties it assigns bare become
// `window.on…`, as a classic script's implicit global would.

import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { GLOBALS, WORKER_GLOBALS } from "./globals.ts";
import { NODE_SUPPLIED } from "./dom-globals.ts";
import { rewriteWorkerConstructions } from "./worker-entries.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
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

/**
 * The program text with comments blanked and the inside of string literals blanked, keeping the
 * quotes, the newlines and the code a template literal's `${…}` holds, so a scan for statements
 * sees only code. An `import` written in a comment or a string is not an import.
 */
function codeOnly(text: string): string {
  const out = text.split("");
  const n = text.length;
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== "\n") out[k] = " ";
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
  const exprStart = (): boolean =>
    prev === "" || prev === "=>" || prev === "head)" || "([{,;:=!&|?+-*%^~<>".indexOf(prev) >= 0 ||
    /^(return|typeof|case|in|of|delete|void|throw|new|do|else|yield|await|instanceof)$/.test(prevWord);
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (stack[stack.length - 1] === 1) {
      if (c === "\\") {
        blank(i, i + 2);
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
        i += 2;
      } else {
        blank(i, i + 1);
        i++;
      }
      continue;
    }
    // Whitespace leaves the last token in place: a `/` on the next line still follows it.
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      const end = nl < 0 ? n : nl;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close < 0 ? n : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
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
          k += 2;
          continue;
        }
        if (text[k] === c) {
          closed = true;
          break;
        }
        if (text[k] === "\n") break;
        k++;
      }
      blank(i + 1, k);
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
      prev = "(";
      prevWord = "";
      i++;
      continue;
    }
    if (c === ")") {
      const head = heads.length > 0 && heads.pop() === true;
      prev = head ? "head)" : ")";
      prevWord = "";
      i++;
      continue;
    }
    if (c === "{") {
      if (braces.length > 0) braces[braces.length - 1]++;
      prev = "{";
      prevWord = "";
      i++;
      continue;
    }
    if (c === "}") {
      if (braces.length > 0) {
        if (braces[braces.length - 1] === 0) {
          braces.pop();
          stack.pop();
          prev = "}";
          prevWord = "";
          i++;
          continue;
        }
        braces[braces.length - 1]--;
      }
      prev = "}";
      prevWord = "";
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(c) && (i === 0 || !/[\w$]/.test(text[i - 1]))) {
      let k = i + 1;
      while (k < n && /[\w$]/.test(text[k])) k++;
      // A property name after a `.` is not the keyword it spells (`obj.of`). The last token
      // survives whitespace and comments, so `obj. /* c */ of` counts as a property too.
      const qualified = prev === ".";
      prev = "w";
      prevWord = qualified ? "" : text.slice(i, k);
      i = k;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(text[i + 1] ?? ""))) {
      let k = i + 1;
      while (k < n && /[\w$.]/.test(text[k])) k++;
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
    prev = c;
    prevWord = "";
    i++;
  }
  return out.join("");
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
    if (depth === 0 && lineStart && code.startsWith("import", i) && !/[\w$.]/.test(code[i + 6] ?? "")) {
      // `import(` is a dynamic import and `import.meta` is the module record: expressions, not
      // declarations, so neither binds a name however the statement ends.
      // A newline or a comment may sit between `import` and its argument, as in a token stream:
      // skip all whitespace (the comments are already spaces) before asking what follows.
      let k = i + 6;
      while (k < n && /\s/.test(code[k])) k++;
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
  "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout",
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
}

/** The next word after `i`, for the tokens that continue a statement past its closing brace. */
function nextWord(text: string, i: number): string {
  let j = i;
  while (j < text.length && /\s/.test(text[j])) j++;
  const m = /^[A-Za-z]+/.exec(text.slice(j, j + 10));
  return m === null ? "" : m[0];
}

/** The next character that isn't whitespace or a comment, or "" at the end. */
function nextSignificant(text: string, i: number): string {
  let j = i;
  for (;;) {
    while (j < text.length && /\s/.test(text[j])) j++;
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
    const s = text.slice(start, end).trim();
    start = -1;
    if (s === "") return;
    out.push({ text: s, decl: isDeclaration(s) });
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
    if (start < 0 && !/\s/.test(c)) start = i;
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
    if (!/\s/.test(c)) {
      prev = /[A-Za-z_$]/.test(c) ? "w" : c;
      prevWord = "";
      if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (j < text.length && /[\w$]/.test(text[j])) j++;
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
    if (!/[A-Za-z_$]/.test(c) || (i > 0 && /[\w$]/.test(text[i - 1]))) continue;
    let j = i + 1;
    while (j < text.length && /[\w$]/.test(text[j])) j++;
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
  const text = (colon < 0 ? target : target.slice(0, colon)).trim();
  if (text === "") return null;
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
    if (!/[A-Za-z_$]/.test(c) || (i > 0 && /[\w$]/.test(text[i - 1]))) continue;
    let j = i + 1;
    while (j < text.length && /[\w$]/.test(text[j])) j++;
    const id = text.slice(i, j);
    let before = i - 1;
    while (before >= 0 && /\s/.test(text[before])) before--;
    let after = j;
    while (after < text.length && /\s/.test(text[after])) after++;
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
    if (depth !== 0 || !/[A-Za-z_$]/.test(c) || (i > 0 && /[\w$]/.test(text[i - 1]))) continue;
    DECL_AT_SITE.lastIndex = i;
    const m = DECL_AT_SITE.exec(text);
    if (m !== null && (i === 0 || !/[\w$.]/.test(text[i - 1]))) {
      names.add(m[2]);
      i += m[0].length - 1;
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
    if (depth !== 0 || !/[A-Za-z_$]/.test(c) || (i > 0 && /[\w$]/.test(text[i - 1]))) continue;
    VAR_FUNCTION_AT_SITE.lastIndex = i;
    const m = VAR_FUNCTION_AT_SITE.exec(text);
    if (m === null || (i > 0 && /[\w$.]/.test(text[i - 1]))) continue;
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

export function windowAliases(text: string, bound: Set<string>, declared: Set<string>): string {
  let out = "";
  // A name written on the page's own global object, which the scripts of a page reach as a bare
  // global; comments and strings are not code, so their `window.x = …` is no write.
  const re = /\b(?:window|self|globalThis)\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)/g;
  const code = codeOnly(text);
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    const name = m[1];
    if (bound.has(name)) continue;
    bound.add(name);
    if (RESERVED.has(name) || WINDOW_OWNED.has(name) || declared.has(name)) continue;
    if (GLOBALS.some((g) => g.values.indexOf(name) >= 0 || g.types.indexOf(name) >= 0)) continue;
    out += `var ${name} = window.${name};\n`;
  }
  return out;
}

/** The index of the first character at or after `at` that is not whitespace. */
function nextCode(code: string, at: number): number {
  let i = at;
  while (i < code.length && /\s/.test(code[i])) i++;
  return i;
}

/** The index of the bracket that closes the one at `open`, or -1. The text read here has no
 *  bracket inside a string or a comment, so counting the one pair is enough. */
function closingBracket(code: string, open: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === openChar) depth++;
    else if (code[i] === closeChar && --depth === 0) return i;
  }
  return -1;
}

/** The operators that assign: the compound forms and a bare `=`. A comparison and an arrow are
 *  neither, so `x == 1`, `x === 1` and `x => 1` write nothing. */
const ASSIGN_OPS = [">>>=", "**=", "<<=", ">>=", "&&=", "||=", "??=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="];
function assignsAt(code: string, at: number): boolean {
  for (const op of ASSIGN_OPS) if (code.startsWith(op, at)) return true;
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
    else if (depth === 0 && /[A-Za-z_$]/.test(c) && (i === from || !/[\w$.]/.test(code[i - 1]))) {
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
type NameScope = { names: Set<string>; fn: boolean; classBody?: boolean };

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
  const names = new Set<string>();
  // A scope the scan keeps open: the names declared in it, whether it is a function body (where a
  // `var` binds), and whether it is a class body (where `count = 0` gives a field its value).
  const scopes: NameScope[] = [{ names: new Set<string>(), fn: true }];
  // Every write, with the scopes open where it stood. Those sets fill as the scan goes, so a write
  // ahead of a declaration of its scope is covered, as hoisting covers it.
  const writes: { name: string; scopes: NameScope[] }[] = [];
  // The params of the function whose body comes next, and whether the group being read is one.
  let params: NameScope | null = null;
  let paramGroup: boolean | null = null;
  // A `{` right after `class …` opens the body, not a block.
  let classBody = false;
  // The `var`/`let`/`const` of a `for` head this scan already bound.
  let headDeclAt = -1;
  // How many `{` blocks are open: a single-statement loop body ends at a `;` at its own depth,
  // not at one inside an `if` block the statement holds.
  let braceDepth = 0;
  // An arrow's expression body runs in the scope of its params until the expression ends, and a
  // param list is scanned in a scope of its own until its `)`. A braced body's scope waits in the
  // list's entry for the `)`: a destructuring `{` or a call's `(` inside the list, as in
  // `function f({ a }, b = g()) { … }`, is not the body and must not take its scope.
  const expressions: { scope: NameScope; depth: number }[] = [];
  const lists: { close: number; at: number; scope: NameScope | null; body: NameScope | null }[] = [];
  // A `let`/`const` loop binding lives in a scope of its own, which ends with the loop's body.
  const loopHeads: { close: number; scope: NameScope }[] = [];
  const loopEnds: { at: number; scope: NameScope }[] = [];
  const loopSemis: { after: number; depth: number; scope: NameScope }[] = [];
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
  // The names a `var`, `let` or `const` statement binds, from the text after its keyword.
  const declareNames = (at: number, fnScoped: boolean): void => {
    for (;;) {
      const from = nextCode(code, at);
      let end = from;
      if (code[from] === "{" || code[from] === "[") {
        const close = closingBracket(code, from, code[from], code[from] === "{" ? "}" : "]");
        if (close < 0) return;
        end = close + 1;
      } else if (/[A-Za-z_$]/.test(code[from] ?? "")) {
        while (end < code.length && /[\w$]/.test(code[end])) end++;
      } else return;
      for (const name of bindingNames(code.slice(from, end))) declare(name, fnScoped);
      // The initializer ends at the comma that starts the next declarator, or the statement's end.
      let depth = 0;
      for (; end < code.length; end++) {
        const c = code[end];
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
          if (depth === 0) return;
          depth--;
        } else if (depth === 0 && (c === "," || c === ";")) break;
      }
      if (code[end] !== ",") return;
      at = end + 1;
    }
  };
  const write = (name: string): void => {
    if (name === "" || name === "$") return;
    // A field initializer written straight in a class body gives the field its value: it is not a
    // write of the page's, and the copy-back would make one of it.
    if (scopes[scopes.length - 1].classBody === true) return;
    writes.push({ name, scopes: scopes.slice() });
  };
  // An arrow's expression body keeps its params in scope until the expression ends.
  const expression = (names: Set<string>): void => {
    const scope: NameScope = { names, fn: true };
    scopes.push(scope);
    expressions.push({ scope, depth: scopes.length });
  };
  const endExpressions = (): void => {
    while (expressions.length > 0 && expressions[expressions.length - 1].depth >= scopes.length) {
      const last = expressions.pop();
      if (last !== undefined && scopes[scopes.length - 1] === last.scope) scopes.pop();
    }
  };
  // An expression-bodied arrow inside a param list ends with the list's `)`: `a = x => x` covers
  // the default only, and the function body that follows is not the arrow's.
  const endExpressionsAbove = (index: number): void => {
    while (expressions.length > 0 && expressions[expressions.length - 1].depth > index + 1) {
      const last = expressions.pop();
      if (last !== undefined && scopes[scopes.length - 1] === last.scope) scopes.pop();
    }
  };

  // Where the last significant token leaves the scanner: a `/` after one of these starts a regular
  // expression rather than dividing, and a regex body must not be read as code. A `)` that closes
  // an `if`/`while`/`for`/`with`/`switch`/`catch` head allows one, as `if (ok) /re/.test(s)` asks.
  // The heads stack makes that `)` distinct.
  let prev = "";
  let prevWord = "";
  const heads: boolean[] = [];
  const exprStart = (): boolean =>
    prev === "" || prev === "head)" || "([{,;:=!&|?+-*%^~<>".indexOf(prev) >= 0 ||
    /^(return|typeof|case|in|of|delete|void|throw|new|do|else|yield|await|instanceof)$/.test(prevWord);
  // A token that ends a value: `a[b] = 1` writes a member of what came before it, not a pattern.
  const valueEnd = (): boolean =>
    prev === ")" || prev === "head)" || prev === "]" || prev === "}" || prev === "'" || prev === '"' || prev === "`" ||
    (prev === "w" && !/^(?:var|let|const|return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await|instanceof|default)$/.test(prevWord));

  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (/\s/.test(c)) continue;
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
        // A prefix `++x` or `--x` writes the name after it; the postfix form writes the one before.
        if (exprStart()) {
          const from = nextCode(code, i + 2);
          let end = from;
          while (end < code.length && /[\w$]/.test(code[end])) end++;
          if (end > from) write(code.slice(from, end));
        }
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
      const close = closingBracket(code, i, "{", "}");
      const after = close < 0 ? -1 : nextCode(code, close + 1);
      // `({ a, b: c } = …)` binds `a` and `c`; an object literal is not followed by an `=`.
      if (close >= 0 && after >= 0 && code[after] === "=" && code[after + 1] !== "=" &&
        code[after + 1] !== ">" && (prev === "(" || prev === "[" || prev === "," || prev === "=" || prev === ":")) {
        for (const name of bindingNames(code.slice(i, close + 1), true)) write(name);
      }
      if (classBody) {
        // The class body's own scope: a field initializer here gives the field its value.
        scopes.push({ names: new Set<string>(), fn: false, classBody: true });
        classBody = false;
        params = null;
      } else {
        scopes.push(params === null ? { names: new Set<string>(), fn: false } : params);
        params = null;
      }
      prev = "{";
      prevWord = "";
      continue;
    }
    if (c === "}") {
      if (braceDepth > 0) braceDepth--;
      if (scopes.length > 1) scopes.pop();
      // A `let`/`const` loop's scope ends with its body's closing brace.
      for (let k = loopEnds.length - 1; k >= 0; k--) {
        if (loopEnds[k].at !== i) continue;
        const end = loopEnds[k];
        loopEnds.splice(k, 1);
        dropScope(end.scope);
      }
      // A single-statement body that ends with a block — `for (…) if (…) { … }` — ends here too,
      // unless the block continues the statement (`else`, `catch`, `finally`, a do-while's `while`).
      if (loopSemis.length > 0) {
        const next = nextCode(code, i + 1);
        const word = /^[A-Za-z_$][\w$]*/.exec(code.slice(next));
        if (word === null || !/^(?:else|catch|finally|while)$/.test(word[0])) {
          for (let k = loopSemis.length - 1; k >= 0; k--) {
            if (loopSemis[k].after >= i || loopSemis[k].depth !== braceDepth) continue;
            const end = loopSemis[k];
            loopSemis.splice(k, 1);
            dropScope(end.scope);
          }
        }
      }
      params = null;
      endExpressions();
      prev = "}";
      prevWord = "";
      continue;
    }
    if (c === "[") {
      const close = closingBracket(code, i, "[", "]");
      const after = close < 0 ? -1 : nextCode(code, close + 1);
      // `[a, b] = …` binds what the pattern names; `a[b] = …` writes a member.
      if (close >= 0 && after >= 0 && code[after] === "=" && code[after + 1] !== "=" &&
        code[after + 1] !== ">" && !valueEnd()) {
        for (const name of bindingNames(code.slice(i, close + 1), true)) write(name);
      }
      prev = "[";
      prevWord = "";
      continue;
    }
    if (c === "(") {
      const close = closingBracket(code, i, "(", ")");
      const after = close < 0 ? -1 : nextCode(code, close + 1);
      // An `if`/`while`/`for`/`with`/`switch`/`catch` head: its `)` is where the condition ends.
      heads.push(/^(?:if|while|for|with|switch|catch)$/.test(prevWord));
      const arrow = after >= 0 && code[after] === "=" && code[after + 1] === ">";
      // `m(a) { … }` and `m(a): T { … }` hold a method's params; `if (…)` and a call do not.
      const method = !arrow && after >= 0 && (code[after] === "{" || code[after] === ":") &&
        /[\w$]/.test(code[i - 1] ?? "") && !NO_PARAMS.test(prevWord);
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
        // A default runs with the params in scope: `a = (b = 1)` gives `a` its value and writes `b`
        // to the page, so the list is scanned here and its scope ends with its `)`.
        if (!arrow || code[nextCode(code, after + 2)] === "{") {
          const list: NameScope = { names, fn: false };
          const at = scopes.length;
          scopes.push(list);
          // The body's scope is handed over at the list's `)`, so a destructuring pattern or a
          // call before it cannot take the body's scope for its own. Its names are a copy: a `var`
          // in the body must not hide a write that stood in a default.
          lists.push({ close, at, scope: list, body: { names: new Set(names), fn: fnScoped } });
        } else {
          // An expression body keeps its params in scope until the expression ends.
          lists.push({ close, at: scopes.length, scope: null, body: null });
          expression(names);
        }
      } else {
        params = null;
      }
      paramGroup = null;
      prev = "(";
      prevWord = "";
      continue;
    }
    if (!/[A-Za-z_$]/.test(c) || (i > 0 && /[\w$]/.test(code[i - 1]))) {
      // The `)` of a param list ends its own scope: an expression body of that arrow keeps going,
      // so the list's `)` ends no expression of its own.
      let listEnd = false;
      if (lists.length > 0 && lists[lists.length - 1].close === i) {
        const list = lists.pop();
        listEnd = true;
        if (list !== undefined) {
          // An expression-bodied arrow inside the list covers the default only, not the body.
          endExpressionsAbove(list.at);
          if (list.scope !== null && scopes[scopes.length - 1] === list.scope) scopes.pop();
          // The list is over, so the `{` that follows is its function's body.
          if (list.body !== null) params = list.body;
        }
      }
      if (!listEnd && (c === "," || c === ";" || c === ")" || c === "]" || c === "}")) endExpressions();
      if (c === ";") {
        params = null;
        // A single-statement loop body ends at its `;`, and its binding's scope with it.
        for (let k = loopSemis.length - 1; k >= 0; k--) {
          // A `;` inside an `if` block the body holds is not the body's own end.
          if (loopSemis[k].after >= i || loopSemis[k].depth !== braceDepth) continue;
          const end = loopSemis[k];
          loopSemis.splice(k, 1);
          dropScope(end.scope);
        }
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
            const end = closingBracket(code, body, "{", "}");
            if (end >= 0) loopEnds.push({ at: end, scope: loop.scope });
          } else if (code[body] !== undefined) {
            loopSemis.push({ after: i, depth: braceDepth, scope: loop.scope });
          }
        }
      }
      prev = c === ")" && head ? "head)" : c;
      prevWord = "";
      continue;
    }
    let end = i;
    while (end < code.length && /[\w$]/.test(code[end])) end++;
    const name = code.slice(i, end);
    // A member write is one however the dot is spaced: `obj\n  .prop = 1` writes `prop` of `obj`.
    const qualified = (i > 0 && code[i - 1] === ".") || prev === ".";
    const afterColon = prev === ":";
    i = end - 1;
    const at = nextCode(code, end);
    prev = "w";
    // A property name after a `.` is not the keyword it spells (`obj.of`).
    prevWord = qualified ? "" : name;
    if (name === "var") {
      if (end - name.length === headDeclAt) {
        headDeclAt = -1;
        continue;
      }
      declareNames(end, true);
      continue;
    }
    if (name === "let" || name === "const") {
      if (end - name.length === headDeclAt) {
        headDeclAt = -1;
        continue;
      }
      declareNames(end, false);
      continue;
    }
    if (name === "function") {
      let k = at;
      if (code[k] === "*") k = nextCode(code, k + 1);
      if (/[A-Za-z_$]/.test(code[k] ?? "")) {
        let e = k;
        while (e < code.length && /[\w$]/.test(code[e])) e++;
        declare(code.slice(k, e), false);
      }
      paramGroup = true;
      continue;
    }
    if (name === "catch") {
      paramGroup = false;
      continue;
    }
    if (name === "class") {
      if (/[A-Za-z_$]/.test(code[at] ?? "") && !/^extends\b/.test(code.slice(at, at + 20))) {
        let e = at;
        while (e < code.length && /[\w$]/.test(code[e])) e++;
        declare(code.slice(at, e), false);
      }
      classBody = true;
      continue;
    }
    if (name === "for") {
      const close = code[at] === "(" ? closingBracket(code, at, "(", ")") : -1;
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
    // A one-identifier arrow binds its identifier: `x => { x = 1 }` writes the param.
    if (code[at] === "=" && code[at + 1] === ">") {
      const names = new Set([name]);
      if (code[nextCode(code, at + 2)] === "{") params = { names, fn: true };
      else expression(names);
      continue;
    }
    if (qualified) continue;
    // A `: type` inside a param list names a type: `a: number = 1` writes `a` alone.
    if (afterColon && lists.length > 0) continue;
    if (assignsAt(code, at)) write(name);
    else if ((code[at] === "+" || code[at] === "-") && code[at + 1] === code[at]) write(name);
  }

  const skip = new Set<string>();
  for (const w of writes) {
    const name = w.name;
    if (names.has(name) || skip.has(name)) continue;
    // A window event handler property is the window's own even when WINDOW_OWNED doesn't list it:
    // classicGlobals rewrites the script's `onload = …` to `window.onload = …`, so a module
    // binding for the name would stay undefined and the copy-back would wipe the handler.
    if (RESERVED.has(name) || WINDOW_OWNED.has(name) || WINDOW_HANDLERS.indexOf(name) >= 0 ||
      declared.has(name) || bound.has(name) || GLOBALS.some((g) => g.values.indexOf(name) >= 0)) {
      skip.add(name);
      continue;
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
      if (/\s/.test(c)) {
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
    while (n < text.length && /\s/.test(text[n])) n++;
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
    const mod = JSON.stringify(importPath(dir, join(RUNTIME, g.file)));
    imports += commonjs
      ? `const { ${names.join(", ")} } = require(${mod}); `
      : `import { ${names.join(", ")} } from ${mod}; `;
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
