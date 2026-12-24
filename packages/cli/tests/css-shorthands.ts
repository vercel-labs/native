// The longhands a shorthand sets, as shared/css/shorthands.ts names them: every shorthand the
// value compiler accepts has to name each longhand its own parser writes, or a var() that fails
// to resolve (and a CSS-wide keyword) reaches only some of them.
//   node tests/css-shorthands.ts

import * as P from "../shared/props.ts";
import { extraPropertyNames, longhandIds, shorthandForLonghands } from "../shared/css/shorthands.ts";
import { compileValue } from "../shared/css/declarations.ts";
import type { Decl } from "../shared/css/types.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// A shorthand, the longhands it sets, and a value its parser takes (an empty value skips the
// parse, for the ones that need the sheet's tables to make their rows).
const CASES: [string, number[], string][] = [
  ["grid-column", [P.P_GRID_COLUMN_START, P.P_GRID_COLUMN_END], "1 / span 2"],
  ["grid-row", [P.P_GRID_ROW_START, P.P_GRID_ROW_END], "2"],
  ["grid-area", [P.P_GRID_ROW_START, P.P_GRID_COLUMN_START, P.P_GRID_ROW_END, P.P_GRID_COLUMN_END], "1 / 2"],
  ["font-synthesis", [P.P_FONT_SYNTHESIS_WEIGHT, P.P_FONT_SYNTHESIS_STYLE, P.P_FONT_SYNTHESIS_SMALL_CAPS], "weight style"],
  ["columns", [P.P_COLUMN_WIDTH, P.P_COLUMN_COUNT, P.P_COLUMN_HEIGHT, P.P_COLUMN_WRAP], "2 100px"],
  ["column-rule", [P.P_COLUMN_RULE_WIDTH, P.P_COLUMN_RULE_STYLE, P.P_COLUMN_RULE_COLOR], "1px solid rgb(0, 0, 0)"],
  ["border-image", [P.P_BORDER_IMAGE_SOURCE, P.P_BORDER_IMAGE_SLICE, P.P_BORDER_IMAGE_WIDTH,
    P.P_BORDER_IMAGE_OUTSET, P.P_BORDER_IMAGE_REPEAT], ""],
  ["mask", [P.P_MASK_IMAGE, P.P_MASK_REPEAT, P.P_MASK_POSITION, P.P_MASK_SIZE, P.P_MASK_ORIGIN,
    P.P_MASK_CLIP], ""],
  // The shorthands that were already here, so a new one can't be added by renumbering these.
  ["place-content", [P.P_ALIGN_CONTENT, P.P_JUSTIFY_CONTENT], "center"],
  ["place-items", [P.P_ALIGN_ITEMS, P.P_JUSTIFY_ITEMS], "center legacy"],
  ["margin", [P.P_MARGIN_TOP, P.P_MARGIN_RIGHT, P.P_MARGIN_BOTTOM, P.P_MARGIN_LEFT], "1px 2px"],
  ["list-style", [P.P_LIST_STYLE_TYPE, P.P_LIST_STYLE_POSITION, P.P_LIST_STYLE_IMAGE], "disc inside"],
];

for (const [name, want, value] of CASES) {
  const got = longhandIds(name);
  const same = got !== null && got.length === want.length && want.every((id, i) => got[i] === id);
  check(`${name} names ${want.length} longhand${want.length === 1 ? "" : "s"}`, same, JSON.stringify(got));
  for (const id of want) {
    check(`${name} longhand ${P.PROPERTY_NAMES[id]} is a property id`, id >= 0 && id < P.PROP_COUNT, String(id));
  }
  if (value === "") continue;
  const out: Decl[] = [];
  const err = compileValue(name, value, out);
  check(`'${name}: ${value}' compiles`, err === null, String(err));
  const written = new Set<number>();
  for (const d of out) if (d.p >= 0) written.add(d.p);
  const missing = want.filter((id) => !written.has(id));
  check(`'${name}: ${value}' writes each longhand it names`, missing.length === 0,
    missing.map((id) => P.PROPERTY_NAMES[id]).join(", "));
  // The parser may also write a slot the shorthand keeps beside its longhands (font-synthesis
  // packs its kinds into one), but nothing else.
  const own = P.propertyId(name);
  const extra = [...written].filter((id) => want.indexOf(id) < 0 && id !== own);
  check(`'${name}: ${value}' writes nothing the table doesn't name`, extra.length === 0,
    extra.map((id) => P.PROPERTY_NAMES[id]).join(", "));
}

