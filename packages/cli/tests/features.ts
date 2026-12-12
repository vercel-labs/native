// The feature scan: a literal file input in the page or its code keeps the file-input feature;
// a run-time type, a named file-input API, eval or DOM reflection keeps it too, while a page
// that only writes non-file types drops it. A prop-derived input type is safe only when every
// call site passes a literal other than "file". The generated tsconfig maps the feature module
// and keeps the app's paths and baseUrl. Also the drop-of-files flag, the element set, and the
// program identity's dependence on the feature decisions.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import { FEATURES_FILE, FEATURES_SPECIFIER, featuresSource, scanFeatures, transparentRenderer, type ScanInput } from "../compiler/features.ts";
import { programIdentity } from "../compiler/cache.ts";
import { writeBuildTsconfig } from "../compiler/build.ts";
import * as defaults from "../runtime/features-default.ts";

let failed = 0;
function ok(name: string, cond: boolean): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
}

function scan(input: Partial<ScanInput>): ReturnType<typeof scanFeatures> {
  return scanFeatures({ html: "", ...input });
}
const app = (text: string) => [{ path: "/app.ts", text }];
const appTsx = (text: string) => [{ path: "/app.tsx", text }];

// The page's own markup, with the tag and attribute names case-insensitive and entities decoded.
ok("a file input in the page keeps the feature", scan({ html: '<input type="file">' }).fileInput);
ok("an upper-case file input keeps the feature", scan({ html: '<INPUT TYPE="file">' }).fileInput);
ok("an unquoted file type keeps the feature", scan({ html: "<input type=file>" }).fileInput);
ok("an entity-decoded file type keeps the feature", scan({ html: '<input type="&#102;ile">' }).fileInput);
ok("a text input drops the feature", !scan({ html: '<input type="text" name="q">' }).fileInput);
ok("a file input in a comment is not a page input", !scan({ html: '<!-- <input type="file"> -->' }).fileInput);
ok("a file input in a script string is not page markup",
  !scan({ html: '<script>const s = "<input type=file>";</script>' }).fileInput);
ok("an authored directory picker keeps the feature", scan({ html: "<input webkitdirectory>" }).fileInput);

// A literal construction in the page's code.
ok("a literal createElement input with a file type keeps the feature",
  scan({ app: app('const el = document.createElement("input"); el.type = "file";') }).fileInput);
ok("a literal JSX file input keeps the feature",
  scan({ app: appTsx('const el = <input type="file" />;') }).fileInput);
ok("a literal HTML string with a file input keeps the feature",
  scan({ app: app('el.innerHTML = "<input type=file>";') }).fileInput);
ok("a literal parsed document with a file input keeps the feature",
  scan({ app: app('new DOMParser().parseFromString("<input type=file>", "text/html");') }).fileInput);

// A run-time type on a constructible input.
ok("a run-time type on an input keeps the feature",
  scan({ app: app('const el = document.createElement("input"); el.type = kind;') }).fileInput);
ok("a run-time setAttribute type on an input keeps the feature",
  scan({ app: app('const el = document.createElement("input"); el.setAttribute("type", kind);') }).fileInput);
ok("a run-time type where no input can exist drops the feature",
  !scan({ app: app("renderer.shadowMap.type = PCFShadowMap;") }).fileInput);
ok("a run-time type on the page where the page has an input keeps the feature",
  scan({ html: "<input>", app: app("target.type = kind;") }).fileInput);
ok("a JSX input with a run-time type keeps the feature",
  scan({ app: appTsx("const el = <input type={kind} />;") }).fileInput);
ok("a JSX input with a spread keeps the feature",
  scan({ app: appTsx("const el = <input {...props} />;") }).fileInput);
ok("an interpolated JSX type keeps the feature",
  scan({ app: appTsx('const el = <input type={`${kind}`} />;') }).fileInput);
ok("a JSX template type without a substitution is a literal",
  !scan({ app: appTsx("const el = <input type={`text`} />;") }).fileInput);
ok("a spread beside a literal type keeps the feature",
  scan({ app: appTsx('const el = <input type="text" {...p} />;') }).fileInput);
ok("a spread before a literal type keeps the feature",
  scan({ app: appTsx('const el = <input {...p} type="text" />;') }).fileInput);
