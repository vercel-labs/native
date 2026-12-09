// The window's network APIs are registered by the modules that implement them, so an app links
// only the ones it uses — and links all of them when it could reach one in a way the name scan
// can't see (a computed access, an `in` test, generated code), so code that works in Chrome never
// sees `undefined`. A dependency's `typeof fetch` links fetch too.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { programReachesGlobalsDynamically } from "../compiler/build.ts";

const PAGE = `<!doctype html>
<html><head><title>Registry</title></head><body><script src="app.ts"></script></body></html>`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// --- The scan that decides fail-closed linking.
const scan = mkdtempSync(join(tmpdir(), "native-net-scan-"));
const cases: [string, string, boolean][] = [
  ["computed window access", `const f = (window as any)["fe" + "tch"];\nconsole.log(f);\n`, true],
  ["computed globalThis access", `const f = (globalThis as any)[name];\nconsole.log(f);\n`, true],
  ["an `in` feature test", `console.log(("fe" + "tch") in globalThis);\n`, true],
  ["eval", `eval("1");\n`, true],
  ["new Function", `new Function("return 1")();\n`, true],
  ["typeof fetch", `console.log(typeof fetch);\n`, false],
  ["a plain page", `document.title = "x";\n`, false],
];
for (const [name, body, expected] of cases) {
  const dir = join(scan, name.replace(/[^a-z]+/gi, "-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "app.ts"), body);
  check(`the scan sees ${name} as ${expected ? "dynamic" : "static"}`, programReachesGlobalsDynamically(dir) === expected);
}
const dir = mkdtempSync(join(tmpdir(), "native-net-registry-"));
let builds = 0;
function app(name: string, script: string, extra?: (root: string) => void): string {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "index.html"), PAGE);
  writeFileSync(join(root, "app.ts"), script);
  extra?.(root);
  const exe = join(root, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", root, "-o", exe], { encoding: "utf8" });
  builds++;
  if (b.status !== 0) throw new Error(`${name} build failed\n${b.stderr.slice(-1200)}`);
  return exe;
}
function run(exe: string): string[] {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "wait 600" } });
  if (r.status !== 0) throw new Error(`run failed (exit ${r.status}) ${r.stderr.slice(-600)}`);
  return r.stdout.split("\n").filter((line) => line !== "");
}

// --- An app that names the APIs gets Chrome's window shape.
const shape = app("shape", `
const log = (s: string): void => { console.log(s); };
log("fetch " + (window.fetch === fetch) + " " + (typeof fetch));
log("web " + (window.WebSocket === WebSocket) + " " + (typeof WebSocket));
log("headers " + (window.Headers === Headers) + " " + (window.Request === Request));
log("idb " + (typeof indexedDB) + " " + (window.indexedDB === indexedDB));
`);
const shapeOut = run(shape);
check("window exposes the same fetch", shapeOut.includes("fetch true function"), shapeOut.join(" | "));
check("window exposes the same WebSocket and Headers", shapeOut.includes("web true function") && shapeOut.includes("headers true true"), shapeOut.join(" | "));
check("window exposes the same IndexedDB", shapeOut.includes("idb object true"), shapeOut.join(" | "));

// --- An app that reaches fetch only through computed names still gets it.
const dynamic = app("dynamic", `
const log = (s: string): void => { console.log(s); };
const grabbed = (window as any)["fe" + "tch"];
log("computed " + (typeof grabbed));
log("in " + (("fe" + "tch") in window));
log("request " + (typeof (window as any)["XMLHttp" + "Request"]));
`);
const dynamicOut = run(dynamic);
check("a computed access still finds fetch", dynamicOut.includes("computed function"), dynamicOut.join(" | "));
check("an `in` test still finds the API", dynamicOut.includes("in true"), dynamicOut.join(" | "));
check("a computed access still finds XMLHttpRequest", dynamicOut.includes("request function"), dynamicOut.join(" | "));

// --- A dependency's `typeof fetch` links fetch for the app.
const dep = app("dependency", `
import { has } from "feat-dep";
const log = (s: string): void => { console.log(s); };
log("dep " + has);
`, (root) => {
  const pkg = join(root, "node_modules", "feat-dep");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "feat-dep", type: "module", main: "./index.js" }));
  writeFileSync(join(pkg, "index.js"), `export const has = typeof fetch === "function" ? "yes" : "no";\n`);
});
check("a dependency's typeof fetch sees it", run(dep).includes("dep yes"));

// --- An app that names nothing drops the network stack: no fetch module in its binary.
const plain = app("plain", `document.title = "plain";\n`);
/** The binaries are large: read the bytes and search for the fetch module's message. */
const hasFetch = (path: string): boolean => readFileSync(path).includes(Buffer.from("Failed to fetch"));
check("an app that names the APIs has the fetch module", hasFetch(shape));
check("an app that names nothing drops the fetch module", !hasFetch(plain));
check("an app that reaches it dynamically links the fetch module", hasFetch(dynamic));
console.log(`(${builds} builds)`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
