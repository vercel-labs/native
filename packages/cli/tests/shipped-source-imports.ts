// The sources a package ships for an app build — runtime/, shared/ and host/ — are compiled from
// the installed package, so every relative import in them has to name a file the package contains.
// An import of something a checkout has and the published package leaves out (a compiler module,
// a file that was never added) builds here and fails for every user of the CLI: the compiler
// reports TS2307 and the app build stops with SC0001. The `files` list in package.json is the only
// statement of what a package contains, so the imports are checked against it rather than against
// this checkout.
//   npm test

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files?: string[] };
const shipped = new Set(pkg.files ?? []);

/** The directories an installed package builds an app from: the compiler is bundled into dist/,
 *  and these ship as source for scriptc and the C compiler to compile. */
const SOURCES = ["runtime", "shared", "host"];

/** Whether a package-relative path is one npm would publish: an entry of `files` names it, or
 *  names a directory above it ("runtime" covers "runtime/dom.ts"). */
function published(path: string): boolean {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) if (shipped.has(parts.slice(0, i).join("/"))) return true;
  return false;
}

/** Resolves a relative specifier against the file that imports it, as a package-relative path.
 *  `files` names package paths with "/" separators on every host, so the separator a join puts in
 *  is converted back: on Windows it is "\\", and `published` splits on "/" only, which would read
 *  every relative import in the package as unpublished there. */
function targetPath(file: string, spec: string, joinPath: typeof join = join): string {
  return posix.normalize(joinPath(posix.dirname(file), spec).split("\\").join("/"));
}

/** Every .ts file under a directory, as package-relative paths. */
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    const path = `${dir}/${name}`;
    const stat = statSync(join(ROOT, path));
    if (stat.isDirectory()) sources(path, out);
    else if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

/** The relative specifiers a module imports or re-exports, as written. */
function specifiers(text: string): string[] {
  const out: string[] = [];
  const pattern = /(?:^|[\s(;{])(?:import|export|from)\s*\(?\s*"([^"]+)"/g;
  for (const match of text.matchAll(pattern)) out.push(match[1]!);
  const bare = /(?:^|[\s(;{])import\s*"([^"]+)"/g;
  for (const match of text.matchAll(bare)) out.push(match[1]!);
  return out;
}

check("the package publishes the sources an app build compiles",
  SOURCES.every((dir) => published(dir)), JSON.stringify(pkg.files ?? []));

const files = SOURCES.flatMap((dir) => sources(dir));
const missing: string[] = [];
const unpublished: string[] = [];
let imports = 0;
for (const file of files) {
  for (const spec of specifiers(readFileSync(join(ROOT, file), "utf8"))) {
    if (!spec.startsWith(".")) continue;
    imports++;
    const target = targetPath(file, spec);
    if (!published(target)) unpublished.push(`${file} imports ${spec}`);
    let exists = true;
    try {
      statSync(join(ROOT, target));
    } catch {
      exists = false;
    }
    if (!exists) missing.push(`${file} imports ${spec}`);
  }
}
check("the shipped sources were read", files.length > 0, `${files.length} files, ${imports} imports`);
check("every relative import names a file in the package", unpublished.length === 0,
  unpublished.slice(0, 8).join("; "));
check("every relative import names a file that exists", missing.length === 0, missing.slice(0, 8).join("; "));

// A host whose join separates with "\\" (Windows) has to resolve the same package path, or the
// check above reads every relative import as unpublished there and fails the build.
if (files.length > 0) {
  const sample = files.find((file) => file.includes("/")) ?? files[0]!;
  const spec = `./${posix.basename(sample)}`;
  let windowsJoin = "";
  const windows = targetPath(sample, spec, (dir, child) => (windowsJoin = win32.join(dir, child)));
  check("a Windows host resolves the same package path",
    windowsJoin !== "" && windows === targetPath(sample, spec) && published(windows),
    `${sample} + ${spec} resolved to ${JSON.stringify(windows)}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
