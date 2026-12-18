// The `flex` shorthand separates its components at whitespace outside a function, so a math
// function keeps the spaces inside its own sum: `flex: 0 0 calc(10px + 10%)` is grow 0, shrink 0
// and a calc() basis, not a refused value. The grammar is `flex: none | [ <'flex-grow'>
// <'flex-shrink'>? || <'flex-basis'> ]` (CSS Flexbox 1 §7.1), and its components are the
// whitespace-separated component values of CSS Syntax 3 §5.5.8. The two factors are one side of
// the `||`, so they are contiguous and in order and the basis goes before or after them, which
// makes `flex: 1 calc(10px + 10%) 2` invalid. A math function is typed by its result (CSS Values 4
// §10.9), so a calc() that works out to a number fills a factor slot: `flex: calc(2 + 3) 1 20px` is
// grow 5.
//   npm test

import { evalExpr, exprText } from "../shared/css/length-exprs.ts";
import { flexProperty } from "../shared/css/properties/flex.ts";
import type { Decl } from "../shared/css/types.ts";
import * as P from "../shared/props.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;

interface Parsed {
  /** The diagnostic the property reported; `null` means accepted, or dropped as invalid CSS. */
  err: string | null | undefined;
  grow: number | null;
  shrink: number | null;
  /** The basis as CSS text, and the row of a math function the runtime evaluates. */
  basis: string | null;
  expr: number | null;
}

/** Parses one `flex` value into its three longhands. */
function parsed(value: string): Parsed {
  const out: Decl[] = [];
  const err = flexProperty("flex", value, out);
  const of = (p: number): Decl | null => out.find((d) => d.p === p) ?? null;
  const basis = of(P.P_FLEX_BASIS);
  const text = (d: Decl): string => {
    if (d.u === P.U_EXPR) return exprText(d.v);
    if (d.u === P.U_AUTO) return "auto";
    if (d.u === P.U_PCT) return `${d.v}%`;
    if (d.u === P.U_PX) return `${d.v}px`;
    if (d.u === P.U_REM) return `${d.v}rem`;
    if (d.u === P.U_MIN_CONTENT) return "min-content";
    return `${d.v}#u${d.u}`;
  };
  return {
    err,
    grow: of(P.P_FLEX_GROW)?.v ?? null,
    shrink: of(P.P_FLEX_SHRINK)?.v ?? null,
    basis: basis === null ? null : text(basis),
    expr: basis !== null && basis.u === P.U_EXPR ? basis.v : null,
  };
}

/**
 * The px a math-function basis resolves to. A row that mixes a px with a percentage can't fold at
 * build time, so the runtime resolves it against the flex container's inner main size; the base
 * here is 100px, with the viewport, font size and root size of a plain document.
 */
function px(p: Parsed): number {
  return p.expr === null ? NaN : evalExpr(p.expr, 100, 800, 600, 16);
}

/** A value the parser accepts, with the three longhands it expands to. */
function accepted(value: string, grow: number, shrink: number, basis: string): void {
  const p = parsed(value);
  const ok = p.err === null && p.grow === grow && p.shrink === shrink && p.basis === basis;
  check(`flex: ${value} is grow ${grow}, shrink ${shrink}, basis ${basis}`, ok,
    `err=${String(p.err)} grow=${p.grow} shrink=${p.shrink} basis=${p.basis}`);
}

/** A value that is invalid CSS: the declaration is dropped without a diagnostic. */
function dropped(value: string): void {
  const p = parsed(value);
  check(`flex: ${value} is dropped as invalid`, p.err === null && p.grow === null && p.basis === null,
    `err=${String(p.err)} grow=${p.grow} basis=${p.basis}`);
}

/** A value this build doesn't know: the property keeps its diagnostic. */
function refused(value: string): void {
  const p = parsed(value);
  check(`flex: ${value} is refused`, typeof p.err === "string" && p.grow === null && p.basis === null,
    `err=${String(p.err)} grow=${p.grow} basis=${p.basis}`);
}

/** One value of a single longhand, with the diagnostic it reported. */
function longhand(prop: string, value: string): { err: string | null | undefined; v: number | null } {
  const out: Decl[] = [];
  const err = flexProperty(prop, value, out);
  return { err, v: out[0]?.v ?? null };
}

// The reported bug: a calc() basis with whitespace inside it, on its own and beside the factors.
accepted("0 0 calc(10px + 10%)", 0, 0, "calc(10px + 10%)");
accepted("1 1 calc(10px + 10%)", 1, 1, "calc(10px + 10%)");
accepted("calc(10px + 10%)", 1, 1, "calc(10px + 10%)");
// `||` lets the basis come before or after the two factors, which stay together.
accepted("calc(10px + 10%) 2 3", 2, 3, "calc(10px + 10%)");
const split = parsed("0 0 calc(10px + 10%)");
check("the calc() basis is one component, not three", split.basis === "calc(10px + 10%)" && near(px(split), 20),
  `${split.basis} → ${px(split)}px`);
// Whitespace right inside the parentheses, and the other math functions, tokenize the same way.
accepted("0 0 calc( 10px + 10% )", 0, 0, "calc(10px + 10%)");
accepted(" 0 0 calc(10px + 10%) ", 0, 0, "calc(10px + 10%)");
accepted("1 1 calc(calc(1px + 2%) + 3px)", 1, 1, "calc(calc(1px + 2%) + 3px)");
accepted("1 1 min(30%, 100px)", 1, 1, "min(30%, 100px)");
accepted("0 0 max(10px, 20%)", 0, 0, "max(10px, 20%)");
accepted("0 0 clamp(10px, 5%, 20px)", 0, 0, "clamp(10px, 5%, 20px)");
const clamped = parsed("0 0 clamp(10px, 5%, 20px)");
check("a clamp() basis resolves against its percentage base", clamped.basis === "clamp(10px, 5%, 20px)" && near(px(clamped), 10),
  `${clamped.basis} → ${px(clamped)}px`);
