// A selector's state bits have to cover every part of it that decides the match, not just the
// states its own compound names: the `of S` filter of :nth-child(An+B of S) is a selector list
// each sibling is matched against (Selectors 4 §4.3), and :not(body :focus) matches a complex
// selector against the element (§14.3.1). A :focus there makes the element's match depend on the
// focus, so a focus fixup has to run before the match and the element has to restyle when the
// focus moves.
//   npm test

import { parseSelector, compoundStates } from "../shared/css/selectors.ts";
import * as P from "../shared/props.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const states = (text: string): number => {
  const list = parseSelector(text);
  return list === null || list.length === 0 ? 0 : compoundStates(list[0]);
};

// The plain forms, as the control: a :focus in the compound itself is already read.
check(":focus is a state of its own", (states("input:focus") & P.S_FOCUS) !== 0, String(states("input:focus")));
check("input.a reads no focus", (states("input.a") & P.S_FOCUS) === 0, String(states("input.a")));

// The `of S` filter of :nth-child(), counting from either end and in a list of its own.
check(":nth-child(1 of :focus) reads the focus", (states("input:nth-child(1 of :focus)") & P.S_FOCUS) !== 0,
  String(states("input:nth-child(1 of :focus)")));
check(":nth-last-child(2 of :focus) reads the focus", (states("input:nth-last-child(2 of :focus)") & P.S_FOCUS) !== 0,
  String(states("input:nth-last-child(2 of :focus)")));
check("a filter list reads every item", (states("li:nth-child(2n of .a, :focus)") & P.S_FOCUS) !== 0,
  String(states("li:nth-child(2n of .a, :focus)")));
check("a :hover filter reads the hover", (states("li:nth-child(2n of :hover)") & P.S_HOVER) !== 0,
  String(states("li:nth-child(2n of :hover)")));
check("a filter without a state reads none", (states("li:nth-child(2n of .a)") & (P.S_FOCUS | P.S_HOVER)) === 0,
  String(states("li:nth-child(2n of .a)")));

// A :not() argument that is a complex selector, which is kept as text rather than as a compound.
check(":not(body :focus) reads the focus", (states("input:not(body :focus)") & P.S_FOCUS) !== 0,
  String(states("input:not(body :focus)")));
check(":not(body :focus) reads :focus-within too", (states("input:not(body :focus-within)") & P.S_FOCUS_WITHIN) !== 0,
  String(states("input:not(body :focus-within)")));
check("a compound :not() still reads the focus", (states("input:not(:focus)") & P.S_FOCUS) !== 0,
  String(states("input:not(:focus)")));

// The chain's compounds are scanned the same way, form for form.
const chained = (text: string): number => {
  const list = parseSelector(text);
  return list === null || list.length === 0 ? 0 : list[0].chain.reduce((s, l) => s | compoundStates(l), 0);
};
check("a chain's of S filter reads the focus", (chained("body :nth-child(1 of :focus) input") & P.S_FOCUS) !== 0,
  String(chained("body :nth-child(1 of :focus) input")));
check("a chain's complex :not() reads the focus", (chained(":not(body :focus) input") & P.S_FOCUS) !== 0,
  String(chained(":not(body :focus) input")));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
