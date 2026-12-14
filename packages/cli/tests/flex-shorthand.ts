// The `flex` and `flex-flow` shorthands: a math function in a flex-basis keeps its own spaces
// (`flex: 0 0 calc(50% - 20px)`, which Tailwind writes), the factors are one contiguous pair with
// the basis at one end of them, and flex-flow resets the longhand its value doesn't name, matching
// its keywords however they are spelled.
//   npm test

import * as P from "../shared/props.ts";
import { compileValue, parseDeclarationBlock } from "../shared/css/declarations.ts";
import { evalExpr } from "../shared/css/length-exprs.ts";
import type { Decl } from "../shared/css/types.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** The declarations a value compiles to, with the diagnostic that came with them. */
function set(prop: string, value: string): { decls: Decl[]; error: string | null } {
  const decls: Decl[] = [];
  const error = compileValue(prop, value, decls);
  return { decls, error };
}

/** The (v, u) a property compiled to, or null when the value didn't compile. */
function value(prop: string, text: string): { v: number; u: number } | null {
  const r = set(prop, text);
  const d = r.decls.find((x) => x.p === propId(prop));
  return d === undefined ? null : { v: d.v, u: d.u };
}

function propId(prop: string): number {
  if (prop === "flex-grow") return P.P_FLEX_GROW;
  if (prop === "flex-shrink") return P.P_FLEX_SHRINK;
  if (prop === "flex-basis") return P.P_FLEX_BASIS;
  if (prop === "flex-direction") return P.P_FLEX_DIRECTION;
  if (prop === "flex-wrap") return P.P_FLEX_WRAP;
  throw new Error(`no id for ${prop}`);
}

/** The px a compiled flex-basis stands for against a percentage base, or NaN when indefinite. */
function basisPx(d: Decl | undefined, base: number): number {
  if (d === undefined) return NaN;
  if (d.u === P.U_PCT) return (d.v / 100) * base;
  if (d.u === P.U_EXPR) return evalExpr(d.v, base, 800, 600, 16);
  if (d.u === P.U_PX) return d.v;
  return NaN;
}

// ---------------------------------------------------------------------------
// `flex` with a math function as its basis

// `flex: 0 0 calc(50% - 20px)` is the Tailwind half-width-plus-gutter utility: the basis keeps its
// parentheses, so the value splits into three parts and not into `calc(50%`, `-`, `20px)`.
{
  const r = set("flex", "0 0 calc(50% - 20px)");
  check("flex: 0 0 calc(50% - 20px) compiles", r.error === null && r.decls.length === 3, JSON.stringify([r.error, r.decls]));
  check("  its grow is 0", r.decls[0]?.p === P.P_FLEX_GROW && r.decls[0].v === 0, JSON.stringify(r.decls[0]));
  check("  its shrink is 0", r.decls[1]?.p === P.P_FLEX_SHRINK && r.decls[1].v === 0, JSON.stringify(r.decls[1]));
  const basis = r.decls[2];
  check("  its basis is the calc() row", basis?.p === P.P_FLEX_BASIS && basis.u === P.U_EXPR,
    JSON.stringify(basis));
  // The row is 50% of the base minus 20px: 130px of a 300px container.
  check("  which is 50% - 20px against the base", basis !== undefined && basis.u === P.U_EXPR &&
    Math.abs(evalExpr(basis.v, 300, 800, 600, 16) - 130) < 1e-9,
    basis === undefined ? "no basis" : `${evalExpr(basis.v, 300, 800, 600, 16)}`);
  // A percentage of an indefinite base stays indefinite, as it does for `flex-basis`.
  check("  and indefinite where the base is", basis !== undefined && basis.u === P.U_EXPR &&
    Number.isNaN(evalExpr(basis.v, NaN, 800, 600, 16)));
}

{
  const r = set("flex", "1 1 calc(100% / 3)");
  const basis = r.decls.find((d) => d.p === P.P_FLEX_BASIS);
  // A calc() of percentages folds to one percentage at build time, so the basis is 33.33%.
  check("flex: 1 1 calc(100% / 3) compiles to a third of the base",
    r.error === null && r.decls.length === 3 && Math.abs(basisPx(basis, 300) - 100) < 1e-6,
    JSON.stringify([r.error, basis]));
}

