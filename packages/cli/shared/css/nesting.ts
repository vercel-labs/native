// CSS Nesting 1: the selector a nested style rule stands for. The build (compiler/css/parse.ts)
// and the runtime's sheets (runtime/sheets.ts) both resolve nested rules through here, so a
// rule written in a <style> the build compiles and one a script inserts match the same elements.
//
// The nesting selector `&` represents the elements the parent rule matches, which is the parent's
// selector list wrapped in :is() (§4): `.a, #b { &.c {} }` is `:is(.a, #b).c`, whose
// specificity is the most specific parent's for either element, and `.outer .inner { .mid & {} }`
// is `.mid :is(.outer .inner)`, matching an .inner under .outer wherever .mid sits above it. A
// nested selector that doesn't start with a combinator and holds no `&` is relative to the
// parent, as if `& ` were written before it (§3.1).

import { splitTopLevel } from "./selectors.ts";

/** True for a character that begins a combinator a relative selector may start with. */
function isCombinator(ch: string): boolean {
  return ch === ">" || ch === "+" || ch === "~";
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/** True when `ch` can begin a type selector: an identifier, an escape, `*` or a namespace bar. */
function startsTypeSelector(text: string, at: number): boolean {
  if (at >= text.length) return false;
  const ch = text[at];
  if (ch === "*" || ch === "|" || ch === "\\") return true;
  if (/[a-zA-Z_\u0080-\uffff]/.test(ch)) return true;
  if (ch === "-") {
    const next = at + 1 < text.length ? text[at + 1] : "";
    return next === "-" || next === "\\" || /[a-zA-Z_\u0080-\uffff]/.test(next);
  }
  return false;
}

/**
 * The offsets of every `&` in a selector, skipping strings, escapes and attribute brackets: an `&`
 * inside :is(), :not() or :has() counts, as the nesting selector is allowed anywhere.
 */
function nestingOffsets(text: string): number[] {
  const out: number[] = [];
  let quote = "";
  let bracket = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (quote !== "") { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "[") { bracket++; continue; }
    if (ch === "]") { if (bracket > 0) bracket--; continue; }
    if (ch === "&" && bracket === 0) out.push(i);
  }
  return out;
}

/** True when `text` holds a combinator or a comma outside parentheses, brackets and strings. */
function isComplex(text: string): boolean {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (quote !== "") { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "(" || ch === "[") { depth++; continue; }
    if (ch === ")" || ch === "]") { depth--; continue; }
    if (depth === 0 && (isSpace(ch) || isCombinator(ch) || ch === ",")) return true;
  }
  return false;
}

/** True when the character before `at` ends a compound: the start, a space, a combinator, `(` or `,`. */
function startsCompound(text: string, at: number): boolean {
  if (at === 0) return true;
  const ch = text[at - 1];
  return isSpace(ch) || isCombinator(ch) || ch === "(" || ch === ",";
}

/**
 * One item of a nested rule's selector list made absolute: the implied `& ` put in front of a
 * relative selector (§3.1). Returns null for an item that can't be a selector: an empty one, or
 * one with a type selector after `&`, which must still come first in its compound (§4: `&div`
 * is invalid and must be written `div&`).
 */
export function absoluteNestedSelector(child: string): string | null {
  let text = child.trim();
  if (text === "") return null;
  if (isCombinator(text[0])) text = "& " + text;
  else if (nestingOffsets(text).length === 0) text = "& " + text;
  for (const at of nestingOffsets(text)) {
    if (startsTypeSelector(text, at + 1)) return null;
  }
  return text;
}

/** The legacy pseudo-elements Selectors 4 still accepts with a single colon (§3.6.1). */
const LEGACY_PSEUDO_ELEMENTS = /^:(?:before|after|first-line|first-letter)(?![-\w\u0080-\uffff])/i;

/**
 * True when `text` holds a pseudo-element outside parentheses, brackets and strings: `::name`,
 * or one of the legacy single-colon forms.
 */
