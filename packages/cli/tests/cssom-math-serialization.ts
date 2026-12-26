// CSSOM specified values: a math function in `transform`, `transform-origin` or
// `overflow-clip-margin` reads back as its simplified expression, never as the id of the
// expression row the layout code evaluates, and a length keeps its unit when its value is zero,
// so a one-argument `translate()` reads back with a `0px` second component (CSS Values 4 § 9.2
// and § 10.13; CSSOM § 6.7.2, where a <length> is its number followed by its unit).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body { margin: 0; font: 16px/1 monospace; }
div { width: 40px; height: 40px; }
</style></head><body>
<div id="a"></div><div id="b"></div><div id="c"></div><div id="d"></div><div id="e"></div>
<div id="f"></div><div id="g"></div><div id="h"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const out: string[] = [];
const specified = (id: string, prop: string): string =>
  document.getElementById(id)!.style.getPropertyValue(prop);
const computed = (id: string, prop: string): string =>
  getComputedStyle(document.getElementById(id)!).getPropertyValue(prop);

// A calc() and a min() inside the function list.
const a = document.getElementById("a")!;
a.style.transform = "translate(calc(10px + 2em), min(10px, 50%))";
out.push("a=" + specified("a", "transform"));

// clamp() is another kind of expression row, and a one-argument function still writes the zero
// length its grammar defaults to.
const b = document.getElementById("b")!;
b.style.transform = "translate(clamp(10px, 2em, 100px))";
out.push("b=" + specified("b", "transform"));

// translate(tx): ty is the 0 of the grammar, and a zero length serializes as 0px.
const c = document.getElementById("c")!;
c.style.transform = "translate(10px)";
out.push("c=" + specified("c", "transform"));

// The individual translate property keeps the same function text.
const d = document.getElementById("d")!;
d.style.translate = "calc(10px + 2em)";
out.push("d=" + specified("d", "translate"));

// transform-origin: both components keep their expressions.
const e = document.getElementById("e")!;
e.style.transformOrigin = "calc(10px + 2em) max(10px, 50%)";
out.push("e=" + specified("e", "transform-origin"));

// overflow-clip-margin: the length after a named visual box.
const f = document.getElementById("f")!;
f.style.overflowClipMargin = "content-box min(10px,2em)";
out.push("f=" + specified("f", "overflow-clip-margin"));

// The computed values resolve the same expressions instead of reading an id.
const g = document.getElementById("g")!;
g.style.transformOrigin = "calc(10px + 2em) max(10px, 2em)";
g.style.overflowClipMargin = "min(10px,2em)";
out.push("g-origin=" + computed("g", "transform-origin"));
out.push("g-margin=" + computed("g", "overflow-clip-margin"));

const h = document.getElementById("h")!;
h.style.translate = "calc(0.25rem * 4)";
out.push("h=" + computed("h", "translate"));

console.log("OUT " + out.join("|"));
`;

const dir = mkdtempSync(join(tmpdir(), "native-cssom-math-serialization-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const line = (r.stdout + r.stderr).split("\n").find((l) => l.startsWith("OUT ")) ?? "";
const values = new Map<string, string>();
for (const part of line.replace(/^OUT /, "").split("|")) {
  const k = part.indexOf("=");
  if (k > 0) values.set(part.slice(0, k), part.slice(k + 1));
}
const got = (key: string): string => values.get(key) ?? "";

check("a calc() and a min() keep their expression text",
  got("a") === "translate(calc(10px + 2em), min(10px, 50%))", got("a"));
check("a clamp() keeps its expression text",
  got("b") === "translate(clamp(10px, 2em, 100px), 0px)", got("b"));
check("a one-argument translate() writes its zero length with a unit",
  got("c") === "translate(10px, 0px)", got("c"));
check("the individual translate property writes its expression",
  got("d") === "translate(calc(10px + 2em), 0px)", got("d"));
check("both transform-origin components keep their expression",
  got("e") === "calc(10px + 2em) max(10px, 50%)", got("e"));
check("overflow-clip-margin keeps its expression after the visual box",
  got("f") === "content-box min(10px, 2em)", got("f"));
check("the computed origin resolves the expressions against the box",
  got("g-origin") === "42px 32px", got("g-origin"));
check("the computed overflow-clip-margin resolves the expression",
  got("g-margin") === "10px", got("g-margin"));
check("the computed translate still resolves to pixels",
  got("h") === "translate(16px, 0px)", got("h"));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
