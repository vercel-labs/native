// Every relative module the runtime imports is a file in the tree. The runtime ships inside every
// app that uses the DOM, and a build resolves each import statically, so an import that names no
// file (a module a merge dropped, or a hook file a hand-resolved conflict referred to) fails the
// build of every app rather than only the code path that reads it.
//   npm test
//   node tests/runtime-import-graph.ts

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME = fileURLToPath(new URL("../runtime", import.meta.url));

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function exists(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Every .ts module under the runtime, in a stable order. The fixtures are sample apps' sources
 *  rather than runtime modules, and the build copies their imports as they are. */
function modules(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "fixtures") out.push(...modules(path));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(path);
    }
  }
  return out;
}

/**
 * The module specifiers a source names as an import: `from "x"` (a static import, a re-export or an
 * `import type`), a side-effect `import "x"`, and a dynamic `import("x")`. A specifier inside a
 * comment or in any other string is not one of these and is not collected.
 */
function specifiers(text: string): string[] {
  const out: string[] = [];
  const staticImport = /\bfrom\s*["']([^"'\n]+)["']/g;
  const sideEffect = /(?:^|[;\s])import\s*["']([^"'\n]+)["']/g;
  const dynamic = /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g;
  for (const re of [staticImport, sideEffect, dynamic]) {
    for (const m of text.matchAll(re)) out.push(m[1]);
  }
  return out;
}

const files = modules(RUNTIME);
check("the runtime has modules to scan", files.length > 100, String(files.length));

// An import of another module names the file with its extension, as the build resolves it: a
// relative specifier that names no file in the tree would fail the build of every app.
const missing: string[] = [];
let relativeCount = 0;
for (const file of files) {
  for (const spec of specifiers(readFileSync(file, "utf8"))) {
    if (!spec.startsWith(".")) continue;
    relativeCount++;
    if (!exists(resolve(dirname(file), spec))) missing.push(`${relative(RUNTIME, file)}: ${spec}`);
  }
}

check("the runtime imports its own modules by relative path", relativeCount > 500, String(relativeCount));
check("every relative import names a module in the tree", missing.length === 0, missing.join(", "));

// The SVG text measurements Element answers are the painter's, registered through a hook module:
// the DOM imports it, and the module has to be in the tree for every app that builds the DOM.
check("the DOM imports the SVG text hook module",
  /from\s*["']\.\/svg-text-length-hook\.ts["']/.test(readFileSync(join(RUNTIME, "dom.ts"), "utf8")));
check("the SVG text hook module is in the tree", exists(join(RUNTIME, "svg-text-length-hook.ts")));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
