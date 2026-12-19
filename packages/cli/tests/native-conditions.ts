// A package that ships more than one build picks the same file for `native build` and for
// `native dev`: both resolve package.json exports/imports with the same condition set, the
// runtime's own "native" first, and the package's key order decides among the rest. A bare Node
// builtin ("fs/promises", not only "node:fs/promises") is left to the dev host, which installs
// Node's require before the island runs.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { vendorSources } from "../compiler/build.ts";
import { devBundleOptions } from "../compiler/dev-bundle.ts";
import { jsxSettings } from "../compiler/build.ts";
import { IMPORT_CONDITIONS, REQUIRE_CONDITIONS, DEV_CONDITIONS, DEV_EXTERNALS, NATIVE_CONDITION } from "../compiler/conditions.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// --- The condition set is the design's, for build and dev alike.
check("the runtime's condition is named \"native\"", NATIVE_CONDITION === "native", NATIVE_CONDITION);
check("an import accepts native, import, node, browser and default",
  JSON.stringify(IMPORT_CONDITIONS) === JSON.stringify(["native", "import", "node", "browser", "default"]),
  JSON.stringify(IMPORT_CONDITIONS));
check("a require takes native, require, node, browser and default",
  JSON.stringify(REQUIRE_CONDITIONS) === JSON.stringify(["native", "require", "node", "browser", "default"]),
  JSON.stringify(REQUIRE_CONDITIONS));
check("the dev bundle adds native and node to the browser platform's conditions",
  JSON.stringify(DEV_CONDITIONS) === JSON.stringify(["native", "node", "module-sync"]), JSON.stringify(DEV_CONDITIONS));
check("the dev bundle leaves node: specifiers to the host", DEV_EXTERNALS.includes("node:*"));
check("the dev bundle leaves a bare builtin to the host", DEV_EXTERNALS.includes("fs/promises"));
check("the dev bundle leaves native addons to the host", DEV_EXTERNALS.includes("*.node"));

// --- One package, four builds, keyed by condition.
const dir = mkdtempSync(join(tmpdir(), "native-conditions-"));
const appDir = join(dir, "app");
mkdirSync(appDir, { recursive: true });

function packageWith(name: string, exportsMap: object): void {
  const pkg = join(appDir, "node_modules", name);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, type: "module", exports: { ".": exportsMap } }));
  for (const pick of ["native", "node", "browser", "default"]) {
    writeFileSync(join(pkg, `${pick}.js`), `export const pick = ${JSON.stringify(pick)};\n`);
  }
}

// `native` first: both resolvers take it.
packageWith("native-first", { native: "./native.js", node: "./node.js", browser: "./browser.js", default: "./default.js" });
// `browser` first but `native` present: both accept browser and native, so the package's own key
// order decides and both resolvers agree on the browser build.
packageWith("browser-first", { browser: "./browser.js", native: "./native.js", default: "./default.js" });
// No `native` condition: both fall through to node's build, which precedes the browser one.
packageWith("node-only", { node: "./node.js", browser: "./browser.js", default: "./default.js" });
// `module-sync` before `native`: Node 24 matches module-sync for an import and reads the map in its
// own key order, so both resolvers must take the synchronously-loadable ESM build. The build adds
// node's module-sync to the conditions it accepts and so does the dev bundle.
packageWith("module-sync-first", { "module-sync": "./sync.js", native: "./native.js", node: "./node.js", default: "./default.js" });
writeFileSync(join(appDir, "node_modules", "module-sync-first", "sync.js"), `export const pick = "sync";\n`);
// `native` before `module-sync`: the package's key order picks the runtime's own build in both.
packageWith("module-sync-after", { native: "./native.js", "module-sync": "./sync.js", default: "./default.js" });
writeFileSync(join(appDir, "node_modules", "module-sync-after", "sync.js"), `export const pick = "sync";\n`);

// A CommonJS package with a native build beside its require one, reached through a require() in a
// vendored package: the build reads the exports map with the require conditions, so it and the
// dev bundle pick the same file.
const dual = join(appDir, "node_modules", "dual-req");
mkdirSync(dual, { recursive: true });
writeFileSync(join(dual, "package.json"), JSON.stringify({ name: "dual-req", exports: {
  native: "./native.cjs", require: "./require.cjs", default: "./default.cjs",
} }));
for (const pick of ["native", "require", "default"]) {
  writeFileSync(join(dual, `${pick}.cjs`), `module.exports = { pick: ${JSON.stringify(pick)} };\n`);
}
const requirer = join(appDir, "node_modules", "requirer");
mkdirSync(requirer, { recursive: true });
writeFileSync(join(requirer, "package.json"), JSON.stringify({ name: "requirer", main: "./index.cjs" }));
writeFileSync(join(requirer, "index.cjs"), `const dual = require("dual-req");\nmodule.exports = { pick: dual.pick };\n`);
writeFileSync(join(appDir, "require-app.ts"), `import { pick } from "requirer";\nconsole.log(pick);\n`);

