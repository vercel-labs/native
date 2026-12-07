// Which HTML element interfaces a compiled program can construct. The set is a fact for
// interface-level dead-code elimination in the DOM runtime: a build may leave out the element
// classes a page cannot make. It is only claimed complete when every element-creating API in the
// program's sources names its tag (or its HTML) literally; anything that can name one at run
// time — a computed createElement, a computed innerHTML, a createElement held as a value — keeps
// the full set. A false "complete" would change behavior; a false "incomplete" only costs bytes.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

function blankSource(text: string): { code: string; literals: Map<number, Literal> } {
  const out = text.split("");
  const literals = new Map<number, Literal>();
  const n = text.length;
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
    if (c === '"' || c === "'" || c === "`") {
      let k = i + 1;
      let closed = false;
      let substitution = false;
      while (k < n) {
        if (text[k] === "\\") {
          k += 2;
          continue;
        }
        if (c === "`" && text[k] === "$" && text[k + 1] === "{") {
          substitution = true;
          break;
        }
        if (text[k] === c) {
          closed = true;
          break;
        }
        if (c !== "`" && text[k] === "\n") break;
        k++;
      }
      if (substitution) {
        // Blank the template text before the substitution; the substitution runs as code.
        blank(i + 1, Math.min(k, n));
        i = k;
        continue;
      }
      if (closed) {
        literals.set(i, { value: text.slice(i + 1, k), end: k + 1 });
        blank(i + 1, k);
        i = k + 1;
        continue;
      }
      blank(i + 1, k);
      i = k;
      continue;
    }
    i++;
  }
  return { code: out.join(""), literals };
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
  const { code, literals } = blankSource(text);
  const tags = new Set<string>();
  const handled = new Map<string, number>();
  let complete = true;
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
  // A computed write of an HTML property (element["innerHTML"] = …) is not followed. The
  // string's contents are blanked in `code`, so this looks at the source text.
  if (/\[\s*["'](?:inner|outer)HTML["']\s*\]\s*=/.test(text)) complete = false;

  return { tags, complete };
}

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

/** Every program source under `dir`, recursively; build outputs and dependencies' build trees
 *  are not program sources. */
function sourcesUnder(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "cache") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourcesUnder(path));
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
    for (const file of sourcesUnder(buildDir)) {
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
  writeFileSync(join(buildDir, ELEMENT_SET_FILE), JSON.stringify(set) + "\n");
}
