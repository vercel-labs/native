import { builtinModules } from "node:module";

// The package conditions a Native SDK build and a dev bundle resolve with. A library that ships
// more than one implementation names each with a standard exports/imports condition, and Native
// SDK's own is "native": a package can ship `./x.native.ts` for this runtime beside the builds a
// browser or Node picks. Both the build (resolve.ts, which follows Node's own algorithm) and the
// dev island (esbuild) accept the same set, in the package's own key order, so a package never
// silently resolves to one build under `native dev` and another under `native build`.
//
// The list names what is accepted, not an order: an exports object is read in its own key order,
// as Node and TypeScript read it (see build.ts's exportsEntry). `import`/`require` names the ESM
// or CommonJS build, `node` and `browser` the runtime's own, and `default` the catch-all. A
// require() in a vendored CommonJS module takes `require` in place of `import`.

/** The condition Native SDK adds to package resolution: a package's Native SDK build. */
export const NATIVE_CONDITION = "native";

/** The conditions an ES module import resolves with, for a build and for the dev bundle. */
export const IMPORT_CONDITIONS = [NATIVE_CONDITION, "import", "node", "browser", "default"] as const;

/** The conditions a CommonJS require() resolves with: the package's require build, not its import
 *  one, whose requires scriptc can't compile. */
export const REQUIRE_CONDITIONS = [NATIVE_CONDITION, "require", "node", "browser", "default"] as const;

/** The conditions the dev bundle's esbuild build adds on top of its platform's own (`browser`,
 *  for platform "browser"). It includes Node's condition and Node's `module-sync` as well as the
 *  runtime's, so the same package answers the same file in dev and in a build: a package that
 *  lists `module-sync` before `native` takes its synchronously-loadable ESM build in both, as
 *  Node 24 resolves an import. */
export const DEV_CONDITIONS = [NATIVE_CONDITION, "node", "module-sync"] as const;

/**
 * Node's builtin modules as specifiers a dev bundle leaves to the host, which installs Node's
 * `require` before the bundle runs: "fs/promises" as well as "node:fs/promises", what a page
 * imports either way. Names beginning with `_` are Node's internals, not a page's.
 */
export const DEV_EXTERNALS: readonly string[] = [
  ...builtinModules.filter((name) => !name.startsWith("_")),
  "node:*",
  "*.node",
];
