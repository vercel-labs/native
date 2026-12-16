// A generated box is a child of the element that makes it, so that element is the nearest query
// container a `@container` rule for the box can find: an element that is a container itself is the
// container its own ::before asks about. The boxes are made only for content, so a script that
// creates an element and reads getComputedStyle(el, "::before") computes that box on demand — and
// it has to answer what the generated box answers. It used to skip the originating element, which
// is the box's parent, so only the elements around it were searched.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=200"><style>
body { margin: 0; }
div { height: 10px; }

/* The element that makes the box is the query container itself. */
.own { container-type: inline-size; width: 120px; }
@container (min-width: 60px) { .own::before { color: rgb(1, 2, 3); } }
@container (min-width: 500px) { .own::before { background-color: rgb(9, 9, 9); } }

/* The same, with a container name the query asks for. */
.named { container: side / inline-size; width: 120px; }
@container side (min-width: 60px) { .named::before { color: rgb(4, 5, 6); } }

/* A container around the element that makes the box still decides, as it did. */
.outer { container-type: inline-size; width: 200px; }
@container (min-width: 60px) { .inner::before { color: rgb(10, 11, 12); } }

/* A rule that gives the box content, so the same page has a generated box to compare against. */
.made::before { content: "x"; }
</style></head><body>
<script src="app.ts"></script>
</body></html>`;

// Every element here is made by the script, so no box was built for it: a ::before box exists only
// where a rule gives it content, and the read computes the rest on demand.
const SCRIPT = `
const add = (parent: HTMLElement, className: string): HTMLElement => {
  const el = document.createElement("div");
  el.className = className;
  parent.appendChild(el);
  return el;
};
const body = document.body;
const outer = add(body, "outer");
const own = add(body, "own");
const ownMade = add(body, "own made");
const named = add(body, "named");
const namedMade = add(body, "named made");
const inner = add(outer, "inner");

const content = (el: HTMLElement): string => getComputedStyle(el, "::before").getPropertyValue("content");
console.log("contents=" + [own, ownMade, named, namedMade, inner].map(content).join(","));
const color = (el: HTMLElement): string => getComputedStyle(el, "::before").getPropertyValue("color");
const bg = (el: HTMLElement): string => getComputedStyle(el, "::before").getPropertyValue("background-color");
console.log("own generated=" + color(ownMade));
console.log("own read=" + color(own));
console.log("own over-large=" + bg(own));
console.log("named generated=" + color(namedMade));
console.log("named read=" + color(named));
console.log("ancestor read=" + color(inner));
`;

const dir = mkdtempSync(join(tmpdir(), "native-pseudo-container-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) {
  console.error(`build failed\n${b.stderr}`);
  process.exit(1);
}
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_FRAME_TIMES: "1", NATIVE_STEPS: "frame 2" },
});
if (r.status !== 0) {
  console.error(`run failed\n${r.stderr}`);
  process.exit(1);
}
const out = `${r.stdout}${r.stderr}`;
const logLines = out.split("\n");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
const want = (name: string, wantText: string): void => {
  const line = logLines.find((l) => l.startsWith(name + "="));
  check(name, line === `${name}=${wantText}`, `got ${line ?? "no line"}`);
};

// Only the two `.made` elements have a box, which shows as its content; the other reads are the
// ones the bug was in.
want("contents", `normal,"x",normal,"x",normal`);
// The generating element is the query container of its own box, generated or computed.
want("own generated", "rgb(1, 2, 3)");
want("own read", "rgb(1, 2, 3)");
want("named generated", "rgb(4, 5, 6)");
want("named read", "rgb(4, 5, 6)");
// A query the container's size does not satisfy still doesn't match.
want("own over-large", "rgba(0, 0, 0, 0)");
// A container around the generating element decides as before.
want("ancestor read", "rgb(10, 11, 12)");

if (failed > 0) {
  console.log(logLines.filter((l) => l.includes("=")).join("\n"));
  process.exit(1);
}