// A CSS-wide keyword is kept as text for the shorthand, which the runtime resolves once it has
// the longhands in hand, so the parser has to recognize the shorthand.
for (const [name] of CASES) {
  const out: Decl[] = [];
  const err = compileValue(name, "initial", out);
  check(`'${name}: initial' is kept as text`, err === null && out.length === 1 &&
    out[0].prop === name && out[0].value === "initial", JSON.stringify(out));
}

// Names that name no property are no shorthand either: a style declaration answers them with
// nothing, and `in` says no.
for (const name of ["nonsense", "made-up-prop", "--custom", "webkit-flex"]) {
  check(`'${name}' is no property name`, longhandIds(name) === null, JSON.stringify(longhandIds(name)));
}
check("-webkit-flex is a flex spelling the old prefix sets", longhandIds("flex")?.length === 3 &&
  longhandIds("-webkit-flex")?.length === 3);

// --- The registry a declaration's view enumerates beside the property table: every name it holds
// is one a declaration answers for, so a name `in` the view is one of the view's own keys.
for (const name of extraPropertyNames()) {
  check(`'${name}' is a name a declaration answers`, longhandIds(name) !== null, JSON.stringify(longhandIds(name)));
}
check("the registry holds the shorthands that were missing from it",
  extraPropertyNames().indexOf("transition") >= 0 && extraPropertyNames().indexOf("animation") >= 0 &&
  extraPropertyNames().indexOf("aspect-ratio") >= 0 && extraPropertyNames().indexOf("border-spacing") >= 0);
check("the registry holds the spellings of one property",
  extraPropertyNames().indexOf("word-wrap") >= 0 && extraPropertyNames().indexOf("grid-column-gap") >= 0 &&
  extraPropertyNames().indexOf("-webkit-flex") >= 0);

// --- A run of a shorthand's longhands spells that shorthand, and the widest set a run covers is
// found: `border` is not `border-top`, and `grid` is not `grid-template`.
for (const name of ["transition", "animation", "aspect-ratio", "border-spacing", "border", "border-block",
  "border-inline", "border-radius", "background", "grid", "place-content", "text-decoration"]) {
  const ids = longhandIds(name);
  check(`'${name}' is found by the longhands it covers`, ids !== null && shorthandForLonghands(ids) === name,
    ids === null ? "no longhands" : String(shorthandForLonghands(ids)));
}
// A spelling of one property is no run of a shorthand: `word-wrap` must not rename `overflow-wrap`.
check("a one-property spelling is no shorthand run",
  shorthandForLonghands([P.P_OVERFLOW_WRAP]) === null && shorthandForLonghands([P.P_OVERFLOW]) === null);

/** One declaration's compiled values, or the message the parser gave for it. */
function compiled(prop: string, value: string): Decl[] | string {
  const out: Decl[] = [];
  const err = compileValue(prop, value, out);
  return err === null ? out : err;
}

/** Whether one compiled declaration is `p` at `v` in `u`. */
function is(out: Decl[] | string, p: number, v: number, u: number): boolean {
  return typeof out !== "string" && out.length === 1 && out[0].p === p && out[0].v === v && out[0].u === u;
}