// The basis comes either side of the two factors, and a lone math function is the basis.
{
  const r = set("flex", "calc(50% - 20px) 0 0");
  const basis = r.decls.find((d) => d.p === P.P_FLEX_BASIS);
  check("flex: calc(50% - 20px) 0 0 puts the basis first",
    r.error === null && basis !== undefined && basis.u === P.U_EXPR && r.decls[0].v === 0 && r.decls[1].v === 0 &&
    Math.abs(evalExpr(basis.v, 300, 800, 600, 16) - 130) < 1e-9, JSON.stringify([r.error, r.decls]));
  const lone = set("flex", "calc(50% - 20px)");
  check("flex: calc(50% - 20px) alone is grow 1, shrink 1 and that basis",
    lone.error === null && lone.decls.length === 3 && lone.decls[0].v === 1 && lone.decls[1].v === 1 &&
    lone.decls[2].u === P.U_EXPR, JSON.stringify([lone.error, lone.decls]));
}

// A math function whose argument list has no spaces, and min()/max()/clamp() inside a flex, keep
// working: the splitter leaves them whole either way.
{
  for (const [v, expected] of [
    ["0 0 min(50%, 100px)", 100],
    ["0 0 max(50%, 100px)", 150],
    ["0 0 clamp(10px, 50%, 200px)", 150],
    ["0 0 calc(50% + 20px)", 170],
  ] as [string, number][]) {
    const decl = set("flex", v).decls.find((d) => d.p === P.P_FLEX_BASIS);
    check(`flex: ${v} keeps the function whole`,
      decl !== undefined && decl.u === P.U_EXPR && Math.abs(evalExpr(decl.v, 300, 800, 600, 16) - expected) < 1e-9,
      decl === undefined ? "no basis" : `${decl.u}/${evalExpr(decl.v, 300, 800, 600, 16)}`);
  }
}

// A second basis, or a fourth token, is still invalid: the splitter mustn't make the grammar
// accept more than it did.
check("flex: 0 0 calc(50% - 20px) 1 is invalid",
  set("flex", "0 0 calc(50% - 20px) 1").error === null && set("flex", "0 0 calc(50% - 20px) 1").decls.length === 0);
check("flex: 0 calc(50% - 20px) calc(20% + 1px) is invalid",
  set("flex", "0 calc(50% - 20px) calc(20% + 1px)").decls.length === 0);

// ---------------------------------------------------------------------------
// The factors are one contiguous pair, in order, with the basis at one end

