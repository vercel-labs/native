// CSS flexbox properties. Returns undefined for a property this module doesn't handle.

import * as P from "../../props.ts";
import { BORDER_COLORS, BORDER_SIDES, BORDER_WIDTHS, borderColor, borderColors, borderShorthand, borderStyles, borderWidth, borderWidths } from "../borders.ts";
import { parseColor } from "../colors.ts";
import { colorDecl, kw, lengths, parseLength, single } from "../declarations.ts";
import type { Len } from "../declarations.ts";
import { splitValue } from "../fonts.ts";
import type { Decl } from "../types.ts";
import { CONTENT_BASELINE, CONTENT_DISTRIBUTION, CONTENT_INVALID, CONTENT_POSITION, ITEMS_INVALID, ITEMS_WORDS, NO_AUTO, SELF_INVALID, SELF_POSITION, SELF_WORDS, alignValue, placeValues } from "./alignment.ts";

// align-content and justify-content share the packing keywords but not their `normal` value:
// align-content's normal stretches the tracks, justify-content's leaves them at their start.
// `stretch` is the same as each one's normal.
const ALIGN_CONTENT_WORDS: Record<string, number> = {
  normal: P.AC_NORMAL, stretch: P.AC_STRETCH, ...CONTENT_POSITION, ...CONTENT_DISTRIBUTION, ...CONTENT_BASELINE,
};

const JUSTIFY_CONTENT_WORDS: Record<string, number> = {
  normal: P.J_NORMAL, stretch: P.J_STRETCH, ...CONTENT_POSITION, ...CONTENT_DISTRIBUTION, ...CONTENT_BASELINE,
  left: P.J_LEFT, right: P.J_RIGHT,
};

/** justify-content's positions, which also take the physical edges left and right. */
const JUSTIFY_CONTENT_POSITION: Record<string, number> = { ...CONTENT_POSITION, left: P.J_LEFT, right: P.J_RIGHT };

