// attr() in a value: the attribute's text stands for a value at computed-value time (CSS Values 5
// §7). The reference may give the type it reads (`type(<length>)`), an old-style unit for a plain
// number (`attr(data-w px)`), and a fallback for an attribute that is missing or doesn't fit.
// The taint rules for urls, images and transitions are not modelled here.

import { closeOf, commaOf, nameChar, skipString } from "./vars.ts";
import { stringToken } from "./syntax.ts";

/**
 * How much text one declaration's attr() references may produce together. A page can repeat a
 * reference thousands of times or point one at a huge attribute, and the substituted text is only
 * thrown away if the declaration turns out invalid, so past this much the declaration is invalid at
 * computed-value time and no bigger string is built.
 *
 * The figure is the browser's own: Chrome 158 serializes a substituted value of 2,096,000
 * characters and drops one of 2,097,152, so the boundary is 2^21, the longest value its parser
 * keeps. A page that works in Chrome keeps working here, and the work stays bounded the way the
 * browser bounds it.
 */
const ATTR_BUDGET = (1 << 21) - 1;

/** Does the text name an attr() at a token boundary? */
export function hasAttr(value: string): boolean {
  const lower = value.toLowerCase();
  let at = 0;
  while (true) {
    at = lower.indexOf("attr(", at);
    if (at < 0) return false;
    if (at === 0 || !nameChar(value[at - 1])) return true;
    at += 5;
  }
}

/** The types an old-style unit stands for; `attr(data-w px)` reads a number and appends the unit. */
const UNITS: Record<string, string> = {
  px: "<length>", cm: "<length>", mm: "<length>", in: "<length>", pt: "<length>", pc: "<length>",
  q: "<length>", em: "<length>", rem: "<length>", ex: "<length>", ch: "<length>", vw: "<length>",
  vh: "<length>", vmin: "<length>", vmax: "<length>", "%": "<percentage>", deg: "<angle>",
  grad: "<angle>", rad: "<angle>", turn: "<angle>", s: "<time>", ms: "<time>", hz: "<frequency>",
  khz: "<frequency>", dpi: "<resolution>", dpcm: "<resolution>", dppx: "<resolution>",
};

interface AttrUse {
  name: string;
  type: string | null;
  unit: string;
  fallback: string | null;
}

/** Reads an attr()'s argument: its name, its type or unit, and its fallback. */
function parseUse(inner: string): AttrUse | null {
  let text = inner.trim();
  let fallback: string | null = null;
  const comma = commaOf(text);
  if (comma >= 0) {
    fallback = text.slice(comma + 1).trim();
    text = text.slice(0, comma).trim();
  }
  const first = /^([^\s,]+)\s*([\s\S]*)$/.exec(text);
  if (first === null) return null;
  const name = first[1];
  const rest = first[2].trim();
  if (rest === "") return { name, type: null, unit: "", fallback };
  // `type(<length>)` gives the syntax raw, as CSS Values 5 writes it; a quoted string (the older
  // form) reads the same way.
  const typed = /^type\(\s*([\s\S]*?)\s*\)$/i.exec(rest);
  if (typed !== null) {
    let type = typed[1].trim();
    if (type.startsWith('"') || type.startsWith("'")) {
      const s = stringToken(type);
      if (s === null) return null;
      type = s;
    }
    return type === "" ? null : { name, type, unit: "", fallback };
  }
  const word = rest.toLowerCase();
  // `raw-string` reads the attribute's text as the string it is, exactly as an untyped attr() does.
  if (word === "raw-string") return { name, type: null, unit: "", fallback };
  if (word === "number" || word === "integer") {
    // The old-style names for a number: the attribute's text is the value itself.
    return { name, type: "<" + word + ">", unit: "", fallback };
  }
  if (word === "string") {
    // The old-style `string` parses but never becomes a value: Chrome always takes the fallback,
    // so the type is one no attribute text fits. A string comes from `raw-string` or
    // `type(<string>)`.
    return { name, type: "!string", unit: "", fallback };
  }
  if (/^[a-z%]+$/i.test(rest)) {
    const type = UNITS[word];
    return type === undefined ? null : { name, type, unit: word, fallback };
  }
  return null;
}

/**
 * Substitutes every attr() in the value: `read` gives the element's attribute text, `fits` says
 * whether that text meets a declared type. A missing or mismatched attribute takes the fallback;
 * with no fallback the whole value is invalid at computed-value time, which null reports.
 */
export function substituteAttrs(value: string,
  read: (name: string) => string | null,
  fits: (type: string, text: string) => boolean): string | null {
  let out = "";
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch === '"' || ch === "'") {
      const end = skipString(value, i);
      out += value.slice(i, end);
      i = end;
      continue;
    }
    if ((ch === "a" || ch === "A") && value.slice(i, i + 5).toLowerCase() === "attr(" &&
      (i === 0 || !nameChar(value[i - 1]))) {
      const close = closeOf(value, i + 4);
      if (close < 0) return null;
      const use = parseUse(value.slice(i + 5, close));
      if (use === null) return null;
      let text: string | null = null;
      const raw = read(use.name);
      if (raw !== null) {
        // Without a type, attr() is a <string>, so the attribute's text becomes a string token.
        // With type(<string>) the attribute's text is parsed as one instead, so it has to be
        // written as a quoted string in the attribute itself; unquoted, it does not fit.
        if (use.type === null) {
          // The attribute's text becomes a string token; a line break or a quote in it is escaped
          // so the token stays one valid CSS string.
          text = "\"" + raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
            .replace(/\r\n?/g, "\\D ").replace(/\n/g, "\\A ").replace(/\f/g, "\\C ") + "\"";
        }
        else if (use.unit !== "") {
          // An old-style unit appends to a plain number and rejects anything else.
          const n = raw.trim();
          text = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(n) ? n + use.unit : null;
        } else if (fits(use.type, raw)) {
          text = raw;
        }
      }
      if (text === null) {
        // A missing attribute with no fallback is the empty string for an untyped attr(); a typed
        // one still has nothing that fits.
        if (raw === null && use.type === null && use.fallback === null) {
          text = "\"\"";
        } else if (use.fallback === null) {
          return null;
        } else {
          const sub = substituteAttrs(use.fallback, read, fits);
          if (sub === null) return null;
          text = sub;
        }
      }
      // The budget is spent across the whole declaration, so repeated references cannot multiply
      // past it.
      if (out.length + text.length > ATTR_BUDGET) return null;
      out += text;
      i = close + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}