ok("a concatenated JSX type that is file keeps the feature",
  scan({ app: appTsx('const el = <input type={"fi" + "le"} />;') }).fileInput);
ok("a template JSX type that is file keeps the feature",
  scan({ app: appTsx('const el = <input type={`fi${"le"}`} />;') }).fileInput);
ok("a concatenated JSX type that is not file is safe",
  !scan({ app: appTsx('const el = <input type={"te" + "xt"} />;') }).fileInput);
ok("a concatenated JSX type with a run-time part keeps the feature",
  scan({ app: appTsx('const el = <input type={"te" + kind} />;') }).fileInput);
ok("unknown JSX type expressions keep the feature",
  scan({ app: appTsx("const el = <input type={getType()} />;") }).fileInput);

// A local wrapper: the prop type is decided by the call sites. Only a bare `props.type` or a
// nullish fallback that is not "file" is a passthrough; anything else can produce a file type.
const wrapper = (calls: string) =>
  `function TextInput(props: { type?: string }) {\n  return <input type={props.type ?? "text"} />;\n}\n${calls}`;
ok("a wrapper called with literal non-file types drops the feature",
  !scan({ app: appTsx(wrapper('<TextInput type="password" />\n<TextInput />')) }).fileInput);
ok("a wrapper called with a file type keeps the feature",
  scan({ app: appTsx(wrapper('<TextInput type="file" />')) }).fileInput);
ok("a wrapper called with a run-time type keeps the feature",
  scan({ app: appTsx(wrapper("<TextInput type={kind} />")) }).fileInput);
ok("a wrapper never called keeps the feature",
  scan({ app: appTsx(wrapper("")) }).fileInput);
ok("a wrapper call with a spread keeps the feature",
  scan({ app: appTsx(wrapper('<TextInput type="text" {...p} />')) }).fileInput);
ok("a wrapper whose fallback is a file type keeps the feature",
  scan({ app: appTsx(`function T(props: { type?: string }) { return <input type={props.type ?? "file"} />; }\n<T type="text" />`) }).fileInput);
ok("a wrapper whose computed fallback is file keeps the feature",
  scan({ app: appTsx(`function T(props: { type?: string }) { return <input type={props.type ?? ("fi" + "le")} />; }\n<T type="text" />`) }).fileInput);
ok("a wrapper whose computed fallback is not file stays a passthrough",
  !scan({ app: appTsx(`function T(props: { type?: string }) { return <input type={props.type ?? ("te" + "xt")} />; }\n<T type="password" />`) }).fileInput);
ok("a wrapper whose fallback is a run-time value keeps the feature",
  scan({ app: appTsx(`function T(props: { type?: string }) { return <input type={props.type ?? fallback()} />; }\n<T type="text" />`) }).fileInput);
ok("a wrapper called with a concatenated file type keeps the feature",
  scan({ app: appTsx(wrapper('<TextInput type={"fi" + "le"} />')) }).fileInput);
const conditional = (expr: string, calls = '<T type="password" />') =>
  `function T(props: { type?: string }) { return <input type={${expr}} />; }\n${calls}`;
for (const expr of [
  'props.type === undefined ? "text" : props.type',
  'props.type !== undefined ? props.type : "text"',
  'props.type == null ? "text" : props.type',
  'props.type != null ? props.type : "text"',
  'typeof props.type === "undefined" ? "text" : props.type',
  'typeof props.type !== "undefined" ? props.type : "text"',
  'undefined === props.type ? "text" : props.type',
  'null == props.type ? "text" : props.type',
  '"undefined" === typeof props.type ? "text" : props.type',
]) {
  ok(`a wrapper conditional is a passthrough: ${expr}`, !scan({ app: appTsx(conditional(expr)) }).fileInput);
}
ok("a wrapper conditional whose fallback is file keeps the feature",
  scan({ app: appTsx(conditional('props.type === undefined ? "file" : props.type')) }).fileInput);
ok("a wrapper's truthiness check keeps the feature",
  scan({ app: appTsx(conditional('props.type ? props.type : "text"')) }).fileInput);
ok("a wrapper conditional that does not pass the prop through keeps the feature",
  scan({ app: appTsx(conditional('props.type === undefined ? "text" : "password"')) }).fileInput);
