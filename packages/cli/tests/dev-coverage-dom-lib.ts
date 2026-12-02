// native dev's coverage project types the app the way a build does. When a dependency's declarations
// ask for the browser's DOM library (`/// <reference lib="dom" />`, as Preact's JSX types do), that
// library declares the DOM names, so the project mustn't also import dom-globals.ts: two
// declarations of every name fail the whole analysis ("Subsequent variable declarations must have
// the same type"). An app with no such dependency keeps dom-globals.ts.
//
//   node tests/dev-coverage-dom-lib.ts

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppBuild } from "../compiler/build.ts";
import { writeCoverageProject } from "../compiler/dev-coverage.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function app(dependencyLoadsDom: boolean): string {
  const appDir = mkdtempSync(join(tmpdir(), "native-coverage-dom-"));
  const pkg = join(appDir, "node_modules", "widgets");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "widgets", type: "module", main: "index.js", types: "index.d.ts" }));
  writeFileSync(join(pkg, "index.js"), "export const label = (el) => el.textContent;\n");
  writeFileSync(join(pkg, "index.d.ts"),
    `${dependencyLoadsDom ? '/// <reference lib="dom" />\n' : ""}export declare const label: (el: { textContent: string | null }) => string | null;\n`);
  writeFileSync(join(appDir, "app.ts"), 'import { label } from "widgets";\nconsole.log(label(document.body));\n');
  return appDir;
}

function project(appDir: string): { entry: string; globals: boolean } {
  const built = { appDir, app: { scripts: [{ module: true, path: join(appDir, "app.ts") }] } } as unknown as AppBuild;
  const entry = writeCoverageProject(built);
  if (entry === null) throw new Error("no coverage project was written");
  return { entry: readFileSync(entry, "utf8"), globals: existsSync(join(entry, "..", "dom-globals.ts")) };
}

const withDom = project(app(true));
check("a dependency that loads the DOM library leaves the DOM to it", !withDom.entry.includes("dom-globals") && !withDom.globals, withDom.entry);

const without = project(app(false));
check("an app without one still imports the runtime's DOM declarations", without.entry.includes('import "./dom-globals.ts";') && without.globals, without.entry);

if (failed > 0) process.exit(1);
