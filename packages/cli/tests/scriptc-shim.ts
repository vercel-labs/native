// The compiler on Windows: `node_modules/.bin/scriptc.cmd` is an npm shim, and Windows starts a
// batch file through a shell rather than as a program of its own. The shim is read and the program
// its own text names is started directly with its arguments as an array, so no line of the shim
// reaches a shell and no argument is re-read as part of a command line. A batch file whose text
// names no program that way is refused rather than handed to a shell.
//   node tests/scriptc-shim.ts

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runScriptc } from "../compiler/build.ts";
import { isBatchFile, scriptcCommand } from "../compiler/scriptc.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const work = mkdtempSync(join(tmpdir(), "native-scriptc-shim-"));

/** A `.bin` directory with an npm shim named scriptc.cmd holding `text`, and the directory. */
function shimDir(name: string, text: string): { dir: string; file: string } {
  const dir = join(work, name, "node_modules", ".bin");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "scriptc.cmd");
  writeFileSync(file, text);
  return { dir, file };
}

/** The package path npm's shim writes as `%dp0%\..\scriptc\bin\<name>`, resolved. */
function beside(dir: string, name: string): string {
  return resolve(dir, "..", "scriptc", "bin", name);
}

/** Whether every word of a command is passed as one thing: no shell operator, no unevaluated
 *  variable, and nothing that would only make sense as part of a command line. */
