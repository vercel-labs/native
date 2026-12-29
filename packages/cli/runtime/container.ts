// CSS container queries: an `@container` condition, tested against the element's ancestors. The
// query container is the nearest ancestor that has a `container-type` for the feature's axes (for
// a style query, any ancestor), and a `container-name` the query names if it names one. A condition that finds no such ancestor is unknown rather than false: `not` and `and`
// can't settle it, so the rule doesn't apply.

import { noteQueriedContainer } from "./invalidation.ts";
import * as P from "../shared/props.ts";
import { parseLength } from "../shared/css/declarations.ts";
import { parseColor } from "../shared/css/colors.ts";
import { hasVar, substituteVars } from "../shared/css/vars.ts";
import { document, Element, type Node } from "./dom.ts";
import { rootFontSize } from "./root-size.ts";
import { evalExpr } from "../shared/css/length-exprs.ts";
import { viewport } from "./viewport.ts";
import { registeredProperty } from "./registered.ts";
import { fontMetrics, chAdvance } from "./layout/text.ts";
import { lineHeightPx } from "./style.ts";

// Three-valued results, so a missing container doesn't turn `not (...)` into a match.
const FALSE = 0;
const TRUE = 1;
const UNKNOWN = 2;

// The comparison operators a feature can use, and how one test is named once parsed.
const OPS_LT = 0;
const OPS_LE = 1;
const OPS_GT = 2;
const OPS_GE = 3;
const OPS_EQ = 4;
const OPS_NE = 5;

// The size features a condition reads, so the container it selects answers every one of them:
// the two physical sizes, the two logical ones, and the ratio and orientation, which read both
// physical sizes.
const READS_W = 1;
const READS_H = 2;
const READS_INLINE = 4;
const READS_BLOCK = 8;
const READS_BOTH = 16;

/**
 * True when the rule's `@container` condition holds for `el`'s containers. `self` says `el` holds
 * the box the rule styles: a generated box sits inside the element that makes it, so that element
 * is the innermost container the box's query searches, where an element's own query starts at its
 * parent.
 */
export function containerMatches(el: Node, query: string, names: string[], self = false): boolean {
  const text = query.trim();
  if (text === "") return true;
  // Each item of a comma separated list carries a name of its own, so the list goes to
  // `evaluate` whole: a name written in front of it belongs to its first item alone.
  const list = splitCommas(stripParens(text));
  if (list !== null) {
    // One bad name makes the whole rule invalid, as a browser drops it at parse time, so no item
    // of the list may match on its own.
    for (const part of list) if (!validName(splitName(part.trim()).name)) return false;
    return evaluate(text, el, names, "", 0, self) === TRUE;
  }
  const item = splitName(text);
  if (!validName(item.name)) return false;
  if (item.cond === "") {
    // A bare name asks only that a container be called that.
    return item.name !== "" && findContainer(el, names, item.name, 0, self) !== null;
  }
  return evaluate(item.cond, el, names, item.name, axesIn(item.cond), self) === TRUE;
}

/** Whether a word read off a prelude can be a `<container-name>`: an ident, and no keyword. */
function validName(name: string): boolean {
  if (name === "") return true;
  const low = name.toLowerCase();
  if (low === "none" || low === "auto" || low === "and" || low === "or" || low === "not" || low === "default") return false;
  return /^(-?[A-Za-z_\u0080-\uffff][A-Za-z0-9_-\u0080-\uffff]*|--[A-Za-z0-9_-\u0080-\uffff]*)$/.test(name);
}

/**
 * The size features a condition reads. A condition that reads any picks its container among those
 * that answer all of them, and a style feature in the same condition is then asked of that same
 * container — not of the nearest element, which may not be it.
 */
function axesIn(cond: string): number {
  const bare = blankStyleQueries(cond).toLowerCase();
  let axes = 0;
  if (/(^|[^a-z-])(min-|max-)?width([^a-z-]|$)/.test(bare)) axes |= READS_W;
  if (/(^|[^a-z-])(min-|max-)?height([^a-z-]|$)/.test(bare)) axes |= READS_H;
  if (/(^|[^a-z-])(min-|max-)?inline-size([^a-z-]|$)/.test(bare)) axes |= READS_INLINE;
  if (/(^|[^a-z-])(min-|max-)?block-size([^a-z-]|$)/.test(bare)) axes |= READS_BLOCK;
  if (/(^|[^a-z-])(min-|max-)?(aspect-ratio|orientation)([^a-z-]|$)/.test(bare)) axes |= READS_BOTH;
  return axes;
}