ok("a wrapper conditional call with a file type keeps the feature",
  scan({ app: appTsx(conditional('props.type === undefined ? "text" : props.type', '<T type="file" />')) }).fileInput);

// The direct API names.
ok("showPicker keeps the feature", scan({ app: app("el.showPicker();") }).fileInput);
ok("FileList keeps the feature", scan({ app: app("let files: FileList | null;") }).fileInput);
ok("a files read keeps the feature", scan({ app: app("const files = input.files;") }).fileInput);
ok("webkitRelativePath keeps both edges",
  scan({ app: app("const path = file.webkitRelativePath;") }).fileInput &&
  scan({ app: app("const path = file.webkitRelativePath;") }).dropFiles);

// eval, Function and DOM reflection can name anything.
ok("eval keeps both edges", scan({ app: app("eval(code);") }).fileInput && scan({ app: app("eval(code);") }).dropFiles);
ok("Function keeps the feature", scan({ app: app("new Function(body);") }).fileInput);
ok("Object.getPrototypeOf keeps the feature", scan({ app: app("Object.getPrototypeOf(el).value;") }).fileInput);
ok("a computed document member keeps the feature", scan({ app: app('document["createElement"]("input");') }).fileInput);
ok("an unreadable source keeps both edges", scan({ unreadable: true }).fileInput && scan({ unreadable: true }).dropFiles);

// The drop-of-files edge is separate and smaller.
ok("a drop handler keeps the drop edge", scan({ app: app('el.addEventListener("drop", onDrop);') }).dropFiles);
ok("a JSX drop handler keeps the drop edge", scan({ app: appTsx("const el = <div onDrop={onDrop} />;") }).dropFiles);
ok("a drop mention in a comment is not a handler", !scan({ app: app("// drag and drop a card\nconst drop = 1;") }).dropFiles);
ok("a page drop attribute keeps the drop edge", scan({ html: '<div ondrop="take(event)"></div>' }).dropFiles);
ok("a DataTransfer files read keeps the drop edge",
  scan({ app: app("const dt = new DataTransfer(); const f = dt.files;") }).dropFiles);

// HTML written from a value this scan cannot read can name a file input and a drop handler.
for (const [name, code] of [
  ["innerHTML", "el.innerHTML = markup;"],
  ["outerHTML", "el.outerHTML = markup;"],
  ["insertAdjacentHTML", 'el.insertAdjacentHTML("beforeend", markup);'],
  ["document.write", "document.write(markup);"],
] as const) {
  const use = scan({ app: app(code) });
  ok(`a non-literal ${name} write keeps both edges`, use.fileInput && use.dropFiles);
}
const depMarkup = scan({ deps: [{ path: "/deps/a.js", text: "el.innerHTML = markup;" }] });
ok("a non-literal HTML write in a copied source keeps both edges", depMarkup.fileInput && depMarkup.dropFiles);
ok("an authored file input does not keep the drop edge", !scan({ html: '<input type="file">' }).dropFiles);

// Dependencies contribute element construction, not the page's API use.
ok("a dependency's files read does not keep the feature",
  !scan({ deps: [{ path: "/deps/a.js", text: "const f = input.files;" }] }).fileInput);
ok("a dependency that renders a file input keeps the feature",
  scan({ deps: [{ path: "/deps/a.js", text: 'const el = document.createElement("input"); el.type = "file";' }] }).fileInput);
ok("a dependency that registers a drop handler keeps the drop edge",
  scan({ deps: [{ path: "/deps/a.js", text: 'el.addEventListener("drop", onDrop);' }] }).dropFiles);

// Transparent DOM renderers.
ok("react, react-dom and preact are transparent renderers",
  transparentRenderer("/app/node_modules/react-dom/cjs/react-dom.js") &&
  transparentRenderer("/app/node_modules/react/index.js") &&
  transparentRenderer("/app/node_modules/preact/src/index.js"));
ok("a component library is not a transparent renderer",
  !transparentRenderer("/app/node_modules/@ui-sdk/core/renderer.js"));

// A parsed document is inert: its nodes reach the page only when the value escapes the code
// that read it, or when the markup itself names a file input.
ok("a literal parsed document with no file input does not keep the feature",
  !scan({ app: app('new DOMParser().parseFromString("<p>hi</p>", "text/html");') }).fileInput);
