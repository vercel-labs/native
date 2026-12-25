#!/usr/bin/env node
// native: compile an HTML/CSS/TS app into a native executable via scriptc.
//
//   native build [app-dir | index.html] [-o out] [--release]
//   native run   [app-dir | index.html] [--release]
//   native dev   [app-dir | index.html] [-o out] [--compiled]
//   native check [app-dir | index.html]
//
// The app is the current directory when none is named, so a package.json script can be just
// `native dev` or `native build`.

import { build, color, compileFrontEnd, htmlPathOf } from "./build.ts";
import { packageLinux } from "./package-linux.ts";
import { releasePlan } from "./release-target.ts";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ROOT } from "./root.ts";

function usage(): never {
  console.error("usage: native <build|run|dev|check> [app-dir | index.html] [-o out] [--release] [--inspect[=port]] [--compiled]");
  console.error("       native --version");
  console.error("Run it from a package.json script (\"build\": \"native build\"), or once with npx @native-sdk/cli <command>.");
  process.exit(2);
}

// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const cmd = args[0];
if (cmd === "--version" || cmd === "-v") {
  // The version of the package the sources (or the executable's runtime sources) came in.
  console.log((JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version);
  process.exit(0);
}
if (cmd === "wpt") {
  const { main } = await import("./wpt.ts");
  await main(args.slice(1));
  process.exit(process.exitCode ?? 0);
}
// The app named after the command, or the current directory when the next argument is an option.
const input = args[1] === undefined || args[1].startsWith("-") ? "." : args[1];
if (!cmd || !["build", "run", "dev", "check"].includes(cmd)) usage();
const oi = args.indexOf("-o");
const out = oi >= 0 ? args[oi + 1] ?? usage() : null;
const release = args.includes("--release");
// `--compiled` makes `native dev` rebuild and relaunch the executable on every script edit, as
// builds always did, instead of rerunning the scripts in the dev host's island.
const compiled = args.includes("--compiled");
// `--inspect` starts the dev inspector on 9229; `--inspect=<port>` chooses the port.
const inspectArg = args.find((arg) => arg === "--inspect" || arg.startsWith("--inspect="));
let inspectPort: number | null = null;
if (inspectArg !== undefined) {
  const text = inspectArg.includes("=") ? inspectArg.slice(inspectArg.indexOf("=") + 1) : "9229";
  const port = Number(text);
  if (!Number.isInteger(port) || port < 0 || port > 65535) usage();
  inspectPort = port;
}

try {
  // A Linux release packages the bundle a build writes: a .deb and an AppImage beside the
  // executable, each with a .desktop entry and the app's icon. macOS release builds are their
  // own path inside the build, so they aren't packaged here. A Windows build, or one whose
  // SCRIPTC_TARGET names another platform, has no packaging path, and says so before anything
  // compiles rather than handing its executable to the wrong packager.
  if (release && (cmd === "build" || cmd === "run")) {
    const plan = releasePlan();
    if (plan.kind === "refused") {
      console.error(plan.message);
      process.exit(2);
    }
    if (plan.kind === "linux") {
      const result = await build(input, out);
      packageLinux(htmlPathOf(input), result);
      if (cmd === "run") {
        const r = spawnSync(result.output, [], { stdio: "inherit" });
        process.exit(r.status ?? 1);
      }
      process.exit(0);
    }
  }
  if (release && (cmd === "dev" || cmd === "check")) {
    console.error(`native: --release is for build and run, not ${cmd}`);
    process.exit(2);
  }
  if (cmd === "build") {
    await build(input, out, false, release);
  } else if (cmd === "run") {
    const exe = (await build(input, out, false, release)).output;
    const r = spawnSync(exe, [], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  } else if (cmd === "dev") {
    const { dev } = await import("./dev.ts");
    await dev(input, out, inspectPort, compiled);
  } else if (cmd === "check") {
    // The same front end a build compiles, so what it reports is what the build would do: the
    // page's scripts' imports included, since their tags and classes count as possible.
    const front = compileFrontEnd(input);
    const { app, diags } = front;
    // The page's scripts are type-checked by the compiler a build runs, so a type error a build
    // stops on is an error here too. `scriptc coverage` analyzes them without generating code,
    // as the dev loop does; its warnings are about how the code compiles and are left out.
    const { runCoverage, writeCoverageProject } = await import("./dev-coverage.ts");
    const entry = writeCoverageProject({ ...front, diagnostics: "" });
    if (entry !== null) {
      const report = await runCoverage(front.appDir, entry, process.env);
      const shownPath = (file: string) => relative(process.cwd(), join(front.appDir, file));
      if (report === null) {
        // A check that could not run is a failed check: letting it pass would clear an app the
        // build then rejects, which is the one thing `native check` exists to catch.
        diags.error(shownPath(relative(front.appDir, front.htmlPath)), 1, 1,
          "the page's scripts weren't type-checked: scriptc coverage did not start, crashed or timed out");
      } else {
        for (const finding of report.findings) {
          if (finding.severity !== "error") continue;
          diags.error(shownPath(finding.file), finding.line, finding.column, `${finding.code}: ${finding.message}`);
        }
      }
    }
    if (diags.list.length) console.error(diags.format(color));
    // The summary counts what was printed: a collapsed warning is one warning on screen.
    const shown = diags.collapsed();
    const errors = shown.filter((d) => d.severity === "error").length;
    const s = app.stats;
    console.error(`native: ${s.elements} nodes, ${s.rules} rules, ${errors} errors, ${shown.length - errors} warnings/notes`);
    process.exit(diags.errorCount > 0 ? 1 : 0);
  } else {
    usage();
  }
} catch (err) {
  // A failed build or a missing file is one line on stderr, not a stack trace. The dev command
  // catches its own build errors and keeps watching.
  // NATIVE_DEBUG prints the stack, for a failure in native itself.
  const debug = process.env.NATIVE_DEBUG !== undefined && process.env.NATIVE_DEBUG !== "";
  console.error(err instanceof Error ? (debug && err.stack !== undefined ? err.stack : err.message) : String(err));
  process.exit(1);
}
