// The canvas feature decision: a build keeps a context implementation when a
// page names its classes, requests its kind (through any expression), or
// reaches getContext through the app's module graph or an inline handler.
//   npm test
import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canvasFeatureSources, canvasFeatureUse } from "../compiler/build.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
const use = (html: string, code: string, complete = true) => canvasFeatureUse(html, code, complete);

// A page that names a canvas-family class without building a canvas keeps it:
// the class is a payload for pixel buffers.
check("ImageData without a canvas keeps the 2D module", use("", "const x = new ImageData(2, 2);").two);
check("Path2D without a canvas keeps the 2D module", use("", "const p = new Path2D('M0 0');").two);
check("OffscreenCanvas without a canvas keeps the 2D module", use("", "const c = new OffscreenCanvas(4, 4);").two);
check("DOMMatrix without a canvas keeps the 2D module", use("", "const m = new DOMMatrix();").two);
check("a page with no canvas surface drops both", !use("", "console.log(1);").two && !use("", "console.log(1);").webgl);

// A literal kind selects that kind; a template or any other expression keeps
// both because the build cannot prove the kind.
check("getContext('2d') selects 2D", use("<canvas></canvas>", "c.getContext('2d')").two && !use("<canvas></canvas>", "c.getContext('2d')").webgl);
check("getContext('webgl2') selects WebGL", use("<canvas></canvas>", "c.getContext('webgl2')").webgl && !use("<canvas></canvas>", "c.getContext('webgl2')").two);
const template = use("<canvas></canvas>", "c.getContext(`webgl2`)");
check("a template kind keeps both", template.two && template.webgl, JSON.stringify(template));
const variable = use("<canvas></canvas>", "c.getContext(kind)");
check("an expression kind keeps both", variable.two && variable.webgl, JSON.stringify(variable));

// The scan covers the module graph and inline handlers, not only the page's
// own scripts.
const dir = mkdtempSync(join(tmpdir(), "native-canvas-features-"));
mkdirSync(join(dir, "src", "vendor"), { recursive: true });
writeFileSync(join(dir, "src", "app.ts"), "import './vendor/helper.ts';\n");
writeFileSync(join(dir, "src", "vendor", "helper.ts"), "export const ctx = canvas.getContext('2d');\n");
writeFileSync(join(dir, "index.html"), "<canvas></canvas>\n");
const gathered = canvasFeatureSources(join(dir, "index.html"), join(dir, "src"), [{ code: "start()" }], []);
check("the module graph is scanned", gathered.complete && canvasFeatureUse("<canvas></canvas>", gathered.code).two);
writeFileSync(join(dir, "src", "vendor", "helper.ts"), "export const ctx = canvas.getContext(templateKind);\n");
const gatheredDynamic = canvasFeatureSources("/nonexistent/index.html", join(dir, "src"), [], []);
check("a dynamic kind in the graph keeps both", canvasFeatureUse("<canvas></canvas>", gatheredDynamic.code).two && canvasFeatureUse("<canvas></canvas>", gatheredDynamic.code).webgl);
const incomplete = canvasFeatureUse("", "", false);
check("an incomplete scan keeps both", incomplete.two && incomplete.webgl);
const handler = canvasFeatureSources("/nonexistent/index.html", join(dir, "src"), [{ code: "canvas.getContext('webgl2')" }], []);
check("inline handlers are scanned", canvasFeatureUse("<canvas></canvas>", handler.code).webgl);

// A source that can make any element at run time can make a canvas. The element-set scan (#1090)
// says when an element-creating API doesn't name its tag, and the canvas decision keeps both
// context kinds then, so a page that makes its canvas through a computed createElement or an HTML
// assignment never finds `getContext` returning null.
const noGraph = join(dir, "empty");
mkdirSync(noGraph);
writeFileSync(join(dir, "blank.html"), "");
const computed = canvasFeatureSources(join(dir, "blank.html"), noGraph, [],
  [{ text: "const el = document.createElement(name);", path: null }]);
const computedUse = canvasFeatureUse(computed.html, computed.code, computed.complete);
check("a computed createElement keeps both context kinds", computedUse.two && computedUse.webgl, JSON.stringify(computedUse));
const markup = canvasFeatureSources(join(dir, "blank.html"), noGraph, [],
  [{ text: "el.innerHTML = hostMarkup;", path: null }]);
const markupUse = canvasFeatureUse(markup.html, markup.code, markup.complete);
check("an HTML assignment keeps both context kinds", markupUse.two && markupUse.webgl, JSON.stringify(markupUse));
const plain = canvasFeatureSources(join(dir, "blank.html"), noGraph, [],
  [{ text: 'document.createElement("div");', path: null }]);
const plainUse = canvasFeatureUse(plain.html, plain.code, plain.complete);
check("a literal non-canvas creation keeps neither", !plainUse.two && !plainUse.webgl, JSON.stringify(plainUse));

