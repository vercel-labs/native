// The `background` shorthand's box keywords with `text` among them: a layer names at most two
// boxes, in any order, and `text` is only ever the clip, so the box beside it is the origin
// alone. The longhand and the -webkit- spelling take `text` too; background-origin does not.
//   node tests/background-shorthand-text.ts

import * as P from "../shared/props.ts";
import { compileProperty } from "../shared/css/properties.ts";
import type { FontContext } from "../shared/css/types.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** Compiles one declaration, recording each list row the declaration writes by its property. */
function compile(prop: string, value: string): { error: string | null; rows: Map<number, number[]> } {
  const rows: number[][] = [];
  const fonts = {
    background(_kind: number, row: number[]): number { rows.push(row.slice()); return rows.length - 1; },
    gradient(): number { return 0; },
    image(): number { return 0; },
  } as unknown as FontContext;
  const out: { p: number; v: number; u: number }[] = [];
  const error = compileProperty(prop, value, out as never, fonts);
  const byProp = new Map<number, number[]>();
  for (const d of out) if (d.u === P.U_LIST) byProp.set(d.p, rows[d.v]);
  return { error, rows: byProp };
}

function boxes(prop: string, value: string): string {
  const r = compile(prop, value);
  if (r.error !== null) return "rejected";
  const origin = r.rows.get(P.P_BACKGROUND_ORIGIN);
  const clip = r.rows.get(P.P_BACKGROUND_CLIP);
  return `origin=${origin === undefined ? "-" : origin.join(",")} clip=${clip === undefined ? "-" : clip.join(",")}`;
}

const B = P.BX_BORDER, PAD = P.BX_PADDING, C = P.BX_CONTENT, T = P.BX_TEXT;
const want = (origin: number[] | null, clip: number[]): string =>
  `origin=${origin === null ? "-" : origin.join(",")} clip=${clip.join(",")}`;

const shorthand: [string, string][] = [
  ["linear-gradient(red, blue) text", want([PAD], [T])],
  ["linear-gradient(red, blue) padding-box text", want([PAD], [T])],
  ["linear-gradient(red, blue) text padding-box", want([PAD], [T])],
  ["linear-gradient(red, blue) content-box text", want([C], [T])],
  ["linear-gradient(red, blue) border-box text", want([B], [T])],
  ["linear-gradient(red, blue) padding-box content-box", want([PAD], [C])],
  ["linear-gradient(red, blue) content-box", want([C], [C])],
  ["linear-gradient(red, blue)", want([PAD], [B])],
  ["linear-gradient(red, blue) text, red padding-box", want([PAD, PAD], [T, PAD])],
];
for (const [value, expected] of shorthand) {
  const got = boxes("background", value);
  check(`background: ${value}`, got === expected, `${got}, expected ${expected}`);
}

const rejected = [
  "linear-gradient(red, blue) text padding-box content-box",
  "linear-gradient(red, blue) padding-box text content-box",
  "linear-gradient(red, blue) padding-box content-box text",
  "linear-gradient(red, blue) padding-box content-box border-box",
  "linear-gradient(red, blue) text text",
  "linear-gradient(red, blue) text padding-box text",
];
for (const value of rejected) {
  check(`background: ${value} is rejected`, compile("background", value).error !== null, boxes("background", value));
}

// The longhands: background-clip and its -webkit- spelling take `text`; background-origin does not.
{
  const r = compile("background-clip", "padding-box, text");
  check("background-clip takes text in a list", r.error === null && r.rows.get(P.P_BACKGROUND_CLIP)?.join(",") === `${PAD},${T}`,
    String(r.error ?? r.rows.get(P.P_BACKGROUND_CLIP)));
  const w = compile("-webkit-background-clip", "text");
  check("-webkit-background-clip sets background-clip", w.error === null && w.rows.get(P.P_BACKGROUND_CLIP)?.join(",") === `${T}`,
    String(w.error ?? w.rows.get(P.P_BACKGROUND_CLIP)));
  check("background-origin rejects text", compile("background-origin", "text").error !== null);
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall passed");