/** The condition with every `style(…)` argument cut out, so its words don't read as features. */
function blankStyleQueries(cond: string): string {
  let out = "";
  let i = 0;
  while (i < cond.length) {
    if ((cond[i] === "s" || cond[i] === "S") && cond.slice(i, i + 6).toLowerCase() === "style(" &&
      (i === 0 || !/[A-Za-z0-9_\-\\]/.test(cond[i - 1]))) {
      let depth = 1;
      let j = i + 6;
      while (j < cond.length && depth > 0) {
        if (cond[j] === "(") depth++;
        else if (cond[j] === ")") depth--;
        j++;
      }
      i = j;
      continue;
    }
    out += cond[i];
    i++;
  }
  return out;
}

/**
 * `[ <container-name> ]? <condition>`: the name is the word before the condition, and a condition
 * starts with a "(" or with a function the build knows (`style(`). Each item of a comma list
 * carries its own name, so the two are split again for every item (see `evaluate`).
 */
function splitName(text: string): { name: string; cond: string } {
  if (text[0] === "(") return { name: "", cond: text };
  let j = 0;
  while (j < text.length && !/[\s(]/.test(text[j])) j++;
  const word = text.slice(0, j);
  const low = word.toLowerCase();
  const space = j < text.length && /[\s]/.test(text[j]);
  // `not`, `and` and `or` open a condition, so none of them is a container name.
  if (space) {
    if (low === "not" || low === "and" || low === "or") return { name: "", cond: text };
    return { name: word, cond: text.slice(j).trim() };
  }
  // A function that opens a condition is not a name running into its condition either.
  const func = !space && (low === "style" || low === "scroll-state");
  // A name running straight into its condition, as `sidebar(width > 20px)` writes it, or a bare
  // name with no condition at all.
  if (!func && j > 0) return { name: word, cond: text.slice(j) };
  return { name: "", cond: text };
}

/** The condition, evaluated top down: a comma list is an `or`, then `and`, then `not`. */
function evaluate(text: string, el: Node, names: string[], name: string, axes: number, self: boolean): number {
  const s = stripParens(text.trim());
  if (s === "") return UNKNOWN;
  const commas = splitCommas(s);
  if (commas !== null) {
    // One comma-separated query per item, each with a container name of its own: they find
    // different containers when they name different ones.
    let state = FALSE;
    for (const part of commas) {
      const item = splitName(part.trim());
      if (item.cond === "") continue;
      const r = evaluate(item.cond, el, names, item.name, axes | axesIn(item.cond), self);
      if (r === TRUE) state = TRUE;
      else if (r === UNKNOWN && state === FALSE) state = UNKNOWN;
    }
    return state;
  }
  const ors = splitKeyword(s, "or");
  if (ors !== null) return combine(ors, el, names, name, axes, true, self);
  const ands = splitKeyword(s, "and");
  if (ands !== null) return combine(ands, el, names, name, axes, false, self);
  if (s.toLowerCase().startsWith("not ")) {
    const r = evaluate(s.slice(4), el, names, name, axes, self);
    return r === TRUE ? FALSE : r === FALSE ? TRUE : UNKNOWN;
  }
  return feature(s, el, names, name, axes, self);
}

/** Drops one pair of parentheses, but only when the pair covers the whole text. */
function stripParens(s: string): string {
  if (s.length < 2 || s[0] !== "(" || s[s.length - 1] !== ")") return s;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") {
      depth--;
      if (depth === 0) return i === s.length - 1 ? s.slice(1, s.length - 1).trim() : s;
    }
  }
  return s;
}

/** Splits a condition list on its top-level commas, or null when it has none. A comma inside a
 *  function (`style(--x: a, b)`) belongs to that function, not the list. */
function splitCommas(s: string): string[] | null {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push(s.slice(start));
  return parts;
}

/** Splits on a keyword at the top level of the condition, or null when it isn't there. The
 *  keyword has to stand alone as a word, so `not(...)` is a function call and not a `not`. */
