// Name-defining at-rules in cascade layers: a `@keyframes` or `@property` rule competes with every
// other rule that defines the same name, and the definition in the highest-priority layer wins.
// Unlayered rules are the implicit last layer, so they beat every explicit one; a layer declared
// later beats an earlier one; and within one priority the last rule wins. A second `@keyframes` of
// a name replaces the first whole rather than adding blocks to it (CSS Cascade 5, §6.4; CSS
// Properties and Values 1, §2.1).
//   npm test

import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compileFrontEnd } from "../compiler/build.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

interface Tables {
  animNames: string[];
  animKeyframes: number[][];
  propertyNames: string[];
  propertyInitials: string[];
  propertyRuleNames: string[];
  propertyRuleInitials: string[];
  propertyRulePlaces: number[][];
  propertyRuleMedia: string[];
  keyframeRules: number[][];
  keyframeRuleMedia: string[];
}

/** Compiles a page whose only style sheet is `css` and returns the tables the build wrote. */
function tablesOf(css: string): Tables {
  const dir = mkdtempSync(join(tmpdir(), "native-layered-at-rules-"));
  writeFileSync(join(dir, "index.html"),
    `<!doctype html><html><head><style>${css}</style></head><body><div id="t"></div></body></html>`);
  const fe = compileFrontEnd(dir);
  return fe.app.tables as unknown as Tables;
}

/**
 * The blocks of one `@keyframes` name as the animation table holds them, `offset:opacity` each:
 * every case below declares only opacity, so a name that kept two definitions shows both blocks.
 */
function blocksOf(css: string, name: string): string[] {
  const tables = tablesOf(css);
  const id = tables.animNames.indexOf(name);
  if (id < 0) return [];
  const out: string[] = [];
  for (const row of tables.animKeyframes) {
    if (row.length < 2 || row[0] !== id) continue;
    // A definition with no block is a single row [name id, -1].
    out.push(row.length < 5 ? `${row[1]}` : `${row[1]}:${row[3]}`);
  }
  return out;
}

/** The `@property` registrations as `name initial-value`, in table order: one entry per name. */
function registrationsOf(css: string): string[] {
  const tables = tablesOf(css);
  const out: string[] = [];
  for (let i = 0; i < tables.propertyNames.length; i++) {
    out.push(`${tables.propertyNames[i]} ${tables.propertyInitials[i]}`);
  }
  return out;
}

function same(name: string, got: string[], want: string[]): void {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  check(name, a === b, `got ${a}, want ${b}`);
}

// --- @keyframes -------------------------------------------------------------

same("unlayered @keyframes beats a layered one written later",
  blocksOf(`
@layer base { @keyframes k { from { opacity: 0.25; } } }
@keyframes k { from { opacity: 0.75; } }`, "k"),
  ["0:0.75"]);

same("the layer the statement names last wins although its rule is written second",
  blocksOf(`
@layer override, base;
@layer override { @keyframes k { from { opacity: 0.75; } } }
@layer base { @keyframes k { from { opacity: 0.25; } } }`, "k"),
  ["0:0.25"]);

same("a higher-priority layer's rule wins although a lower layer's rule is written after it",
  blocksOf(`
@layer reset, theme;
@layer theme { @keyframes k { from { opacity: 0.75; } } }
@layer reset { @keyframes k { from { opacity: 0.25; } } }`, "k"),
  ["0:0.75"]);

same("a @layer statement fixes the order the layer names meet it in",
  blocksOf(`
@layer framework, override;
@layer framework { @keyframes k { to { opacity: 0.25; } } }
@layer override { @keyframes k { to { opacity: 0.75; } } }`, "k"),
  ["1:0.75"]);

same("a second @keyframes of one name replaces the first instead of adding to it",
  blocksOf(`
@keyframes k { from { opacity: 0.25; } to { opacity: 0.5; } }
@keyframes k { 50% { opacity: 0.75; } }`, "k"),
  ["0.5:0.75"]);

same("a later layer of a name replaces its earlier definition whole",
  blocksOf(`
@layer a { @keyframes k { from { opacity: 0.25; } to { opacity: 0.5; } } }
@layer b { @keyframes k { 50% { opacity: 0.75; } } }`, "k"),
  ["0.5:0.75"]);

same("a later anonymous layer beats an earlier one",
  blocksOf(`
@layer { @keyframes k { from { opacity: 0.25; } } }
@layer { @keyframes k { from { opacity: 0.75; } } }`, "k"),
  ["0:0.75"]);

