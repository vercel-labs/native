// CSS Counter Styles 3: an `@counter-style` row keeps every `additive-symbols` pair and `range`
// entry through encode/decode (even a symbol that holds a row delimiter), `range` takes
// space-separated bounds (CSS tokens, not any Unicode space) and an explicit `auto`, the last
// valid declaration is the recorded one, a CSSOM setter ignores an invalid value, `system` starts
// as symbolic, and a declaration is only split on a `;` that stands outside a string or an escape.
//   npm test   (or: node tests/suite.ts counter-styles)

import {
  BUILTIN_STYLES, SET_RANGE, decodeCounterStyle, encodeCounterStyle, formatCounter, parseCounterStyle,
  resolveCounterStyle, setCounterDescriptor,
} from "../shared/css/counter-styles.ts";
import type { CounterStyleSpec } from "../shared/css/counter-styles.ts";
import { Diagnostics } from "../compiler/diagnostics.ts";
import { parseCss } from "../compiler/css/parse.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** The row a style is read back as, which is what the runtime sees. */
function row(name: string, body: string): CounterStyleSpec {
  const parsed = parseCounterStyle(name, body);
  if (typeof parsed === "string") throw new Error(`${name}: ${parsed}`);
  const decoded = decodeCounterStyle(encodeCounterStyle(parsed));
  if (decoded === null) throw new Error(`${name}: row did not decode`);
  return decoded;
}

const lookup = (name: string): CounterStyleSpec | null =>
  BUILTIN_STYLES.find((b) => b.name === name) ?? null;

/** The row a style is read back as, or null when the rule is not a style at all. */
function tryRow(name: string, body: string): CounterStyleSpec | null {
  const parsed = parseCounterStyle(name, body);
  return typeof parsed === "string" ? null : decodeCounterStyle(encodeCounterStyle(parsed));
}

// --- additive pairs: the second pair must not be read as the next field of the row
const roman = row("roman", 'system: additive; additive-symbols: 10 X, 5 V, 1 I; suffix: ") ";');
check("every additive pair survives the row",
  JSON.stringify(roman.additive) === JSON.stringify([
    { value: 10, symbol: "X" }, { value: 5, symbol: "V" }, { value: 1, symbol: "I" },
  ]), JSON.stringify(roman.additive));
check("the fields after additive-symbols survive it too",
  roman.system === "additive" && roman.suffix === ") " && roman.fallback === "decimal" &&
  roman.padWidth === 0 && roman.padSymbol === "" && roman.set === 133,
  JSON.stringify(roman));

// A decoded symbol can hold any character, including the row's own delimiters.
const escaped = row("escaped", 'system: additive; additive-symbols: 10 X, 5 "A\\5 B", 1 "C\\3 D";');
check("a symbol holding a row delimiter survives beside the other pairs",
  JSON.stringify(escaped.additive) === JSON.stringify([
    { value: 10, symbol: "X" }, { value: 5, symbol: "A\u0005B" }, { value: 1, symbol: "C\u0003D" },
  ]), JSON.stringify(escaped.additive));
check("a symbol holding a row delimiter is not split or read as a weight",
  escaped.additive.every((a) => Number.isFinite(a.value)) && escaped.system === "additive" &&
  escaped.set === 5, JSON.stringify(escaped));

// --- range: CSS writes the two bounds space-separated
const ranged = row("ranged", "system: cyclic; symbols: A B; range: 1 5, 10 20;");
check("both space-separated ranges parse",
  JSON.stringify(ranged.ranges) === "[[1,5],[10,20]]", JSON.stringify(ranged.ranges));
check("a range the style does not cover falls back",
  formatCounter(ranged, 3, lookup) === "A" && formatCounter(ranged, 6, lookup) === "6",
  `${formatCounter(ranged, 3, lookup)} / ${formatCounter(ranged, 6, lookup)}`);

const bounds = row("bounds", "system: cyclic; symbols: A B; range: infinite -3, -1 2, 4 4, 11 infinite;");
check("`infinite` is the open end of the bound it stands for",
  bounds.ranges.length === 4 && bounds.ranges[0][0] === -Infinity && bounds.ranges[0][1] === -3 &&
  bounds.ranges[1][0] === -1 && bounds.ranges[1][1] === 2 && bounds.ranges[2][0] === 4 &&
  bounds.ranges[2][1] === 4 && bounds.ranges[3][0] === 11 && bounds.ranges[3][1] === Infinity,
  JSON.stringify(bounds.ranges.map((r) => r.map(String))));