function splitKeyword(s: string, word: string): string[] | null {
  const low = s.toLowerCase();
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth !== 0 || !low.startsWith(word, i)) continue;
    const before = i === 0 ? " " : s[i - 1];
    const after = i + word.length >= s.length ? " " : s[i + word.length];
    if (!/[\s(]/.test(before) || !/[\s(]/.test(after)) continue;
    parts.push(s.slice(start, i));
    start = i + word.length;
    i += word.length - 1;
  }
  if (parts.length === 0) return null;
  parts.push(s.slice(start));
  return parts;
}

function combine(parts: string[], el: Node, names: string[], name: string, axes: number, or: boolean,
  self: boolean): number {
  let unknown = false;
  for (const part of parts) {
    const r = evaluate(part, el, names, name, axes, self);
    if (or) {
      if (r === TRUE) return TRUE;
    } else if (r === FALSE) return FALSE;
    if (r === UNKNOWN) unknown = true;
  }
  if (unknown) return UNKNOWN;
  return or ? FALSE : TRUE;
}

/** The feature a word names, without its min-/max- prefix, or "" when it names none. */
function featureName(word: string): string {
  const w = word.toLowerCase();
  const bare = w.startsWith("min-") ? w.slice(4) : w.startsWith("max-") ? w.slice(4) : w;
  if (bare === "width" || bare === "height" || bare === "inline-size" || bare === "block-size" ||
    bare === "aspect-ratio" || bare === "orientation") return bare;
  return "";
}

// The physical sizes a size feature reads: `width` and `height` name one each, the logical
// features name one through the container's writing mode, and the ratio and orientation read both.
const SIZE_W = 1;
const SIZE_H = 2;
const SIZE_BOTH = 3;

/** True when the container writes its lines top to bottom, so its inline axis runs vertically. */
function writesVertically(el: Node): boolean {
  return el.sv[P.P_WRITING_MODE] !== P.WM_HORIZONTAL_TB;
}

/** The physical sizes a feature reads on `container`, which its writing mode decides. */
function featureSizes(word: string, container: Node): number {
  if (word === "width") return SIZE_W;
  if (word === "height") return SIZE_H;
  const vertical = writesVertically(container);
  if (word === "inline-size") return vertical ? SIZE_H : SIZE_W;
  if (word === "block-size") return vertical ? SIZE_W : SIZE_H;
  return SIZE_BOTH;
}

/** The size a feature compares against, in px: the physical one, or the logical one it names. */
function featureSize(word: string, container: Node, w: number, h: number): number {
  if (word === "height") return h;
  if (word === "width") return w;
  const vertical = writesVertically(container);
  if (word === "block-size") return vertical ? w : h;
  if (word === "inline-size") return vertical ? h : w;
  return w;
}

/** Flips a comparison so the feature stays on the left: `400px < width` is `width > 400px`. */
function flip(op: string): string {
  if (op === "<") return ">";
  if (op === ">") return "<";
  if (op === "<=") return ">=";
  if (op === ">=") return "<=";
  return op;
}

function opIndex(op: string): number {
  if (op === "<") return OPS_LT;
  if (op === "<=") return OPS_LE;
  if (op === ">") return OPS_GT;
  if (op === ">=") return OPS_GE;
  return OPS_EQ;
}

function opText(op: number): string {
  if (op === OPS_LT) return "<";
  if (op === OPS_LE) return "<=";
  if (op === OPS_GT) return ">";
  if (op === OPS_GE) return ">=";
  if (op === OPS_NE) return "!=";
  return "=";
}

function compare(current: number, op: string, value: number): boolean {
  if (op === "<") return current < value;
  if (op === ">") return current > value;
  if (op === "<=") return current <= value;
  if (op === ">=") return current >= value;
  // `=` compares the sizes layout rounded to, which are CSS px in fractions of 1/64.
  return Math.abs(current - value) <= 1 / 64;
}

const OPS = ["<=", ">=", "<", ">", "="];

/** Splits `a < b <= c` into its terms and operators; null when there is no operator at all. */
function comparisons(s: string): { terms: string[]; ops: string[] } | null {
  const terms: string[] = [];
  const ops: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth !== 0) continue;
    let found = "";
    for (const op of OPS) if (s.startsWith(op, i)) { found = op; break; }
    if (found === "") continue;
    terms.push(s.slice(start, i).trim());
    ops.push(found);
    i += found.length - 1;
    start = i + 1;
  }
  if (ops.length === 0) return null;
  terms.push(s.slice(start).trim());
  return { terms, ops };
}

