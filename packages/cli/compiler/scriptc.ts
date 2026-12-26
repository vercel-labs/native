// Where the scriptc command is: `node_modules/.bin/scriptc` is a symlink to the native compiler
// on Unix and an npm shell shim on Windows, which a process cannot start directly; the compiler
// itself lives at `scriptc/bin/scriptc.exe` once its install script has run, and in its platform
// package when that script was skipped (npm's allowScripts gate, for instance).
//
// It lives in its own module because two things that must not import the build (the build cache,
// which keys on the compiler's identity) need to resolve the same compiler. The command a shim is
// started as is here too, for the same reason: the build, the dev host and the coverage pass all
// run the compiler, and they run it the same way.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { installedPackage, nodeModulesDirs } from "./installed.ts";

import { ROOT } from "./root.ts";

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

/** The program a resolved compiler is started as, and the arguments that come before a caller's
 *  own. */
export interface ScriptcCommand {
  command: string;
  args: string[];
}

/** Whether `path` names a Windows batch file, which Windows starts through a shell rather than as
 *  a program of its own. */
export function isBatchFile(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".cmd") || lower.endsWith(".bat");
}

/** The words that follow the last command separator on one line of a batch file, each with its
 *  quotes still around it, or null when the line carries a quote it does not close. Every operator
 *  a shell would read on the line (a pipe, a redirect, a caret, a grouping, a second command)
 *  starts the words over, so what comes back is one command's words and nothing else. */
function batchWords(line: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quoted = false;
  for (const char of line) {
    if (quoted) {
      word += char;
      if (char === "\"") quoted = false;
      continue;
    }
    if (char === "\"") {
      word += char;
      quoted = true;
      started = true;
      continue;
    }
    if (char === " " || char === "\t") {
      if (started) {
        words.push(word);
        word = "";
        started = false;
      }
      continue;
    }
    if (char === "&" || char === "|" || char === "^" || char === "(" || char === ")" || char === "<" || char === ">") {
      words.length = 0;
      word = "";
      started = false;
      continue;
    }
    word += char;
    started = true;
  }
  if (quoted) return null;
  if (started) words.push(word);
  return words;
}

/** One word of a shim, with the quotes taken off and the shim's own directory filled in, or null
 *  when it names something this cannot follow: a variable other than the two npm's shim writer
 *  sets. */
function shimWord(word: string, dir: string): string | null {
  let value: string;
  if (word.startsWith("\"")) {
    if (word.length < 2 || !word.endsWith("\"")) return null;
    value = word.slice(1, -1);
    if (value.includes("\"")) return null;
  } else {
    value = word.includes("\"") ? "" : word;
    if (value === "") return null;
  }
  // npm's shim names the program that runs a JavaScript entry `_prog`, and sets it to node.exe
  // beside the shim.
  if (value.toLowerCase() === "%_prog%") return join(dir, "node.exe");
  // The shim's own directory is `dp0` in npm's current writer and `%~dp0` in the older one. A path
  // in a batch file is written with backslashes, so the rest of the word is split on both
  // separators and resolved: the same shim names the same file on either platform.
  const own = /^(?:%dp0%|%~dp0)/i.exec(value);
  if (own === null) return /%|\*|\?/.test(value) ? null : value;
  const parts = value.slice(own[0].length).split(/[\\/]+/).filter((part) => part !== "" && part !== ".");
  // npm's shim names the package above the `.bin` directory (`%dp0%\..\scriptc\bin\scriptc.exe`),
  // so the path is resolved rather than refused for its `..`.
  return resolve(dir, ...parts);
}

/**
 * The command that runs the compiler at `path`. For a Windows batch file that is the program the
 * file's own text names, with the arguments the file always passes before the caller's:
 * `node_modules/.bin/scriptc.cmd` is an npm shim, and Windows starts a batch file through a shell,
 * so the shim is read here and the program it names started directly with its arguments as an
 * array. No line of the shim reaches a shell, and no argument is ever re-read as part of a command
 * line. Every other path is the command itself, with no arguments before the caller's.
 *
 * Answers null for a batch file whose text is not the shape npm's shim writer makes, so a caller
 * reports that the compiler cannot be started rather than handing the file to a shell.
 */
export function scriptcCommand(path: string): ScriptcCommand | null {
  if (!isBatchFile(path)) return { command: path, args: [] };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  // npm's shim hands its own arguments on with `%*`: the words before it on that line are the
  // program and the arguments it always gets.
  const line = text.split(/\r?\n/).find((candidate) => candidate.includes("%*"));
  if (line === undefined) return null;
  const words = batchWords(line.slice(0, line.indexOf("%*")));
  if (words === null || words.length === 0) return null;
  const dir = dirname(resolve(path));
  const command: string[] = [];
  for (const word of words) {
    const resolved = shimWord(word, dir);
    if (resolved === null) return null;
    command.push(resolved);
  }
  // A shim that carries node.exe beside it names that file, and keeps the `node` on PATH for when
  // it is absent: that is the branch its own text takes, so the same choice is made here.
  if (/[\\/]node(?:\.exe)?$/i.test(command[0]) && !existsSync(command[0])) command[0] = "node";
  if (command[0] === "") return null;
  return { command: command[0], args: command.slice(1) };
}
