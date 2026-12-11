// Elements made by a script are matched against the compiled selector table, and the rule that
// wins has to be the cascade's own: specificity first, then source order. The table used to be
// visited in two passes (rules without a class, then the classes the element carries, in the
// order the class attribute lists them), so a tag or #id rule was applied before a class rule,
// and two class rules were applied in class-token order rather than source order. The test also
// covers the bucket key's case folding in a quirks document.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
body { margin: 0; }
.a { width: 100px; color: rgb(10, 20, 30); }
[data-kind="later"] { color: rgb(200, 0, 0); }
#target { width: 200px; }
.r1 { box-shadow: 0 0 0 1px rgb(255, 0, 0); }
.r2 { box-shadow: 0 0 0 2px rgb(0, 255, 0); }
</style></head><body>
<div id="host"></div>
<script src="app.ts"></script>
</body></html>`;

const QUIRKS = `<html><head><meta name="native-window" content="width=200, height=200"><style>
body { margin: 0; }
#FOO { margin-left: 10px; }
[id="FOO"] { margin-top: 20px; }
</style></head><body>
<div id="host"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const host = document.getElementById("host") as HTMLElement;
// An #id rule beats a class rule however the buckets are visited.
const idEl = document.createElement("div");
idEl.id = "target";
idEl.className = "a";
host.appendChild(idEl);
// Two class rules of equal specificity: the later one in the sheet wins, not the later class
// token in the attribute.
const shadowEl = document.createElement("div");
shadowEl.className = "r2 r1";
host.appendChild(shadowEl);
// An attribute rule and a class rule of equal specificity, the attribute rule written later.
const attrEl = document.createElement("div");
attrEl.className = "a";
attrEl.setAttribute("data-kind", "later");
host.appendChild(attrEl);

console.log("id width=" + getComputedStyle(idEl).width);
console.log("id color=" + getComputedStyle(idEl).color);
console.log("shadow=" + getComputedStyle(shadowEl).boxShadow);
console.log("attr color=" + getComputedStyle(attrEl).color);
`;

const QUIRKS_SCRIPT = `
const host = document.getElementById("host") as HTMLElement;
// A quirks document matches #FOO against id="foo"; [id="FOO"] stays case-sensitive.
const el = document.createElement("div");
el.id = "foo";
host.appendChild(el);
console.log("quirks margin-left=" + getComputedStyle(el).marginLeft);
console.log("quirks margin-top=" + getComputedStyle(el).marginTop);
`;

function run(page: string, script: string): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "native-cascade-order-"));
  writeFileSync(join(dir, "index.html"), page);
  writeFileSync(join(dir, "app.ts"), script);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) return { status: b.status, out: `${b.stdout}${b.stderr}` };
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 2" } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const main = run(PAGE, SCRIPT);
check("the page runs", main.status === 0, main.out.split("\n").slice(-4).join("\n"));
const lines = main.out.split("\n");
const value = (prefix: string, wantText: string): void => {
  const line = lines.find((l) => l.startsWith(prefix));
  check(prefix.slice(0, -1), line === `${prefix}${wantText}`, `got ${line ?? "no line"}`);
};
value("id width=", "200px");
value("id color=", "rgb(10, 20, 30)");
// The 2px green rule is written after the 1px red one, so it wins even though the class
// attribute lists r2 first.
value("shadow=", "rgb(0, 255, 0) 0px 0px 0px 2px");
value("attr color=", "rgb(200, 0, 0)");

const quirks = run(QUIRKS, QUIRKS_SCRIPT);
check("the quirks page runs", quirks.status === 0, quirks.out.split("\n").slice(-4).join("\n"));
const qlines = quirks.out.split("\n");
const qvalue = (prefix: string, wantText: string): void => {
  const line = qlines.find((l) => l.startsWith(prefix));
  check(prefix.slice(0, -1), line === `${prefix}${wantText}`, `got ${line ?? "no line"}`);
};
qvalue("quirks margin-left=", "10px");
qvalue("quirks margin-top=", "0px");

if (failed > 0) process.exit(1);
