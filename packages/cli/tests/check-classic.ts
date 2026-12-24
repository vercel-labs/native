// What the check command reports about a page whose scripts are classic ones (no type="module"),
// which a build compiles into the one module they share. They are type-checked there when they are
// all TypeScript files, so an error a build stops on is an error the check reports, against the
// script the author wrote rather than the generated module.
//
//   node tests/check-classic.ts

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-check-classic-"));

// A page with no module script at all: the only script it has is a classic TypeScript one, and the
// error is on its third line, after a comment.
const classic = join(dir, "classic");
mkdirSync(classic);
writeFileSync(join(classic, "index.html"), `<!doctype html>
<html>
  <head><title>Classic</title></head>
  <body><h1 id="out"></h1><script src="app.ts"></script></body>
</html>`);
writeFileSync(join(classic, "app.ts"), [
  'const label: string = "ok";',
  "// The error the build stops on is on the line below.",
  'const n: number = "x";',
  'document.getElementById("out")!.textContent = label + String(n);',
  "",
].join("\n"));
const c = spawnSync("node", ["compiler/cli.ts", "check", classic], { encoding: "utf8" });
ok("a type error in a classic script fails the check", c.status === 1, c.stderr.slice(-500));
ok("the classic script's error is reported on its own line",
  /app\.ts:3:\d+: error: .*Type 'string' is not assignable to type 'number'/.test(c.stderr), c.stderr);
ok("the error names the app's file, not the generated module", !c.stderr.includes(".scripts."), c.stderr);
ok("the classic script's error is counted", /\b1 errors\b/.test(c.stderr), c.stderr);

// The same scripts share one scope as in a browser, and the page's handler attributes are attached
// in it: a name one script declares is the next script's, and a handler's call resolves too. A
// check that reported those would reject a page a build accepts.
const shared = join(dir, "shared");
mkdirSync(shared);
writeFileSync(join(shared, "index.html"), `<!doctype html>
<html>
  <head><title>Shared</title></head>
  <body>
    <h1 id="out"></h1>
    <button id="go" onclick="start()">Go</button>
    <script src="first.ts"></script>
    <script src="second.ts"></script>
  </body>
</html>`);
writeFileSync(join(shared, "first.ts"), [
  "var count: number = 0;",
  "function start(): void {",
  "  count += 1;",
  '  document.getElementById("out")!.textContent = describe(count);',
  "}",
  "start();",
  "",
].join("\n"));
writeFileSync(join(shared, "second.ts"), [
  "function describe(n: number): string {",
  '  return n === 1 ? "one" : String(n);',
  "}",
  "",
].join("\n"));
const s = spawnSync("node", ["compiler/cli.ts", "check", shared], { encoding: "utf8" });
ok("classic scripts that share a scope check clean", s.status === 0, s.stderr.slice(-600));

// A page whose classic scripts are JavaScript is not type-checked by a build either, so the check
// has nothing to report and nothing to analyze.
const plain = join(dir, "plain");
mkdirSync(plain);
writeFileSync(join(plain, "index.html"), `<!doctype html>
<html>
  <head><title>Plain</title></head>
  <body><h1 id="out"></h1><script src="app.js"></script></body>
</html>`);
writeFileSync(join(plain, "app.js"), 'document.getElementById("out").textContent = "hi";\n');
const p = spawnSync("node", ["compiler/cli.ts", "check", plain], { encoding: "utf8" });
ok("a page of JavaScript scripts checks clean", p.status === 0, p.stderr.slice(-500));

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
