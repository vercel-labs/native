// Generated boxes are made only when something can put content in them. Tailwind's preflight
// writes `*, ::before, ::after, ::backdrop { box-sizing: border-box; border: 0 solid; }` and
// `::placeholder { color: ... }`, which used to give every element four empty pseudo children:
// this page's 100 divs styled ~520 nodes instead of ~115, and every one of those boxes ran a full
// cascade. A ::before box exists for a rule that sets `content`; ::placeholder exists on a form
// field; ::backdrop exists while its element is in the top layer. A read of a box no rule
// generates still cascades its rules (getComputedStyle(el, "::before")) without adding a child.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
*, ::before, ::after, ::backdrop { box-sizing: border-box; border: 0 solid; margin: 0; padding: 0; }
::placeholder { color: rgb(128, 128, 128); opacity: 1; }
::backdrop { background-color: rgb(0, 0, 0); }
body { margin: 0; }
div { width: 10px; height: 10px; background: rgb(255, 0, 0); }
.has-before::before { content: "x"; display: block; }
input { width: 50px; }
dialog { width: 40px; height: 40px; }
.shadowx::before { content: "outer"; }
.cont { container-type: size; width: 100px; height: 100px; }
@container (min-width: 50px) { .cq::before { color: rgb(1, 2, 3); } }
.selfcont { container-type: inline-size; width: 100px; height: 20px; }
@container (min-width: 50px) { .selfcont::before { color: rgb(4, 5, 6); } }
.selfcontgen { container-type: inline-size; width: 100px; height: 20px; }
.selfcontgen::before { content: "s"; display: block; width: 10px; }
@container (min-width: 50px) { .selfcontgen::before { color: rgb(7, 8, 9); } }
.selfunit { container-type: inline-size; width: 100px; height: 20px; }
.selfunit::before { width: 10cqw; }
</style></head><body>
<input id="field" placeholder="Name">
<dialog id="sheet">modal</dialog>
<div id="plain">plain</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const root = document.body;
// The 100 divs a component would render: none has generated content.
const rows: any[] = [];
for (let i = 0; i < 100; i++) {
  const d = document.createElement("div");
  d.className = "row";
  root.appendChild(d);
  rows.push(d);
}
const pseudoKids = (el: any): number => el.kids.filter((k: any) => k.pseudoKind !== 0).length;
let rowPseudo = 0;
for (const row of rows) rowPseudo += pseudoKids(row);
console.log("row pseudo boxes=" + rowPseudo);
const made = document.createElement("div");
made.className = "has-before";
root.appendChild(made);

const plain = document.getElementById("plain") as HTMLElement;
const field = document.getElementById("field") as HTMLElement;
const sheet = document.getElementById("sheet") as any;
sheet.showModal();

// A box no rule generates still cascades its rules for a read; it just isn't in the tree.
const before = getComputedStyle(plain, "::before");
console.log("plain ::before box-sizing=" + before.getPropertyValue("box-sizing"));
console.log("plain ::before border-top-width=" + before.getPropertyValue("border-top-width"));
console.log("plain ::before content=" + before.getPropertyValue("content"));
console.log("plain ::before width=" + before.getPropertyValue("width"));
console.log("made ::before content=" + getComputedStyle(made, "::before").getPropertyValue("content"));
console.log("field ::placeholder color=" + getComputedStyle(field, "::placeholder").getPropertyValue("color"));
console.log("sheet ::backdrop background=" + getComputedStyle(sheet, "::backdrop").getPropertyValue("background-color"));

// A read in a shadow tree is styled by the UA sheet only: the document's author rules don't
// reach into it.
const host = document.createElement("div");
document.body.appendChild(host);
const shadow = host.attachShadow({ mode: "open" });
const inner = document.createElement("div");
inner.className = "shadowx";
shadow.appendChild(inner);
console.log("shadow ::before content=" + getComputedStyle(inner, "::before").getPropertyValue("content"));

// A compiled @container condition is tested against the elements around the element that makes
// the box, which a temporary read box has no chain of its own to see.
const cont = document.createElement("div");
cont.className = "cont";
document.body.appendChild(cont);
const cq = document.createElement("div");
cq.className = "cq";
cont.appendChild(cq);
// No rule gives the box content, so the read is what computes it.
console.log("container ::before color=" + getComputedStyle(cq, "::before").getPropertyValue("color"));

// The element that makes the box can be the container itself: the box is its child, so the
// query asks the element, not only the elements around it. Both boxes no rule generates and
// boxes the cascade makes answer the same way.
const selfcont = document.createElement("div");
selfcont.className = "selfcont";
document.body.appendChild(selfcont);
console.log("self container ::before color=" + getComputedStyle(selfcont, "::before").getPropertyValue("color"));
const selfcontgen = document.createElement("div");
selfcontgen.className = "selfcontgen";
document.body.appendChild(selfcontgen);
console.log("self container generated ::before color=" + getComputedStyle(selfcontgen, "::before").getPropertyValue("color"));

// Container query units in a read box measure the same containers its query asks.
const selfunit = document.createElement("div");
selfunit.className = "selfunit";
document.body.appendChild(selfunit);
console.log("self container ::before width=" + getComputedStyle(selfunit, "::before").getPropertyValue("width"));

// A runtime sheet that starts generating a box later: the box still gets the compiled rules that
// style every generated box.
const later = document.createElement("div");
later.className = "runtime";
document.body.appendChild(later);
const lateSheet = document.createElement("style");
lateSheet.appendChild(document.createTextNode(".runtime::before { content: \\"R\\"; }"));
document.head.appendChild(lateSheet);
console.log("runtime ::before content=" + getComputedStyle(later, "::before").getPropertyValue("content"));
console.log("runtime ::before box-sizing=" + getComputedStyle(later, "::before").getPropertyValue("box-sizing"));
`;

const dir = mkdtempSync(join(tmpdir(), "native-pseudo-lazy-"));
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

// The first frame styles the whole page. Every div is a real element plus a text run at most; the
// generated boxes for them would put this in the 500s.
const styled = /^native: frame \d+ .*styled=(\d+)/m.exec(out);
const styledCount = styled === null ? -1 : Number(styled[1]);
check("the first frame reports what it styled", styledCount > 0, `got ${styledCount}`);
// The exact count grew when a created element began computing its style on insertion as well as
// in the page pass; the point is that the 100 rows add no generated boxes, which the next check
// reads from the tree itself.
check("the page styles at most 500 nodes", styledCount > 0 && styledCount <= 500, `styled=${styledCount}`);

const want = (name: string, wantText: string): void => {
  const line = logLines.find((l) => l.startsWith(name + "="));
  check(name, line === `${name}=${wantText}`, `got ${line ?? "no line"}`);
};
want("row pseudo boxes", "0");
want("plain ::before box-sizing", "border-box");
want("plain ::before border-top-width", "0px");
want("plain ::before content", "normal");
want("plain ::before width", "auto");
want("made ::before content", `"x"`);
want("field ::placeholder color", "rgb(128, 128, 128)");
want("sheet ::backdrop background", "rgb(0, 0, 0)");
want("shadow ::before content", "normal");
want("container ::before color", "rgb(1, 2, 3)");
want("self container ::before color", "rgb(4, 5, 6)");
want("self container generated ::before color", "rgb(7, 8, 9)");
want("self container ::before width", "10px");
want("runtime ::before content", `"R"`);
want("runtime ::before box-sizing", "border-box");

if (failed > 0) {
  console.log(out.split("\n").filter((l) => l.includes("=") || l.includes("pseudo")).slice(0, 20).join("\n"));
  process.exit(1);
}