ok("a parsed document with run-time markup and no other use does not keep the feature",
  !scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html");') }).fileInput);
ok("a parsed document read only for its text does not keep the feature",
  !scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html"); console.log(doc.body.textContent);') }).fileInput);
ok("a parsed document adopted into the page keeps the feature",
  scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html"); live.appendChild(doc.body.firstChild);') }).fileInput);
ok("a parsed node imported into the page keeps the feature",
  scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html"); document.importNode(doc.body, true);') }).fileInput);
ok("a parsed node adopted into the page keeps the feature",
  scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html"); document.adoptNode(doc.body);') }).fileInput);
ok("parsed nodes replacing a live element's children keep the feature",
  scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html"); live.replaceChildren(doc.body);') }).fileInput);
ok("a parsed node inserted before a live node keeps the feature",
  scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html"); live.insertBefore(doc.body, live.firstChild);') }).fileInput);
ok("a parsed document passed on keeps the feature",
  scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html"); handle(doc);') }).fileInput);
ok("a returned parsed document keeps the feature",
  scan({ app: app('function f() { return new DOMParser().parseFromString(markup, "text/html"); }') }).fileInput);
ok("an exported parsed document keeps the feature",
  scan({ app: app('export const doc = new DOMParser().parseFromString(markup, "text/html");') }).fileInput);
ok("another object's parseFromString is not inert",
  scan({ app: app('const doc = thing.parseFromString(markup, "text/html");') }).fileInput);
ok("an XML parse does not keep the feature for HTML markup",
  !scan({ app: app('new DOMParser().parseFromString(\'<input type="file"/>\', "image/svg+xml");') }).fileInput);

// A parsed document returned from a named function can be followed to its callers.
const parseDoc = 'function parseDoc(markup: string) { return new DOMParser().parseFromString(markup, "text/html"); }';
ok("a returned parsed document read only through querySelector stays inert",
  !scan({ app: app(`${parseDoc}\nconst doc = parseDoc(x); const t = doc.querySelector("p").textContent;`) }).fileInput);
ok("a returned parsed document read only through getElementsByTagName stays inert",
  !scan({ app: app(`${parseDoc}\nconst doc = parseDoc(x); const a = doc.getElementsByTagName("p")[0].attributes;`) }).fileInput);
ok("a returned parsed document whose caller adopts a node keeps the feature",
  scan({ app: app(`${parseDoc}\nconst doc = parseDoc(x); live.appendChild(doc.body.firstChild);`) }).fileInput);
ok("a returned parsed document whose caller adopts a query result keeps the feature",
  scan({ app: app(`${parseDoc}\nconst doc = parseDoc(x); live.append(doc.querySelector("p"));`) }).fileInput);
ok("a returned parsed document whose caller aliases a query result and appends it keeps the feature",
  scan({ app: app(`${parseDoc}\nconst doc = parseDoc(x); const n = doc.querySelector("p"); live.append(n);`) }).fileInput);
ok("a returned parsed document whose caller aliases a query result and reads it stays inert",
  !scan({ app: app(`${parseDoc}\nconst doc = parseDoc(x); const n = doc.querySelector("p"); const t = n.textContent;`) }).fileInput);
ok("a returned parsed document passed on by its caller keeps the feature",
  scan({ app: app(`${parseDoc}\nconst doc = parseDoc(x); handle(doc);`) }).fileInput);
ok("a returned parsed document with no call site keeps the feature",
  scan({ app: app(parseDoc) }).fileInput);
ok("a parsed document returned from an anonymous callback keeps the feature",
  scan({ app: app('fetch(u).then(text => { return new DOMParser().parseFromString(text, "text/html"); });') }).fileInput);

// Adoption anywhere in an expression counts, including a variable initializer.
ok("a parsed node adopted in a variable initializer keeps the feature",
  scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html"); const x = document.body.appendChild(doc.body.firstChild);') }).fileInput);
ok("a parsed document adopted in a variable initializer keeps the feature",
  scan({ app: app('const doc = new DOMParser().parseFromString(markup, "text/html"); const x = live.appendChild(doc);') }).fileInput);
ok("a parse adopted inside its own initializer keeps the feature",
  scan({ app: app('const x = document.body.appendChild(new DOMParser().parseFromString(markup, "text/html").body);') }).fileInput);

// A query result is followed like the document it came from.
const parsed = 'const doc = new DOMParser().parseFromString(markup, "text/html");';
for (const [name, text, want] of [
  ["query result aliased and appended", `${parsed}\nconst n = doc.querySelector("x"); live.append(n);`, true],
  ["aliased query result read for text", `${parsed}\nconst n = doc.querySelector("x"); const t = n.textContent;`, false],
  ["query result read inline", `${parsed}\nconst t = doc.querySelector("x").textContent;`, false],
  ["query result passed on", `${parsed}\nhandle(doc.querySelector("x"));`, true],
  ["query result cloned", `${parsed}\nconst c = doc.querySelector("x").cloneNode(true);`, true],
  ["body alias adopted", `${parsed}\nconst b = doc.body; live.appendChild(b);`, true],
  ["body alias read for text", `${parsed}\nconst b = doc.body; console.log(b.textContent);`, false],
] as const) {
  ok(`a parsed document: ${name}`, scan({ app: app(text) }).fileInput === want);
}

// A template's content is inert until adopted or appended.
const template = (body: string, rest = "") => `const tpl = document.createElement("template");\n${body}\n${rest}`;
ok("a template's run-time content with no other use does not keep the feature",
  !scan({ app: app(template("tpl.innerHTML = markup;")) }).fileInput);
ok("a template's run-time content adopted into the page keeps the feature",
  scan({ app: app(template("tpl.innerHTML = markup;", "live.append(tpl.content);")) }).fileInput);
ok("a template's literal file input keeps the feature",
  scan({ app: app(template("tpl.innerHTML = '<input type=\"file\">';")) }).fileInput);
ok("a template's literal markup with no file input does not keep the feature",
  !scan({ app: app(template('tpl.innerHTML = "<p>hi</p>";')) }).fileInput);
ok("a page template written from a value without a binding keeps the feature",
  scan({ html: '<template id="t"></template>', app: app('document.getElementById("t").innerHTML = markup;') }).fileInput);
ok("a page template variable whose content stays inert does not keep the feature",
  !scan({ html: '<template id="t"></template>', app: app('const t = document.getElementById("t"); t.innerHTML = markup;') }).fileInput);
ok("a page template variable whose content is adopted keeps the feature",
  scan({ html: '<template id="t"></template>', app: app('const t = document.getElementById("t"); t.innerHTML = markup; live.append(t.content);') }).fileInput);
ok("a literal file input inside a page template keeps the feature",
  scan({ html: '<template id="t"><input type="file"></template>' }).fileInput);

// The element set.
const elements = scan({
  html: '<div><input type="text"></div>',
  app: [...appTsx('const el = <section><b /></section>;'), ...app('document.createElement("dialog");')],
});
ok("the element set holds the page's and the code's tags", elements.tags.join(",") === "b,dialog,div,input,section");
ok("a literal-only program has a complete element set", elements.complete);
ok("a run-time createElement leaves the element set incomplete", !scan({ app: app("document.createElement(tag);") }).complete);
ok("a run-time innerHTML leaves the element set incomplete", !scan({ app: app("el.innerHTML = markup;") }).complete);
ok("a React.createElement description leaves the element set complete",
  scan({ app: [{ path: "/a.js", text: "React.createElement(tag, props);" }] }).complete);
ok("a compiled jsx call names its tag",
  scan({ app: [{ path: "/a.js", text: 'jsx("div", {});' }] }).tags.includes("div"));
ok("a compiled jsx input with a literal file type keeps the feature",
  scan({ app: [{ path: "/a.js", text: 'jsx("input", { type: "file" });' }] }).fileInput);
ok("a download attribute keeps its feature",
  scan({ html: '<a download href="/report">save</a>' }).download);
ok("a script that sets download keeps its feature",
  scan({ app: [{ path: "/a.js", text: 'link.download = "report.txt";' }] }).download);
ok("a setAttribute download keeps its feature",
  scan({ app: [{ path: "/a.js", text: 'link.setAttribute("download", "report.txt");' }] }).download);
ok("a literal innerHTML download keeps its feature",
  scan({ app: [{ path: "/a.js", text: 'el.innerHTML = `<a download href="/report">save</a>`;' }] }).download);
ok("a page with neither has no download feature",
  !scan({ html: "<p>plain</p>", app: [{ path: "/a.js", text: "export {};" }] }).download);
ok("a compiled jsx call with a run-time tag leaves the element set incomplete",
  !scan({ app: [{ path: "/a.js", text: "jsx(tag, {});" }] }).complete);

// The fallback a Node program or a test reads when no generated module is on its path.
ok("the Node fallback keeps every feature",
  defaults.FEATURE_FILE_INPUT === true && defaults.FEATURE_DROP_FILES === true && defaults.FEATURE_DOWNLOAD === true);

// The generated module.
const generated = featuresSource({ fileInput: true, dropFiles: false, download: true });
ok("the generated module exports both decisions",
  generated.includes("export const FEATURE_FILE_INPUT = true;") &&
  generated.includes("export const FEATURE_DROP_FILES = false;") &&
  generated.includes("export const FEATURE_DOWNLOAD = true;"));

// The build's tsconfig keeps the app's paths and baseUrl and maps the features module.
const work = mkdtempSync(join(tmpdir(), "native-features-"));
const appWithConfig = join(work, "with-config");
const appWithout = join(work, "without");
mkdirSync(join(appWithConfig, ".native"), { recursive: true });
mkdirSync(join(appWithout, ".native"), { recursive: true });
writeFileSync(join(appWithConfig, "tsconfig.json"), JSON.stringify({
  compilerOptions: {
    baseUrl: ".",
    paths: { "#lib/*": ["./src/lib/*"], "#ui": ["./src/ui/index.ts"] },
    jsx: "react-jsx",
  },
}));
writeBuildTsconfig(join(appWithConfig, ".native"), appWithConfig, join(appWithConfig, ".native", "src"),
  { jsx: "react-jsx", jsxImportSource: "/x/jsx", jsxFactory: "h", jsxFragmentFactory: "Fragment" });
const withConfig = JSON.parse(readFileSync(join(appWithConfig, ".native", "tsconfig.json"), "utf8"));
ok("the build tsconfig extends the app's", withConfig.extends === "../tsconfig.json");
ok("the build tsconfig keeps the app's paths",
  withConfig.compilerOptions.paths["#lib/*"][0] === "./src/lib/*" &&
  withConfig.compilerOptions.paths["#ui"][0] === "./src/ui/index.ts");
ok("the build tsconfig maps the feature module",
  withConfig.compilerOptions.paths[FEATURES_SPECIFIER][0] === ".native/" + FEATURES_FILE);
ok("the build tsconfig keeps the app-relative baseUrl", withConfig.compilerOptions.baseUrl === "..");
ok("the build tsconfig keeps the entry as the project", withConfig.files.join(",") === "./entry.ts");

writeBuildTsconfig(join(appWithout, ".native"), appWithout, join(appWithout, ".native", "src"), null);
const without = JSON.parse(readFileSync(join(appWithout, ".native", "tsconfig.json"), "utf8"));
ok("a build without an app tsconfig extends nothing", without.extends === undefined);
ok("a build without an app tsconfig still maps the features module",
  without.compilerOptions.paths[FEATURES_SPECIFIER][0] === ".native/" + FEATURES_FILE);
// A paths map resolves against the config that declares it when there is no baseUrl, including
// through extends, and the nearest paths map wins. The generated config must resolve the same
// modules tsc does from the app's own config.
const pathsWork = mkdtempSync(join(tmpdir(), "native-features-paths-"));
const moduleText = "export const x = 1;";
function tscResolution(name: string, parentCfg: unknown, childCfg: unknown, files: { [path: string]: string }, specifiers: string[] = ["@lib/mod"], parentFiles: { [name: string]: unknown } | null = null) {
  const dir = join(pathsWork, name);
  mkdirSync(join(dir, "app", "src"), { recursive: true });
  mkdirSync(join(dir, "shared"), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  if (parentFiles !== null) {
    for (const [parentName, parentConfig] of Object.entries(parentFiles)) {
      writeFileSync(join(dir, "shared", parentName), JSON.stringify(parentConfig));
    }
  } else {
    writeFileSync(join(dir, "shared", "tsconfig.base.json"), JSON.stringify(parentCfg));
  }
  writeFileSync(join(dir, "app", "tsconfig.json"), JSON.stringify(childCfg));
  writeFileSync(join(dir, "app", "src", "app.ts"), 'import "@lib/mod";');
  const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} } as unknown as ts.ParseConfigFileHost;
  const appDir = join(dir, "app");
  const buildDir = join(appDir, ".native");
  mkdirSync(join(buildDir, "src"), { recursive: true });
  writeFileSync(join(buildDir, "entry.ts"), 'import "@lib/mod";');
  writeFileSync(join(buildDir, "src", "app.ts"), 'import "@lib/mod";');
  writeFileSync(join(buildDir, FEATURES_FILE), "export const FEATURE_FILE_INPUT = false;");
  writeBuildTsconfig(buildDir, appDir, join(buildDir, "src"), null);
  const appOptions = ts.getParsedCommandLineOfConfigFile(join(appDir, "tsconfig.json"), {}, host)!.options;
  const buildOptions = ts.getParsedCommandLineOfConfigFile(join(buildDir, "tsconfig.json"), {}, host)!.options;
  const resolveAll = (options: ts.CompilerOptions, containing: string): { [spec: string]: string | undefined } => {
    const out: { [spec: string]: string | undefined } = {};
    for (const spec of specifiers) out[spec] = ts.resolveModuleName(spec, containing, options, ts.sys).resolvedModule?.resolvedFileName;
    return out;
  };
  const allApp = resolveAll(appOptions, join(appDir, "src", "app.ts"));
  const allBuild = resolveAll(buildOptions, join(buildDir, "src", "app.ts"));
  const features = ts.resolveModuleName(FEATURES_SPECIFIER, join(buildDir, "src", "app.ts"), buildOptions, ts.sys).resolvedModule?.resolvedFileName;
  return { dir, fromApp: allApp["@lib/mod"], fromBuild: allBuild["@lib/mod"], features, allApp, allBuild };
}
const both = { "shared/lib/mod.ts": moduleText, "app/lib/mod.ts": moduleText };
const parentNoBase = tscResolution("parent-no-baseurl",
  { compilerOptions: { paths: { "@lib/*": ["./lib/*"] } } },
  { extends: "../shared/tsconfig.base.json" }, both);
ok("extended paths without baseUrl resolve from the declaring config", parentNoBase.fromApp === parentNoBase.fromBuild && parentNoBase.fromApp?.endsWith("/shared/lib/mod.ts") === true);
const parentBase = tscResolution("parent-baseurl",
  { compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["./lib/*"] } } },
  { extends: "../shared/tsconfig.base.json" }, both);
ok("extended paths with baseUrl resolve from that baseUrl", parentBase.fromApp === parentBase.fromBuild && parentBase.fromApp?.endsWith("/shared/lib/mod.ts") === true);
const mixedChildPaths = tscResolution("mixed-child-paths",
  { compilerOptions: { baseUrl: "." } },
  { extends: "../shared/tsconfig.base.json", compilerOptions: { paths: { "@lib/*": ["./applib/*"] } } },
  { "shared/applib/mod.ts": moduleText, "app/applib/mod.ts": moduleText });
ok("child paths with an inherited baseUrl match tsc", mixedChildPaths.fromApp === mixedChildPaths.fromBuild && mixedChildPaths.fromApp?.endsWith("/shared/applib/mod.ts") === true);
const mixedParentPaths = tscResolution("mixed-parent-paths",
  { compilerOptions: { paths: { "@lib/*": ["./lib/*"] } } },
  { extends: "../shared/tsconfig.base.json", compilerOptions: { baseUrl: "../shared" } }, both);
ok("an inherited paths map with a child baseUrl matches tsc", mixedParentPaths.fromApp === mixedParentPaths.fromBuild && mixedParentPaths.fromApp?.endsWith("/shared/lib/mod.ts") === true);
const childOverrides = tscResolution("child-overrides-paths",
  { compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["./lib/*"] } } },
  { extends: "../shared/tsconfig.base.json", compilerOptions: { paths: { "@lib/*": ["./applib/*"] } } },
  { "shared/lib/mod.ts": moduleText, "app/applib/mod.ts": moduleText });
ok("the nearest paths map replaces the inherited one", childOverrides.fromApp === childOverrides.fromBuild);
for (const result of [parentNoBase, parentBase, mixedChildPaths, mixedParentPaths, childOverrides]) {
  ok("the generated config resolves the features module", result.features !== undefined && basename(result.features) === FEATURES_FILE);
}
// An array `extends` merges its configs in order: a later config without path options does not
// throw away an earlier one's aliases, and baseUrl and paths can come from different entries.
const arrayPaths = tscResolution("array-paths-first",
  null,
  { extends: ["../shared/a.json", "../shared/b.json"] },
  both,
  ["@lib/mod"],
  { "a.json": { compilerOptions: { paths: { "@lib/*": ["./lib/*"] } } }, "b.json": { compilerOptions: { strict: true } } });
ok("array extends keeps paths from an earlier config when a later one sets none",
  arrayPaths.allApp["@lib/mod"] === arrayPaths.allBuild["@lib/mod"] && arrayPaths.allApp["@lib/mod"]?.endsWith("/shared/lib/mod.ts") === true);
const arrayGenerated = JSON.parse(readFileSync(join(arrayPaths.dir, "app", ".native", "tsconfig.json"), "utf8"));
ok("the generated config keeps the earlier array entry's paths", arrayGenerated.compilerOptions.paths["@lib/*"][0] === "../../shared/lib/*");
const arrayBaseThenPaths = tscResolution("array-baseurl-then-paths",
  null,
  { extends: ["../shared/a.json", "../shared/b.json"] },
  both,
  ["@lib/mod"],
  { "a.json": { compilerOptions: { baseUrl: "." } }, "b.json": { compilerOptions: { paths: { "@lib/*": ["./lib/*"] } } } });
ok("array extends combines a baseUrl from one config with paths from another",
  arrayBaseThenPaths.allApp["@lib/mod"] === arrayBaseThenPaths.allBuild["@lib/mod"] && arrayBaseThenPaths.allApp["@lib/mod"]?.endsWith("/shared/lib/mod.ts") === true);
const arrayPathsThenBase = tscResolution("array-paths-then-baseurl",
  null,
  { extends: ["../shared/a.json", "../shared/b.json"] },
  both,
  ["@lib/mod"],
  { "a.json": { compilerOptions: { paths: { "@lib/*": ["./lib/*"] } } }, "b.json": { compilerOptions: { baseUrl: "." } } });
ok("array extends resolves earlier paths against a later baseUrl",
  arrayPathsThenBase.allApp["@lib/mod"] === arrayPathsThenBase.allBuild["@lib/mod"] && arrayPathsThenBase.allApp["@lib/mod"]?.endsWith("/shared/lib/mod.ts") === true);

// Every pattern form keeps its directory separator when rebased: a bare wildcard, a prefix, a
// suffix and an exact file.
const patterns = tscResolution("pattern-forms",
  { compilerOptions: { paths: {
    "@self/*": ["*"],
    "@lib/*": ["./lib/*"],
    "@any/*": ["*/mod.ts"],
    "@exact": ["./lib/exact.ts"],
  } } },
  { extends: "../shared/tsconfig.base.json" },
  {
    "shared/foo.ts": moduleText, "app/foo.ts": moduleText,
    "shared/lib/mod.ts": moduleText, "app/lib/mod.ts": moduleText,
    "shared/sub/mod.ts": moduleText, "app/sub/mod.ts": moduleText,
    "shared/lib/exact.ts": moduleText, "app/lib/exact.ts": moduleText,
  },
  ["@self/foo", "@lib/mod", "@any/sub", "@exact"]);
for (const spec of ["@self/foo", "@lib/mod", "@any/sub", "@exact"]) {
  ok(`a ${spec} pattern resolves like tsc`, patterns.allBuild[spec] === patterns.allApp[spec] && patterns.allApp[spec]?.includes("/shared/") === true);
}

rmSync(pathsWork, { recursive: true, force: true });
rmSync(work, { recursive: true, force: true });

// The identity hashes the feature decisions: a page edit that changes one is a new program.
const identityOptions = { appDir: "/app", out: "/app/out", dev: false, root: dirname(fileURLToPath(import.meta.url)), input: "/app/index.html" };
const files = new Map([["src/app.ts", "a"]]);
const on = programIdentity({ ...identityOptions, features: "on" }, files);
const off = programIdentity({ ...identityOptions, features: "off" }, files);
ok("the feature decisions are part of the program identity", on !== off);
ok("an identity without feature decisions still computes", programIdentity(identityOptions, files) !== "");

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