// A reversed pair, or a single bound, is not the descriptor's grammar; `to` is not either.
for (const value of ["0 -1", "1", "1 to 5"]) {
  const bad = row("bad", `system: cyclic; symbols: A B; range: ${value};`);
  check(`range '${value}' is dropped`,
    bad.ranges.length === 0 && (bad.set & SET_RANGE) === 0, JSON.stringify(bad.ranges));
}
// `infinite` is bare: it takes no sign. An empty comma entry is a malformed entry, not padding.
for (const value of ["+infinite 1", "0 1,", "1 2,, 3 4"]) {
  const bad = row("bad", `system: cyclic; symbols: A B; range: ${value};`);
  check(`range '${value}' is dropped`,
    bad.ranges.length === 0 && (bad.set & SET_RANGE) === 0, JSON.stringify(bad.ranges));
}

// `auto` is a valid explicit value: a later declaration wins over an earlier one.
const autoAfter = row("auto-after", "system: cyclic; symbols: A B; range: 1 2; range: auto;");
check("a later `range: auto` clears an earlier range",
  autoAfter.ranges.length === 0 && (autoAfter.set & SET_RANGE) !== 0,
  JSON.stringify(autoAfter.ranges));
check("`range: auto` with no earlier range covers everything",
  formatCounter(autoAfter, 9, lookup) === "A", formatCounter(autoAfter, 9, lookup));
const base = row("range-base", "system: cyclic; symbols: A B; range: 1 2;");
const derived = row("range-derived", "system: extends range-base; range: auto;");
const withBase = resolveCounterStyle(derived, (name) => (name === "range-base" ? base : lookup(name)));
check("`extends` with `range: auto` overrides the base range",
  withBase !== null && withBase.ranges.length === 0 && formatCounter(withBase, 3, lookup) === "A",
  JSON.stringify(withBase === null ? null : withBase.ranges));

// `range: auto` on a style that extends a complex predefined style is that style's defined range
// (§3.5), so a value past it drops to the base's fallback instead of overrunning the pairs.
const informal = row("informal", "system: extends japanese-informal; range: auto;");
const withInformal = resolveCounterStyle(informal, lookup);
check("`range: auto` extending a complex predefined style keeps its defined range",
  withInformal !== null && JSON.stringify(withInformal.ranges) === "[[-9999,9999]]",
  JSON.stringify(withInformal === null ? null : withInformal.ranges));
check("a value past a complex predefined style's range falls back",
  withInformal !== null && formatCounter(withInformal, 10000, lookup) === "一〇〇〇〇",
  JSON.stringify(withInformal === null ? null : formatCounter(withInformal, 10000, lookup)));
check("a value inside a complex predefined style's range keeps the base's pairs",
  withInformal !== null && formatCounter(withInformal, 9999, lookup) === "九千九百九十九" &&
  formatCounter(withInformal, 11, lookup) === "十一",
  JSON.stringify(withInformal === null ? null : formatCounter(withInformal, 9999, lookup)));

// --- system: the initial value is symbolic, so a symbols-only rule repeats them
const defsys = row("defsys", "symbols: A B;");
check("system defaults to symbolic", defsys.system === "symbolic", defsys.system);
check("a style with no system repeats its symbols",
  formatCounter(defsys, 1, lookup) === "A" && formatCounter(defsys, 2, lookup) === "B" &&
  formatCounter(defsys, 3, lookup) === "AA",
  [1, 2, 3].map((v) => formatCounter(defsys, v, lookup)).join(" "));
check("a style with no system and no symbols is not a style",
  typeof parseCounterStyle("none", "") === "string");

// --- declarations: a `;` inside a string does not end the declaration
const semi = tryRow("semi", 'system: cyclic; symbols: ";" "!";');
check("a quoted ';' stays inside its symbol",
  semi !== null && JSON.stringify(semi.symbols) === JSON.stringify([";", "!"]) &&
  semi.system === "cyclic", JSON.stringify(semi));
