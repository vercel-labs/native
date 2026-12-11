// Where the scriptc command is: `node_modules/.bin/scriptc` is a symlink to the native compiler
// on Unix and an npm shell shim on Windows, which a process cannot start directly; the compiler
// itself lives at `scriptc/bin/scriptc.exe` once its install script has run, and in its platform
// package when that script was skipped (npm's allowScripts gate, for instance).
//
// It lives in its own module because two things that must not import the build (the build cache,
// which keys on the compiler's identity) need to resolve the same compiler.

import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installedPackage, nodeModulesDirs } from "./installed.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const PLACEHOLDER_BYTES = 4096;

export function findScriptc(): string {
  // A path named outright wins: it is how a checkout of the compiler itself, or a build of it in a
  // directory of its own, is used without installing anything over the project.
  const chosen = process.env.NATIVE_SCRIPTC;
  if (chosen !== undefined && chosen !== "" && existsSync(chosen)) return chosen;
  // scriptc ships a placeholder script as its executable until its install script swaps the
  // release binary in, so a placeholder is passed over for the platform package's own binary.
  const scriptcDir = installedPackage(ROOT, "scriptc");
  const installed = scriptcDir === null ? null : join(scriptcDir, "bin", "scriptc.exe");
  if (installed !== null && existsSync(installed) && statSync(installed).size > PLACEHOLDER_BYTES) return installed;
  // The platform package sits beside scriptc: in its own node_modules under pnpm, and in the
  // nearest one above it, or above the CLI, when npm hoists it.
  const searched = [...(scriptcDir === null ? [] : nodeModulesDirs(scriptcDir)), ...nodeModulesDirs(ROOT)];
  for (const modules of searched) {
    const scoped = join(modules, "@scriptc");
    if (!existsSync(scoped)) continue;
    for (const name of readdirSync(scoped)) {
      if (!name.startsWith("cli-")) continue;
      for (const rel of [["dist", "bin", "scriptc.exe"], ["bin", "scriptc.exe"], ["dist", "bin", "scriptc"],
                         ["bin", "scriptc"]]) {
        const candidate = join(scoped, name, ...rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  if (installed !== null && existsSync(installed)) return installed;
  // npm's own shim: on Windows a .cmd beside the .exe a package's install script places, and it is
  // what a project that replaced the compiler (a checkout's own CLI, a build of main) ends up
  // with. The executable above is the published release, so the shim is only reached when that
  // is gone.
  for (const modules of nodeModulesDirs(ROOT)) {
    for (const name of ["scriptc.cmd", "scriptc"]) {
      const local = join(modules, ".bin", name);
      if (existsSync(local)) return local;
    }
  }
  return "scriptc";
}
