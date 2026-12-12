// A selector is split into compounds and into a list at the escapes it carries, not inside one:
// an escape is a backslash and 1-6 hex digits with one optional whitespace after them, or a
// backslash and any other character (CSS Syntax 3 §4.3.7), so the whitespace that ends a hex
// escape separates nothing and "#\30 00" names the id "000".
//   npm test

import { parseSelector, splitTopLevel } from "../shared/css/selectors.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const one = (text: string) => {
  const list = parseSelector(text, true);
  return list === null || list.length === 0 ? null : list[0];
};
const id = (text: string): string => {
  const s = one(text);
  return s === null || s.id === null ? "<none>" : s.id;
};

// A hex escape's terminating whitespace belongs to the escape: the id is "000", one compound,
// and the escape covers it rather than becoming a descendant combinator.
const zero = one("#\\30 00");
check("\\30 00 names one compound", zero !== null && zero.id === "000" && zero.tag === null, JSON.stringify(zero?.id));
check("\\30 00 has no descendant", zero !== null && zero.chain.length === 0, String(zero?.chain.length));
check("\\30 00 and a real descendant", (() => {
  const s = one("#\\30 00 b");
  return s !== null && s.chain.length === 1 && s.id === null;
})(), String(one("#\\30 00 b")?.chain.length));
check("a class escape keeps its digits", (() => {
  const s = one(".\\31 23");
  return s !== null && s.classes.length === 1 && s.classes[0] === "123";
})());
check("a six-digit escape ends the id", id("#\\000030 x") === "0x", id("#\\000030 x"));
check("an escape at the end of the text", id("#\\30") === "0", id("#\\30"));
check("a non-hex escape names its character", id("#a\\:b") === "a:b", id("#a\\:b"));

// A comma inside an escape is part of the compound, not the separator of the list.
check("an escaped comma does not split the list", (() => {
  const parts = splitTopLevel("#\\2c x, #b", ",");
  return parts.length === 2 && parts[0] === "#\\2c x";
})(), JSON.stringify(splitTopLevel("#\\2c x, #b", ",")));
check("an escaped comma names the id \",x\"", id("#\\2c x") === ",x", id("#\\2c x"));
check("splitTopLevel keeps a hex escape whole", splitTopLevel("#\\30 00, #b", ",")[0] === "#\\30 00",
  JSON.stringify(splitTopLevel("#\\30 00, #b", ",")));

// The escape holds in an argument, in an attribute value, and in a nested argument's list.
check(":is() keeps an escaped numeric id", (() => {
  const list = parseSelector(":is(#\\30 00, .a)", true);
  return list !== null && list.length === 2 && list[0].id === "000" && list[1].classes[0] === "a";
})());
check("an attribute value keeps an escaped bracket", (() => {
  const s = one("[data-x=\\5d]");
  return s !== null && s.attrs.length === 1;
})());
check(":not() keeps an escaped numeric id", (() => {
  const s = one(":not(#\\30 00)");
  return s !== null && s.nots.length === 1 && s.nots[0].id === "000";
})(), JSON.stringify(one(":not(#\\30 00)")?.nots.map((n) => n.id)));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
