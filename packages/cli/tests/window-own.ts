// The window's own properties: a build whose fail-closed scan found a program that can reflect
// the global installs a browser's [Global] properties on it — operations as own data properties,
// attributes as own accessors. A build that cannot reflect does not import the installer, so it
// links none of it. Also covers the WPT runner's /resources/WebIDLParser.js alias, which lets the
// idlharness pages compile.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compileApp } from "../compiler/compile.ts";
import { Diagnostics } from "../compiler/diagnostics.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-window-own-"));
const PAGE = `<!doctype html>
<html><head><title>Own</title></head><body><script type="module" src="app.ts"></script></body></html>`;

function app(name: string, script: string): { exe: string; entry: string } {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "index.html"), PAGE);
  writeFileSync(join(root, "app.ts"), script);
  const exe = join(root, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", root, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`${name} build failed\n${b.stderr.slice(-1200)}`);
  return { exe, entry: readFileSync(join(root, ".native", "entry.ts"), "utf8") };
}

function run(exe: string): string[] {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "wait 600" } });
  if (r.status !== 0) throw new Error(`run failed (exit ${r.status}) ${r.stderr.slice(-600)}`);
  return r.stdout.split("\n").filter((line) => line !== "");
}

// --- A program that reflects the global sees the browser's own properties.
const reflective = app("reflective", `
const log = (s: string): void => { console.log(s); };
const fetchDesc = Object.getOwnPropertyDescriptor(window, "fe" + "tch");
log("fetch own " + (fetchDesc === undefined ? "no" : "yes")
  + " data " + (fetchDesc === undefined ? "" : typeof fetchDesc.value)
  + " flags " + (fetchDesc === undefined ? "" : fetchDesc.writable + " " + fetchDesc.enumerable + " " + fetchDesc.configurable));
log("fetch same " + (window.fetch === fetch) + " " + (typeof window.fetch));
const addDesc = Object.getOwnPropertyDescriptor(window, "addEventListener");
log("add " + (addDesc === undefined ? "none" : typeof addDesc.value + " " + addDesc.writable + " " + addDesc.enumerable + " " + addDesc.configurable));
log("document readable " + (window.document === document));
const selfDesc = Object.getOwnPropertyDescriptor(window, "self");
log("self " + (selfDesc === undefined ? "none" : typeof selfDesc.get + " " + (selfDesc.get !== undefined && selfDesc.get.call(window) === window)));
const eventDesc = Object.getOwnPropertyDescriptor(window, "event");
log("event accessor " + (eventDesc !== undefined && typeof eventDesc.get === "function"));
const dispatchDesc = Object.getOwnPropertyDescriptor(window, "dispatchEvent");
log("eventtarget " + (dispatchDesc === undefined ? "none" : typeof dispatchDesc.value));
`);
const reflectiveOut = run(reflective.exe);
check("a reflecting build imports the window's own properties", reflective.entry.includes("window-own.ts"), reflective.entry);
check("fetch is an own data property", reflectiveOut.includes("fetch own yes data function flags true true true"), reflectiveOut.join(" | "));
check("window.fetch is the same function as the global", reflectiveOut.includes("fetch same true function"), reflectiveOut.join(" | "));
check("a method is an own data property", reflectiveOut.includes("add function true true true"), reflectiveOut.join(" | "));
check("the document attribute still reads", reflectiveOut.includes("document readable true"), reflectiveOut.join(" | "));
check("self is an own accessor of the window", reflectiveOut.includes("self function true"), reflectiveOut.join(" | "));
check("event is an own accessor", reflectiveOut.includes("event accessor true"), reflectiveOut.join(" | "));
check("an inherited method is an own data property", reflectiveOut.includes("eventtarget function"), reflectiveOut.join(" | "));

// --- A program that cannot reflect links none of the installer: it pays nothing for it.
const plain = app("plain", `document.title = "plain";\n`);
check("a plain build does not import the window's own properties", !plain.entry.includes("window-own.ts"), plain.entry);
check("a plain build still runs", run(plain.exe).length === 0);

// --- The WPT runner serves the parser the idlharness pages name from the webidl2 bundle the
// checkout holds; a page of an app keeps the not-found error.
const wptRoot = mkdtempSync(join(tmpdir(), "native-window-own-wpt-"));
mkdirSync(join(wptRoot, "resources", "webidl2", "lib"), { recursive: true });
writeFileSync(join(wptRoot, "resources", "webidl2", "lib", "webidl2.js"), "globalThis.WebIDL2 = { parse() { return []; } };\n");
mkdirSync(join(wptRoot, "html", "dom"), { recursive: true });
writeFileSync(join(wptRoot, "html", "dom", "page.html"),
  `<script src=/resources/WebIDLParser.js></script><script>document.title = "x";</script>`);
const page = join(wptRoot, "html", "dom", "page.html");
const runnerDiags = new Diagnostics();
const runnerApp = compileApp(page, runnerDiags, { root: wptRoot, runner: true });
check("the WPT runner resolves WebIDLParser.js from webidl2",
  runnerDiags.errorCount === 0 && runnerApp.scripts.some((s) => s.path !== null && s.path.endsWith("webidl2.js")),
  runnerDiags.format(false).slice(0, 400));
const appDiags = new Diagnostics();
compileApp(page, appDiags, { root: wptRoot });
check("an app's missing script keeps its error",
  appDiags.list.some((d) => d.message.includes("'/resources/WebIDLParser.js' not found"))
  || appDiags.list.some((d) => d.message.includes("/resources/WebIDLParser.js")),
  appDiags.format(false).slice(0, 400));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
