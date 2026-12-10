// The canvas feature decision: a build keeps a context implementation when a
// page names its classes, requests its kind (through any expression), or
// reaches getContext through the app's module graph or an inline handler.
//   npm test
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