same("an empty @keyframes in the winning layer replaces a lower layer's blocks",
  blocksOf(`
@layer base { @keyframes k { from { opacity: 0.25; } } }
@layer override { @keyframes k { } }
@layer base, override;`, "k"),
  ["-1"]);

same("the last unlayered @keyframes of a name wins",
  blocksOf(`
@keyframes k { from { opacity: 0.25; } }
@keyframes k { from { opacity: 0.75; } }`, "k"),
  ["0:0.75"]);

// --- @property --------------------------------------------------------------

same("unlayered @property beats a layered registration written later",
  registrationsOf(`
@property --x { syntax: "<length>"; inherits: false; initial-value: 1px; }
@layer base { @property --x { syntax: "<length>"; inherits: false; initial-value: 2px; } }`),
  ["--x 1px"]);

same("the layer the statement names last registers although its rule is written second",
  registrationsOf(`
@layer override, base;
@layer override { @property --x { syntax: "<length>"; inherits: false; initial-value: 1px; } }
@layer base { @property --x { syntax: "<length>"; inherits: false; initial-value: 2px; } }`),
  ["--x 2px"]);

same("a higher-priority layer's registration wins although a lower layer's rule is written after it",
  registrationsOf(`
@layer reset, theme;
@layer theme { @property --x { syntax: "<length>"; inherits: false; initial-value: 1px; } }
@layer reset { @property --x { syntax: "<length>"; inherits: false; initial-value: 2px; } }`),
  ["--x 1px"]);

same("a second @property in one layer takes the name over, and the name stays one entry",
  registrationsOf(`
@layer base { @property --x { syntax: "<length>"; inherits: false; initial-value: 1px; } }
@layer base { @property --x { syntax: "<length>"; inherits: false; initial-value: 2px; } }`),
  ["--x 2px"]);

same("each name keeps its own winning registration",
  registrationsOf(`
@property --kept { syntax: "<length>"; inherits: false; initial-value: 1px; }
@layer base { @property --kept { syntax: "<length>"; inherits: false; initial-value: 2px; } }
@layer base { @property --lost { syntax: "<length>"; inherits: false; initial-value: 3px; } }
@property --lost { syntax: "<length>"; inherits: false; initial-value: 4px; }`),
  ["--kept 1px", "--lost 4px"]);

// --- The rules the runtime settles names from ---------------------------------

// Every rule is listed, the losers too, since a winner whose sheet stops applying (disabled, its
// media failing) hands the name back to them, and a runtime sheet's rule competes with all of them.
{
  const tables = tablesOf(`
@layer base, top;
@layer top { @property --x { syntax: "<length>"; inherits: false; initial-value: 1px; } }
@media (min-width: 9999px) { @layer base { @property --x { syntax: "<length>"; inherits: false; initial-value: 2px; } } }`);
  const rules: string[] = [];
  for (let i = 0; i < tables.propertyRuleNames.length; i++) {
    const [sheet, layer, ordinal] = tables.propertyRulePlaces[i];
    rules.push(`${tables.propertyRuleNames[i]} ${tables.propertyRuleInitials[i]} sheet=${sheet} layer=${layer} ordinal=${ordinal} media=${tables.propertyRuleMedia[i]}`);
  }
  same("every @property rule is listed with its sheet, layer, ordinal and condition", rules, [
    "--x 1px sheet=0 layer=1 ordinal=0 media=",
    "--x 2px sheet=0 layer=0 ordinal=1 media=(min-width: 9999px)",
  ]);
}
{
  const tables = tablesOf(`
@layer base, top;
@layer top { @keyframes k { from { opacity: 0.75; } } }
@layer base { @keyframes k { to { opacity: 0.25; } } }`);
  const id = tables.animNames.indexOf("k");
  // [name id, sheet, layer, ordinal, winner, ...]: the winner's blocks are in the engine's table,
  // and a loser carries its own, each as [length, offset, property, value, unit, ...].
  const rows = tables.keyframeRules.map((r) => r.slice(0, 5).join(",") + (r.length > 5 ? ` +${r[5]}@${r[6]}:${r[8]}` : ""));
  same("every @keyframes rule is listed, a loser with its blocks", rows, [
    `${id},0,1,0,1`,
    `${id},0,0,1,0 +4@1:0.25`,
  ]);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
