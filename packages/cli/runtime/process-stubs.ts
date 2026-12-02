// Headless process I/O stubs for `NATIVE_STEPS`.
//
// A page that shows what a command printed (a `gh` call, say) can't run headlessly against the
// machine's own tools: the command is missing, slow, or answers something else on every run. A
// `stub` step puts a small program on PATH, ahead of the real one, that prints the stdout, stderr
// and exit code the step names and records every call. The stubs are installed as the page mounts
// — before any of the page's scripts run — so a data loader that calls the command at import
// time sees them too. The `processes` step prints what was called.
//
//   NATIVE_STEPS='stub gh {"stdout":"{\"title\":\"Fix\"}\n","stderr":"warning\n","code":3} | click #refresh | print #out | processes'
//
// A stub is a program name only (no path): the page must spawn it by name for PATH to name the
// stub. A value may hold anything but `|`, which separates the steps.

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What a stub does: the bytes it writes, and the status it exits with. */
interface Stub {
  program: string;
  stdout: string;
  stderr: string;
  code: number;
}

/** A string as a POSIX single-quoted word: everything but `'` is literal. */
function shellQuote(text: string): string {
  return "'" + text.split("'").join("'\\''") + "'";
}

/** A string as the body of a PowerShell single-quoted string. */
function powerShellQuote(text: string): string {
  return "'" + text.split("'").join("''") + "'";
}

/** The environment a stub's own program reads: the record file's path, which the step prints. */
export const PROCESS_LOG_ENV = "NATIVE_PROCESS_LOG";

/** The steps' `stub` declarations, in the order they were written. A bad one stops the run with
 *  the message a bad step gives, before any of the page's scripts can run against the wrong
 *  answer. */
function stubsIn(steps: string): Stub[] {
  const stubs: Stub[] = [];
  for (const raw of steps.split("|")) {
    const step = raw.trim();
    if (!step.startsWith("stub ")) continue;
    const rest = step.slice(5).trim();
    const space = rest.indexOf(" ");
    const program = space < 0 ? rest : rest.slice(0, space);
    if (program === "" || program.includes("/") || program.includes("\\")) {
      console.error(`native: stub needs a program name to put on PATH, not '${program}'`);
      process.exit(1);
    }
    let value: { stdout?: unknown; stderr?: unknown; code?: unknown };
    try {
      value = JSON.parse(space < 0 ? "" : rest.slice(space + 1)) as typeof value;
    } catch {
      console.error(`native: stub '${program}' needs a JSON object, as {"stdout":"…","stderr":"…","code":0}`);
      process.exit(1);
    }
    if (value === null || typeof value !== "object") {
      console.error(`native: stub '${program}' needs a JSON object, as {"stdout":"…","stderr":"…","code":0}`);
      process.exit(1);
    }
    stubs.push({
      program,
      stdout: typeof value.stdout === "string" ? value.stdout : "",
      stderr: typeof value.stderr === "string" ? value.stderr : "",
      code: typeof value.code === "number" && Number.isFinite(value.code) ? Math.trunc(value.code) : 0,
    });
  }
  return stubs;
}

/** Writes the stub `stub` into `dir`, replacing one an earlier stub step put there. */
function writeStub(dir: string, stub: Stub, windows: boolean): void {
  if (windows) {
    // A stub's bytes go in files, and the batch line only names the files: a value with a newline
    // in it would otherwise split this one-line command and the rest of it would run as batches.
    // PowerShell copies the bytes out unchanged, with the exit code the step named.
    const outFile = join(dir, stub.program + ".stdout.bin");
    const errFile = join(dir, stub.program + ".stderr.bin");
    writeFileSync(outFile, stub.stdout);
    writeFileSync(errFile, stub.stderr);
    const copy = [
      `$out = [IO.File]::ReadAllBytes(${powerShellQuote(outFile)})`,
      `$err = [IO.File]::ReadAllBytes(${powerShellQuote(errFile)})`,
      "$o = [Console]::OpenStandardOutput(); $o.Write($out, 0, $out.Length); $o.Flush()",
      "$e = [Console]::OpenStandardError(); $e.Write($err, 0, $err.Length); $e.Flush()",
      `exit ${stub.code}`,
    ].join("; ");
    const script = [
      "@echo off",
      `>>"%${PROCESS_LOG_ENV}%" echo ${stub.program}\t%*`,
      `"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "${copy}"`,
      "",
    ].join("\r\n");
    writeFileSync(join(dir, stub.program + ".cmd"), script);
    return;
  }
  const lines = [
    "#!/bin/sh",
    `printf '%s\\t%s\\n' ${shellQuote(stub.program)} "$*" >> "\${${PROCESS_LOG_ENV}:-/dev/null}"`,
    `printf '%s' ${shellQuote(stub.stdout)}`,
  ];
  if (stub.stderr !== "") lines.push(`printf '%s' ${shellQuote(stub.stderr)} >&2`);
  lines.push(`exit ${stub.code}`, "");
  const path = join(dir, stub.program);
  writeFileSync(path, lines.join("\n"));
  chmodSync(path, 0o755);
}

const installed = { done: false, log: "" };

/**
 * Installs the `stub` steps' programs ahead of PATH, and points the record at a fresh file;
 * returns the record's path ("" when there were no stub steps). Called as the page mounts, before
 * its scripts run. A second call in one process is the same installation.
 */
export function installProcessStubs(): string {
  if (installed.done) return installed.log;
  installed.done = true;
  const steps = process.env["NATIVE_STEPS"];
  if (steps === undefined) return "";
  const stubs = stubsIn(steps);
  if (stubs.length === 0) return "";
  const dir = mkdtempSync(join(tmpdir(), "native-stubs-"));
  const windows = process.platform === "win32";
  for (const stub of stubs) writeStub(dir, stub, windows);
  installed.log = join(dir, "calls");
  process.env[PROCESS_LOG_ENV] = installed.log;
  const path = process.env["PATH"] ?? "";
  process.env["PATH"] = dir + (path === "" ? "" : (windows ? ";" : ":") + path);
  return installed.log;
}

/** Every call the stubs recorded, one per line as `<program>\t<arguments>`, for `processes`. */
export function recordedProcesses(): string {
  const log = process.env[PROCESS_LOG_ENV];
  if (log === undefined || log === "") return "";
  try {
    return readFileSync(log, "utf8");
  } catch {
    // A stub that was never called leaves no file.
    return "";
  }
}