// A `#` import inside a package, with a native build beside its require one.
const internal = join(appDir, "node_modules", "internal-user");
mkdirSync(internal, { recursive: true });
writeFileSync(join(internal, "package.json"), JSON.stringify({ name: "internal-user", main: "./index.cjs", imports: {
  "#pick": { native: "./native.cjs", require: "./require.cjs", default: "./default.cjs" },
} }));
for (const pick of ["native", "require", "default"]) {
  writeFileSync(join(internal, `${pick}.cjs`), `module.exports = { pick: ${JSON.stringify(pick)} };\n`);
}
writeFileSync(join(internal, "index.cjs"), `module.exports = require("#pick");\n`);
writeFileSync(join(appDir, "internal-app.ts"), `import { pick } from "internal-user";\nconsole.log(pick);\n`);

// A `#` import whose target names another package, with a native package beside the plain one.
const bareUser = join(appDir, "node_modules", "bare-user");
mkdirSync(bareUser, { recursive: true });
writeFileSync(join(bareUser, "package.json"), JSON.stringify({ name: "bare-user", main: "./index.cjs", imports: {
  "#impl": { native: "impl-native", require: "impl-plain", default: "impl-plain" },
} }));
writeFileSync(join(bareUser, "index.cjs"), `module.exports = require("#impl");\n`);
for (const [name, pick] of [["impl-native", "native-bare"], ["impl-plain", "plain-bare"]] as const) {
  const pkg = join(appDir, "node_modules", name);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, main: "./index.cjs" }));
  writeFileSync(join(pkg, "index.cjs"), `module.exports = { pick: ${JSON.stringify(pick)} };\n`);
}
writeFileSync(join(appDir, "bare-app.ts"), `import { pick } from "bare-user";\nconsole.log(pick);\n`);

// `exports` as one string, with an older `main` that names a different file.
const stringExports = join(appDir, "node_modules", "string-exports");
mkdirSync(stringExports, { recursive: true });
writeFileSync(join(stringExports, "package.json"), JSON.stringify({ name: "string-exports", main: "./legacy.cjs", exports: "./entry.cjs" }));
writeFileSync(join(stringExports, "entry.cjs"), `module.exports = { pick: "entry" };\n`);
writeFileSync(join(stringExports, "legacy.cjs"), `module.exports = { pick: "legacy" };\n`);
const stringUser = join(appDir, "node_modules", "string-user");
mkdirSync(stringUser, { recursive: true });
writeFileSync(join(stringUser, "package.json"), JSON.stringify({ name: "string-user", main: "./index.cjs" }));
writeFileSync(join(stringUser, "index.cjs"), `module.exports = require("string-exports");\n`);
writeFileSync(join(appDir, "string-app.ts"), `import { pick } from "string-user";\nconsole.log(pick);\n`);

// A userland package named like a builtin: a require of it stays the builtin, as in dev.
const eventsPkg = join(appDir, "node_modules", "events");
mkdirSync(eventsPkg, { recursive: true });
writeFileSync(join(eventsPkg, "package.json"), JSON.stringify({ name: "events", main: "./index.cjs" }));
writeFileSync(join(eventsPkg, "index.cjs"), `module.exports = { pick: "USERLAND-EVENTS" };\n`);
const builtinUser = join(appDir, "node_modules", "builtin-user");
mkdirSync(builtinUser, { recursive: true });
writeFileSync(join(builtinUser, "package.json"), JSON.stringify({ name: "builtin-user", main: "./index.cjs" }));
writeFileSync(join(builtinUser, "index.cjs"), `module.exports = require("events");\n`);
writeFileSync(join(appDir, "builtin-app.ts"), `import events from "builtin-user";\nconsole.log(events);\n`);

writeFileSync(join(appDir, "index.html"), `<!doctype html><html><head><meta charset="utf-8"><title>Conditions</title></head><body><script type="module" src="app.ts"></script></body></html>`);
writeFileSync(join(appDir, "app.ts"),
  `import { pick as a } from "native-first";\n` +
  `import { pick as b } from "browser-first";\n` +
  `import { pick as c } from "node-only";\n` +
  `import { pick as d } from "module-sync-first";\n` +
  `import { pick as e } from "module-sync-after";\n` +
  `console.log(a, b, c, d, e);\n`);
for (const pkg of ["native-first", "browser-first", "node-only", "module-sync-first", "module-sync-after"]) {
  writeFileSync(join(appDir, `${pkg}.ts`), `import { pick } from "${pkg}";\nconsole.log(pick);\n`);
}

// --- The build: the vendored sources a build compiles.
mkdirSync(join(dir, "build"), { recursive: true });
const srcOut = join(dir, "build", "src");
const vendored = vendorSources(appDir, srcOut);
function vendoredPick(pkg: string): string {
  for (const [source, out] of vendored) {
    if (source.includes(`${pkg}${"/"}`) || source.includes(`${pkg}\\`)) {
      return readFileSync(out, "utf8");
    }
  }
  return "";
}
check("a build takes the package's native build", vendoredPick("native-first").includes('"native"'),
  vendoredPick("native-first"));