export function hasPseudoElement(text: string): boolean {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (quote !== "") { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "(" || ch === "[") { depth++; continue; }
    if (ch === ")" || ch === "]") { depth--; continue; }
    if (depth !== 0 || ch !== ":") continue;
    if (text[i + 1] === ":") return true;
    if (LEGACY_PSEUDO_ELEMENTS.test(text.slice(i))) return true;
  }
  return false;
}

/**
 * Resolves one absolute nested selector against the parent's selector list (each item already
 * resolved itself). Each `&` becomes `:is(<parent list>)`; when the parent is a single compound,
 * or a single complex selector and the `&` begins the child, writing the parent in place matches
 * the same elements with the same specificity, so the simpler text is used and the selector
 * indexes stay usable. A parent with a pseudo-element never takes the shortcut: `&` can't
 * represent a pseudo-element (§4), and :is() drops one from its list, so `p::before { & {} }`
 * matches nothing. (Nested declarations still apply to the pseudo-element, §5; they don't come
 * through here.)
 */
function resolveAgainst(parents: string[], text: string): string {
  const offsets = nestingOffsets(text);
  const whole = ":is(" + parents.join(", ") + ")";
  const single = parents.length === 1 && !hasPseudoElement(parents[0]) ? parents[0] : "";
  const compound = single !== "" && !isComplex(single);
  // A parent compound led by a type selector can't follow other simple selectors, so in the
  // middle of a compound it goes in :is() to keep the type selector first.
  const typeLed = compound && startsTypeSelector(single, 0);
  let out = "";
  let from = 0;
  for (const at of offsets) {
    out += text.slice(from, at);
    let piece = whole;
    if (compound && (!typeLed || startsCompound(text, at))) piece = single;
    else if (single !== "" && at === 0) piece = single;
    out += piece;
    from = at + 1;
  }
  return out + text.slice(from);
}

/**
 * The selector list a nested style rule resolves to, given the parent's (already resolved)
 * selector list text. A list with an item that can't be a selector is invalid as a whole, so the
 * result is "", which drops the rule (an invalid nested rule is ignored without invalidating its
 * parent, §3.1).
 */
export function resolveNestedSelectorList(parentText: string, childText: string): string {
  const parents: string[] = [];
  for (const raw of splitTopLevel(parentText, ",")) {
    const t = raw.trim();
    if (t !== "") parents.push(t);
  }
  if (parents.length === 0) return "";
  const out: string[] = [];
  for (const raw of splitTopLevel(childText, ",")) {
    const abs = absoluteNestedSelector(raw);
    if (abs === null) return "";
    out.push(resolveAgainst(parents, abs));
  }
  return out.join(", ");
}

/**
 * The selector text the CSSOM shows for a nested style rule: each item absolutized with the
 * implied nesting selector (CSS Nesting 1 §6, `> .foo` serializes as `& > .foo`), or "" when no
 * item is a selector.
 */
export function nestedSelectorTextForCssom(childText: string): string {
  const out: string[] = [];
  for (const raw of splitTopLevel(childText, ",")) {
    const abs = absoluteNestedSelector(raw);
    if (abs === null) return "";
    out.push(abs.replace(/\s+/g, " "));
  }
  return out.join(", ");
}

/** A custom property name and its colon at the start of a declaration (CSS Variables 1 §2). */
const CUSTOM_PROPERTY_START = /^--(?:[-\w\u0080-\uffff]|\\[^\n\r\f])*\s*:/;

/**
 * Where a custom property declaration that begins at `at` (after any whitespace) ends inside
 * `text[..stop]`: the offset of its terminating top-level `;`, or of the end of the block. Returns
 * -1 when the text there isn't a custom property name and a colon.
 *
 * In a style rule's body a declaration and a nested rule are told apart at their first tokens
 * (CSS Syntax 3 §5.4.4, consume a block's contents): a custom property name followed by a colon is
 * always a declaration, never a qualified rule's prelude, and its value is any run of balanced
 * component values (CSS Variables 1 §2.2), so a `{}` block in it is part of the value rather than
 * the start of a nested rule: `.a { --foo: { color: red; }; color: red }` holds two declarations.
 */
