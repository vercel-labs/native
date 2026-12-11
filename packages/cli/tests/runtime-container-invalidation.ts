// A `@container` rule a script adds at runtime — in a style element's text, or with insertRule —
// must still reach the container's descendants when the container's inline width changes. The
// compiled tables can't hold a runtime rule, so the localised style fast path has to fall back to
// the full subtree pass when any runtime rules exist.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=640, height=480"><style>
body { margin: 0; }
.c { container-type: inline-size; width: 100px; }
.target { color: rgb(0, 0, 255); }
</style></head><body>
<div class="c" id="c1"><div class="target" id="t1">one</div></div>
<div class="c" id="c2"><div class="target" id="t2">two</div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const color = (id: string): string => getComputedStyle(document.getElementById(id)!).color;
const init1 = color("t1");
const init2 = color("t2");
// A @container rule added with a style element's text.
const s1 = document.createElement("style");
s1.textContent = "@container (min-width: 200px) { #t1 { color: rgb(0, 128, 0); } }";
document.head.appendChild(s1);
// A @container rule added with insertRule.
const s2 = document.createElement("style");
document.head.appendChild(s2);
(s2.sheet as any).insertRule("@container (min-width: 300px) { #t2 { color: rgb(200, 0, 0); } }", 0);
const c1 = document.getElementById("c1") as HTMLElement;
const c2 = document.getElementById("c2") as HTMLElement;
console.log("init|" + init1 + "|" + init2);
// The rules are in and a frame has passed; now an inline width change alone has to re-resolve
// them below the container (a localised change, not the full pass the style element's arrival
// asked for). Read synchronously after forcing layout, and once more a frame later.
requestAnimationFrame(() => {
  c1.style.width = "200px";
  c2.style.width = "300px";
  void document.body.offsetTop;
  console.log("final|" + color("t1") + "|" + color("t2"));
  requestAnimationFrame(() => console.log("later|" + color("t1") + "|" + color("t2")));
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-runtime-container-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 16 | frame 32" } });
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);

const lines = r.stdout.split("\n");
function read(tag: string): string[] | null {
  for (const line of lines) {
    if (line.startsWith(tag + "|")) return line.slice(tag.length + 1).split("|");
  }
  return null;
}
const init = read("init");
const final = read("final");
const later = read("later");
check("both targets start the same colour",
  init !== null && init.length === 2 && init[0] === init[1], JSON.stringify(init));
check("a @container added as style text reaches the descendant after the width change",
  final !== null && final[0].includes("128") && final[0] !== init?.[0], JSON.stringify(final));
check("a @container added with insertRule reaches the descendant after the width change",
  final !== null && final[1].includes("200") && final[1] !== init?.[1], JSON.stringify(final));
check("both stay applied a frame later",
  later !== null && later[0].includes("128") && later[1].includes("200"), JSON.stringify(later));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
