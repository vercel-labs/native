// CSS Syntax 3 §4.3.3 consumes the "%" into the percentage token, so `translate:100%0` has
// two components: 100% and 0.
//   node tests/percent-token-split.ts

import { transformProperty } from "../shared/css/properties/transform.ts";
import { fontShorthand, splitValue } from "../shared/css/fonts.ts";
import { listMatrix4, transformRows } from "../shared/css/transforms.ts";
import * as P from "../shared/props.ts";
import type { Decl, FontContext } from "../shared/css/types.ts";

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
/** A split, as the JSON of its parts, so a failure prints both shapes. */
const split = (value: string): string => JSON.stringify(splitValue(value));

// The token boundary itself, for the values a minifier writes.
const splitCases: [string, string][] = [
  ["100%0", '["100%","0"]'],
  ["50%50%", '["50%","50%"]'],
  ["-100%0", '["-100%","0"]'],
  ["100%100%", '["100%","100%"]'],
  ["150%150%", '["150%","150%"]'],
  ["100% 0", '["100%","0"]'],
  ["50%-.5px", '["50%","-.5px"]'],
  ["50%+.5px", '["50%","+.5px"]'],
  ["+.5e+2%.5px", '["+.5e+2%",".5px"]'],
  ["50.%0", '["50.%0"]'],
  ["foo1%2", '["foo1%2"]'],
  ["10px20%2", '["10px20%2"]'],
  ["10px20%", '["10px20%"]'],
  ["auto100%", '["auto100%"]'],
  ["calc(100% - 10px)", '["calc(100% - 10px)"]'],
  ["calc(100% - 10px)0", '["calc(100% - 10px)","0"]'],
  ["min(100%,20rem)0", '["min(100%,20rem)","0"]'],
  // The "%" ends a token only where a number's "%" meets a number. The font shorthand writes its
  // size and line-height as one component, and a string is a token of its own however it spells a
  // "%" (CSS Syntax 3 4.3.5), so neither of these takes a split.
  ["80%/1.2 Arial", '["80%/1.2","Arial"]'],
  ["12px \"ACME%Sans\"", '["12px","\\"ACME%Sans\\""]'],
  ["12px \"ACME 100%20\"", '["12px","\\"ACME 100%20\\""]'],
];
for (const [value, want] of splitCases) check(`splitValue: ${value}`, split(value) === want, split(value));

// `translate: 100%0` moves the box by its own width along x and not at all along y.
const full = moved("translate", "100%0");
check("translate: 100%0 moves a full width", full !== null && near(full[0], 100) && near(full[1], 0), JSON.stringify(full));

const half = moved("translate", "50%50%");
check("each minified percentage lands on its own axis", half !== null && near(half[0], 50) && near(half[1], 50),
  JSON.stringify(half));

const back = moved("translate", "-100%0");
check("a negative percentage keeps its sign", back !== null && near(back[0], -100) && near(back[1], 0), JSON.stringify(back));

for (const offset of ["-.5px", "+.5px"]) {
  const value = `50%${offset}`;
  const axes = moved("translate", value);
  check(`translate: ${value} moves on both axes`,
    axes !== null && near(axes[0], 50) && near(axes[1], parseFloat(offset)), JSON.stringify(axes));
}

const sameAsSpaced = parsed("translate", "100%0");
const spaced = parsed("translate", "100% 0");
check("the minified value is the spaced one",
  sameAsSpaced.m !== null && spaced.m !== null && sameAsSpaced.m.every((n, k) => near(n, spaced.m![k])),
  JSON.stringify([sameAsSpaced.m, spaced.m]));

const touch = moved("translate", "calc(50% - 10px)0");
check("a percentage in a function still keeps its own component", touch !== null && near(touch[0], 40) && near(touch[1], 0),
  JSON.stringify(touch));

// A third component is the plane's depth, and it takes the same minified form.
const three = moved("translate", "10%20%30px");
check("three minified percentages and a length are three components",
  three !== null && near(three[0], 10) && near(three[1], 20) && near(three[2], 30), JSON.stringify(three));

const scaleFold = parsed("scale", "calc(1.5)calc(2)");
check("scale: calc(1.5)calc(2) is two factors", scaleFold.m !== null && near(scaleFold.m[0], 1.5) && near(scaleFold.m[5], 2),
  JSON.stringify(scaleFold.m));

// A font shorthand writes its size and line-height as one component, so a "%" size keeps the
// line-height the value gives it: "80%/1.2" is size 80% and line-height 1.2. A split at the "%"
// left the line-height as "normal" and the family as "/1.2 Arial".
const shorthand: Decl[] = [];
const shorthandErr = fontShorthand("80%/1.2 Arial", shorthand);
const lineHeight = shorthand.find((d) => d.p === P.P_LINE_HEIGHT);
check("font: 80%/1.2 Arial keeps its line-height",
  shorthandErr === null && lineHeight !== undefined && near(lineHeight.v, 1.2) && lineHeight.u === P.U_NONE,
  `${String(shorthandErr)} ${JSON.stringify(shorthand)}`);

// A quoted family is one name, "%" and all: the shorthand hands it on as written, so "ACME%Sans"
// doesn't become the different family "ACME% Sans".
const names: { name: string; quoted: boolean | undefined }[] = [];
const fonts = {
  family(name: string, quoted?: boolean): number { names.push({ name, quoted }); return 7; },
  available: (): boolean => true,
} as unknown as FontContext;
const quoted: Decl[] = [];
const quotedErr = fontShorthand('12px "ACME%Sans", serif', quoted, fonts);
check("font: 12px \"ACME%Sans\", serif keeps the family's name",
  quotedErr === null && names.length === 2 && names[0].name === "acme%sans" && names[0].quoted === true,
  `${String(quotedErr)} ${JSON.stringify(names)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
