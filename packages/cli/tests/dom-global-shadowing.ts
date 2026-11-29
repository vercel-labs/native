// A module that imports a name a DOM global has keeps its own binding: the import shadows the
// global, as it does in a browser. The build used to inject the runtime's import for the name as
// well, which gave the module two bindings of one name and stopped the compile (SC0001 "Duplicate
// identifier 'Option'"), as effect's modules that import their own `Option` did.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { withDomImports } from "../compiler/scripts.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-dom-global-shadowing-"));
const inject = (text: string): string => withDomImports(text, join(dir, "gen.js"));

/** The clauses of the imports the build injected: they name the runtime, which the source never
 *  does. The injection is prepended to the file's first line, so a source statement can share it. */
const injected = (text: string): string[] =>
  [...text.matchAll(/import \{([^}]*)\} from "[^"]*\/runtime\/[^"]*";/g)].map((m) => m[1]);
const injectsOption = (text: string): boolean => injected(text).some((clause) => /\bOption\b/.test(clause));

const star = 'import * as Option from "./opt.js";\nexport const name = Option.name;\n';
check("a namespace import shadows the global", !injectsOption(inject(star)), injected(inject(star)).join(" | "));

const named = 'import { Option } from "./opt.js";\nexport const value = Option;\n';
check("a named import shadows the global", !injectsOption(inject(named)), injected(inject(named)).join(" | "));

const renamed = 'import { Other as Option } from "./opt.js";\nexport const value = Option;\n';
check("a renamed named import shadows the global", !injectsOption(inject(renamed)), injected(inject(renamed)).join(" | "));

const defaultImport = 'import Option from "./opt.js";\nexport const value = Option;\n';
check("a default import shadows the global", !injectsOption(inject(defaultImport)), injected(inject(defaultImport)).join(" | "));

const defaultAndStar = 'import Option, * as All from "./opt.js";\nexport const value = [Option, All];\n';
check("a default binding and a namespace binding both shadow", !injectsOption(inject(defaultAndStar)), injected(inject(defaultAndStar)).join(" | "));

const typeImport = 'import type { Option } from "./opt.js";\nexport const value = 1;\n';
check("a type-only import shadows the global", !injectsOption(inject(typeImport)), injected(inject(typeImport)).join(" | "));

const multiline = 'import {\n  Other as Option,\n  document as doc,\n} from "./opt.js";\nexport const value = Option;\n';
check("a multi-line import clause is read too", !injectsOption(inject(multiline)), injected(inject(multiline)).join(" | "));

const declared = "const Option = 1;\nexport const value = Option;\n";
check("a declaration shadows the global", !injectsOption(inject(declared)), injected(inject(declared)).join(" | "));

const defaultExported = "export default function Option() {}\n";
check("an exported default declaration shadows the global", !injectsOption(inject(defaultExported)), injected(inject(defaultExported)).join(" | "));

const globalUse = "export const value = () => Option.name;\n";
check("a bare global is still injected", injectsOption(inject(globalUse)), injected(inject(globalUse)).join(" | "));

const both = 'import * as Option from "./opt.js";\nexport const el = document.body;\n';
const bothLines = injected(inject(both));
check("the same module still gets the globals it does not import",
  bothLines.some((clause) => /\bdocument\b/.test(clause)) && !bothLines.some((clause) => /\bOption\b/.test(clause)),
  bothLines.join(" | "));

// The build itself: a dependency that imports its own `Option` module, as effect's modules do,
// must compile and run.
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"></head>
<body><div id="root"></div><script type="module" src="app.ts"></script></body></html>`;

const APP = `
import { value } from "dep"
document.getElementById("root")!.textContent = value()
console.log(value())
`;

const DEP = {
  "package.json": JSON.stringify({ name: "dep", version: "1.0.0", type: "module", main: "index.js" }),
  "opt.js": "export const name = \"opt\"\n",
  "index.js": "import * as Option from \"./opt.js\"\nexport const value = () => Option.name\n",
};

const appDir = join(dir, "app");
mkdirSync(appDir, { recursive: true });
writeFileSync(join(appDir, "index.html"), PAGE);
writeFileSync(join(appDir, "app.ts"), APP);
for (const [path, text] of Object.entries(DEP)) {
  const p = join(appDir, "node_modules", "dep", path);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
}

const exe = join(appDir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", appDir, "-o", exe], { encoding: "utf8" });
check("a dependency that imports a DOM-global name builds", b.status === 0, b.stderr.slice(-1600));

if (b.status === 0) {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
  check("the built page runs", r.status === 0, r.stderr.slice(-600));
  check("the dependency's own binding is the one it uses", r.stdout.trim() === "opt", r.stdout.trim());
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