// justify-items takes the webkit `legacy` keyword before or after the position it carries
// (CSS Align 3, `legacy && [left | right | center]`), and keeps it in the value's unit.
const LEGACY_VALUES: [string, number][] = [
  ["legacy left", P.A_LEFT],
  ["left legacy", P.A_LEFT],
  ["legacy right", P.A_RIGHT],
  ["right legacy", P.A_RIGHT],
  ["legacy center", P.A_CENTER],
  ["center legacy", P.A_CENTER],
];
for (const [value, v] of LEGACY_VALUES) {
  const out = compiled("justify-items", value);
  check(`justify-items: ${value} keeps the position and the keyword`, is(out, P.P_JUSTIFY_ITEMS, v, P.U_LEGACY),
    typeof out === "string" ? out : JSON.stringify(out));
}
const alone = compiled("justify-items", "legacy");
check("justify-items: legacy alone is the normal position", is(alone, P.P_JUSTIFY_ITEMS, P.A_NORMAL, P.U_LEGACY),
  typeof alone === "string" ? alone : JSON.stringify(alone));
// `legacy` only carries the physical edges, and only justify-items takes it at all.
for (const value of ["legacy start", "start legacy", "legacy flex-start", "legacy stretch",
  "legacy baseline", "legacy left legacy", "safe center legacy"]) {
  check(`justify-items: ${value} is invalid`, typeof compiled("justify-items", value) === "string");
}
for (const value of ["legacy left", "left legacy", "legacy"]) {
  check(`align-items: ${value} is invalid`, typeof compiled("align-items", value) === "string");
}

// place-items hands its second value to justify-items, so a `legacy` pair there is one value,
// written either way round.
for (const [value, v] of [["center legacy left", P.A_LEFT], ["center left legacy", P.A_LEFT],
  ["center legacy right", P.A_RIGHT], ["center right legacy", P.A_RIGHT]] as [string, number][]) {
  const out = compiled("place-items", value);
  const ok = typeof out !== "string" && out.length === 2 &&
    out[0].p === P.P_ALIGN_ITEMS && out[0].v === P.A_CENTER && out[0].u === P.U_NONE &&
    out[1].p === P.P_JUSTIFY_ITEMS && out[1].v === v && out[1].u === P.U_LEGACY;
  check(`place-items: ${value} splits at the position`, ok, typeof out === "string" ? out : JSON.stringify(out));
}
const pair = compiled("place-items", "center legacy");
check("place-items: center legacy leaves justify-items the keyword alone",
  typeof pair !== "string" && pair.length === 2 && pair[0].v === P.A_CENTER &&
  pair[1].p === P.P_JUSTIFY_ITEMS && pair[1].v === P.A_NORMAL && pair[1].u === P.U_LEGACY,
  typeof pair === "string" ? pair : JSON.stringify(pair));
check("place-items: legacy left is invalid", typeof compiled("place-items", "legacy left") === "string");

// font: a spaced size/line-height pair (as CSSOM serializes it) parses like the unspaced one, and a
// slash inside a quoted family name stays part of that name.
function fontNames(value: string): { lh: string; names: string[] } | string {
  const names: string[] = [];
  const fonts = { family: (name: string): number => { names.push(name); return 0; }, available: () => true };
  const out: Decl[] = [];
  const err = compileValue("font", value, out, fonts as any);
  if (err !== null) return err;
  const lh = out.find((d) => d.p === P.P_LINE_HEIGHT);
  return { lh: lh === undefined ? "" : lh.v + "/" + lh.u, names };
}
const spaced = fontNames("bold 12px / 20px serif");
check("font: 12px / 20px sets the line height", typeof spaced !== "string" && spaced.lh === "20/" + P.U_PX,
  JSON.stringify(spaced));
const quoted = fontNames('12px "A / B", serif');
check("font: a slash in a quoted family stays in the name",
  typeof quoted !== "string" && quoted.lh === "0/" + P.U_NORMAL && quoted.names[0].toLowerCase() === "a / b",
  JSON.stringify(quoted));
const both = fontNames("12px / 20px 'A / B'");
check("font: the size pair and a quoted family with a slash both parse",
  typeof both !== "string" && both.lh === "20/" + P.U_PX && both.names[0].toLowerCase() === "a / b", JSON.stringify(both));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
