// unicode-bidi parses its six keywords, computes to the keyword it was given, does not inherit,
// and starts at normal; the UA sheet gives a <bdi> `unicode-bidi: isolate`. Lines are drawn in
// document order, so the value is kept for the computed style and the CSSOM API rather than
// reordering runs.
//   node tests/unicode-bidi.ts

import { readFileSync } from "node:fs";
import * as P from "../shared/props.ts";
import { compileProperty } from "../shared/css/properties.ts";
import { compileValue } from "../shared/css/declarations.ts";
import { INITIAL_U, INITIAL_V, INHERITS } from "../runtime/initial-values.ts";
import { UA_CSS } from "../compiler/ua.ts";
import type { Decl } from "../shared/css/types.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** The declarations one `unicode-bidi` value compiles to, or the warning it raises. */
function parse(value: string): Decl[] | string {
  const out: Decl[] = [];
  const warning = compileProperty("unicode-bidi", value, out);
  return warning === null ? out : warning;
}

const KINDS: [string, number][] = [
  ["normal", P.UB_NORMAL],
  ["embed", P.UB_EMBED],
  ["isolate", P.UB_ISOLATE],
  ["bidi-override", P.UB_BIDI_OVERRIDE],
  ["isolate-override", P.UB_ISOLATE_OVERRIDE],
  ["plaintext", P.UB_PLAINTEXT],
];

// Every keyword is one declaration of the property, and the computed-value table names it back.
check("the computed-value names list every keyword in id order",
  P.UNICODE_BIDI_NAMES.join(",") === KINDS.map(([name]) => name).join(","),
  P.UNICODE_BIDI_NAMES.join(","));

for (const [name, id] of KINDS) {
  const decls = parse(name);
  check(`'${name}' parses to its keyword`,
    Array.isArray(decls) && decls.length === 1 && decls[0].p === P.P_UNICODE_BIDI &&
    decls[0].v === id && decls[0].u === P.U_NONE,
    Array.isArray(decls) ? JSON.stringify(decls) : decls);
  check(`'${P.UNICODE_BIDI_NAMES[id]}' is the name '${name}' computes to`,
    P.UNICODE_BIDI_NAMES[id] === name, P.UNICODE_BIDI_NAMES[id]);
}

// Keywords are ASCII case-insensitive, as CSS keywords are.
for (const spelling of ["ISOLATE", "Isolate", "Bidi-Override", "PLAINTEXT"]) {
  const decls = parse(spelling);
  const lower = spelling.toLowerCase();
  const id = KINDS.find(([name]) => name === lower)?.[1];
  check(`'${spelling}' parses like '${lower}'`,
    Array.isArray(decls) && decls.length === 1 && decls[0].v === id,
    Array.isArray(decls) ? decls.map((d) => d.v).join(",") : decls);
}

// A value the grammar doesn't have is rejected with the property's own warning.
for (const bad of ["override", "isolated", "isolate plaintext", "none"]) {
  const warning = parse(bad);
  check(`'${bad}' is rejected`, typeof warning === "string" && warning.includes("unicode-bidi"),
    String(warning));
}

// The property slot, its name, and its initial and inherited behavior.
check("the id maps to the CSS name", P.PROPERTY_NAMES[P.P_UNICODE_BIDI] === "unicode-bidi",
  P.PROPERTY_NAMES[P.P_UNICODE_BIDI]);
check("the CSS name maps to the id", P.propertyId("unicode-bidi") === P.P_UNICODE_BIDI,
  String(P.propertyId("unicode-bidi")));
check("it starts at normal", INITIAL_V[P.P_UNICODE_BIDI] === P.UB_NORMAL && INITIAL_U[P.P_UNICODE_BIDI] === P.U_NONE,
  `${INITIAL_V[P.P_UNICODE_BIDI]}/${INITIAL_U[P.P_UNICODE_BIDI]}`);
// unicode-bidi is not inherited (CSS Writing Modes 3 §2.2): an undeclared child starts at `normal`.
check("it does not inherit", INHERITS[P.P_UNICODE_BIDI] === false, String(INHERITS[P.P_UNICODE_BIDI]));

// `inherit` takes the parent's value and `unset` returns `normal`, so both are kept as the CSS-wide
// keyword for the runtime to resolve against the parent and the initial value (see the computed
// test for the values they produce).
for (const keyword of ["inherit", "unset"]) {
  const out: Decl[] = [];
  const warning = compileValue("unicode-bidi", keyword, out);
  check(`'${keyword}' compiles to the property's wide keyword`,
    warning === null && out.length === 1 && out[0].p === -1 && out[0].prop === "unicode-bidi" &&
    out[0].value === keyword,
    warning ?? JSON.stringify(out));
}

// A <bdi> is isolated by the UA sheet, as HTML's rendering section has it.
const bdiRule = /(?:^|\n)\s*bdi\s*\{([^}]*)\}/.exec(UA_CSS);
check("the UA sheet has a bdi rule", bdiRule !== null);
check("the bdi rule sets unicode-bidi: isolate",
  bdiRule !== null && /unicode-bidi\s*:\s*isolate\s*;/.test(bdiRule[1]), bdiRule?.[1].trim());

// The CSSOM reads and writes the value: the property has its camelCase accessor pair, and
// serialization has a case for it (props.ts checks the accessors of every property in turn).
const cssom = readFileSync(new URL("../runtime/cssom.ts", import.meta.url), "utf8");
check("getComputedStyle serializes it as a keyword",
  cssom.includes("case P.P_UNICODE_BIDI: return keyword(P.UNICODE_BIDI_NAMES, v);"));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