export function flexProperty(prop: string, value: string, out: Decl[]): string | null | undefined {
  if (P.WEBKIT_FLEX_ALIASES.has(prop)) prop = prop.slice("-webkit-".length);
  switch (prop) {
    case "flex-direction":
      return kw(prop, value, {
        row: P.FD_ROW, column: P.FD_COLUMN, "row-reverse": P.FD_ROW_REVERSE, "column-reverse": P.FD_COLUMN_REVERSE,
      }, P.P_FLEX_DIRECTION, out);
    case "flex-wrap":
      return kw(prop, value, { nowrap: P.FW_NOWRAP, wrap: P.FW_WRAP, "wrap-reverse": P.FW_WRAP_REVERSE },
        P.P_FLEX_WRAP, out);
    case "flex-flow": {
      // The direction and the wrap value, in either order, matched however they are spelled. The
      // property is a shorthand, so a longhand its value doesn't name is reset to that longhand's
      // initial value rather than left as it was (CSS Flexible Box Layout 1 §5.3): `flex-flow:
      // column` makes the container a single-line one.
      const dirs: Record<string, number> = { row: P.FD_ROW, column: P.FD_COLUMN, "row-reverse": P.FD_ROW_REVERSE, "column-reverse": P.FD_COLUMN_REVERSE };
      const wraps: Record<string, number> = { nowrap: P.FW_NOWRAP, wrap: P.FW_WRAP, "wrap-reverse": P.FW_WRAP_REVERSE };
      const parts = splitValue(value);
      if (parts.length === 0) return `invalid value '${value}' for 'flex-flow'`;
      let dir = -1, wrap = -1;
      for (const part of parts) {
        const word = part.toLowerCase();
        if (dir < 0 && dirs[word] !== undefined) dir = dirs[word];
        else if (wrap < 0 && wraps[word] !== undefined) wrap = wraps[word];
        else return `unsupported value '${value}' for 'flex-flow'`;
      }
      out.push({ p: P.P_FLEX_DIRECTION, v: dir < 0 ? P.FD_ROW : dir, u: P.U_NONE });
      out.push({ p: P.P_FLEX_WRAP, v: wrap < 0 ? P.FW_NOWRAP : wrap, u: P.U_NONE });
      return null;
    }
    case "place-content": {
      // The block-axis value, then the inline-axis one, which defaults to the first.
      const pair = placeValues(value);
      if (pair === null) return `invalid value '${value}' for 'place-content'`;
      const decls: Decl[] = [];
      const err = alignValue(prop, pair[0], ALIGN_CONTENT_WORDS, CONTENT_POSITION, CONTENT_INVALID, P.P_ALIGN_CONTENT, decls);
      if (err !== null) return err;
      const err2 = alignValue(prop, pair[1], JUSTIFY_CONTENT_WORDS, JUSTIFY_CONTENT_POSITION, NO_AUTO, P.P_JUSTIFY_CONTENT, decls);
      if (err2 !== null) return err2;
      for (const d of decls) out.push(d);
      return null;
    }
    case "align-content":
      return alignValue(prop, value, ALIGN_CONTENT_WORDS, CONTENT_POSITION, CONTENT_INVALID, P.P_ALIGN_CONTENT, out);
    case "order": {
      if (!/^[-+]?\d+$/.test(value)) return `invalid value '${value}' for 'order'`;
      out.push({ p: P.P_ORDER, v: parseInt(value, 10), u: P.U_NONE });
      return null;
    }
    case "justify-content":
      return alignValue(prop, value, JUSTIFY_CONTENT_WORDS, JUSTIFY_CONTENT_POSITION, NO_AUTO, P.P_JUSTIFY_CONTENT, out);
    case "align-items":
      return alignValue(prop, value, ITEMS_WORDS, SELF_POSITION, ITEMS_INVALID, P.P_ALIGN_ITEMS, out);
    case "align-self":
      return alignValue(prop, value, SELF_WORDS, SELF_POSITION, SELF_INVALID, P.P_ALIGN_SELF, out);
    case "gap":
    case "grid-gap":
      {
      // A calc() holds spaces of its own, so the parts split outside its parentheses.
      const parts = splitValue(value);
      const part = (t: string): { v: number; u: number } | null => t.toLowerCase() === "normal"
        ? { v: 0, u: P.U_NORMAL } : parseLength(t, false);
      const r = part(parts[0]);
      const c = part(parts[1] ?? parts[0]);
      if (!r || !c || parts.length > 2) return `unsupported value '${value}' for '${prop}'`;
      out.push({ p: P.P_ROW_GAP, v: r.v, u: r.u }, { p: P.P_COLUMN_GAP, v: c.v, u: c.u });
      return null;
    }
    case "row-gap":
    case "grid-row-gap":
      if (value.trim().toLowerCase() === "normal") { out.push({ p: P.P_ROW_GAP, v: 0, u: P.U_NORMAL }); return null; }
      return single(prop, value, P.P_ROW_GAP, false, out, true);
    case "column-gap":
    case "grid-column-gap":
      if (value.trim().toLowerCase() === "normal") { out.push({ p: P.P_COLUMN_GAP, v: 0, u: P.U_NORMAL }); return null; }
      return single(prop, value, P.P_COLUMN_GAP, false, out, true);
    case "flex-grow":
    case "flex-shrink":
      {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) return `'${prop}' must be a non-negative number`;
      out.push({ p: prop === "flex-grow" ? P.P_FLEX_GROW : P.P_FLEX_SHRINK, v: n, u: P.U_NONE });
      return null;
    }
    case "flex-basis":
      // The basis takes the intrinsic keywords and the fill-available one (CSS Flexbox 4.5).
      return single(prop, value, P.P_FLEX_BASIS, true, out, true, true);
    case "flex":
      {
      // A math function holds spaces of its own, so the parts split outside its parentheses:
      // `flex: 0 0 calc(50% - 20px)` names a basis of `calc(50% - 20px)`.
      const parts = splitValue(value);
      const keyword = parts.length === 1 ? parts[0].toLowerCase() : "";
      if (keyword === "none") {
        out.push({ p: P.P_FLEX_GROW, v: 0, u: 0 }, { p: P.P_FLEX_SHRINK, v: 0, u: 0 }, { p: P.P_FLEX_BASIS, v: 0, u: P.U_AUTO });
        return null;
      }
      if (keyword === "auto") {
        out.push({ p: P.P_FLEX_GROW, v: 1, u: 0 }, { p: P.P_FLEX_SHRINK, v: 1, u: 0 }, { p: P.P_FLEX_BASIS, v: 0, u: P.U_AUTO });
        return null;
      }
      if (parts.length === 0) return `invalid value '${value}' for 'flex'`;
      // `[ <'flex-grow'> <'flex-shrink'>? || <'flex-basis'> ]` (CSS Flexible Box Layout 1 §7.1):
      // the factors are one or two numbers, contiguous and in that order, and the basis is at
      // most one, at either end of them. A basis between the two factors names no value
      // (`flex: 1 20px 2`), and neither does a third factor or a second basis. A factor left out
      // is 1, and the basis `flex: <number>` leaves out is `0%`, not zero pixels (CSS Flexible
      // Box Layout 1 §7.1.1).
      // Each token is a number (a factor), a length (the basis), or both (`0`), so the token count
      // alone doesn't say which slot a token fills. The value is read once, left to right, each
      // token taking the first slot still open: the two factors first, then the basis. A reading
      // is never revisited, so the `0` of `flex: 0 0 0` is the grow factor while the `0` of
      // `flex: 1 2 0` is the basis, and `flex: 0 1 2` leaves its `2` with no slot — it is a third
      // factor, not a basis the pair could be re-read around. The pair also stays contiguous, so
      // no factor follows a basis that came after one of them (`flex: 1 20px 2`).
      const number = (part: string): number | null => /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(part) ? Number(part) : null;
      const length = (part: string): Len | null => parseLength(part, true, true);
      let grow = 1, shrink = 1;
      let basis: Len = { v: 0, u: P.U_PCT };
      let factors = 0;
      let haveBasis = false;
      let splitGroup = false;
      let invalid = false;
      let unknown = false;
      for (const part of parts) {
        const n = number(part);
        // A number fills the grow factor, then the shrink factor, and only while the pair is
        // still whole: the basis ends the pair when it follows one of the factors, and
        // `flex: 0 1 2` has no slot for its third one.
        if (n !== null && factors < 2 && !splitGroup) {
          // A factor below zero is invalid, as `<'flex-grow'>` is a `<number [0,∞]>`.
          if (!(n >= 0)) invalid = true;
          else if (factors++ === 0) grow = n;
          else shrink = n;
          continue;
        }
        const l = length(part);
        if (l !== null && !haveBasis) {
          basis = l;
          haveBasis = true;
          if (factors > 0) splitGroup = true;
          continue;
        }
        // No slot is open for this token: a second basis, a third factor, a factor on the far side
        // of the basis, an unusable length, or a value this build doesn't know.
        if (n === null && l === null) unknown = true;
        else invalid = true;
      }
      // A token that is neither a number nor a length is a value this build doesn't know, and keeps
      // its diagnostic. Every other shape the grammar lacks is invalid CSS, which drops the
      // declaration.
      if (unknown) return `unsupported value '${value}' for 'flex'`;
      if (invalid) return null;
      out.push({ p: P.P_FLEX_GROW, v: grow, u: 0 }, { p: P.P_FLEX_SHRINK, v: shrink, u: 0 }, { p: P.P_FLEX_BASIS, v: basis.v, u: basis.u });
      return null;
    }
    default:
      return undefined;
  }
}