/** The index of the top-level `:` of a `name: value` feature, or -1. */
function colonAt(s: string): number {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ":" && depth === 0) return i;
  }
  return -1;
}

/** One feature of a condition, like `(width > 400px)` or `style(--theme: dark)`. */
function feature(s: string, el: Node, names: string[], name: string, axes: number, self: boolean): number {
  const low = s.toLowerCase();
  if (low.startsWith("style(") && s[s.length - 1] === ")") return styleFeature(s.slice(6, s.length - 1), el, names, name, axes, self);
  // A size feature written alone, as `(inline-size)`, asks only that the container reads that
  // axis: it has no value to compare against.
  const bare = stripParens(s).trim().toLowerCase();
  if ((bare === "width" || bare === "height" || bare === "inline-size" || bare === "block-size") &&
    colonAt(s) < 0 && comparisons(s) === null) {
    const found = findContainer(el, names, name, axes, self);
    return found === null ? UNKNOWN : TRUE;
  }
  // The comparisons the feature makes, with the feature itself on the left of each.
  const wanted: number[] = [];
  const values: string[] = [];
  let word = "";
  const cmp = comparisons(s);
  if (cmp !== null && cmp.terms.length === 2) {
    const left = featureName(cmp.terms[0]);
    const right = featureName(cmp.terms[1]);
    if (left !== "") {
      word = left;
      wanted.push(opIndex(cmp.ops[0]));
      values.push(cmp.terms[1]);
    } else if (right !== "") {
      word = right;
      wanted.push(opIndex(flip(cmp.ops[0])));
      values.push(cmp.terms[0]);
    } else return UNKNOWN;
  } else if (cmp !== null && cmp.terms.length === 3) {
    // A range: `400px < width < 800px`.
    word = featureName(cmp.terms[1]);
    if (word === "" || featureName(cmp.terms[0]) !== "" || featureName(cmp.terms[2]) !== "") return UNKNOWN;
    wanted.push(opIndex(flip(cmp.ops[0])), opIndex(cmp.ops[1]));
    values.push(cmp.terms[0], cmp.terms[2]);
  } else {
    const colon = colonAt(s);
    if (colon < 0) return UNKNOWN;
    const raw = s.slice(0, colon).trim().toLowerCase();
    word = featureName(raw);
    if (word === "") return UNKNOWN;
    // `min-width: x` is `width >= x`, and `max-width: x` is `width <= x`.
    wanted.push(raw.startsWith("min-") ? OPS_GE : raw.startsWith("max-") ? OPS_LE : OPS_EQ);
    values.push(s.slice(colon + 1).trim());
  }
  const container = findContainer(el, names, name, axes, self);
  if (container === null) return UNKNOWN;
  const w = container.contentW;
  const h = container.contentH;
  // The sizes the feature reads are the ones a later layout change can answer differently.
  const sizes = featureSizes(word, container);
  if ((sizes & SIZE_W) !== 0) container.qUsedW = w;
  if ((sizes & SIZE_H) !== 0) container.qUsedH = h;
  noteQueriedContainer(container);
  for (let k = 0; k < values.length; k++) {
    let ok = false;
    if (word === "orientation") {
      // The block axis runs down the page, so a taller container is the portrait one.
      const current = h > w ? "portrait" : "landscape";
      const want = values[k].trim().toLowerCase();
      ok = wanted[k] === OPS_EQ ? want === current : wanted[k] === OPS_NE ? want !== current : false;
    } else if (word === "aspect-ratio") {
      // A container with no block size has no ratio to compare against.
      if (!(h > 0)) return UNKNOWN;
      const v = ratioValue(values[k]);
      if (Number.isNaN(v)) return UNKNOWN;
      ok = compare(w / h, opText(wanted[k]), v);
    } else {
      const current = featureSize(word, container, w, h);
      const v = lengthPx(values[k], container, w, h);
      if (Number.isNaN(v)) return UNKNOWN;
      ok = compare(current, opText(wanted[k]), v);
    }
    if (!ok) return FALSE;
  }
  return TRUE;
}

/** A `<number> [ / <number> ]` aspect ratio. */
function ratioValue(text: string): number {
  const slash = text.indexOf("/");
  if (slash < 0) {
    const n = parseFloat(text.trim());
    return Number.isFinite(n) && n > 0 ? n : NaN;
  }
  const a = parseFloat(text.slice(0, slash));
  const b = parseFloat(text.slice(slash + 1));
  return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 ? a / b : NaN;
}