// An app whose drawing code lives in an imported module: the scan must run
// over the copied module graph, not just the page's own script list.
const imported = mkdtempSync(join(tmpdir(), "native-canvas-imported-"));
writeFileSync(
  join(imported, "index.html"),
  '<!doctype html><html><body><canvas id="c"></canvas><script type="module" src="./app.ts"></script></body></html>\n',
);
writeFileSync(join(imported, "app.ts"), 'import "./draw.ts";\n');
writeFileSync(
  join(imported, "draw.ts"),
  'const c = document.getElementById("c") as HTMLCanvasElement;\nc.getContext("2d");\n',
);
const built = spawnSync("node", ["compiler/cli.ts", "build", imported, "-o", join(imported, "app")], {
  cwd: join(import.meta.dirname, ".."),
  encoding: "utf8",
  env: process.env,
});
check("an imported drawing module builds", built.status === 0, built.stderr.slice(0, 400));
check(
  "an imported drawing module keeps canvas",
  built.status === 0 &&
    readFileSync(join(imported, ".native", "canvas-features.ts"), "utf8").includes(
      'import * as canvas from',
    ),
);

// A script that names a WebGL class is copied (and its DOM imports rewritten)
// before the feature scan: the import target must already be the generated
// features module, not dom.ts, or a fresh build fails with a missing export.
const classApp = mkdtempSync(join(tmpdir(), "native-canvas-class-"));
writeFileSync(
  join(classApp, "index.html"),
  '<!doctype html><html><body><script type="module" src="./app.ts"></script></body></html>\n',
);
writeFileSync(
  join(classApp, "app.ts"),
  "const C = WebGL2RenderingContext;\nconsole.log(typeof C);\n",
);
const classBuild = spawnSync("node", ["compiler/cli.ts", "build", classApp, "-o", join(classApp, "app")], {
  cwd: join(import.meta.dirname, ".."),
  encoding: "utf8",
  env: process.env,
});
check(
  "a copied script naming a WebGL class builds in a fresh process",
  classBuild.status === 0,
  classBuild.stderr.slice(0, 400),
);

// A project can plant a link or a FIFO at the generated features file before a cache-miss build:
// `.native` is a real directory, so directory preparation leaves the entry alone. The write must
// refuse a symbolic link or a non-regular file, never follow it out of the project or block on it,
// and must replace a hard link rather than write through it (the bytes land in a fresh file and
// are renamed into place). The compiler is a stub that refuses, so a build that gets past the
// generated modules stops there instead of compiling the runtime.
const plantedStub = join(mkdtempSync(join(tmpdir(), "native-canvas-planted-stub-")), "scriptc");
writeFileSync(plantedStub, "#!/bin/sh\nexit 1\n");
chmodSync(plantedStub, 0o755);

function plantedApp(name: string): { app: string; target: string; features: string } {
  const app = mkdtempSync(join(tmpdir(), `native-canvas-${name}-`));
  writeFileSync(
    join(app, "index.html"),
    '<!doctype html><html><body><script type="module" src="./app.ts"></script></body></html>\n',
  );
  writeFileSync(join(app, "app.ts"), 'console.log("plain");\n');
  mkdirSync(join(app, ".native"));
  const target = join(app, "outside.txt");
  writeFileSync(target, "untouched");
  return { app, target, features: join(app, ".native", "canvas-features.ts") };
}

function plantedBuild(app: string) {
  return spawnSync("node", ["compiler/cli.ts", "build", app, "-o", join(app, "app")], {
    cwd: join(import.meta.dirname, ".."),
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, NATIVE_SCRIPTC: plantedStub, NATIVE_NO_CACHE: "1" },
  });
}

const linkApp = plantedApp("planted-symlink");
symlinkSync(linkApp.target, linkApp.features, "file");
const linkBuild = plantedBuild(linkApp.app);
check(
  "a symbolic link at the features file is refused",
  linkBuild.status !== 0 && /refusing to replace .*symbolic link/.test(linkBuild.stderr),
  linkBuild.stderr.slice(0, 400),
);
check("its target keeps its contents", readFileSync(linkApp.target, "utf8") === "untouched");
check("the link is not written through", lstatSync(linkApp.features).isSymbolicLink());

const hardApp = plantedApp("planted-hardlink");
linkSync(hardApp.target, hardApp.features);
const hardBuild = plantedBuild(hardApp.app);
check(
  "a hard link at the features file is replaced, not written through",
  !/refusing/.test(hardBuild.stderr) &&
    readFileSync(hardApp.target, "utf8") === "untouched" &&
    statSync(hardApp.features).ino !== statSync(hardApp.target).ino,
  hardBuild.stderr.slice(0, 400),
);
check(
  "the replacement is the generated module",
  readFileSync(hardApp.features, "utf8").includes("installCanvasFeatures"),
);

if (process.platform === "win32") {
  console.log("skip a FIFO at the features file: Windows has no FIFO");
} else {
  const fifoApp = plantedApp("planted-fifo");
  const made = spawnSync("mkfifo", [fifoApp.features]);
  check("a FIFO can be planted at the features file", made.status === 0, String(made.error ?? made.stderr));
  const fifoBuild = plantedBuild(fifoApp.app);
  const timedOut = fifoBuild.error !== undefined && (fifoBuild.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
  check(
    "a FIFO at the features file is refused, not blocked on",
    !timedOut && fifoBuild.status !== 0 && /not a regular file/.test(fifoBuild.stderr),
    String(fifoBuild.error ?? fifoBuild.stderr.slice(0, 400)),
  );
  check("the FIFO is left in place", lstatSync(fifoApp.features).isFIFO());
}

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
