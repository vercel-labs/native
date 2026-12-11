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

// An exports object is read in its own key order over the conditions the resolution accepts, as
// Node and TypeScript read it; `node` is one of them and `default` is the fallback. The same map
// therefore resolves differently depending on the order its keys are written in.
const nodeFirst = { node: { types: "./node.d.ts" }, default: { types: "./browser.d.ts" } };
check("a node key listed first resolves to the node declaration",
  typesIn(nodeFirst, "/p", true, IMPORT_CONDITIONS) === join("/p", "./node.d.ts"),
  String(typesIn(nodeFirst, "/p", true, IMPORT_CONDITIONS)));
const defaultFirst = { default: { types: "./browser.d.ts" }, node: { types: "./node.d.ts" } };
check("a default key listed first resolves to the fallback declaration",
  typesIn(defaultFirst, "/p", true, IMPORT_CONDITIONS) === join("/p", "./browser.d.ts"),
  String(typesIn(defaultFirst, "/p", true, IMPORT_CONDITIONS)));
check("the require resolution follows the same key order",
  typesIn(defaultFirst, "/p", true, REQUIRE_CONDITIONS) === join("/p", "./browser.d.ts"),
  String(typesIn(defaultFirst, "/p", true, REQUIRE_CONDITIONS)));

// `node` used to be ignored entirely: a node-only map resolved to nothing.
const nodeOnly = { node: { types: "./node.d.ts" } };
check("a node-only map resolves to the node declaration",
  typesIn(nodeOnly, "/p", true, IMPORT_CONDITIONS) === join("/p", "./node.d.ts"),
  String(typesIn(nodeOnly, "/p", true, IMPORT_CONDITIONS)));

// `browser` stays an accepted condition, and key order decides between it and the fallback.
const browserFirst = { browser: { types: "./browser.d.ts" }, default: { types: "./fallback.d.ts" } };
check("a browser key listed first still wins",
  typesIn(browserFirst, "/p", true, IMPORT_CONDITIONS) === join("/p", "./browser.d.ts"),
  String(typesIn(browserFirst, "/p", true, IMPORT_CONDITIONS)));
const defaultBeforeBrowser = { default: { types: "./fallback.d.ts" }, browser: { types: "./browser.d.ts" } };
check("a default key listed first beats a later browser key",
  typesIn(defaultBeforeBrowser, "/p", true, IMPORT_CONDITIONS) === join("/p", "./fallback.d.ts"),
  String(typesIn(defaultBeforeBrowser, "/p", true, IMPORT_CONDITIONS)));

// A nested `types` block follows the same key order.
const nestedNodeFirst = { types: { node: "./node.d.ts", default: "./browser.d.ts" } };
check("a nested types block follows key order (node first)",
  typesIn(nestedNodeFirst, "/p", true, IMPORT_CONDITIONS) === join("/p", "./node.d.ts"),
  String(typesIn(nestedNodeFirst, "/p", true, IMPORT_CONDITIONS)));
const nestedDefaultFirst = { types: { default: "./browser.d.ts", node: "./node.d.ts" } };
check("a nested types block follows key order (default first)",
  typesIn(nestedDefaultFirst, "/p", true, IMPORT_CONDITIONS) === join("/p", "./browser.d.ts"),
  String(typesIn(nestedDefaultFirst, "/p", true, IMPORT_CONDITIONS)));

// The whole resolution through a package's exports map, both key orders.
const keyOrderPackage = join(dir, "node_modules", "key-order");
mkdirSync(keyOrderPackage, { recursive: true });
for (const file of ["y.browser.d.ts", "y.node.d.ts"]) writeFileSync(join(keyOrderPackage, file), "");
const fromDts = join(dir, "dep", "index.d.ts");
const manifestOf = (exportsMap: object) => {
  writeFileSync(join(keyOrderPackage, "package.json"), JSON.stringify({ name: "key-order", version: "1.0.0", exports: exportsMap }));
  return { dir: keyOrderPackage, data: JSON.parse(readFileSync(join(keyOrderPackage, "package.json"), "utf8")) };
};
const nodeFirstManifest = manifestOf({ "./y": { node: { types: "./y.node.d.ts" }, default: { types: "./y.browser.d.ts" } } });
check("a subpath with node first resolves to its node declaration",
  packageDeclaration("key-order/y", fromDts, nodeFirstManifest) === join(keyOrderPackage, "y.node.d.ts"),
  String(packageDeclaration("key-order/y", fromDts, nodeFirstManifest)));
const defaultFirstManifest = manifestOf({ "./y": { default: { types: "./y.browser.d.ts" }, node: { types: "./y.node.d.ts" } } });
check("a subpath with default first resolves to its fallback declaration",
  packageDeclaration("key-order/y", fromDts, defaultFirstManifest) === join(keyOrderPackage, "y.browser.d.ts"),
  String(packageDeclaration("key-order/y", fromDts, defaultFirstManifest)));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
