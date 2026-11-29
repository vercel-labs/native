// A copied declaration's bare import resolves the way the importing declaration does: a CommonJS
// declaration takes the package's require build and an ES module declaration its import build, so
// a dual package's two sets of types never cross. And a subpath is matched by Node's
// PATTERN_KEY_COMPARE — the longest prefix before `*`, then the longer pattern — not by total
// pattern length, which lets a broad prefix shadow a narrower one.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  IMPORT_CONDITIONS,
  REQUIRE_CONDITIONS,
  exportsEntry,
  importsWithRequire,
  packageDeclaration,
  typesIn,
} from "../compiler/build.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// --- The condition follows the importing declaration's module kind.
const dual = {
  import: { types: "./esm.d.mts", default: "./esm.mjs" },
  require: { types: "./req.d.cts", default: "./req.cjs" },
};
const esmTypes = typesIn(dual, "/p", true, IMPORT_CONDITIONS);
const cjsTypes = typesIn(dual, "/p", true, REQUIRE_CONDITIONS);
check("an ES module declaration takes the import condition", esmTypes === join("/p", "./esm.d.mts"), String(esmTypes));
check("a CommonJS declaration takes the require condition", cjsTypes === join("/p", "./req.d.cts"), String(cjsTypes));

check("a .d.cts file is CommonJS", importsWithRequire("x.d.cts"));
check("a .d.mts file is an ES module", !importsWithRequire("x.d.mts"));

// The whole resolution: the same dual package and subpath, read from a .d.cts and a .d.mts.
const dir = mkdtempSync(join(tmpdir(), "native-vendored-conditions-"));
const pkg = join(dir, "node_modules", "dual");
mkdirSync(pkg, { recursive: true });
writeFileSync(join(pkg, "package.json"), JSON.stringify({
  name: "dual", version: "1.0.0",
  exports: {
    "./x": {
      import: { types: "./x.d.mts", default: "./x.mjs" },
      require: { types: "./x.d.cts", default: "./x.cjs" },
    },
  },
}));
for (const file of ["x.d.mts", "x.mjs", "x.d.cts", "x.cjs"]) writeFileSync(join(pkg, file), "");
const cjsDeclaration = join(dir, "dep", "index.d.cts");
const esmDeclaration = join(dir, "dep", "index.d.mts");
mkdirSync(join(dir, "dep"), { recursive: true });
writeFileSync(cjsDeclaration, "");
writeFileSync(esmDeclaration, "");

// The copy path hands the manifest in (it resolved the package from the declaration's location).
const dualManifest = { dir: pkg, data: JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) };
check("a CommonJS declaration copies the require types",
  packageDeclaration("dual/x", cjsDeclaration, dualManifest) === join(pkg, "x.d.cts"),
  String(packageDeclaration("dual/x", cjsDeclaration, dualManifest)));
check("an ES module declaration copies the import types",
  packageDeclaration("dual/x", esmDeclaration, dualManifest) === join(pkg, "x.d.mts"),
  String(packageDeclaration("dual/x", esmDeclaration, dualManifest)));

// A `.d.ts` follows its package's kind.
const cjsPackage = join(dir, "node_modules", "cjs-dep");
const esmPackage = join(dir, "node_modules", "esm-dep");
mkdirSync(cjsPackage, { recursive: true });
mkdirSync(esmPackage, { recursive: true });
writeFileSync(join(cjsPackage, "package.json"), JSON.stringify({ name: "cjs-dep", type: "commonjs" }));
writeFileSync(join(esmPackage, "package.json"), JSON.stringify({ name: "esm-dep", type: "module" }));
writeFileSync(join(cjsPackage, "index.d.ts"), "");
writeFileSync(join(esmPackage, "index.d.ts"), "");
check("a .d.ts in a CommonJS package is CommonJS", importsWithRequire(join(cjsPackage, "index.d.ts")));
check("a .d.ts in an ES module package is an ES module", !importsWithRequire(join(esmPackage, "index.d.ts")));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
