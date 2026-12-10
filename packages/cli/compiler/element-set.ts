// Which HTML element interfaces a compiled program can construct. The set is a fact for
// interface-level dead-code elimination in the DOM runtime: a build may leave out the element
// classes a page cannot make. It is only claimed complete when every element-creating API in the
// program's sources names its tag (or its HTML) literally; anything that can name one at run
// time — a computed createElement, a computed innerHTML, a createElement held as a value — keeps
// the full set. A false "complete" would change behavior; a false "incomplete" only costs bytes.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ElementSet {
  /** Lower-case HTML tag names the program can construct, sorted. */
  tags: string[];
  /** False when the program can construct a tag this scan cannot name. */
  complete: boolean;
}

/** The properties that create an element from a run-time string (or an HTML source). */
const CREATING_PROPERTIES = [
  "createElement",
  "createElementNS",
  "insertAdjacentHTML",
  "parseFromString",
  "createContextualFragment",
  "setHTMLUnsafe",
] as const;

type CreatingProperty = (typeof CREATING_PROPERTIES)[number];

/** A source with comments and string contents blanked, and each simple literal's value by its
 *  opening quote's offset. Template literals with a substitution are blanked only to the
 *  substitution; the code inside it is scanned as code. */
interface Literal {
  value: string;
  /** The offset just after the closing quote. */
  end: number;
}

/** Decodes the escapes a JavaScript string or template can carry, so a tag or HTML source
 *  written as `"d\u0069v"` is read as the value it has at run time. */
function decodeLiteral(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const d = raw[++i];
    if (d === undefined) break;
    switch (d) {
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case "b": out += "\b"; break;
      case "f": out += "\f"; break;
      case "v": out += "\v"; break;
      case "0": out += "\0"; break;
      case "\n": break;
      case "\r": if (raw[i + 1] === "\n") i++; break;
      case "x": {
        const hex = raw.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 2;
        } else out += "x";
        break;
      }
      case "u": {
        if (raw[i + 1] === "{") {
          const close = raw.indexOf("}", i + 2);
          const hex = close < 0 ? "" : raw.slice(i + 2, close);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            out += String.fromCodePoint(parseInt(hex, 16));
            i = close;
          } else out += "u";
        } else {
          const hex = raw.slice(i + 1, i + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else out += "u";
        }
        break;
      }
      default: out += d;
    }
  }
  return out;
}

/** The offset after the quoted string at `i`. */
function skipQuoted(text: string, i: number, quote: string): number {
  let k = i + 1;
  while (k < text.length) {
    if (text[k] === "\\") {
      k += 2;
      continue;
    }
    if (text[k] === quote) return k + 1;
    if (text[k] === "\n") return k;
    k++;
  }
  return k;
}

/** The offset after the template at `i`, substitutions included. */
function skipTemplate(text: string, i: number): number {
  let k = i + 1;
  while (k < text.length) {
    if (text[k] === "\\") {
      k += 2;
      continue;
    }
    if (text[k] === "`") return k + 1;
    if (text[k] === "$" && text[k + 1] === "{") {
      k = skipBraces(text, k + 2);
      continue;
    }
    k++;
  }
  return k;
}

/** The offset after the `}` matching a substitution whose code starts at `i`. */
function skipBraces(text: string, i: number): number {
  let depth = 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(text, i, c);
      continue;
    }
    if (c === "`") {
      i = skipTemplate(text, i);
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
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
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return i;
}

/** The words after which a slash starts a regular-expression literal, not a division. */
const REGEX_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void",
  "throw", "case", "do", "else", "yield", "await"]);

/** Whether the slash at `i` starts a regular-expression literal. A regex can follow an operator,
 *  a separator, an opening bracket or one of the keywords above; a division follows a value. */
function isRegexStart(text: string, i: number): boolean {
  let k = i - 1;
  while (k >= 0 && /\s/.test(text[k]!)) k--;
  if (k < 0) return true;
  const c = text[k]!;
  if ("(,=:[!&|?{};+-*%<>~^".includes(c)) return true;
  if (/[A-Za-z_$]/.test(c)) {
    let w = k;
    while (w >= 0 && /[A-Za-z0-9_$]/.test(text[w]!)) w--;
    return REGEX_WORDS.has(text.slice(w + 1, k + 1));
  }
  return false;
}

/** The offset after the regular-expression literal at `i`, or -1 when it does not close on its
 *  line (a regex literal cannot span lines). */
function regexEnd(text: string, i: number): number {
  let k = i + 1;
  let inClass = false;
  while (k < text.length) {
    const c = text[k];
    if (c === "\\") {
      k += 2;
      continue;
    }
    if (c === "\n") return -1;
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      k++;
      while (k < text.length && /[a-z]/i.test(text[k]!)) k++;
      return k;
    }
    k++;
  }
  return -1;
}

/** Whether the rest of the statement after a division slash holds a quote: the slash may be a
 *  regex the heuristic missed, so the scan cannot vouch for what follows. */