export function customPropertyDeclarationEnd(text: string, at: number, stop: number = text.length): number {
  let i = at;
  while (i < stop && isSpace(text[i])) i++;
  if (text[i] !== "-" || text[i + 1] !== "-") return -1;
  const head = CUSTOM_PROPERTY_START.exec(text.slice(i, Math.min(stop, i + 512)));
  if (head === null) return -1;
  const closers: string[] = [];
  for (i += head[0].length; i < stop; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (ch === '"' || ch === "'") {
      for (i++; i < stop && text[i] !== ch; i++) {
        if (text[i] === "\\") i++;
        // A newline ends a bad string token; the value carries on after it.
        else if (text[i] === "\n") break;
      }
      continue;
    }
    if (ch === "(") closers.push(")");
    else if (ch === "[") closers.push("]");
    else if (ch === "{") closers.push("}");
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (closers.length === 0) {
        // An unmatched `}` closes the enclosing block; a stray `)` or `]` is just a token.
        if (ch === "}") return i;
        continue;
      }
      // A closer that doesn't match the innermost block is a lone token inside it.
      if (closers[closers.length - 1] === ch) closers.pop();
    } else if (ch === ";" && closers.length === 0) {
      return i;
    }
  }
  return stop;
}

/** True when a media condition has an `or` outside its parentheses. */
function hasTopLevelOr(cond: string): boolean {
  let depth = 0;
  for (let i = 0; i < cond.length; i++) {
    const ch = cond[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && /\s/.test(ch) && /^\s+or\s/i.test(cond.slice(i))) return true;
  }
  return false;
}

/** Both of two media queries, as one query; null when that can't be written as one. */
function bothQueries(outer: string, inner: string): string | null {
  const parts: { type: string; cond: string }[] = [];
  for (const raw of [outer, inner]) {
    let q = raw.trim();
    if (/^only\s+/i.test(q)) q = q.slice(4).trim();
    if (/^not\s/i.test(q)) return null;
    let type = "";
    const m = /^([a-z][a-z-]*)(?=\s|$)/i.exec(q);
    if (m !== null && q[0] !== "(") {
      type = m[1].toLowerCase();
      q = q.slice(m[1].length).trim();
      if (q !== "") {
        if (!/^and\s/i.test(q)) return null;
        q = q.slice(3).trim();
      }
    }
    if (type === "all") type = "";
    if (/^not\s/i.test(q) || hasTopLevelOr(q)) q = "(" + q + ")";
    parts.push({ type, cond: q });
  }
  const a = parts[0];
  const b = parts[1];
  // Two different media types can't both hold.
  if (a.type !== "" && b.type !== "" && a.type !== b.type) return "not all";
  const type = a.type !== "" ? a.type : b.type;
  const conds: string[] = [];
  if (a.cond !== "") conds.push(a.cond);
  if (b.cond !== "") conds.push(b.cond);
  const cond = conds.join(" and ");
  if (type === "") return cond === "" ? "all" : cond;
  return cond === "" ? type : type + " and " + cond;
}

/**
 * The media query list that holds where both `outer` and `inner` hold: an @media nested in
 * another (CSS Conditional 3 §2) or in a style rule (CSS Nesting 1 §3.3) applies only while
 * every condition around it does. Each query of one list pairs with each of the other, and a
 * media type written by both is kept once (`all` inside `all` is `all`, not `all and all`).
 */
export function combineMediaQueries(outer: string, inner: string): string {
  if (outer === "") return inner;
  if (inner === "") return outer;
  const out: string[] = [];
  for (const o of splitTopLevel(outer, ",")) {
    for (const i of splitTopLevel(inner, ",")) {
      const both = bothQueries(o, i);
      // A negated query has no single-query form here; it keeps the plain conjunction.
      out.push(both === null ? o.trim() + " and " + i.trim() : both);
    }
  }
  return out.join(", ");
}