// `[ <'flex-grow'> <'flex-shrink'>? || <'flex-basis'> ]` (CSS Flexible Box Layout 1 §7.1): the
// basis may come first or last, never between the two factors, so `flex: 1 calc(50% - 20px) 2`
// names no value at all.
{
  const growShrink = (v: string): number[] | null => {
    const r = set("flex", v);
    if (r.error !== null || r.decls.length !== 3) return null;
    return [r.decls[0].v, r.decls[1].v];
  };
  const basis = (v: string): Decl | undefined => set("flex", v).decls.find((d) => d.p === P.P_FLEX_BASIS);

  for (const [v, factors] of [
    ["1 2 calc(50% - 20px)", [1, 2]],
    ["calc(50% - 20px) 1 2", [1, 2]],
    ["1 calc(50% - 20px)", [1, 1]],
    ["calc(50% - 20px) 1", [1, 1]],
    ["0 0 0", [0, 0]],
  ] as [string, number[]][]) {
    const got = growShrink(v);
    check(`flex: ${v} keeps the factor pair together`,
      got !== null && got[0] === factors[0] && got[1] === factors[1], JSON.stringify([got, set("flex", v).decls]));
  }
  // The basis follows the pair at either end, and a third bare number is the zero-length basis.
  check("flex: 1 2 calc(50% - 20px) puts the basis last",
    basis("1 2 calc(50% - 20px)")?.u === P.U_EXPR, JSON.stringify(basis("1 2 calc(50% - 20px)")));
  check("flex: calc(50% - 20px) 1 2 puts the basis first",
    basis("calc(50% - 20px) 1 2")?.u === P.U_EXPR, JSON.stringify(basis("calc(50% - 20px) 1 2")));
  const zero = set("flex", "0 0 0");
  check("flex: 0 0 0 is a zero-length basis after the pair",
    zero.error === null && zero.decls.length === 3 && zero.decls[2].v === 0 && zero.decls[2].u === P.U_PX,
    JSON.stringify(zero.decls));
  // Two zeros are the pair without a basis, which is `0%`; the third one is what makes it a length.
  const pair = set("flex", "0 0");
  check("flex: 0 0 is the pair and the 0% basis it leaves out",
    pair.error === null && pair.decls.length === 3 && pair.decls[2].v === 0 && pair.decls[2].u === P.U_PCT,
    JSON.stringify(pair.decls));

  // A token is read for the first slot still open, the two factors before the basis, and the
  // reading is never revisited: the `0` of `flex: 1 2 0` is the basis, the `0` of `flex: 0 0 0`
  // above is the grow factor, and a basis before the pair leaves both factor slots open.
  for (const [v, [g, s], b] of [
    ["1 2 0", [1, 2], { v: 0, u: P.U_PX }],
    ["3px 1 2", [1, 2], { v: 3, u: P.U_PX }],
    ["auto 0 0", [0, 0], { v: 0, u: P.U_AUTO }],
    ["0 0px", [0, 1], { v: 0, u: P.U_PX }],
  ] as [string, number[], { v: number; u: number }][]) {
    const r = set("flex", v);
    const got = r.decls.length === 3 ? [r.decls[0].v, r.decls[1].v] : null;
    const gotBasis = r.decls[2];
    check(`flex: ${v} reads each token for the first slot still open`,
      r.error === null && got !== null && got[0] === g && got[1] === s &&
      gotBasis.p === P.P_FLEX_BASIS && gotBasis.v === b.v && gotBasis.u === b.u,
      JSON.stringify([r.error, r.decls]));
  }

  for (const [v, why] of [
    ["1 calc(50% - 20px) 2", "puts the basis between the two factors"],
    ["0 1 2", "names a third factor rather than re-reading its first token as the basis"],
    ["0 2 3", "names a third factor"],
    ["0 0 1", "names a third factor"],
    ["1 20px 2", "puts the basis between the two factors"],
    ["1 auto 2", "puts the basis between the two factors"],
    ["1 2 3", "names a third factor"],
    ["calc(50% - 20px) 1 calc(20% + 1px)", "names a second basis"],
    ["20px 1 2 1", "names four tokens"],
  ] as [string, string][]) {
    const r = set("flex", v);
    check(`flex: ${v} is invalid: it ${why}`, r.error === null && r.decls.length === 0,
      JSON.stringify([r.error, r.decls]));
  }

  // A value the grammar lacks is dropped where it stands, so an earlier `flex` stays in force.
  const dropped = parseDeclarationBlock("flex: 1 1 auto; flex: 0 1 2");
  check("a dropped flex: 0 1 2 leaves the earlier flex declaration in force",
    dropped.length === 2 && dropped[0].decls.length === 3 && dropped[1].decls.length === 0,
    JSON.stringify(dropped));
}

