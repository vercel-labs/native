// `translate`, `rotate` and `scale` end a component at whitespace outside a function, or at the `)`
// that closes one, so a calc() keeps the spaces inside its own sum: Tailwind's
// `translate: 0 calc(calc(1/2 * 100%) * -1)` centres the search icon and
// `translate: calc(.25rem*5)0` moves the checked switch's thumb. The same calc() works in rotate
// and scale, a scale factor takes a percentage, and an unbalanced or invalid value is refused
// rather than split. Each value reads back as the components its own grammar takes, with the ones
// it only defaults left out (CSS Transforms 2 §5.1).
//   npm test

import { transformProperty } from "../shared/css/properties/transform.ts";
import { individualListCss, listMatrix4, transformRows } from "../shared/css/transforms.ts";
import type { Decl } from "../shared/css/types.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;

// A 100x100 border box: a 50% translate is 50px and 1rem is the root's 16px.
const ctx = { w: 100, h: 100, fontSize: 16, lh: 19, rem: 16, ex: 8, ch: 8, viewportW: 800, viewportH: 600, cqw: 0, cqh: 0 };

/** The diagnostic a property reports, and the matrix of the row it registered. */
function parsed(prop: string, value: string): { err: string | null | undefined; m: number[] | null } {
  const out: Decl[] = [];
  const err = transformProperty(prop, value, out);
  const row = out.length === 0 || out[0].v < 0 ? null : transformRows.row(out[0].v);
  const m = row === null ? null : listMatrix4(row, ctx);
  return { err, m: m === null ? null : Array.from(m) };
}
/** The translate a value resolves to, as x, y and z. */
function moved(prop: string, value: string): number[] | null {
  const { m } = parsed(prop, value);
  return m === null ? null : [m[12], m[13], m[14]];
}

const centred = moved("translate", "0 calc(calc(1/2 * 100%) * -1)");
check("a nested calc() keeps the components apart", centred !== null && near(centred[0], 0) && near(centred[1], -50),
  JSON.stringify(centred));

const thumb = moved("translate", "calc(0.25rem * 5) 0");
check("a calc() in the first component moves 20px along x", thumb !== null && near(thumb[0], 20) && near(thumb[1], 0),
  JSON.stringify(thumb));

const minified = moved("translate", "calc(.25rem*5)0");
check("a component touching the closing ) splits too", minified !== null && near(minified[0], 20) && near(minified[1], 0),
  JSON.stringify(minified));

const mixed = moved("translate", "calc(50% - 10px)");
check("a percentage and a length in one calc() resolve together", mixed !== null && near(mixed[0], 40) && near(mixed[1], 0),
  JSON.stringify(mixed));

const both = moved("translate", "calc(50% - 10px) calc(2rem + 3px)");
check("each axis takes its own calc()", both !== null && near(both[0], 40) && near(both[1], 35), JSON.stringify(both));

const spaced = moved("translate", "10px 20px");
check("components are space-separated", spaced !== null && near(spaced[0], 10) && near(spaced[1], 20), JSON.stringify(spaced));

const commaSpaced = parsed("transform", "translate(10px , 20px)").m;
check("space before a comma still separates the arguments",
  commaSpaced !== null && near(commaSpaced[12], 10) && near(commaSpaced[13], 20), JSON.stringify(commaSpaced));

const three = moved("translate", "10px 20px 30px");
const threeFn = moved("transform", "translate3d(10px, 20px, 30px)");
check("a third component is the 3d form", three !== null && threeFn !== null &&
  near(three[0], 10) && near(three[1], 20) && near(three[2], 30) && near(three[2], threeFn[2]), JSON.stringify(three));

const turn = parsed("rotate", "calc(45deg * 2)").m;
check("rotate: calc(45deg * 2) turns a quarter turn",
  turn !== null && near(turn[0], 0) && near(turn[1], 1) && near(turn[4], -1), JSON.stringify(turn));

const axis = parsed("rotate", "x calc(45deg * 2)").m;
const axisLiteral = parsed("rotate", "x 90deg").m;
check("rotate: x calc(45deg * 2) is rotate: x 90deg",
  axis !== null && axisLiteral !== null && axis.every((n, k) => near(n, axisLiteral[k])), JSON.stringify(axis));

const vector = parsed("rotate", "1 1 0 calc(45deg * 2)").m;
check("a vector axis takes the same calc()", vector !== null && near(vector[0], 0.5) && near(vector[2], -Math.SQRT1_2),
  JSON.stringify(vector));

const vectorLiteral = parsed("rotate", "1 1 0 90deg").m;
check("a vector axis is space-separated, not comma-separated",
  vectorLiteral !== null && near(vectorLiteral[0], 0.5) && near(vectorLiteral[2], -Math.SQRT1_2), JSON.stringify(vectorLiteral));

const factor = parsed("scale", "calc(2)").m;
check("scale: calc(2) scales both axes", factor !== null && near(factor[0], 2) && near(factor[5], 2), JSON.stringify(factor));

const perAxis = parsed("scale", "calc(1.5) calc(2)").m;
check("each scale axis takes its own calc()", perAxis !== null && near(perAxis[0], 1.5) && near(perAxis[5], 2),
  JSON.stringify(perAxis));

const depth = parsed("scale", "2 3 4").m;
check("a third scale component is the 3d form",
  depth !== null && near(depth[0], 2) && near(depth[5], 3) && near(depth[10], 4), JSON.stringify(depth));

