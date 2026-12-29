// A file input a CommonJS dependency hands on through require(). The copy step follows a
// package's require() and copies the file it names, so the picker scan has to follow the same
// specifiers: a module it never visits runs with no installer and no native picker code behind it,
// and the field it renders cannot choose a file.
//   npm test

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { appSources, copiesUsePickers, vendorSources } from "../compiler/build.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function install(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    const p = join(dir, path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=100"></head>
<body><div id="root"></div><script src="app.ts"></script></body></html>
`;

// A vendored copy is keyed by the canonical path of its source, so the temporary directory has to
// be spelled the way macOS reports it (/var -> /private/var).
const root = realpathSync(mkdtempSync(join(tmpdir(), "native-picker-sources-")));

/** The decision a build makes for one app on disk, without compiling it. */
function needsPickers(app: string): boolean {
  const src = join(root, `${app.split("/").pop()!}-src`);
  return copiesUsePickers([...appSources(app)].map((source) => source.path), vendorSources(app, src), app);
}

// ---------------------------------------------------------------------------
// A dependency that requires the module holding the field

const RENDERS = join(root, "renders");
install(RENDERS, {
  "index.html": PAGE,
  "app.ts": `import { picker } from "fake-files";\n\ndocument.getElementById("root")!.appendChild(picker());\n`,
  "node_modules/fake-files/package.json": JSON.stringify({ name: "fake-files", main: "index.js" }),
  // The entry only forwards the factory it requires, so the field is spelled out in a file reached
  // through require() alone.
  "node_modules/fake-files/index.js": `"use strict";

const { field } = require("./field");

module.exports = { picker: field };
`,
  "node_modules/fake-files/field.js": `"use strict";

exports.field = function field() {
  const el = document.createElement("input");
  el.type = "file";
  return el;
};
`,
});
check("the file the require names is copied", vendorSources(RENDERS, join(root, "renders-src"))
  .has(join(RENDERS, "node_modules/fake-files/field.js")));
check("a file input reached through require() needs the picker code", needsPickers(RENDERS));

// ---------------------------------------------------------------------------
// The same shape, with a field that is not a file: the picker stays out

const PLAIN = join(root, "plain");
install(PLAIN, {
  "index.html": PAGE,
  "app.ts": `import { picker } from "fake-files";\n\ndocument.getElementById("root")!.appendChild(picker());\n`,
  "node_modules/fake-files/package.json": JSON.stringify({ name: "fake-files", main: "index.js" }),
  "node_modules/fake-files/index.js": `"use strict";

const { field } = require("./field");

module.exports = { picker: field };
`,
  "node_modules/fake-files/field.js": `"use strict";

exports.field = function field() {
  const el = document.createElement("div");
  el.textContent = "plain";
  return el;
};
`,
});
check("a require() that names no file feature needs no picker code", !needsPickers(PLAIN));

// ---------------------------------------------------------------------------
// An app that imports the field itself, which the scan already followed

const IMPORTED = join(root, "imported");
install(IMPORTED, {
  "index.html": PAGE,
  "app.ts": `import { field } from "./field.ts";\n\ndocument.getElementById("root")!.appendChild(field());\n`,
  "field.ts": `export function field(): HTMLElement {\n  const el = document.createElement("input");\n  el.type = "file";\n  return el;\n}\n`,
});
check("a file input the app imports needs the picker code", needsPickers(IMPORTED));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
