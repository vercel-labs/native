// Two runtime CSSOM paths a page can reach with a script:
//
//  - A style rule's declaration reads its block without registering it again. The parser
//    registers what a declaration carries — a content item list, a grid track or area list — in
//    the sheet's own tables, so a `length`, `item` or value read that parsed the block every time
//    would append the same registrations over and over.
//  - A compiled sheet whose <style> leaves the document takes its rules out of the cascade, and
//    puts them back when the element returns. A build that gave the page one sheet records no
//    rule's sheet, so that sheet's element stands for all of the page's author rules.
//
// The native host is replaced by a stub of no-op functions, so this runs on any platform.
//   node tests/runtime-rule-entries.ts

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import type { CSSRule } from "../runtime/sheets.ts";

/** The host module's functions, as no-ops: mounting the DOM and reading a block need none of them. */
function stubHost(dir: string): string {
  const source = readFileSync(new URL("../runtime/host.ts", import.meta.url), "utf8");
  const names = [...source.matchAll(/export declare function (\w+)/g)].map((m) => m[1]);
  const file = join(dir, "host-stub.mjs");
  const consts = [...source.matchAll(/^export const (\w+) = ([^;\n]+);/gm)].map((m) => `export const ${m[1]} = ${m[2]};`);
  writeFileSync(file, [...names.map((name) => `export function ${name}() { return 0; }`), ...consts].join("\n"));
  return pathToFileURL(file).href;
}

const dir = mkdtempSync(join(tmpdir(), "native-rule-entries-"));
const hostStub = stubHost(dir);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context) as { url: string };
    if (resolved.url.endsWith("/runtime/host.ts")) return { url: hostStub, shortCircuit: true };
    return resolved;
  },
});

const { tables } = await import("../runtime/style.ts");
const { CSSStyleSheet } = await import("../runtime/sheets.ts");
const { compileApp } = await import("../compiler/compile.ts");
const { Diagnostics } = await import("../compiler/diagnostics.ts");
const { document } = await import("../runtime/dom.ts");
const { mount, frame } = await import("../runtime/app/mount.ts");
const { getComputedStyle } = await import("../runtime/cssom.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// --- A compiled sheet whose element leaves the document. The page has one sheet and a script, so
// the build records the sheet on its node but not on each rule (see compiler/compile.ts).
const appDir = join(dir, "app");
mkdirSync(appDir, { recursive: true });
writeFileSync(join(appDir, "index.html"), `<!doctype html>
<html><head><style>body { margin: 0; } #kid { color: rgb(0, 128, 0); }</style></head>
<body><div id="kid">k</div><script src="app.ts"></script></body></html>`);
writeFileSync(join(appDir, "app.ts"), "const marker: number = 1; void marker;\n");
const diags = new Diagnostics();
const app = compileApp(join(appDir, "index.html"), diags);
if (diags.errorCount > 0) throw new Error(diags.format(false));
mount(app.tables as any);
frame();
const kid = document.getElementById("kid") as any;
const pageStyle = document.querySelector("style") as any;
check("the page's one sheet applies", getComputedStyle(kid).getPropertyValue("color") === "rgb(0, 128, 0)",
  getComputedStyle(kid).getPropertyValue("color"));
pageStyle.remove();
check("its rules leave the cascade with it", getComputedStyle(kid).getPropertyValue("color") === "rgb(0, 0, 0)",
  getComputedStyle(kid).getPropertyValue("color"));
document.head.appendChild(pageStyle);
check("and return when the element does", getComputedStyle(kid).getPropertyValue("color") === "rgb(0, 128, 0)",
  getComputedStyle(kid).getPropertyValue("color"));

// --- A rule's declarations read back without registering them again.
const sheet = new CSSStyleSheet();
sheet.replaceSync("#a::before { content: 'X'; } #a { grid-template-columns: 1fr 2fr !important; }");
const pseudo = sheet.cssRules[0] as CSSRule;
const grid = sheet.cssRules[1] as CSSRule;

// The reads a script makes of one rule: the length, the name at an index, and the value and
// priority of a declaration. Each of them parses the block unless the parse is kept.
function readAll(rule: CSSRule): void {
  rule.style.length;
  rule.style.item(0);
  rule.style.getPropertyValue("content");
  rule.style.getPropertyPriority("content");
}

const start = tables.contentItems.length;
readAll(pseudo);
const afterFirst = tables.contentItems.length;
check("the first read parses the block", afterFirst === start + 1, `${start} -> ${afterFirst}`);
check("a content declaration reads back as written", pseudo.style.getPropertyValue("content") === "'X'",
  pseudo.style.getPropertyValue("content"));
for (let i = 0; i < 5; i++) readAll(pseudo);
check("repeated reads register nothing more", tables.contentItems.length === afterFirst,
  `${afterFirst} -> ${tables.contentItems.length}`);

// A grid declaration the parser keeps: the area and track lists it registers are the sheet's own,
// so a read has to answer from them, and the parse is still kept across reads.
const gridStart = tables.contentItems.length;
for (let i = 0; i < 5; i++) {
  grid.style.length;
  grid.style.getPropertyValue("grid-template-columns");
  grid.style.getPropertyPriority("grid-template-columns");
}
check("a grid rule's priority reads back", grid.style.getPropertyPriority("grid-template-columns") === "important");
check("the grid rule's value reads back", grid.style.getPropertyValue("grid-template-columns") === "1fr 2fr");
check("grid reads register no content items", tables.contentItems.length === gridStart,
  `${gridStart} -> ${tables.contentItems.length}`);

// A block the sheet rewrites is parsed again, and the entries follow the new text.
grid.style.setProperty("color", "rgb(1, 2, 3)");
check("a rewritten block reads its new declaration", grid.style.getPropertyValue("color") === "rgb(1, 2, 3)",
  grid.style.getPropertyValue("color"));
check("the rewritten block keeps the old ones", grid.style.getPropertyValue("grid-template-columns") === "1fr 2fr");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