const quoted = tryRow("quoted", 'system: cyclic; symbols: X; prefix: "a;b"; suffix: "; ";');
check("a quoted ';' stays inside a prefix and a suffix",
  quoted !== null && quoted.prefix === "a;b" && quoted.suffix === "; ",
  JSON.stringify(quoted === null ? null : [quoted.prefix, quoted.suffix]));

// --- range tokens: CSS whitespace separates the bounds, and an escaped keyword is still the keyword
const nbsp = row("nbsp", "system: cyclic; symbols: A B; range: 1\u00a02;");
check("a no-break space does not separate range bounds",
  nbsp.ranges.length === 0 && (nbsp.set & SET_RANGE) === 0, JSON.stringify(nbsp.ranges));
const tabbed = row("tabbed", "system: cyclic; symbols: A B; range: 1\t2,\n3 4;");
check("a tab and a newline are CSS whitespace between bounds",
  JSON.stringify(tabbed.ranges) === "[[1,2],[3,4]]", JSON.stringify(tabbed.ranges));
const escInf = row("esc-inf", "system: cyclic; symbols: A B; range: \\69 nfinite 2;");
check("an escaped `infinite` is a range bound",
  escInf.ranges.length === 1 && escInf.ranges[0][0] === -Infinity && escInf.ranges[0][1] === 2,
  JSON.stringify(escInf.ranges.map((r) => r.map(String))));
for (const value of ["1px 2", "1 2 3", "1, 2"]) {
  const bad = row("bad", `system: cyclic; symbols: A B; range: ${value};`);
  check(`range '${value}' is dropped`,
    bad.ranges.length === 0 && (bad.set & SET_RANGE) === 0, JSON.stringify(bad.ranges));
}

// --- recorded descriptors: the last valid declaration is the one CSSOM reports
function recorded(body: string): { prop: string; text: string }[] {
  const seen: { prop: string; text: string }[] = [];
  if (typeof parseCounterStyle("rec", body, undefined, seen) === "string") throw new Error(body);
  return seen;
}
const rangeText = (d: { prop: string; text: string }[] | null): string | null =>
  d === null ? null : d.find((x) => x.prop === "range")?.text ?? "auto";
check("a later `range: auto` is the recorded range",
  rangeText(recorded("system: cyclic; symbols: A B; range: 1 2; range: auto;")) === "auto" &&
  recorded("system: cyclic; symbols: A B; range: 1 2; range: auto;").filter((d) => d.prop === "range").length === 1,
  JSON.stringify(recorded("system: cyclic; symbols: A B; range: 1 2; range: auto;")));
check("a later range is the recorded range",
  rangeText(recorded("system: cyclic; symbols: A B; range: 1 2; range: 3 4;")) === "3 4",
  JSON.stringify(recorded("system: cyclic; symbols: A B; range: 1 2; range: 3 4;")));
check("an invalid later range keeps the earlier recorded one",
  rangeText(recorded("system: cyclic; symbols: A B; range: 1 2; range: 1 2,;")) === "1 2");

// --- a repeated `additive-symbols` replaces the pairs it overrides, so the row, the format and
// the recorded descriptor all carry the same pairs
const replaced = row("replaced", "system: additive; additive-symbols: 10 X; additive-symbols: 1 I;");
check("a later additive-symbols replaces the earlier pairs",
  JSON.stringify(replaced.additive) === JSON.stringify([{ value: 1, symbol: "I" }]),
  JSON.stringify(replaced.additive));
check("a style formats with the additive pairs that replaced the earlier ones",
  formatCounter(replaced, 11, lookup) === "IIIIIIIIIII" && formatCounter(replaced, 10, lookup) === "IIIIIIIIII",
  `${formatCounter(replaced, 11, lookup)} / ${formatCounter(replaced, 10, lookup)}`);
const additiveText = (d: { prop: string; text: string }[]): string | null =>
  d.find((x) => x.prop === "additive-symbols")?.text ?? null;
// What a CSSOM read reports and what the row carries must be the same pairs, for the same rule.
const repeatedBody = "system: additive; additive-symbols: 10 X; additive-symbols: 1 I;";
const repeatedText = additiveText(recorded(repeatedBody)) ?? "";
const fromText = row("replaced", `system: additive; additive-symbols: ${repeatedText};`);
check("the recorded additive-symbols names the pairs the row carries",
  repeatedText === "1 I" &&
  JSON.stringify(fromText.additive) === JSON.stringify(replaced.additive) &&
  formatCounter(fromText, 11, lookup) === formatCounter(replaced, 11, lookup),
  `${repeatedText}: ${JSON.stringify(fromText.additive)} vs ${JSON.stringify(replaced.additive)}`);