// The components a value only defaults are not written back, and a rotation about one cardinal
// axis is that axis's keyword instead of a vector (CSS Transforms 2 §5.1): `translate: 10px 20px
// 0px` reads as "10px 20px", `scale: 2 2 1` as "2", `rotate: 2 0 0 45deg` as "x 45deg", both as
// the declaration wrote it and as the computed style reports it. An identity value keeps one
// component and reads as itself, so only `none` reads as "none".
/** A translate, rotate or scale value as the declaration and as the computed style write it. */
function written(prop: string, value: string): [string, string] {
  const out: Decl[] = [];
  transformProperty(prop, value, out);
  const row = out.length === 0 || out[0].v < 0 ? null : transformRows.row(out[0].v);
  return row === null ? ["none", "none"] : [individualListCss(row), individualListCss(row, ctx)];
}

// prop, value, as written, as computed
const defaults: [string, string, string, string][] = [
  ["translate", "10px 20px 0px", "10px 20px", "10px 20px"],
  ["translate", "100px 0px", "100px", "100px"],
  ["translate", "100px 0px 0px", "100px", "100px"],
  ["translate", "100px 0px 300px", "100px 0px 300px", "100px 0px 300px"],
  ["translate", "100px 0%", "100px 0%", "100px 0%"],
  ["translate", "0", "0px", "0px"],
  ["translate", "0em 0em 100px", "0em 0em 100px", "0px 0px 100px"],
  ["translate", "none", "none", "none"],
  ["scale", "2 2 1", "2", "2"],
  ["scale", "2 3 1", "2 3", "2 3"],
  ["scale", "2 2 2", "2 2 2", "2 2 2"],
  ["scale", "2 2", "2", "2"],
  ["scale", "1", "1", "1"],
  ["scale", "50%", "0.5", "0.5"],
  ["scale", "50% 200% 1", "0.5 2", "0.5 2"],
  ["scale", "none", "none", "none"],
  ["rotate", "2 0 0 45deg", "x 45deg", "x 45deg"],
  ["rotate", "-2 0 0 45deg", "x -45deg", "x -45deg"],
  ["rotate", "0 2 0 45deg", "y 45deg", "y 45deg"],
  ["rotate", "0 0 1 45deg", "45deg", "45deg"],
  ["rotate", "0 0 -1 45deg", "-45deg", "-45deg"],
  ["rotate", "0 0 0 45deg", "0 0 0 45deg", "0 0 0 45deg"],
  ["rotate", "1 1 0 45deg", "1 1 0 45deg", "1 1 0 45deg"],
  ["rotate", "0deg", "0deg", "0deg"],
  ["rotate", "none", "none", "none"],
];
for (const [prop, value, asWritten, asComputed] of defaults) {
  const [w, c] = written(prop, value);
  check(`${prop}: ${value} reads as ${JSON.stringify(asComputed)}`, w === asWritten && c === asComputed,
    `wrote ${JSON.stringify(w)}, computed ${JSON.stringify(c)}`);
}

// A percentage is the scale factor it names, in the property and in the function alike.
const percent = parsed("scale", "calc(50%)").m;
check("scale: calc(50%) halves both axes", percent !== null && near(percent[0], 0.5) && near(percent[5], 0.5),
  JSON.stringify(percent));

// Each percentage is a factor of one on its own, so a calc() that divides or multiplies them works
// them out as factors rather than as plain numbers divided once at the end: `calc(50% / 50%)` is
// one, not 0.01, and `calc(50% * 200%)` is one, not 100.
const divided = parsed("scale", "calc(50% / 50%)").m;
check("scale: calc(50% / 50%) is one", divided !== null && near(divided[0], 1) && near(divided[5], 1),
  JSON.stringify(divided));

const multiplied = parsed("scale", "calc(50% * 200%)").m;
check("scale: calc(50% * 200%) is one", multiplied !== null && near(multiplied[0], 1) && near(multiplied[5], 1),
  JSON.stringify(multiplied));

const [dividedText] = written("scale", "calc(50% / 50%)");
check("scale: calc(50% / 50%) reads back as 1", dividedText === "1", JSON.stringify(dividedText));

// A value that balances but still carries a separator the property doesn't take, or a second
// function hidden behind a stray `)`, is refused whole: `translate: 10px) scale(2` must not become
// a two-function list, and `translate(10px,, 20px)` has no argument between its commas.
const refused: [string, string[]][] = [
  ["translate", [
    "calc(10px", "10px)", "calc(10px + )", "calc() 10px", "10px calc(10px",
    "10px) scale(2", "10px) translate(20px", "10px, 20px", "0calc(10px)", "10px 20px 30px 40px",
  ]],
  ["rotate", ["45deg) scale(2", "x 45deg) scale(2", "1, 0, 0, 90deg", "45deg 90deg"]],
  ["scale", ["2) rotate(45deg", "2, 3", "calc(10px)", "calc(1px * 100%)", "calc(infinity)"]],
  ["transform", [
    "translate(10px,, 20px)", "translate(,10px)", "translate(10px,)", "translate(10px,,20px)",
    "translate(10px , , 20px)", "translate(10px , )",
  ]],
];
for (const [prop, values] of refused) {
  for (const value of values) {
    const { err, m } = parsed(prop, value);
    check(`${prop}: ${value} is refused`, typeof err === "string" && m === null, `${String(err)} ${JSON.stringify(m)}`);
  }
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
