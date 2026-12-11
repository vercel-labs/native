// An app may set `exactOptionalPropertyTypes`, as Effect UI requires: the build applies the app's
// compilerOptions to the whole program, the SDK's own runtime included. The runtime's
// accessibility record, page reset, grid tracks and CSS compounds build optional fields
// explicitly, sometimes as `undefined`, so those declarations have to admit `undefined` or the
// build stops before any app code (SC0001 with "Consider adding 'undefined' to …").
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"></head>
<body><div id="root"></div><script type="module" src="app.ts"></script></body></html>`;

// Uses a DOM class as a value and as a type, so the runtime files that declare them are part of
// the program the option applies to.
const APP = `
const el = document.createElement("div")
el.textContent = "eopt"
const box: HTMLElement = document.getElementById("root")!
box.appendChild(el)
console.log("eopt " + el.textContent)
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-exact-optional-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), APP);
writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
  compilerOptions: { strict: true, exactOptionalPropertyTypes: true },
}));

const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
check("an app with exactOptionalPropertyTypes builds", b.status === 0, b.stderr.slice(-1600));

if (b.status === 0) {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
  check("the built page runs", r.status === 0, r.stderr.slice(-600));
  check("the page's DOM use still works", r.stdout.trim() === "eopt eopt", r.stdout.trim());
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
