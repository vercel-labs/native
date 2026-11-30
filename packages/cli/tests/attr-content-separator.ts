// The generated-content record joins its items with U+0001 and its counter fields with U+0002, so
// page text carrying either character is escaped on the way into the record and decoded on the way
// out: the page's own characters survive to the computed value exactly as Chrome shows them, and a
// value can neither split the record nor make the content read itself again.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=200"><style>
body { margin: 0; font: 16px monospace; }
#a::before { content: attr(data-x); }
#b::before { content: attr(data-x); }
#big::before { content: attr(data-x); }
#mixed::before { content: "A" attr(data-m) "Z"; }
#counted::before { counter-reset: item 3; content: counters(item, "\\1"); }
</style></head><body>
<div id="a">a</div><div id="b">b</div><div id="big">big</div><div id="mixed">m</div><div id="counted">c</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const get = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
// The separators come from a script: HTML does not allow them as character references.
get("a").setAttribute("data-x", "AB\\u0001CD");
get("b").setAttribute("data-x", "A\\u0001B\\u0002C");
get("big").setAttribute("data-x", ("\\u0001adata-x").repeat(2000));
get("mixed").setAttribute("data-m", "AB\\u0001CD");
console.log("small " + getComputedStyle(get("a"), "::before").content);
console.log("chrome " + getComputedStyle(get("b"), "::before").content);
const started = performance.now();
const large = getComputedStyle(get("big"), "::before").content;
console.log("large-length " + String(large.length));
console.log("large-raw " + String(large.includes("\\u0001")));
console.log("elapsed " + String(Math.round(performance.now() - started)));
console.log("mixed " + getComputedStyle(get("mixed"), "::before").content);
console.log("counted " + getComputedStyle(get("counted"), "::before").content);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-attr-sep-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0" } });
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
const pick = (key: string): string | null => {
  const m = new RegExp(`^${key} (.*)$`, "m").exec(r.stdout);
  return m === null ? null : m[1];
};

// The page's characters reach the computed value, as CSSOM writes a string.
const small = pick("small");
check("a small value keeps its text exactly", small === "\"AB\\1 CD\"", `content ${small}`);

// Chrome 158 computes the same string for the same value.
const chrome = pick("chrome");
check("the computed content equals Chrome's", chrome === "\"A\\1 B\\2 C\"", `content ${chrome}`);

// The growing value is one item: the record is not split, so nothing re-reads the attribute.
const length = Number(pick("large-length"));
const expected = 2 + 2000 * ("adata-x".length + 3); // each separator serializes as "\1 "
check("a growing value stays one item", Number.isFinite(length) && length === expected,
  `length ${length}, expected ${expected}`);
check("its separators are escaped, not raw", pick("large-raw") === "false", `raw separator ${pick("large-raw")}`);

const elapsed = Number(pick("elapsed"));
check("reading it stays linear", Number.isFinite(elapsed) && elapsed < 1000, `${elapsed} ms`);

// Text beside attr() and a counter keeps its place and spelling.
const mixed = pick("mixed");
check("text beside attr() stays intact", mixed === "\"A\" \"AB\\1 CD\" \"Z\"", `content ${mixed}`);
const counted = pick("counted");
check("counters() keeps its separator", counted === "counters(item, \"\\1 \")", `content ${counted}`);

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall attr content separator checks passed");