check("a build follows the package's key order when browser comes first",
  vendoredPick("browser-first").includes('"browser"'), vendoredPick("browser-first"));
check("a build without a native condition takes the node build",
  vendoredPick("node-only").includes('"node"'), vendoredPick("node-only"));
check("a build whose module-sync precedes native takes the module-sync build",
  vendoredPick("module-sync-first").includes('"sync"'), vendoredPick("module-sync-first"));
check("a build whose native precedes module-sync takes the native build",
  vendoredPick("module-sync-after").includes('"native"'), vendoredPick("module-sync-after"));
check("a require takes the package's native build", vendoredPick("dual-req").includes('"native"'), vendoredPick("dual-req"));
check("a require of a package's # import takes its native build", vendoredPick("internal-user").includes("native.cjs"), vendoredPick("internal-user"));
check("a # import naming another package takes that package's native build",
  vendoredPick("impl-native").includes('"native-bare"'), vendoredPick("impl-native"));
check("a string exports entry wins over a package's main", vendoredPick("string-exports").includes('"entry"'), vendoredPick("string-exports"));
check("a builtin name isn't vendored from a userland package",
  vendoredPick("events") === "" && vendoredPick("builtin-user").includes('require("events")'), vendoredPick("builtin-user"));

// --- The dev bundle: esbuild with exactly the options `native dev` uses.
async function devOutput(entry: string): Promise<string> {
  const options = devBundleOptions(entry, join(dir, "build", "dev-bundle.js"), appDir, jsxSettings(appDir, true));
  const result = await build({ ...options, write: false });
  return result.outputFiles?.map((file) => file.text).join("\n") ?? "";
}

const dev = await devOutput(join(appDir, "app.ts"));
check("dev bundles all three packages", dev.includes("native-first") && dev.includes("browser-first") && dev.includes("node-only"));
const devPick = async (pkg: string): Promise<string> => {
  const text = await devOutput(join(appDir, `${pkg}.ts`));
  return /pick = "(\w+)"/.exec(text)?.[1] ?? "";
};
check("dev takes the package's native build", (await devPick("native-first")) === "native");
check("dev follows the package's key order when browser comes first", (await devPick("browser-first")) === "browser");
check("dev without a native condition takes the node build", (await devPick("node-only")) === "node");
check("dev whose module-sync precedes native takes the module-sync build", (await devPick("module-sync-first")) === "sync");
check("dev whose native precedes module-sync takes the native build", (await devPick("module-sync-after")) === "native");
const requiredInDev = await devOutput(join(appDir, "require-app.ts"));
check("dev takes the native build through a require()", /"native"/.test(requiredInDev), requiredInDev.slice(0, 500));
const internalInDev = await devOutput(join(appDir, "internal-app.ts"));
check("dev takes a package's native # import", /"native"/.test(internalInDev), internalInDev.slice(0, 500));
const bareInDev = await devOutput(join(appDir, "bare-app.ts"));
check("dev takes the native package a # import names", /"native-bare"/.test(bareInDev), bareInDev.slice(0, 500));
const stringInDev = await devOutput(join(appDir, "string-app.ts"));
check("dev takes the string exports entry", /"entry"/.test(stringInDev), stringInDev.slice(0, 500));
const builtinInDev = await devOutput(join(appDir, "builtin-app.ts"));
check("dev leaves a builtin name to Node", builtinInDev.includes('__require("events")') && !builtinInDev.includes("USERLAND-EVENTS"), builtinInDev.slice(0, 500));

// A bare builtin is a runtime load the island's Node require answers, not a bundle-time error.
writeFileSync(join(appDir, "bare.ts"), `import { readFile } from "fs/promises";\nconsole.log(readFile);\n`);
let bareError = "";
let bare = "";
try {
  bare = await devOutput(join(appDir, "bare.ts"));
} catch (error) {
  bareError = (error as Error).message;
}
check("dev bundles an unprefixed Node builtin", bareError === "" && bare.includes('__require("fs/promises")'), bareError);
writeFileSync(join(appDir, "prefixed.ts"), `import { readFile } from "node:fs/promises";\nconsole.log(readFile);\n`);
let prefixed = "";
try {
  prefixed = await devOutput(join(appDir, "prefixed.ts"));
} catch (error) {
  prefixed = `error: ${(error as Error).message}`;
}
check("dev bundles a node:-prefixed builtin", prefixed.includes('__require("node:fs/promises")'), prefixed.slice(0, 300));

// --- The two resolvers agree, package by package: the file each picks is the same.
for (const pkg of ["native-first", "browser-first", "node-only", "module-sync-first", "module-sync-after"]) {
  const buildPick = /pick = "(\w+)"/.exec(vendoredPick(pkg))?.[1];
  const fromDev = await devPick(pkg);
  check(`build and dev agree on ${pkg}`, buildPick !== undefined && buildPick === fromDev, `${buildPick} vs ${fromDev}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