/**
 * A feature's value in px, read against the query container the way the style engine reads a
 * length on it: an em is the container's own font size, an ex or ch its font's, a lh its line
 * height and a rlh the root's; a cq unit is its content box; vi and vb are the viewport's inline
 * and block sizes, which swap when the container writes vertically; and a calc() steps through
 * those same sizes.
 */
function lengthPx(text: string, container: Node, w: number, h: number): number {
  const raw = text.trim();
  const vertical = writesVertically(container);
  // The units the length parser leaves alone: rlh is the root's line height, rex and rch its
  // x-height and zero advance, and vb and vi are the viewport's block and inline sizes.
  const m = /^([-+]?(?:\d+\.?\d*|\.\d+))(rlh|rex|rch|vi|vb)$/i.exec(raw);
  if (m !== null) {
    const n = parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === "vi") return (n * (vertical ? viewport.h : viewport.w)) / 100;
    if (unit === "vb") return (n * (vertical ? viewport.w : viewport.h)) / 100;
    // The root-relative ones measure the root's font, or the container's before there is a root.
    const root = document.documentElement === null ? container : document.documentElement;
    if (unit === "rlh") return n * lineHeightPx(root);
    // A ch is the "0" glyph's own advance, so the root's letter spacing leaves it alone.
    return n * (unit === "rex" ? fontMetrics(root)[2] : chAdvance(root));
  }
  const l = parseLength(raw, false);
  if (l === null) return NaN;
  const size = container.sv[P.P_FONT_SIZE];
  // The container's used line height, which its lh unit and a calc()'s lh leaves measure.
  const lh = lineHeightPx(container);
  // The container's inline and block sizes, which cqi, cqb and a calc()'s cq units measure. cqw and
  // cqh stay physical: they name the width and the height whichever way the container writes.
  const inlineSize = vertical ? h : w;
  const blockSize = vertical ? w : h;
  if (l.u === P.U_PX) return l.v;
  if (l.u === P.U_EM) return l.v * size;
  if (l.u === P.U_REM) return l.v * rootFontSize();
  if (l.u === P.U_EX) return l.v * fontMetrics(container)[2];
  if (l.u === P.U_CH) return l.v * chAdvance(container);
  if (l.u === P.U_LH) return l.v * lh;
  if (l.u === P.U_VW) return (l.v * viewport.w) / 100;
  if (l.u === P.U_VH) return (l.v * viewport.h) / 100;
  if (l.u === P.U_CQW) return (l.v / 100) * w;
  if (l.u === P.U_CQI) return (l.v / 100) * inlineSize;
  if (l.u === P.U_CQH) return (l.v / 100) * h;
  if (l.u === P.U_CQB) return (l.v / 100) * blockSize;
  if (l.u === P.U_CQMIN) return (l.v / 100) * Math.min(w, h);
  if (l.u === P.U_CQMAX) return (l.v / 100) * Math.max(w, h);
  if (l.u === P.U_EXPR) {
    // A calc() reads the width and height for cqw and cqh, and the inline and block sizes for cqi
    // and cqb, so a vertical container's cqw is still its width.
    return evalExpr(l.v, 0, viewport.w, viewport.h, size, w, h, rootFontSize(), lh, inlineSize, blockSize);
  }
  return NaN;
}

/** The index of the first comma outside parentheses and strings, or -1. */
function queryComma(text: string): number {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== "") { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) return i;
  }
  return -1;
}

/**
 * The text an `attr()` in a style query's value stands for, read off the query container, or null
 * when the value is not an attr(). The attribute name may be written in braces, may come from a
 * custom property (`attr(var(--name))`), and may carry a type and a fallback; the comparison is by
 * text whichever type it names.
 */