function divisionHidesQuote(text: string, i: number): boolean {
  for (let k = i + 1; k < text.length; k++) {
    const c = text[k];
    if (c === "\n" || c === ";") return false;
    if (c === "\"" || c === "'" || c === "`") return true;
  }
  return false;
}

/** A source with comments and string contents blanked, each literal's decoded value by its
 *  opening quote's offset, and whether a template can name a creating API (its substitutions run
 *  code this scan does not follow, so such a template makes the set incomplete). */
function blankSource(text: string): { code: string; literals: Map<number, Literal>; dynamicTemplate: boolean; incomplete: boolean } {
  const out = text.split("");
  const literals = new Map<number, Literal>();
  const n = text.length;
  let dynamicTemplate = false;
  let incomplete = false;
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== "\n") out[k] = " ";
  };
  let i = 0;
  while (i < n) {
    const c = text[i];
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
    if (c === "/" && isRegexStart(text, i)) {
      const end = regexEnd(text, i);
      if (end < 0) {
        // A regex this scan cannot close may hide code after it: keep the full set.
        incomplete = true;
        break;
      }
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "/" && divisionHidesQuote(text, i)) {
      // A signal the slash may be a regex the heuristic took for a division.
      incomplete = true;
      break;
    }
    if (c === "`") {
      const end = skipTemplate(text, i);
      const body = text.slice(i, end);
      // A template's substitutions are code this scan does not follow; a template that mentions
      // a creating API anywhere (including in its text) keeps the full set.
      if (/\b(?:createElement|createElementNS|insertAdjacentHTML|parseFromString|createContextualFragment|setHTMLUnsafe|innerHTML|outerHTML|write|writeln)\b/.test(body)) {
        dynamicTemplate = true;
      }
      if (!body.includes("${")) literals.set(i, { value: decodeLiteral(body.slice(1, -1)), end });
      blank(i + 1, Math.max(i + 1, end - 1));
      i = end;
      continue;
    }
    if (c === '"' || c === "'") {
      const end = skipQuoted(text, i, c);
      const closed = text[end - 1] === c;
      if (closed) {
        literals.set(i, { value: decodeLiteral(text.slice(i + 1, end - 1)), end });
        blank(i + 1, end - 1);
      } else {
        blank(i + 1, end);
      }
      i = end;
      continue;
    }
    i++;
  }
  return { code: out.join(""), literals, dynamicTemplate, incomplete };
}

/** The string literal that begins at `pos` (after whitespace), or null. */
function literalAt(code: string, literals: Map<number, Literal>, pos: number): Literal | null {
  let i = pos;
  while (i < code.length && /\s/.test(code[i]!)) i++;
  const quote = code[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  return literals.get(i) ?? null;
}

/** Whether only whitespace and one of `allowed` follows the literal: a literal that is only the
 *  start of a larger expression (`"di" + x`) can name anything. */
function endsArgument(code: string, from: number, allowed: readonly string[]): boolean {
  let i = from;
  while (i < code.length && /\s/.test(code[i]!)) i++;
  if (i >= code.length) return true;
  return allowed.includes(code[i]!);
}

/** The offset just after the `index`th top-level comma of the call whose `(` is at `open`, or
 *  -1 when the call has fewer arguments. */
function argumentStart(code: string, open: number, index: number): number {
  let depth = 0;
  let comma = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return -1;
    } else if (c === "," && depth === 1) {
      comma++;
      if (comma === index) return i + 1;
    }
  }
  return -1;
}

/** The HTML tag names a literal HTML string can create. */
function tagsIn(html: string): string[] {
  const tags: string[] = [];
  for (const match of html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)/g)) tags.push(match[1]!.toLowerCase());
  return tags;
}

/** Scans one source string. `complete` is false when it can name a tag or an HTML source at run
 *  time, including through a value that is not called directly. */
