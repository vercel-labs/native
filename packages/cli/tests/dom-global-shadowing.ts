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
/** The same question for the runtime's `Window` class, which a re-export can name. */
const injectsWindow = (text: string): boolean => injected(text).some((clause) => /\bWindow\b/.test(clause));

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

// Source text that mentions an import is not an import: the global is still the module's only
// binding, so the build has to inject it. A scan over the text got these wrong (an Agent Review
// caught both), and the parse reads them as the parser that compiles the file does.
const commented = '/* import * as Option from "./opt.js" */\nexport const value = () => Option.name;\n';
check("an import in a block comment binds nothing", injectsOption(inject(commented)), injected(inject(commented)).join(" | "));

const templated = 'const sample = `import * as Option from "./opt.js"`\nexport const value = () => [sample, Option.name];\n';
check("an import in a template string binds nothing", injectsOption(inject(templated)), injected(inject(templated)).join(" | "));

// A template literal's `${…}` is code, and the text around it is not.
const interpolation = 'const n = 2\nconst sample = `x ${n + 1} import * as Option from "./opt.js"`\nexport const value = () => [sample, Option.name];\n';
check("a template's ${…} is code and its text is not", injectsOption(inject(interpolation)), injected(inject(interpolation)).join(" | "));

const afterTemplate = 'const sample = `import * as Hidden from "./hidden.js"`\nimport * as Option from "./opt.js"\nexport const value = [sample, Option];\n';
check("a real import after a template still counts", !injectsOption(inject(afterTemplate)), injected(inject(afterTemplate)).join(" | "));

// A side-effect import has no clause and no semicolon ends it: the next statement's `from` must
// not be read as its own.
const sideEffect = 'import "./side.js"\nexport { Option } from "./opt.js"\nexport const value = () => Option.name;\n';
check("a semicolon-free side-effect import does not consume a re-export",
  injectsOption(inject(sideEffect)), injected(inject(sideEffect)).join(" | "));

const reExport = 'export { Other as Option } from "./opt.js"\nexport const value = () => Option.name;\n';
check("a re-export binds nothing", injectsOption(inject(reExport)), injected(inject(reExport)).join(" | "));

const nested = 'declare module "m" { import * as Option from "opt" }\nexport const value = () => Option.name;\n';
check("an import inside declare module does not shadow the global", injectsOption(inject(nested)), injected(inject(nested)).join(" | "));

// A dynamic import is an expression, not a declaration: it must not read the next statement's
// `from` as its clause and bind the name that re-export names.
const dynamicReExport = 'import("./a")\nexport { Window } from "./b"\nexport const value = () => Window.innerWidth;\n';
check("a semicolon-free dynamic import does not capture a re-export", injectsWindow(inject(dynamicReExport)), injected(inject(dynamicReExport)).join(" | "));

const dynamicSpaced = 'import ("./a")\nexport { Window } from "./b"\nexport const value = () => Window.innerWidth;\n';
check("a dynamic import with a space before its argument does not capture a re-export", injectsWindow(inject(dynamicSpaced)), injected(inject(dynamicSpaced)).join(" | "));

const dynamicTemplate = 'const name = "a"\nimport(`./${name}`)\nexport { Window } from "./b"\nexport const value = () => Window.innerWidth;\n';
check("a dynamic import with a template argument does not capture a re-export", injectsWindow(inject(dynamicTemplate)), injected(inject(dynamicTemplate)).join(" | "));

const importMeta = 'console.log(import.meta.url)\nexport { Window } from "./b"\nexport const value = () => Window.innerWidth;\n';
check("import.meta does not capture a re-export", injectsWindow(inject(importMeta)), injected(inject(importMeta)).join(" | "));

const windowImport = 'import { Window } from "./b"\nexport const value = Window;\n';
check("a real import of Window shadows the global", !injectsWindow(inject(windowImport)), injected(inject(windowImport)).join(" | "));

// A newline or a comment between `import` and its argument is still a dynamic import: the token
// stream has the same words, and the next statement's `from` is not this expression's clause.
const dynamicNewline = 'import\n("./a")\nexport { Window } from "./b"\nexport const value = () => Window.innerWidth;\n';
check("a newline before a dynamic import's argument does not capture a re-export", injectsWindow(inject(dynamicNewline)), injected(inject(dynamicNewline)).join(" | "));

const dynamicBlockComment = 'import /* c */ ("./a")\nexport { Window } from "./b"\nexport const value = () => Window.innerWidth;\n';
check("a block comment before a dynamic import's argument does not capture a re-export", injectsWindow(inject(dynamicBlockComment)), injected(inject(dynamicBlockComment)).join(" | "));

const dynamicLineComment = 'import // c\n("./a")\nexport { Window } from "./b"\nexport const value = () => Window.innerWidth;\n';
check("a line comment before a dynamic import's argument does not capture a re-export", injectsWindow(inject(dynamicLineComment)), injected(inject(dynamicLineComment)).join(" | "));

const metaNewline = 'console.log(import\n.meta.url)\nexport { Window } from "./b"\nexport const value = () => Window.innerWidth;\n';
check("import.meta across a newline does not capture a re-export", injectsWindow(inject(metaNewline)), injected(inject(metaNewline)).join(" | "));

const declarationNewline = 'import\n{ Window } from "./b"\nexport const value = Window;\n';
check("a declaration whose clause starts on the next line still shadows", !injectsWindow(inject(declarationNewline)), injected(inject(declarationNewline)).join(" | "));

// A quoted string inside braces must not swallow the brace that closes them: the scan would then
// stay a level deep and ignore every later import.
const bracesThenImport = 'function labels() { return { "a": 1 }; }\nimport * as Option from "./opt.js"\nexport const value = Option;\n';
check("a quoted string inside braces doesn't hide the import after it", !injectsOption(inject(bracesThenImport)), injected(inject(bracesThenImport)).join(" | "));

const bracesThenGlobal = 'function labels() { return { "a": 1 }; }\nexport const value = () => Option.name;\n';
check("a quoted string inside braces leaves the global injectable", injectsOption(inject(bracesThenGlobal)), injected(inject(bracesThenGlobal)).join(" | "));

// The same shapes across lines: the module block spans lines, and a brace inside it holds a
// quoted string.
const nestedMultiline = 'declare module "m" {\n  import * as Option from "opt"\n}\nexport const value = () => Option.name;\n';
check("a multi-line declare module's import does not shadow the global", injectsOption(inject(nestedMultiline)), injected(inject(nestedMultiline)).join(" | "));

const nestedBraces = 'declare module "m" {\n  export function f() { return { "a": 1 } }\n  import * as Option from "opt"\n}\nexport const value = () => Option.name;\n';
check("a multi-line declare module with a quoted string in braces keeps the global", injectsOption(inject(nestedBraces)), injected(inject(nestedBraces)).join(" | "));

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