function attrQueryValue(text: string, container: Node): string | null {
  const m = /^attr\s*\(([\s\S]*)\)$/i.exec(text.trim());
  if (m === null) return null;
  let inner = m[1].trim();
  if (inner.startsWith("{") && inner.endsWith("}")) inner = inner.slice(1, -1).trim();
  let fallback: string | null = null;
  const comma = queryComma(inner);
  if (comma >= 0) {
    fallback = inner.slice(comma + 1).trim();
    inner = inner.slice(0, comma).trim();
  }
  let typed = "";
  const typeAt = inner.search(/\s+type\s*\(/i);
  if (typeAt >= 0) {
    const tm = /\stype\s*\(([\s\S]*)\)\s*$/i.exec(inner);
    typed = tm === null ? "" : tm[1].trim().toLowerCase();
    inner = inner.slice(0, typeAt).trim();
  }
  const fromVar = /^var\s*\(([\s\S]*)\)$/i.exec(inner);
  let name = inner;
  if (fromVar !== null) {
    const nm = fromVar[1].split(",")[0].trim();
    const props = container.cprops;
    const v = props === null ? undefined : props.get(nm);
    name = v === undefined ? "" : v.trim();
  }
  const attr = container instanceof Element && name !== "" ? container.getAttribute(name) : null;
  if (attr !== null) {
    // Without a type, attr() is a <string>: its value is a quoted string token. A declared type
    // (type(<custom-ident>) here) reads the attribute as that kind of value instead.
    if (typed !== "" && typed !== "string") return attr;
    return '"' + attr.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  }
  // A fallback is value syntax the author wrote, so it stands as it is; only an attribute's text
  // is read as a string token.
  return fallback;
}

/**
 * A length as px, resolved against the container the way the style engine resolves one: an em is
 * the container's own font size, a rem the root's, and a calc() with mixed units is stepped with
 * those sizes in hand.
 */
function lengthPxValue(text: string, container: Node): number {
  const raw = text.trim();
  // The units the length parser leaves alone: rlh is the root's line height, and vb and vi are the
  // viewport's block and inline sizes, which swap when the container writes vertically.
  const m = /^([-+]?(?:\d+\.?\d*|\.\d+))(rlh|vb|vi)$/i.exec(raw);
  if (m !== null) {
    const n = parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === "rlh") {
      const root = document.documentElement;
      return n * (root === null ? 16 : root.sv[P.P_LINE_HEIGHT]);
    }
    const vertical = container.sv[P.P_WRITING_MODE] !== P.WM_HORIZONTAL_TB;
    if (unit === "vi") return (n * (vertical ? viewport.h : viewport.w)) / 100;
    return (n * (vertical ? viewport.w : viewport.h)) / 100;
  }
  const l = parseLength(raw, false);
  if (l === null) return NaN;
  const size = container.sv[P.P_FONT_SIZE];
  const lh = container.sv[P.P_LINE_HEIGHT];
  if (l.u === P.U_PX) return l.v;
  if (l.u === P.U_EM) return l.v * size;
  if (l.u === P.U_REM) return l.v * rootFontSize();
  if (l.u === P.U_LH) return l.v * lh;
  if (l.u === P.U_VW) return (l.v * viewport.w) / 100;
  if (l.u === P.U_VH) return (l.v * viewport.h) / 100;
  if (l.u === P.U_EXPR) {
    return evalExpr(l.v, 0, viewport.w, viewport.h, size, viewport.w, viewport.h, rootFontSize(), lh);
  }
  return NaN;
}

