// A runtime <style> (or an adopted sheet) joins the cascade whatever its size. Its rules used to
// be scanned one by one for every element, twice per pass (once to find boxes, once for the
// cascade); they are now bucketed by their selectors' most selective rightmost key, and the
// element's own matches are worked out once. This page adds 500 rules at runtime, then edits the
// sheet through insertRule, deleteRule and a style setter, and makes a box from a generated
// content rule; every answer has to follow the cascade as it stood at that moment.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; }
.a { width: 100px; height: 10px; }
#x { width: 200px; }
</style></head><body>
<div id="host"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const host = document.getElementById("host") as HTMLElement;
const sheet = document.createElement("style");
// 500 rules, each naming a class of its own, plus the handful this test edits.
let text = "";
for (let i = 0; i < 500; i++) text += ".r" + i + " { height: " + (1 + (i % 7)) + "px; }\\n";
text += ".a { color: rgb(1, 2, 3); }\\n";
text += "#x { height: 40px; }\\n";
text += ".badge::before { content: \\"R\\"; display: block; }\\n";
sheet.appendChild(document.createTextNode(text));
document.head.appendChild(sheet);

const make = (id: string, cls: string): HTMLElement => {
  const el = document.createElement("div");
  if (id !== "") el.id = id;
  el.className = cls;
  host.appendChild(el);
  return el;
};
const a = make("", "a r499");
const x = make("x", "a");
const badge = make("", "badge");

const cs = (el: Element): CSSStyleDeclaration => getComputedStyle(el);
const pseudoContent = (el: Element, pseudo: string): string => (getComputedStyle as any)(el, pseudo).getPropertyValue("content");
console.log("a width=" + cs(a).width + " color=" + cs(a).color + " h=" + cs(a).height);
console.log("x width=" + cs(x).width + " h=" + cs(x).height);
console.log("badge before=" + pseudoContent(badge, "::before"));

// insertRule: a rule added at the start of the sheet.
const styleSheet = (sheet as any).sheet;
styleSheet.insertRule(".late { height: 31px; }");
const late = make("", "late");
console.log("late h=" + cs(late).height);

// A rule's style setter is a new declaration, and deleteRule takes the rule away again.
const rules = styleSheet.cssRules;
let at = -1;
for (let i = 0; i < rules.length; i++) if ((rules[i] as any).selectorText === ".a") at = i;
(rules[at] as any).style.color = "rgb(9, 8, 7)";
console.log("a color after set=" + cs(a).color);
styleSheet.deleteRule(at);
console.log("a color after delete=" + cs(a).color);

// One sheet object, adopted by two shadow roots: each root's tree has to be styled by it.
const adopted = new CSSStyleSheet();
adopted.replaceSync(".s { height: 12px; }");
const adoptedKids: HTMLElement[] = [];
for (let i = 0; i < 2; i++) {
  const hostEl = document.createElement("div");
  document.body.appendChild(hostEl);
  const root = hostEl.attachShadow({ mode: "open" });
  root.adoptedStyleSheets = [adopted];
  const kid = document.createElement("div");
  kid.className = "s";
  root.appendChild(kid);
  adoptedKids.push(kid);
}
console.log("adopted=" + cs(adoptedKids[0]).height + "," + cs(adoptedKids[1]).height);

// :host:hover and ::slotted(.s):hover have to make the host and the slotted node hover-
// sensitive, though neither selector matches while the pointer is away.
const hovering = new CSSStyleSheet();
hovering.replaceSync("slot { display: block; } .s { display: block; } :host { border-top: 3px solid rgb(0, 0, 0); } :host(:hover) { height: 22px; } ::slotted(.s):hover { width: 26px; }");
const h1 = document.createElement("div");
h1.id = "h1";
h1.style.width = "40px";
h1.style.height = "40px";
document.body.appendChild(h1);
const root1 = h1.attachShadow({ mode: "open" });
root1.adoptedStyleSheets = [hovering];
root1.appendChild(document.createElement("slot"));
const s1 = document.createElement("div");
s1.id = "s1";
s1.className = "s";
s1.style.height = "8px";
h1.appendChild(s1);
let frameNo = 0;
function hoverLoop(): void {
  if (frameNo === 2) console.log("hostBorder=" + getComputedStyle(h1).borderTopWidth);
  if (frameNo === 4) console.log("slotHover=" + getComputedStyle(s1).width);
  frameNo++;
  if (frameNo < 8) requestAnimationFrame(hoverLoop);
}
requestAnimationFrame(hoverLoop);

// A whole @media block inserted as one rule.
styleSheet.insertRule("@media (min-width: 1px) { .media { height: 44px; } }");
const media = make("", "media");
console.log("media h=" + cs(media).height);
`;

const dir = mkdtempSync(join(tmpdir(), "native-runtime-sheet-ruleset-"));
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
  env: {
    ...process.env,
    NATIVE_STEPS: "hover #h1 | frame 16 | frame 32 | hover #s1 | frame 48 | frame 64 | frame 80",
  },
});
if (r.status !== 0) {
  console.error(`run failed\n${r.stderr}`);
  process.exit(1);
}
const lines = `${r.stdout}${r.stderr}`.split("\n");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
const want = (prefix: string, wantText: string): void => {
  const line = lines.find((l) => l.startsWith(prefix));
  check(prefix.slice(0, -1), line === `${prefix}${wantText}`, `got ${line ?? "no line"}`);
};

// The compiled .a rule and the runtime .a rule of equal specificity: the runtime sheet comes
// later in the document, so its colour wins while its width agrees with the compiled one.
want("a width=", "100px color=rgb(1, 2, 3) h=3px");
// #x wins the width; the runtime id rule's height applies.
want("x width=", "200px h=40px");
want("badge before=", `"R"`);
want("late h=", "31px");
want("a color after set=", "rgb(9, 8, 7)");
want("a color after delete=", "rgb(0, 0, 0)");
want("media h=", "44px");
want("adopted=", "12px,12px");
// The pointer is over the host when the first line is read, and over the slotted node for the
// second (its host area no longer counts as hovered once the pointer moved into the child).
want("hostBorder=", "3px");
want("slotHover=", "26px");

if (failed > 0) process.exit(1);