check("an unreadable later additive-symbols keeps the earlier pairs and its recorded text",
  JSON.stringify(row("kept", "system: additive; additive-symbols: 10 X; additive-symbols: 1X;").additive) ===
    JSON.stringify([{ value: 10, symbol: "X" }]) &&
  additiveText(recorded("system: additive; additive-symbols: 10 X; additive-symbols: 1X;")) === "10 X");

// One unreadable entry makes the whole value invalid (§3.2: an invalid descriptor is dropped), so
// a value that is part readable is not partly applied over a valid earlier declaration.
const mixedBody =
  "system: additive; additive-symbols: 10 X, 5 V, 1 I; additive-symbols: 10 Y, 5V;";
const mixed = row("mixed", mixedBody);
check("a later additive-symbols with one bad entry keeps every earlier pair",
  JSON.stringify(mixed.additive) === JSON.stringify([
    { value: 10, symbol: "X" }, { value: 5, symbol: "V" }, { value: 1, symbol: "I" },
  ]), JSON.stringify(mixed.additive));
check("a style still formats with the pairs a mixed value left alone",
  formatCounter(mixed, 11, lookup) === "XI" && formatCounter(mixed, 6, lookup) === "VI",
  `${formatCounter(mixed, 11, lookup)} / ${formatCounter(mixed, 6, lookup)}`);
check("a mixed value is not the recorded additive-symbols",
  additiveText(recorded(mixedBody)) === "10 X, 5 V, 1 I", String(additiveText(recorded(mixedBody))));
check("a bad entry before a readable one is not partly applied either",
  JSON.stringify(
    row("mixed2", "system: additive; additive-symbols: 10 X, 1 I; additive-symbols: 5V, 10 Y;").additive,
  ) === JSON.stringify([{ value: 10, symbol: "X" }, { value: 1, symbol: "I" }]));

// --- CSSOM setters: an invalid value leaves the previous one in place
const base0 = recorded("system: cyclic; symbols: A B;");
const set12 = setCounterDescriptor("rec", base0, "range", "1 2");
check("setting a valid range records it", rangeText(set12) === "1 2", JSON.stringify(set12));
check("setting a malformed range is ignored",
  set12 !== null && setCounterDescriptor("rec", set12, "range", "1 2,") === null);
check("setting a range with a no-break space is ignored",
  set12 !== null && setCounterDescriptor("rec", set12, "range", "3\u00a04") === null);
check("setting `range` to auto replaces the previous range",
  set12 !== null && rangeText(setCounterDescriptor("rec", set12, "range", "auto")) === "auto");
check("setting an empty range removes it",
  set12 !== null && rangeText(setCounterDescriptor("rec", set12, "range", "")) === "auto");
check("a value that smuggles another declaration is ignored",
  setCounterDescriptor("rec", base0, "suffix", '"!"; system: fixed') === null);
const add0 = recorded("system: additive; additive-symbols: 10 X, 1 I;");
check("setting a partly unreadable additive-symbols is ignored",
  setCounterDescriptor("rec", add0, "additive-symbols", "10 Y, 5V") === null);
check("setting a readable additive-symbols records it",
  additiveText(setCounterDescriptor("rec", add0, "additive-symbols", "10 Y, 5 V") ?? []) ===
    "10 Y, 5 V");

// --- escapes: an escaped `(` outside a string is a symbol, not the start of a function, so the
// compiler must still end the declaration at the `;` after it.
const escapedRows: string[] = [];
const escapedDiags = new Diagnostics();
parseCss(
  '@counter-style demo { system: cyclic; symbols: \\(; suffix: "!"; }',
  "escaped.css", escapedDiags, "author", undefined, undefined, null, null, undefined,
  { style: (encoded: string) => { escapedRows.push(encoded); }, name: () => 0 },
);
const escapedRow = escapedRows.length === 1 ? decodeCounterStyle(escapedRows[0]) : null;
check("an escaped `(` does not swallow the declarations after it",
  escapedRow !== null && JSON.stringify(escapedRow.symbols) === JSON.stringify(["("]) &&
  escapedRow.suffix === "!", JSON.stringify(escapedRow));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