/** `style(--x: value)` tests the query container's computed custom property. */
function styleFeature(text: string, el: Node, names: string[], name: string, axes: number, self: boolean): number {
  const colon = colonAt(text);
  const prop = (colon < 0 ? text : text.slice(0, colon)).trim();
  if (!prop.startsWith("--")) return UNKNOWN;
  // The same container the condition's size features pick, when it reads any; the nearest
  // element when the query is a style query alone.
  const container = findContainer(el, names, name, axes, self);
  if (container === null) return UNKNOWN;
  const props = container.cprops;
  const have = props === null ? undefined : props.get(prop);
  const reg = registeredProperty(prop);
  if (colon < 0) {
    // Without a value the query asks only that the property is set and not empty.
    return have !== undefined && have !== "" ? TRUE : FALSE;
  }
  const wanted = text.slice(colon + 1).trim();
  const keyword = squash(wanted);
  // `unset` and `initial` name the guaranteed-invalid value, so the query holds for a container
  // that has no value for the property and no other: Chrome reads them that way, and `revert`
  // not at all.
  if (keyword === "unset" || keyword === "initial") {
    const has = have !== undefined || (reg !== null && reg.initialValue !== null);
    return has ? FALSE : TRUE;
  }
  const fromAttr = attrQueryValue(wanted, container);
  let wantText = fromAttr === null ? wanted : fromAttr;
  // A var() in the query reads the container's own custom properties, the way a declaration on
  // it would; one that still has no value after that makes the query false, not an error.
  if (fromAttr === null && hasVar(wantText)) {
    const sub = substituteVars(wantText, (n) => (props === null ? undefined : props.get(n)));
    if (sub === null) return FALSE;
    wantText = sub;
  }
  const want = squash(wantText);
  const value = have === undefined ? "" : squash(have);
  // A registered color property's computed value is a color, whichever way it was written: ask
  // the color parser, so `contrast-color(#000)` matches `white` where the texts differ.
  if (reg !== null && /color/i.test(reg.syntax)) {
    const a = parseColor(value !== "" ? value : reg.initialValue ?? "");
    const b = parseColor(want);
    if (a !== null && b !== null) return a === b ? TRUE : FALSE;
  }
  // A registered length property's computed value is an absolute length, so the two sides are
  // compared as lengths: `2em` on a container with a 50px font size is the same value as `100px`.
  if (reg !== null && /<length(-percentage)?>/i.test(reg.syntax)) {
    const a = lengthPxValue(value !== "" ? value : reg.initialValue ?? "", container);
    const b = lengthPxValue(want, container);
    if (!Number.isNaN(a) && !Number.isNaN(b)) return Math.abs(a - b) < 0.01 ? TRUE : FALSE;
  }
  return value === want ? TRUE : FALSE;
}

/** A custom property value with its whitespace runs collapsed, for comparing two of them. */
function squash(s: string): string {
  let out = "";
  let space = false;
  for (const ch of s) {
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") space = true;
    else {
      if (space && out !== "") out += " ";
      space = false;
      out += ch;
    }
  }
  return out;
}

/**
 * The nearest container `el` can query: a container matching the name the query gives (when it
 * gives one) and eligible for every feature of the condition. A size query is answered on the
 * axes the container's `container-type` contains, and a logical feature reads the physical axis
 * the container's own writing mode puts it on. `self` makes `el` the first candidate, for the box
 * a pseudo-element's query styles, which sits inside the element that makes it.
 */
function findContainer(el: Node, names: string[], name: string, axes: number, self: boolean): Node | null {
  for (let p = self ? el : el.parentElement; p !== null; p = p.parentElement) {
    // Every element is a query container for container style queries; one that answers a size
    // feature needs a `container-type` for the axis that feature reads.
    if (axes !== 0 && !containsAxes(p, axes)) continue;
    if (name !== "" && !hasName(p, name, names)) continue;
    return p;
  }
  return null;
}

/**
 * Whether the box answers every size feature `axes` names. `container-type: size` contains both
 * axes and `inline-size` the inline axis alone, so which containment a feature needs depends on
 * where the box's writing mode puts the axis it reads.
 */
function containsAxes(p: Node, axes: number): boolean {
  const type = p.sv[P.P_CONTAINER_TYPE];
  if (type === P.CT_NORMAL) return false;
  const block = type === P.CT_SIZE;
  const vertical = writesVertically(p);
  // The physical axes the box contains: inline-size containment covers its inline axis, size both.
  const containsW = vertical ? block : true;
  const containsH = vertical ? true : block;
  // The physical axes the condition's features read: the logical ones follow the box's mode.
  const inlineAxis = vertical ? SIZE_H : SIZE_W;
  const blockAxis = vertical ? SIZE_W : SIZE_H;
  let sizes = 0;
  if ((axes & READS_W) !== 0) sizes |= SIZE_W;
  if ((axes & READS_H) !== 0) sizes |= SIZE_H;
  if ((axes & READS_INLINE) !== 0) sizes |= inlineAxis;
  if ((axes & READS_BLOCK) !== 0) sizes |= blockAxis;
  if ((axes & READS_BOTH) !== 0) sizes |= SIZE_BOTH;
  if ((sizes & SIZE_W) !== 0 && !containsW) return false;
  return (sizes & SIZE_H) === 0 || containsH;
}

function hasName(p: Node, name: string, names: string[]): boolean {
  const id = p.sv[P.P_CONTAINER_NAME];
  if (id < 0 || id >= names.length) return false;
  const list = names[id];
  return list === name || (" " + list + " ").indexOf(" " + name + " ") >= 0;
}