export function scanElementSet(text: string): { tags: Set<string>; complete: boolean } {
  const { code, literals, dynamicTemplate, incomplete } = blankSource(text);
  const tags = new Set<string>();
  const handled = new Map<string, number>();
  let complete = !dynamicTemplate && !incomplete;
  const mark = (name: string): void => {
    handled.set(name, (handled.get(name) ?? 0) + 1);
  };

  /** The literal that is the whole argument at `pos`, followed only by `allowed`. */
  const wholeArgument = (pos: number, allowed: readonly string[]): Literal | null => {
    const lit = literalAt(code, literals, pos);
    if (lit === null || !endsArgument(code, lit.end, allowed)) return null;
    return lit;
  };

  for (const match of code.matchAll(/\.(createElement|createElementNS|insertAdjacentHTML|parseFromString|createContextualFragment|setHTMLUnsafe)\s*\(/g)) {
    const name = match[1] as CreatingProperty;
    mark(name);
    const open = (match.index ?? 0) + match[0].length - 1;
    if (name === "createElement") {
      const tag = wholeArgument(open + 1, [")"]);
      if (tag === null) complete = false;
      else tags.add(tag.value.toLowerCase());
    } else if (name === "createElementNS") {
      const at = argumentStart(code, open, 1);
      const tag = at < 0 ? null : wholeArgument(at, [")"]);
      if (tag === null) complete = false;
      else tags.add(tag.value.toLowerCase());
    } else if (name === "insertAdjacentHTML") {
      const at = argumentStart(code, open, 1);
      const html = at < 0 ? null : wholeArgument(at, [")"]);
      if (html === null) complete = false;
      else for (const tag of tagsIn(html.value)) tags.add(tag);
    } else if (name === "parseFromString") {
      const typeAt = argumentStart(code, open, 1);
      const html = wholeArgument(open + 1, [","]);
      const type = typeAt < 0 ? null : wholeArgument(typeAt, [")"]);
      if (html === null || type === null) complete = false;
      else if (type.value.toLowerCase() === "text/html") for (const tag of tagsIn(html.value)) tags.add(tag);
    } else {
      const html = wholeArgument(open + 1, [")"]);
      if (html === null) complete = false;
      else for (const tag of tagsIn(html.value)) tags.add(tag);
    }
  }

  // The assigned value must end the expression; `"<p>" + dynamic` can name anything.
  for (const match of code.matchAll(/\.(?:inner|outer)HTML\s*(\+?=)(?!=)/g)) {
    const value = wholeArgument((match.index ?? 0) + match[0].length, [";", "\n", "}", ")", ","]);
    if (value === null) complete = false;
    else for (const tag of tagsIn(value.value)) tags.add(tag);
  }

  for (const match of code.matchAll(/\bdocument\s*\.\s*(write|writeln)\s*\(/g)) {
    mark(match[1]!);
    const html = wholeArgument((match.index ?? 0) + match[0].length, [")"]);
    if (html === null) complete = false;
    else for (const tag of tagsIn(html.value)) tags.add(tag);
  }

  for (const match of code.matchAll(/\bnew\s+(Option|Image|Audio)\b\s*\(/g)) {
    tags.add(match[1] === "Image" ? "img" : match[1]!.toLowerCase());
  }

  // A creating API that appears anywhere else — held as a value, destructured, called with a
  // computed member or through an alias — can name a tag this scan cannot see.
  for (const name of CREATING_PROPERTIES) {
    const seen = code.match(new RegExp(`\\b${name}\\b`, "g"))?.length ?? 0;
    if (seen > (handled.get(name) ?? 0)) complete = false;
  }
  const writes = code.match(/\bdocument\s*\.\s*(?:write|writeln)\b/g)?.length ?? 0;
  if (writes > (handled.get("write") ?? 0) + (handled.get("writeln") ?? 0)) complete = false;
  // Computed accesses with a literal key (document["createElement"], element["innerHTML"]) are
  // read here from the source text, since the key's contents are blanked in `code`. Escapes are
  // decoded so an escaped key is caught too.
  for (const match of text.matchAll(/\[\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1\s*\]/g)) {
    const key = decodeLiteral(match[2]!);
    if ((CREATING_PROPERTIES as readonly string[]).includes(key) || key === "innerHTML" || key === "outerHTML") {
      complete = false;
      break;
    }
  }
  // document["write"]/document["writeln"] with a literal key are HTML sources too.
  for (const match of text.matchAll(/\bdocument\s*\[\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1\s*\]/g)) {
    const key = decodeLiteral(match[2]!);
    if (key === "write" || key === "writeln") {
      complete = false;
      break;
    }
  }

  return { tags, complete };
}

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

/** Every program source under `dir`, recursively; build outputs and dependencies' build trees
 *  are not program sources. */
function sourcesUnder(dir: string, root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // A node_modules tree holds tooling (the build's declarations), never a copied program
    // source: dependencies' sources are vendored under src/ as the build copies them. The build
    // cache is skipped only where the build keeps it: a directory an app happens to name `cache`
    // is source and must be scanned.
    if (entry.name === "node_modules") continue;
    if (dir === root && entry.name === "cache") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourcesUnder(path, root));
    else if (entry.isFile() && SOURCE.test(entry.name)) files.push(path);
  }
  return files;
}

/** The element set of a build: the page's own tags plus every tag its program sources can name,
 *  and complete only when no source can name one at run time. */
export function elementSetFor(buildDir: string, pageTags: readonly string[]): ElementSet {
  const tags = new Set<string>();
  for (const tag of pageTags) if (/^[a-z][a-z0-9-]*$/.test(tag)) tags.add(tag);
  let complete = true;
  if (existsSync(buildDir)) {
    for (const file of sourcesUnder(buildDir, buildDir)) {
      const scan = scanElementSet(readFileSync(file, "utf8"));
      for (const tag of scan.tags) tags.add(tag);
      if (!scan.complete) complete = false;
    }
  }
  return { tags: [...tags].sort(), complete };
}

/** The build fact's file name, beside the generated entry. It starts with a dot, so the program
 *  manifest does not take it as a program input. */
export const ELEMENT_SET_FILE = ".element-set.json";

export function writeElementSet(buildDir: string, set: ElementSet): void {
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(join(buildDir, ELEMENT_SET_FILE), JSON.stringify(set) + "\n");
}
