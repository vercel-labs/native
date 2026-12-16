// An element's descendant chains can only match an ancestor that carries every class, id and tag
// the chain names. A small counting Bloom filter of the ancestors being walked rejects a chain
// that names something none of them has, without walking to <html>; it can only produce false
// positives, so a page whose chains do match has to answer exactly as before. The test checks
// every kind of chain (descendant, child, adjacent and general sibling, :not(), :has(), quirks)
// on elements a script builds while the filter is on and with NATIVE_BLOOM=0.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; }
div { min-height: 1px; }
.theme .panel .target { width: 101px; }
section > .child { width: 303px; }
.s + .adj { width: 404px; }
.s ~ .gen { width: 505px; }
:not(.excluded) .notTarget { width: 606px; }
:has(.inner) .hasTarget { width: 707px; }
.miss .target { width: 808px; }
#p { width: 20px; }
#p .inh { width: inherit; }
.mid .leaf { width: 33px; }
.leaf { color: inherit; }
</style></head><body>
<div id="host"></div>
<script src="app.ts"></script>
</body></html>`;

const QUIRKS = `<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; }
.Theme .Target { width: 909px; }
</style></head><body>
<div id="host"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const host = document.getElementById("host") as HTMLElement;
const el = (tag: string, cls: string, parent: HTMLElement): HTMLElement => {
  const e = document.createElement(tag);
  e.className = cls;
  parent.appendChild(e);
  return e;
};
// .theme .panel .target matches; .theme .other .target does not (one ancestor class differs),
// and .miss .target names a class no ancestor has at all.
const theme = el("div", "theme", host);
const panel = el("div", "panel", theme);
const target = el("div", "target", panel);
const other = el("div", "other", theme);
const otherTarget = el("div", "target", other);
const plain = el("div", "", host);
const plainTarget = el("div", "target", plain);
// A child combinator, and the sibling ones from a real previous sibling.
const section = el("section", "", host);
const child = el("div", "child", section);
const s = el("div", "s", host);
const adj = el("div", "adj", host);
const gen = el("div", "gen", host);
// :not() and :has() in an ancestor chain.
const notAnc = el("div", "kept", host);
const notTarget = el("div", "notTarget", notAnc);
const exAnc = el("div", "excluded", host);
const exTarget = el("div", "notTarget", exAnc);
const hasAnc = el("div", "holder", host);
el("div", "inner", hasAnc);
const hasTarget = el("div", "hasTarget", hasAnc);
const noHasAnc = el("div", "holder", host);
const noHasTarget = el("div", "hasTarget", noHasAnc);
// A deep chain of elements that belong to nothing any rule names.
let deep = el("div", "n0", host);
for (let i = 1; i < 12; i++) deep = el("div", "n" + i, deep);
const deepTarget = el("div", "target", deep);

// A child that inherits a property the restyled parent just changed: its rule's chain names the
// parent, which a primed filter has to carry or the rule is rejected.
const p = document.createElement("div");
p.id = "p";
host.appendChild(p);
const inh = el("div", "inh", p);
p.style.width = "60px";
console.log("inherit=" + getComputedStyle(inh).width);
// A chain that names an intermediate node the inherited-only walk passes through without a
// cascade of its own: the leaf's own full pass has to see .mid in the filter.
const midRoot = el("div", "root", host);
const mid = el("div", "mid", midRoot);
const leaf = el("div", "leaf", mid);
midRoot.style.color = "rgb(1, 2, 3)";
console.log("midchain=" + getComputedStyle(leaf).width);

const w = (e: Element): string => getComputedStyle(e).width;
console.log("match=" + w(target) + " wrong=" + w(otherTarget) + " missing=" + w(plainTarget));
console.log("child=" + w(child));
console.log("adj=" + w(adj) + " gen=" + w(gen));
console.log("not=" + w(notTarget) + " excluded=" + w(exTarget));
console.log("has=" + w(hasTarget) + " nohas=" + w(noHasTarget));
console.log("deep=" + w(deepTarget));
`;

const QUIRKS_SCRIPT = `
const host = document.getElementById("host") as HTMLElement;
const outer = document.createElement("div");
outer.className = "theme";
host.appendChild(outer);
const inner = document.createElement("div");
inner.className = "target";
outer.appendChild(inner);
console.log("quirks=" + getComputedStyle(inner).width);
`;

function run(page: string, script: string, bloom: string): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "native-bloom-"));
  writeFileSync(join(dir, "index.html"), page);
  writeFileSync(join(dir, "app.ts"), script);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) return { status: b.status, out: `${b.stdout}${b.stderr}` };
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: "frame 2", NATIVE_BLOOM: bloom },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const WANT = [
  "match=101px wrong=auto missing=auto",
  "child=303px",
  "adj=404px gen=505px",
  "not=606px",
  "has=707px",
  "deep=auto",
  "inherit=60px",
  "midchain=33px",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const runs: string[][] = [];
for (const bloom of ["1", "0"]) {
  const label = bloom === "1" ? "filter on" : "filter off";
  const r = run(PAGE, SCRIPT, bloom);
  check(`${label}: the page runs`, r.status === 0, r.out.split("\n").slice(-4).join("\n"));
  const lines = r.out.split("\n").filter((l) => l.includes("=") && !l.startsWith("native:"));
  runs.push(lines);
  for (const want of WANT) {
    const got = lines.find((l) => l.startsWith(want.split(" ")[0].split("=")[0] + "=")) ?? "";
    const parts = want.split(" ");
    const gotParts = got.split(" ");
    check(`${label}: ${parts.map((p) => p.split("=")[0]).join(", ")}`, parts.every((p, k) => gotParts[k] === p),
      `got ${got || "no line"}`);
  }
}
// The filter may only ever turn a match into a match that was going to fail: every answer with
// it on has to be the answer with it off, line for line.
const on = runs[0];
const off = runs[1];
check("filter on and off answer the same", on.length === off.length && on.every((l, i) => l === off[i]),
  `${on.join(" | ")} vs ${off.join(" | ")}`);
const quirks = run(QUIRKS, QUIRKS_SCRIPT, "1");
check("quirks: the page runs", quirks.status === 0, quirks.out.split("\n").slice(-4).join("\n"));
const qline = quirks.out.split("\n").find((l) => l.startsWith("quirks="));
check("quirks: a folded class still matches", qline === "quirks=909px", `got ${qline ?? "no line"}`);

if (failed > 0) process.exit(1);