function plain(words: readonly string[]): boolean {
  return words.every((word) => word !== "" && !/[$%`"'|&<>^*?]/.test(word));
}

// A program is the command itself, with nothing before the caller's arguments.
const program = join(work, "scriptc.exe");
ok("a program path is not a batch file", !isBatchFile(program));
const direct = scriptcCommand(program);
ok("a program path is the command itself", direct !== null && direct.command === program && direct.args.length === 0,
  JSON.stringify(direct));
ok("a batch file is one", isBatchFile("C:\\app\\node_modules\\.bin\\scriptc.cmd") &&
  isBatchFile("C:\\app\\node_modules\\.bin\\scriptc.BAT"));

// npm's current shim (cmd-shim), for a target that is its own executable: the last line, straight
// after the head, names the target and hands its own arguments on with `%*`.
const NATIVE = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "\"%dp0%\\..\\scriptc\\bin\\scriptc.exe\" %*",
  "",
].join("\r\n");
const nativeShim = shimDir("native", NATIVE);
const nativeCommand = scriptcCommand(nativeShim.file);
ok("an npm shim for an executable names that executable",
  nativeCommand !== null && nativeCommand.command === beside(nativeShim.dir, "scriptc.exe"), JSON.stringify(nativeCommand));
ok("and nothing of the shim is passed with it",
  nativeCommand !== null && nativeCommand.args.length === 0 && plain([nativeCommand.command]), JSON.stringify(nativeCommand));
ok("the shim itself is never the command",
  nativeCommand !== null && nativeCommand.command.toLowerCase() !== nativeShim.file.toLowerCase(), JSON.stringify(nativeCommand));

// npm's shim for a JavaScript target runs it with node: the node.exe beside the shim when there is
// one, and the node on PATH when there isn't, which is the branch its own text takes.
const SCRIPT = (prog: string): string => [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  "IF EXIST \"%dp0%\\node.exe\" (",
  "  SET \"_prog=%dp0%\\node.exe\"",
  ") ELSE (",
  "  SET \"_prog=node\"",
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "${prog}"  "%dp0%\\..\\scriptc\\bin\\scriptc.js" %*`,
  "",
].join("\r\n");
const scriptShim = shimDir("script", SCRIPT("%_prog%"));
const scriptCommand = scriptcCommand(scriptShim.file);
ok("a JavaScript target runs under the node on PATH when the shim carries none",
  scriptCommand !== null && scriptCommand.command === "node", JSON.stringify(scriptCommand));
ok("with the script as its one argument",
  scriptCommand !== null && scriptCommand.args.length === 1 && scriptCommand.args[0] === beside(scriptShim.dir, "scriptc.js"),
  JSON.stringify(scriptCommand));

const withNode = shimDir("script-node", SCRIPT("%_prog%"));
writeFileSync(join(withNode.dir, "node.exe"), "");
const nodeCommand = scriptcCommand(withNode.file);
ok("the node.exe beside the shim is used when there is one",
  nodeCommand !== null && nodeCommand.command === join(withNode.dir, "node.exe"), JSON.stringify(nodeCommand));

// The older shim shape names its two branches on the lines that carry the arguments, and prefers
// the node.exe beside it the same way.
const OLD = [
  "@IF EXIST \"%~dp0\\node.exe\" (",
  "  \"%~dp0\\node.exe\"  \"%~dp0\\..\\scriptc\\bin\\scriptc.js\" %*",
  ") ELSE (",
  "  @SETLOCAL",
  "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
  "  node  \"%~dp0\\..\\scriptc\\bin\\scriptc.js\" %*",
  ")",
  "",
].join("\r\n");
const oldShim = shimDir("old", OLD);
const oldCommand = scriptcCommand(oldShim.file);
ok("the older shim shape resolves too",
  oldCommand !== null && oldCommand.command === "node" &&
  oldCommand.args.length === 1 && oldCommand.args[0] === beside(oldShim.dir, "scriptc.js"), JSON.stringify(oldCommand));

// A fixed argument the shim always passes comes before the caller's, as one argument.
const ARGS = [
  "@ECHO off",
  "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\..\\scriptc\\bin\\scriptc.js\" \"--flag one\" %*",
  "",
].join("\r\n");
const argsShim = shimDir("args", ARGS);
const argsCommand = scriptcCommand(argsShim.file);
ok("an argument the shim passes stays one argument",
  argsCommand !== null && argsCommand.args.length === 2 && argsCommand.args[0] === beside(argsShim.dir, "scriptc.js") &&
  argsCommand.args[1] === "--flag one", JSON.stringify(argsCommand));

// A batch file that names no program this can start is refused: it is never handed to a shell.
const noProgram = shimDir("no-program", "@ECHO off\r\necho nothing here\r\n");
ok("a batch file with no program is refused", scriptcCommand(noProgram.file) === null);
const variable = shimDir("variable", "endLocal & \"%SOMETHING_ELSE%\" \"%dp0%\\..\\x.exe\" %*\r\n");
ok("a program named by another variable is refused", scriptcCommand(variable.file) === null);
const unquoted = shimDir("unquoted", "endLocal & \"%dp0%\\..\\x.exe %*\r\n");
ok("a line whose quote is never closed is refused", scriptcCommand(unquoted.file) === null);
const missing = join(work, "absent", ".bin", "scriptc.cmd");
ok("a shim that cannot be read is refused", scriptcCommand(missing) === null);

// What a build runs is the command with the caller's arguments handed over as an array: no shell
// reads them, so an argument that means something to a shell arrives as it was written.
if (process.platform !== "win32") {
  const echo = join(work, "echo-args");
  writeFileSync(echo, ["#!/bin/sh", "for arg in \"$@\"; do printf '%s\\n' \"$arg\"; done", ""].join("\n"));
  chmodSync(echo, 0o755);
  const previous = process.env["NATIVE_SCRIPTC"];
  process.env["NATIVE_SCRIPTC"] = echo;
  try {
    const args = ["a b", "$(echo expanded)", "*", "u;v"];
    const result = await runScriptc(args);
    const lines = result.stdout.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    ok("every argument arrives as it was written", JSON.stringify(lines) === JSON.stringify(args),
      JSON.stringify(lines));
  } finally {
    if (previous === undefined) delete process.env["NATIVE_SCRIPTC"];
    else process.env["NATIVE_SCRIPTC"] = previous;
  }
}

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall passed");
