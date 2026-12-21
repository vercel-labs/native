// `scriptc coverage` in native dev: what a release build would analyze, checked in the
// background after the island has run the app's new scripts. The island runs the app as Node
// does, so code the compiler refuses or cannot type still runs in dev; this is the report that
// says so before a release build does. It never blocks the reload: the analysis runs in a child
// process, its answer is reported when it arrives, and an edit that lands while it runs asks for
// one more pass.
//
// The project it analyzes is the app's own sources with the DOM names the build gives them
// (dom-globals.ts), under a tsconfig with the app's JSX settings — the closest cheap stand-in
// for the generated project a build compiles, without compiling or linking anything.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ensureBuildSubdir, prepareBuildDir, removeBuildPath, writeBuildFile } from "./build-dir.ts";
import { FEATURES_FILE } from "./features.ts";
import type { AppBuild, SourceLine } from "./build.ts";
import { appNamesDomLib, classicScriptsTypeChecked, declarationsLoadDomLib, domGlobalsFor, findScriptc, jsxSettings, prepareAnalysisProject, writeBuildTsconfigFor, writeClassicScripts } from "./build.ts";
import { scriptcCommand } from "./scriptc.ts";
import { importPath } from "./scripts.ts";

import { ROOT } from "./root.ts";
const RUNTIME = join(ROOT, "runtime");

/** One thing the compiler reports about the app: an error, a warning, or a note. */
export interface CoverageFinding {
  code: string;
  severity: string;
  /** The file it is about, relative to the app directory when it is in it. */
  file: string;
  line: number;
  column: number;
  message: string;
}

export interface CoverageReport {
  /** The coverage command's own headline, e.g. "4 of 4 statements compile statically". */
  summary: string;
  findings: CoverageFinding[];
}

/** The directory the analysis reads: generated entry, DOM declarations and tsconfig. */
function projectDir(appDir: string): string {
  return join(appDir, ".native", "coverage");
}

/**
 * Where each line of the classic scripts' module was written, by that module's path: the dev
 * command writes a project per edit and analyzes the one it just wrote, so the last one written is
 * the one a finding belongs to.
 */
const classicOrigins = new Map<string, readonly (SourceLine | null)[]>();

/** The app's own line a line of the classic scripts' module came from, or null for a line the
 *  module's writer added. */
function classicSourceLine(file: string, line: number): SourceLine | null {
  const origins = classicOrigins.get(file);
  if (origins === undefined || line < 1 || line > origins.length) return null;
  return origins[line - 1];
}

/**
 * Writes the analysis project for the app and returns its entry, or null when the page has no
 * scripts a build type-checks. The sources are imported where they sit, so the app's own
 * node_modules and tsconfig-visible packages resolve as they do in a build.
 */
export function writeCoverageProject(built: AppBuild): string | null {
  const appDir = built.appDir;
  const scripts = built.app.scripts.filter((s) => s.module && s.path !== null).map((s) => s.path!);
  // The page's classic scripts are compiled in one module of their own (see writeClassicScripts),
  // which the build type-checks when they are all TypeScript. Importing that module analyzes them
  // as the build does, sharing one scope, so an error a build stops on is one this reports. A page
  // whose scripts are all classic has nothing else to analyze.
  const classic = built.app.scripts.filter((s) => !s.module);
  const classicChecked = classicScriptsTypeChecked(classic);
  const buildDir = prepareBuildDir(appDir);
  const dir = projectDir(appDir);
  // The analysis project is this build's own directory: a link left at it is unlinked itself and
  // the directory made again, so the analysis never reads or writes through it.
  removeBuildPath(buildDir, dir);
  if (scripts.length === 0 && !classicChecked) return null;
  ensureBuildSubdir(buildDir, "coverage");
  // The app's sources as a build writes them: copies whose DOM names are imports of the runtime's
  // own values (a build binds them that way; an app file run as a module would otherwise have no
  // `document` at all), and the dependencies they reach copied beside them.
  const srcOut = join(dir, "src");
  let jsxImportSource: string | null = null;
  try {
    jsxImportSource = prepareAnalysisProject(appDir, srcOut).jsxImportSource;
  } catch {
    // A JSX runtime that cannot be wired here is not the dev loop's to fail on: the analysis
    // falls back to the app's own import source.
  }
  const files = scripts.map((file) => join(srcOut, relative(appDir, file)));
  // The one module the page's classic scripts share, written as a build writes it, with the line
  // of the app's own source each of its lines came from.
  const classicFiles = classicChecked
    ? writeClassicScripts(srcOut, classic, built.app.handlers, appDir, built.htmlPath)
    : null;
  if (classicFiles !== null) classicOrigins.set(classicFiles.file, classicFiles.origins);
  // As a build does: a copied declaration that asks for the browser's DOM library declares the
  // names dom-globals.ts would, and two declarations of them can't coexist (see
  // declarationsLoadDomLib), so the DOM is left to that library.
  // The same rule a build uses: the runtime's DOM names are written only when the copied
  // declarations don't bring the browser library and the app's own tsconfig doesn't ask for it
  // either. A non-JSX app with `lib: ["esnext", "dom"]` gets the DOM from its tsconfig, so the
  // aliases would collide with it — and `native check` would reject what the build accepts.
  const domGlobals = !declarationsLoadDomLib(srcOut) && (jsxImportSource !== null || !appNamesDomLib(appDir));
  if (domGlobals) writeBuildFile(buildDir, join(dir, "dom-globals.ts"), domGlobalsFor(buildDir));
  else removeBuildPath(buildDir, join(dir, "dom-globals.ts"));
  const entry = join(dir, "entry.ts");
  writeBuildFile(buildDir, entry, [
    "// Generated by native dev: the page's scripts, typed the way the release build types",
    "// them (the DOM names come from the runtime's declarations, not a browser library).",
    ...(domGlobals ? ['import "./dom-globals.ts";'] : []),
    ...files.map((file) => `import ${JSON.stringify(importPath(dir, file))};`),
    ...(classicFiles === null ? [] : [`import ${JSON.stringify(importPath(dir, classicFiles.file))};`]),
    "",
  ].join("\n"));
  const jsx = jsxSettings(appDir, false);
  const compilerOptions: { [key: string]: unknown } = { jsx: jsx.jsx, strictNullChecks: true };
  if (jsx.jsx === "react") {
    compilerOptions.jsxFactory = jsx.jsxFactory;
    compilerOptions.jsxFragmentFactory = jsx.jsxFragmentFactory;
  } else {
    compilerOptions.jsxImportSource = jsxImportSource ?? jsx.jsxImportSource;
  }
  // The features module a build writes beside this analysis, or the all-on default when the
  // build has not written one: a source that imports `@native/features` still resolves.
  const features = join(appDir, ".native", FEATURES_FILE);
  // The project extends the app's own tsconfig, as a build's does: the settings a build keeps
  // (strictness, lib, paths, baseUrl) are the ones `native check` has to type-check against, or
  // it rejects scripts the build accepts.
  writeBuildTsconfigFor(dir, appDir, compilerOptions,
    existsSync(features) ? features : join(ROOT, "runtime", "features-default.ts"));
  return entry;
}

