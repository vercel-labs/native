// The feature scan over every example: none of the shipped apps uses a file input or a drop of
// files, so the page's own code drops both features. The apps listed below keep them: a copied
// source parses HTML from a run-time value, which the fail-closed scan cannot read as safe. The
// scan runs over the same copied sources a build reads (the page, its scripts and handlers, the
// app's files and the dependencies they reach), with transparent renderers left out.
//   npm test
//   node tests/feature-examples.ts ui-dashboard todo   (just those examples)

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openApp, vendorSources } from "../compiler/build.ts";
import { scanFeatures, transparentRenderer, type Source } from "../compiler/features.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLES = join(ROOT, "..", "..", "examples");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** The flags one example's program reaches. */
function scanExample(appDir: string): { fileInput: boolean; dropFiles: boolean; complete: boolean } {
  const built = openApp(appDir);
  const work = mkdtempSync(join(tmpdir(), "native-feature-example-"));
  const srcOut = join(work, "src");
  let copies = new Map<string, string>();
  try {
    copies = vendorSources(built.appDir, srcOut);
  } catch {
    // A page with no script sources copies nothing.
  }
  // A transparent renderer's own sources are not the page's code: its element creation runs the
  // page's JSX, and the scan reads that instead.
  const skip = new Set<string>();
  for (const [original, copy] of copies) if (transparentRenderer(original)) skip.add(copy);
  const app: Source[] = [];
  const deps: Source[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "native-jsx") walk(path);
      } else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name) && !skip.has(path)) {
        const source = { path, text: readFileSync(path, "utf8") };
        (path.startsWith(join(srcOut, "deps")) ? deps : app).push(source);
      }
    }
  };
  walk(srcOut);
  try {
    return scanFeatures({
      html: readFileSync(built.htmlPath, "utf8"),
      handlers: built.app.handlers.map((handler) => handler.code),
      scripts: built.app.scripts,
      app,
      deps,
      pageTags: built.app.tables.tags,
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const names = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : readdirSync(EXAMPLES, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();

/** The examples whose app or copied sources write HTML from a run-time value: the page's own
 *  innerHTML snapshots, three.js parsing a response, and the UI SDK components that write a
 *  rendered value into innerHTML. A dependency module the page never calls is removed by the
 *  linker; until the scan can tell, it keeps the features. */
const MARKUP_FROM_VALUE = new Set([
  "editor",
  "three-game", "three-hero", "orbit",
  "chat", "checkout", "data-table", "gallery", "halyard", "kanban", "notes", "player",
  "pulse", "quarry", "tessel", "ui-dashboard", "ui-settings",
]);

let plain = 0;
let react = 0;
const off: string[] = [];
for (const name of names) {
  const dir = join(EXAMPLES, name);
  if (!existsSync(join(dir, "index.html"))) continue;
  let isReact = false;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    isReact = pkg.dependencies?.["react-dom"] !== undefined || pkg.dependencies?.["react"] !== undefined;
  } catch {
    // An example without a manifest has no framework dependency.
  }
  if (isReact) react++;
  else plain++;
  const scan = scanExample(dir);
  if (MARKUP_FROM_VALUE.has(name)) {
    check(`${name}: keeps the file-input feature for unreadable HTML`, scan.fileInput);
    check(`${name}: keeps the drop-files feature for unreadable HTML`, scan.dropFiles);
  } else {
    off.push(name);
    check(`${name}: file input off`, !scan.fileInput);
    check(`${name}: drop files off`, !scan.dropFiles);
  }
}

check("the examples are all measured", plain + react === names.filter((name) => existsSync(join(EXAMPLES, name, "index.html"))).length);
console.log(`\n${plain} plain, ${react} React/UI SDK`);
console.log(`drops both features (${off.length}): ${off.join(", ")}`);
console.log(`keeps both features (${MARKUP_FROM_VALUE.size}): ${[...MARKUP_FROM_VALUE].sort().join(", ")}`);
if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
