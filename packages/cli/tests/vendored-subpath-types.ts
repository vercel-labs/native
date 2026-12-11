// A package's declarations reach each other by subpath (`import type { Box } from
// "branded/core"`). The build copies a dependency's declarations into `deps/` and points the
// copy's relative imports at the copies; a bare import used to keep resolving from the app's
// node_modules, so the same declaration existed twice. A type with a private brand
// (`unique symbol`, as Effect's Schema AST has) is not assignable across the two, and an app that
// passes one package's value to another's function stopped compiling (SC0001).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"></head>
<body><div id="root"></div><script type="module" src="app.ts"></script></body></html>`;

// The app and a package meet on the package's own branded type, which the package declares at a
// subpath.
const APP = `
import { box } from "branded"
import { check } from "dep-a"
document.getElementById("root")!.textContent = String(check(box(1)))
console.log("box " + check(box(1)))
`;

const BRANDED = {
  "package.json": JSON.stringify({
    name: "branded", version: "1.0.0", type: "module",
    exports: {
      ".": { types: "./index.d.ts", import: "./index.js" },
      "./core": { types: "./core.d.ts", import: "./core.js" },
    },
  }),
  "core.d.ts": `declare const TypeId: unique symbol
export interface Box { readonly [TypeId]: typeof TypeId; readonly n: number }
`,
  "core.js": "export const marker = 1\n",
  "index.d.ts": `import type { Box } from "./core.js"
export type { Box }
export declare const box: (n: number) => Box
`,
  "index.js": `export const box = (n) => ({ n })\n`,
};

const DEP_A = {
  "package.json": JSON.stringify({
    name: "dep-a", version: "1.0.0", type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
  }),
  "index.d.ts": `import type { Box } from "branded/core"
export declare const check: (b: Box) => number
`,
  "index.js": `export const check = (b) => b.n
`,
};

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-vendored-subpath-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), APP);
for (const [pkg, files] of [["branded", BRANDED], ["dep-a", DEP_A]] as const) {
  for (const [path, text] of Object.entries(files)) {
    const p = join(dir, "node_modules", pkg, path);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, text);
  }
}

const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
check("a package's subpath declarations keep one identity", b.status === 0, b.stderr.slice(-1600));

if (b.status === 0) {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
  check("the built page runs", r.status === 0, r.stderr.slice(-600));
  check("the package's value crosses the boundary", r.stdout.trim() === "box 1", r.stdout.trim());
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