/** A finding's identity, for telling the ones an edit added from the ones already reported. */
export function findingKey(finding: CoverageFinding): string {
  return `${finding.code}:${finding.file}:${finding.line}:${finding.column}:${finding.message}`;
}

interface DiagnosticsJson {
  success?: boolean;
  stats?: { statementsTotal?: number; statementsStatic?: number; statementsDynamic?: number };
  groups?: {
    code?: string;
    severity?: string;
    message?: string;
    primary?: { file?: string; line?: number; column?: number };
  }[];
}

/** How long an analysis may run before it is killed: minutes on a large app, never 0. */
const COVERAGE_TIMEOUT_MS = 180_000;

/** Runs `scriptc coverage` on the entry in a child process. Answers null when the run could not
 *  happen at all (the compiler failed to start or was killed); the caller keeps the last answer. */
export async function runCoverage(appDir: string, entry: string, env: NodeJS.ProcessEnv,
  signal?: AbortSignal): Promise<CoverageReport | null> {
  return new Promise((answer) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (report: CoverageReport | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      answer(report);
    };
    let child;
    // The compiler twice over: its own path, and on Windows the program its npm shim names, since
    // a batch file is not a program a process can start.
    const compiler = scriptcCommand(findScriptc());
    if (compiler === null) {
      answer(null);
      return;
    }
    try {
      child = spawn(compiler.command, [...compiler.args, "coverage", entry, "--print=diagnostics"], {
        cwd: appDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      done(null);
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(null);
    }, COVERAGE_TIMEOUT_MS);
    // A newer edit asks for a pass on newer sources: the one in flight is analysing code the
    // page no longer has.
    signal?.addEventListener("abort", () => {
      child.kill("SIGKILL");
      done(null);
    }, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 1024 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", () => done(null));
    child.on("close", () => {
      const start = stdout.indexOf("{");
      if (start < 0) {
        done(null);
        return;
      }
      let json: DiagnosticsJson;
      try {
        json = JSON.parse(stdout.slice(start)) as DiagnosticsJson;
      } catch {
        done(null);
        return;
      }
      // The app's own files only: the analysis also compiles the SDK runtime and the app's
      // dependencies, whose warnings are not the app author's to fix in a dev loop.
      const findings: CoverageFinding[] = [];
      for (const group of json.groups ?? []) {
        const primary = group.primary ?? {};
        const rawFile = primary.file ?? "";
        const shown = appFileOf(appDir, rawFile);
        if (shown === null) continue;
        // A finding in the module the page's classic scripts share belongs to the script it came
        // from, on the line the script wrote: the module's own lines are the writer's doing.
        const own = classicSourceLine(rawFile, primary.line ?? 0);
        const at = own === null ? null : appFileOf(appDir, own.file);
        findings.push({
          code: group.code ?? "",
          severity: group.severity ?? "error",
          file: own === null || at === null ? shown : at,
          line: own === null || at === null ? primary.line ?? 0 : own.line,
          column: own === null || at === null ? primary.column ?? 0 : 1,
          message: group.message ?? "",
        });
      }
      const stats = json.stats;
      const summary = stats === undefined || stats.statementsTotal === undefined
        ? (json.success === false ? "not analyzable" : "")
        : `${stats.statementsStatic ?? 0} of ${stats.statementsTotal} statements compile statically` +
          (stats.statementsDynamic !== undefined && stats.statementsDynamic > 0 ? `, ${stats.statementsDynamic} in the dynamic tier` : "");
      done({ summary, findings });
    });
  });
}

/** A file as the app author names it (relative to the app directory), or null for a file that is
 *  not the app's: the SDK runtime, a package, or a copy the analysis project made of a source. */
function appFileOf(appDir: string, file: string): string | null {
  if (file === "") return null;
  const inside = relative(appDir, file);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return null;
  const parts = inside.split(sep);
  if (parts.includes("node_modules")) return null;
  // The analysis compiles copies under .native/coverage/src; the finding belongs to the source.
  const copy = join(".native", "coverage", "src") + sep;
  const shown = inside.startsWith(copy) ? inside.slice(copy.length) : inside;
  const portable = shown.split(sep).join("/");
  // The build vendors the app's dependencies beside its sources; their warnings are not the
  // app author's to fix in a dev loop.
  if (portable.startsWith("deps/")) return null;
  return portable;
}
