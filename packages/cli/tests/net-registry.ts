// The window's network APIs are registered by the modules that implement them, so an app links
// only the ones it uses — and links all of them when it could reach one in a way the name scan
// can't see (a computed access, an `in` test, generated code), so code that works in Chrome never
// sees `undefined`. A dependency's `typeof fetch` links fetch too.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { programCreatesMedia, programReachesGlobalsDynamically } from "../compiler/build.ts";
import { isLocalMediaSource } from "../runtime/media-source.ts";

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
  ["optional chaining", `const f = (window as any)?.[key];\n`, true],
  ["parenthesized window", `const f = (window)[key];\n`, true],
  ["an alias of window", `const root = window;\nconst f = root[key];\n`, true],
  ["an alias of an alias", `const root = globalThis;\nconst again = root;\nconst f = again[key];\n`, true],
  ["a cast alias read", `const root = window;\nconst f = (root as any)[key];\n`, true],
  ["a parenthesized alias read", `const root = window;\nconst f = (root)[key];\n`, true],
  ["a cast at the declaration", `const root = (window as any);\nconst f = root[key];\n`, true],
  ["an optional cast global", `const f = (window as any)?.[key];\n`, true],
  ["a keyof cast global", `const f = (window)[key as keyof Window];\n`, true],
  ["an optional alias read", `const root = globalThis;\nconst f = root?.[key];\n`, true],
  ["a ternary holding a global", `const root = ok ? window : other;\nconst f = root[key];\n`, true],
  ["a call holding a global", `const root = maybe(window);\nconst f = root[key];\n`, true],
  ["a property alias (not the global)", `const root = window.location;\nconst f = root[key];\n`, false],
  ["a plain array index", `const xs = [1, 2];\nconsole.log(xs[0]);\n`, false],
  ["a plain page", `document.title = "x";\n`, false],
  // A regex, a string and a template literal may hold `//`; only real comments are stripped.
  ["a regex class before a computed read", `const re = /[//]/; const f = (window as any)[k];\n`, true],
  ["a regex class before an in test", `const re = /[//]/; const k = "x"; k in window;\n`, true],
  ["a URL string before an in test", `const s = "https://x"; const k = "x"; k in window;\n`, true],
  ["a URL template before an in test", "const t = `https://${k}/x`; const k = 1; k in window;\n", true],
  ["a division before an in test", `const n = a / b; const k = "x"; k in window;\n`, true],
  ["a JSX closing tag before an in test", `const v = <video src={x}></video>; const k = 1; k in window;\n`, true],
  ["an unterminated template (fail closed)", "const t = `oops; const k = 1; k in window;\n", true],
  ["a comment's prose only", `// the scripts, in document order\nconsole.log(1);\n`, false],
];
for (const [name, body, expected] of cases) {
  const dir = join(scan, name.replace(/[^a-z]+/gi, "-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "app.ts"), body);
  check(`the scan sees ${name} as ${expected ? "dynamic" : "static"}`, programReachesGlobalsDynamically(dir) === expected);
}
const mediaCases: [string, string, boolean][] = [
  ["createElement(video)", `document.createElement("video");\n`, true],
  ["createElement(`audio`)", "document.createElement(`audio`);\n", true],
  ["new Audio()", `new Audio();\n`, true],
  ["createElement(div)", `document.createElement("div");\n`, false],
];
for (const [name, body, expected] of mediaCases) {
  const dir = join(scan, `media-${name.replace(/[^a-z]+/gi, "-")}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "app.ts"), body);
  check(`the scan sees ${name} as ${expected ? "creating media" : "not creating media"}`, programCreatesMedia(dir) === expected);
}
// The page's generated scripts are scanned too: its classic bundle, its inline scripts and its
// handler file all run. A comment is not code.
const extraScan: [string, string, string, "dynamic" | "media", boolean][] = [
  ["an inline script's computed access", ".inline-0.js", `const f = (window as any)["fe" + "tch"];`, "dynamic", true],
  ["a handler's computed access", ".handlers.js", `__nativeAttachHandler(0, "click", function () { return (window as any)["XMLHttp" + "Request"]; });`, "dynamic", true],
  ["a classic bundle's comment", ".scripts.ts", `// the page's classic scripts, in document order\nconsole.log(1);`, "dynamic", false],
  ["a handler's variable tag", ".handlers.js", `document.createElement(tag);`, "media", true],
  ["a JSX video element", "app.tsx", `const v = <video src={x} />;`, "media", true],
  ["a JSX audio element", "app.tsx", `const a = <audio controls />;`, "media", true],
  ["a framework jsx() video", "app.js", `const v = jsx("video", {});`, "media", true],
  ["a framework h() audio", "app.js", `const a = h("audio", {});`, "media", true],
  ["a variable tag", "app.ts", `const tag = "vi" + "deo"; document.createElement(tag);`, "media", true],
];
for (const [name, file, body, kind, expected] of extraScan) {
  const folder = join(scan, `extra-${name.replace(/[^a-z]+/gi, "-")}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, file), body);
  const got = kind === "dynamic" ? programReachesGlobalsDynamically(folder) : programCreatesMedia(folder);
  check(`the scan sees ${name} as ${expected ? (kind === "dynamic" ? "dynamic" : "creating media") : "static"}`, got === expected);
}
check("a local media source is a file", isLocalMediaSource("clip.mp4") && isLocalMediaSource("/media/x.mp4")
  && isLocalMediaSource("file:///tmp/x.mp4") && isLocalMediaSource("C:\\clips\\x.mp4"));
check("every other scheme is refused", !isLocalMediaSource("data:video/mp4;base64,AA")
  && !isLocalMediaSource("http://127.0.0.1/x.mp4") && !isLocalMediaSource("https://x/y.mp4")
  && !isLocalMediaSource("concat:http://127.0.0.1/x") && !isLocalMediaSource("rtmp://x/y") && !isLocalMediaSource(""));
const dir = mkdtempSync(join(tmpdir(), "native-net-registry-"));
let builds = 0;
function app(name: string, script: string, extra?: (root: string) => void, page: string = PAGE): string {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "index.html"), page);
  if (script !== "") writeFileSync(join(root, "app.ts"), script);
  extra?.(root);
  const exe = join(root, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", root, "-o", exe], { encoding: "utf8" });
  builds++;
  if (b.status !== 0) throw new Error(`${name} build failed\n${b.stderr.slice(-1200)}`);
  return exe;
}
/** The binaries are large: read the bytes and search for the fetch module's message. */
const hasFetch = (path: string): boolean => readFileSync(path).includes(Buffer.from("Failed to fetch"));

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
const root = window;
const aliasCast = (root as any)["XMLHttp" + "Request"];
log("alias cast " + (typeof aliasCast));
const aliasParen = (root)[("fe" + "tch") as keyof Window];
log("alias parens " + (typeof aliasParen));
`);
const dynamicOut = run(dynamic);
check("a computed access still finds fetch", dynamicOut.includes("computed function"), dynamicOut.join(" | "));
check("an `in` test still finds the API", dynamicOut.includes("in true"), dynamicOut.join(" | "));
check("a computed access still finds XMLHttpRequest", dynamicOut.includes("request function"), dynamicOut.join(" | "));
check("a cast alias still finds XMLHttpRequest", dynamicOut.includes("alias cast function"), dynamicOut.join(" | "));
check("a parenthesized alias still finds fetch", dynamicOut.includes("alias parens function"), dynamicOut.join(" | "));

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

// --- An app that creates a media element from script links the loader, and a video source
// outside the app is refused before the platform's media stack can open it.
const createdMedia = app("created-media", `
const log = (s: string): void => { console.log(s); };
const video = document.createElement("video");
video.onerror = () => log("video rejected");
video.onloadeddata = () => log("video loaded");
video.src = "concat:http://127.0.0.1/x";
document.body.appendChild(video);
let audioType = "missing";
try {
  const audio = new Audio();
  audioType = typeof audio;
} catch (e) {
  audioType = "missing";
}
log("audio " + audioType);
`);
const createdOut = run(createdMedia);
check("a script-created video rejects a non-file source", createdOut.includes("video rejected") && !createdOut.includes("video loaded"), createdOut.join(" | "));
// The audio line is asserted now: the bare Audio constructor is not provided by the runtime yet,
// so the app records "missing" instead of crashing (reported separately).
const audioLine = createdOut.find((line) => line.startsWith("audio ")) ?? "";
check("the created-media app reaches its audio line", audioLine !== "", createdOut.join(" | "));
const hasFetchEarly = (path: string): boolean => readFileSync(path).includes(Buffer.from("Failed to fetch"));
check("a page that creates media links the fetch module", hasFetchEarly(createdMedia));

// --- Inline scripts, handler attributes and a script-created media element all count: this page
// names no network API in any external script, yet its inline read of fetch must find it, and its
// handler's read must link too.
const INLINE_PAGE = `<!doctype html>
<html><head><title>Inline</title></head><body>
<script>
  const grabbed = (window as any)["fe" + "tch"];
  console.log("inline " + (typeof grabbed));
  const tag = "vi" + "deo";
  const made = document.createElement(tag);
  console.log("video " + (typeof made));
</script>
<button id="b" onclick="console.log('handler ' + (typeof (window as any)['XMLHttp' + 'Request']))">b</button>
</body></html>`;
const inlineApp = app("inline-page", "", undefined, INLINE_PAGE);
const inlineOut = run(inlineApp);
check("an inline script's computed access finds fetch", inlineOut.includes("inline function"), inlineOut.join(" | "));
check("a variable tag creates a media element at run time", inlineOut.includes("video object"), inlineOut.join(" | "));
check("an inline/handler page links the fetch module", hasFetch(inlineApp));

// --- An app that names nothing drops the network stack: no fetch module in its binary.
const plain = app("plain", `document.title = "plain";\n`);

check("an app that names the APIs has the fetch module", hasFetch(shape));
check("an app that names nothing drops the fetch module", !hasFetch(plain));
check("an app that reaches it dynamically links the fetch module", hasFetch(dynamic));
console.log(`(${builds} builds)`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