// A math function whose units agree folds at build time and keeps the unit it folded to.
accepted("1 1 calc(.25rem * 5)", 1, 1, "1.25rem");

// CSS types a math function by its result (CSS Values 4 §10.9), so a calc() that works out to a
// number fills a factor slot, wherever the factors sit around the basis.
accepted("calc(2 + 3) 1 20px", 5, 1, "20px");
accepted("calc(2 + 3)", 5, 1, "0%");
accepted("1 calc(2 * 3)", 1, 6, "0%");
accepted("calc(2 + 3) calc(1 / 2) 20px", 5, 0.5, "20px");
accepted("20px calc(2 + 3) 1", 5, 1, "20px");
accepted("calc(10px + 10%) 1 calc(2 + 3)", 1, 5, "calc(10px + 10%)");
const mathFactor = parsed("calc(2 + 3) 1 20px");
check("the numeric calc() factor is 5, the sum it works out to", mathFactor.grow === 5, `grow=${mathFactor.grow}`);
// A calc() whose result is a length is a basis, never a factor, and a longhand factor reads a
// number the same way.
accepted("1 1 calc(2px + 3px)", 1, 1, "5px");
const grow = longhand("flex-grow", "calc(2 + 3)");
check("flex-grow: calc(2 + 3) is 5", grow.err === null && grow.v === 5, `err=${String(grow.err)} v=${grow.v}`);
const shrink = longhand("flex-shrink", "calc(1 / 2)");
check("flex-shrink: calc(1 / 2) is 0.5", shrink.err === null && shrink.v === 0.5, `err=${String(shrink.err)} v=${shrink.v}`);
const growLength = longhand("flex-grow", "calc(2px + 3px)");
check("flex-grow: calc(2px + 3px) is refused, since its result is a length", typeof growLength.err === "string",
  `err=${String(growLength.err)} v=${growLength.v}`);
// A factor is a <number [0,∞]>, and a math function that works out below zero is clamped to 0
// rather than dropped (CSS Values 4 §9.1, which is why `width: calc(-5px)` is `width: 0px` but
// `width: -5px` is invalid). A literal negative factor stays out of range.
accepted("calc(1 - 2) 1 20px", 0, 1, "20px");
accepted("1 calc(1 - 2) 20px", 1, 0, "20px");
accepted("20px calc(1 - 2) calc(-1 * 2)", 0, 0, "20px");
const clampedGrow = longhand("flex-grow", "calc(1 - 2)");
check("flex-grow: calc(1 - 2) clamps to 0", clampedGrow.err === null && clampedGrow.v === 0,
  `err=${String(clampedGrow.err)} v=${clampedGrow.v}`);
const clampedShrink = longhand("flex-shrink", "calc(-1 * 2)");
check("flex-shrink: calc(-1 * 2) clamps to 0", clampedShrink.err === null && clampedShrink.v === 0,
  `err=${String(clampedShrink.err)} v=${clampedShrink.v}`);
const literalGrow = longhand("flex-grow", "-1");
check("flex-grow: -1 is refused as out of range, not clamped", typeof literalGrow.err === "string",
  `err=${String(literalGrow.err)} v=${literalGrow.v}`);

// The values around it are unchanged: a plain length, the intrinsic keywords, and the two keywords
// that expand to all three longhands.
accepted("none", 0, 0, "auto");
accepted("auto", 1, 1, "auto");
accepted("1", 1, 1, "0%");
accepted("2 3", 2, 3, "0%");
accepted("10px", 1, 1, "10px");
accepted("1 2 10px", 1, 2, "10px");
accepted("1 1 0", 1, 1, "0px");
accepted("1 1 min-content", 1, 1, "min-content");
accepted("0 0 50%", 0, 0, "50%");

// A calc() is split only at the whitespace outside its parentheses, so the value still has to be a
// valid <flex>: a second basis, a third factor or a negative one is invalid CSS, and a component
// that isn't a length this build knows keeps its diagnostic.
dropped("0 0 calc(10px + 10%) calc(1px + 1%)");
dropped("0 0 1px calc(1px + 1%)");
dropped("1 2 3 calc(10px + 10%)");
dropped("0 0 calc(10px + 10%) 1");
dropped("-1 1 calc(10px + 10%)");
// The factors are one side of the `||`, so a basis between them is invalid: `1 calc(10px + 10%) 2`
// would make the `2` a shrink after the basis rather than after its grow.
dropped("1 calc(10px + 10%) 2");
dropped("1 20px 2");
dropped("0 1px 2");
dropped("1 1 20px 2");
// A number is not a length, so a numeric calc() can't be the basis either.
dropped("1 1 calc(2 + 3)");
dropped("1 1 calc(0)");
// `calc(10px+10%)` has no whitespace around its `+`, which CSS Syntax 3 §4.3.3 tokenizes as a
// dimension followed by a signed percentage rather than a sum, so it stays a value this build
// doesn't know, as does a sum with a missing term or an unclosed parenthesis.
refused("0 0 calc(10px+10%)");
refused("0 0 calc(10px + )");
refused("0 0 calc(10px + 10%");
refused("0 0 calc(10px + calc())");
// A declaration with no value has no component to fill a slot.
refused("");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