// The keywords are matched however they are spelled, and nothing else changed about them.
{
  const none = set("flex", "none");
  check("flex: none is 0 0 auto", none.error === null && none.decls.length === 3 &&
    none.decls[0].v === 0 && none.decls[1].v === 0 && none.decls[2].u === P.U_AUTO, JSON.stringify(none.decls));
  const upper = set("flex", "NONE");
  check("flex: NONE is 0 0 auto too", upper.error === null && upper.decls.length === 3 &&
    upper.decls[0].v === 0 && upper.decls[2].u === P.U_AUTO, JSON.stringify([upper.error, upper.decls]));
  const auto = set("flex", "Auto");
  check("flex: Auto is 1 1 auto", auto.error === null && auto.decls[0].v === 1 && auto.decls[1].v === 1 &&
    auto.decls[2].u === P.U_AUTO, JSON.stringify([auto.error, auto.decls]));
  check("flex: (empty) is rejected", set("flex", "").decls.length === 0);
  check("flex: 1 1 nope is rejected", set("flex", "1 1 nope").decls.length === 0);
  const two = set("flex", "2");
  check("flex: 2 is grow 2, shrink 1 and a 0% basis",
    two.decls.length === 3 && two.decls[0].v === 2 && two.decls[1].v === 1 &&
    two.decls[2].v === 0 && two.decls[2].u === P.U_PCT, JSON.stringify(two.decls));
}

// ---------------------------------------------------------------------------
// `flex-flow` resets the longhand it doesn't name

{
  const dirOf = (v: string): number | null => value("flex-direction", v)?.v ?? null;
  const wrapOf = (v: string): number | null => value("flex-wrap", v)?.v ?? null;

  const column = set("flex-flow", "column");
  check("flex-flow: column names only a direction", column.error === null && column.decls.length === 2,
    JSON.stringify([column.error, column.decls]));
  check("  and resets flex-wrap to nowrap",
    column.decls.some((d) => d.p === P.P_FLEX_WRAP && d.v === P.FW_NOWRAP), JSON.stringify(column.decls));
  check("  with the direction it names",
    column.decls.some((d) => d.p === P.P_FLEX_DIRECTION && d.v === dirOf("column")), JSON.stringify(column.decls));

  const wrap = set("flex-flow", "wrap-reverse");
  check("flex-flow: wrap-reverse resets flex-direction to row",
    wrap.error === null && wrap.decls.length === 2 &&
    wrap.decls.some((d) => d.p === P.P_FLEX_DIRECTION && d.v === P.FD_ROW) &&
    wrap.decls.some((d) => d.p === P.P_FLEX_WRAP && d.v === wrapOf("wrap-reverse")), JSON.stringify(wrap.decls));
}

// Both keywords, in either order and however spelled.
{
  const dirColumn = value("flex-direction", "column")!.v;
  const wrapWrap = value("flex-wrap", "wrap")!.v;
  for (const v of ["column wrap", "wrap column", "COLUMN Wrap", "  column\twrap  "]) {
    const r = set("flex-flow", v);
    check(`flex-flow: '${v}' sets both longhands`,
      r.error === null && r.decls.length === 2 &&
      r.decls.some((d) => d.p === P.P_FLEX_DIRECTION && d.v === dirColumn) &&
      r.decls.some((d) => d.p === P.P_FLEX_WRAP && d.v === wrapWrap), JSON.stringify([r.error, r.decls]));
  }
  const reversed = set("flex-flow", "Column-Reverse WRAP-REVERSE");
  check("flex-flow: 'Column-Reverse WRAP-REVERSE' matches both keywords in any case",
    reversed.error === null && reversed.decls.length === 2 &&
    reversed.decls.some((d) => d.p === P.P_FLEX_DIRECTION && d.v === value("flex-direction", "column-reverse")!.v) &&
    reversed.decls.some((d) => d.p === P.P_FLEX_WRAP && d.v === value("flex-wrap", "wrap-reverse")!.v),
    JSON.stringify([reversed.error, reversed.decls]));
}

// Values the grammar doesn't have stay invalid, and a shorthand in a declaration block reaches the
// same decls as it does through compileValue.
{
  for (const v of ["row column", "wrap wrap", "row wrap wrap", "", "nope", "row, wrap"]) {
    check(`flex-flow: '${v}' is rejected`, set("flex-flow", v).decls.length === 0);
  }
  const block = parseDeclarationBlock("flex-flow: column");
  check("a declaration block compiles flex-flow: column to both longhands",
    block.length === 1 && block[0].error === null && block[0].decls.length === 2 &&
    block[0].decls.some((d) => d.p === P.P_FLEX_WRAP), JSON.stringify(block));
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
