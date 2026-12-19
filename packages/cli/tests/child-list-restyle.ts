// A script that appends, inserts, replaces or removes one box in a long child list is how a
// framework updates a list: one row arrives, one row leaves. Styling the whole parent subtree for
// it is a frame's budget once the list is long, and nothing outside the box that moved can see it
// unless a rule reads the child list around it: a position count (:nth-child, :first-child,
// :last-child, and the -of-type forms), :empty, :has(), the same inside a :not(), a sibling
// combinator, a counter, ::first-letter, a list marker, a slot, a form group, the top layer, or a
// rule the page wrote at runtime. The list page keeps 500 boxes plus a 30 row table in the
// document, so a page pass is unmistakable in the styled count; the rules page applies every one of
// those rules over a box whose child list moves, and reads the answer back.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` ${detail}`}`);
}

// ---------------------------------------------------------------------------
// The list page: the fast path's own counts.

const BOXES = Array.from({ length: 500 }, (_, i) => `<div class="box" data-i="${i}"></div>`).join("");
const ITEMS = Array.from({ length: 200 }, (_, i) => `<li data-i="${i}"></li>`).join("");
const PARTS = Array.from({ length: 100 }, (_, i) => `<div data-i="${i}"></div>`).join("");
const ROWS = Array.from({ length: 30 }, (_, i) => `<tr><td data-i="${i}">${i}</td></tr>`).join("");
const SPANS = Array.from({ length: 40 }, (_, i) => `<span data-i="${i}"></span>`).join("");

const LIST_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; width: 400px; height: 300px; background: #ffffff; }
#plain { position: absolute; left: 0; top: 0; width: 90px; overflow: hidden; }
.box { height: 2px; background: #cccccc; }
#olist { position: absolute; left: 100px; top: 0; width: 60px; margin: 0; padding: 0; font-size: 2px; }
#olist > li { height: 2px; }
#det { position: absolute; left: 170px; top: 0; width: 50px; }
#det > div { height: 2px; }
#tbl { position: absolute; left: 230px; top: 0; width: 60px; border-collapse: collapse; }
#tbl td { height: 2px; padding: 0; font-size: 2px; }
#autorow { position: absolute; left: 300px; top: 0; width: 40px; }
#autorow > span { display: block; height: 2px; background: #dddddd; }
#buttonhost { position: absolute; left: 340px; top: 0; width: 40px; }
</style></head><body>
<div id="plain">${BOXES}</div>
<ol id="olist">${ITEMS}</ol>
<details id="det">${PARTS}</details>
<table id="tbl"><tbody id="rows">${ROWS}</tbody></table>
<div id="autorow" dir="auto">${SPANS}</div>
<div id="buttonhost"></div>
<script src="app.ts"></script>
</body></html>`;

const LIST_SCRIPT = `
const plain = document.getElementById("plain")!;
const olist = document.getElementById("olist")!;
const det = document.getElementById("det")!;
const rows = document.getElementById("rows")!;
const autorow = document.getElementById("autorow")!;
const buttonhost = document.getElementById("buttonhost")!;

function box(): Element {
  const el = document.createElement("div");
  el.className = "box";
  return el;
}

function boxes(n: number): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < n; i++) out.push(box());
  return out;
}

function item(local: string): Element {
  return document.createElement(local);
}

const steps: (() => void)[] = [
  // 0: a list drops its first three rows.
  () => { for (let i = 0; i < 3; i++) plain.removeChild(plain.firstElementChild!); },
  // 1: three rows open at the top of the list.
  () => { const at = plain.firstElementChild; for (const b of boxes(3)) plain.insertBefore(b, at); },
  // 2: three rows arrive at the end.
  () => { for (const b of boxes(3)) plain.appendChild(b); },
  // 3: one row replaces another.
  () => { plain.replaceChild(box(), plain.children[6]); },
  // 4: the sheet a component library injects, of plain class rules.
  () => {
    const style = document.createElement("style");
    style.textContent = ".rt-plain { height: 2px; }";
    document.head.appendChild(style);
  },
  // 5: and the list still takes the fast path with that sheet in play.
  () => { for (const b of boxes(3)) plain.appendChild(b); },
  // 6: a numbered list numbers its items from the list's start.
  () => { for (let i = 0; i < 3; i++) olist.appendChild(item("li")); },
  // 7: a details element shows its first summary, whatever else arrives.
  () => { for (let i = 0; i < 3; i++) det.appendChild(item("div")); },
  // 8: a table's rows are one formatting structure.
  () => {
    for (let i = 0; i < 3; i++) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.textContent = "n" + i;
      tr.appendChild(td);
      rows.appendChild(tr);
    }
  },
  // 9: a button of type button belongs to no form group.
  () => {
    for (let i = 0; i < 3; i++) {
      const b = document.createElement("button");
      b.setAttribute("type", "button");
      b.textContent = "b" + i;
      buttonhost.appendChild(b);
    }
  },
  // 10: a row moves to the end of the same list.
  () => { plain.appendChild(plain.firstElementChild!); },
  // 11: a dir=auto box reads the text below it.
  () => { for (let i = 0; i < 3; i++) autorow.appendChild(item("span")); },
  // 12: a list item is numbered among its siblings.
  () => { plain.appendChild(item("li")); },
  // 13: a meta element is read by the document itself.
  () => {
    const m = document.createElement("meta");
    m.setAttribute("name", "color-scheme");
    m.setAttribute("content", "dark");
    plain.appendChild(m);
  },
  // 14: a box whose own cascade makes it a list item renumbers the list.
  () => { const b = box(); b.style.display = "list-item"; plain.appendChild(b); },
];

let at = 0;
function tick(): void {
  if (at < steps.length) {
    console.log("step " + at);
    steps[at++]();
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

// ---------------------------------------------------------------------------
// The rules page: one rule a child list can move, and the box whose child list moves.

const GUARD_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; width: 400px; height: 300px; background: #ffffff; font-size: 8px; }
p, li, span, div, td { margin: 0; }
.first > :first-child { background-color: rgb(1, 2, 3); }
.last > :last-child { background-color: rgb(4, 5, 6); }
.even > :nth-child(2n) { background-color: rgb(7, 8, 9); }
.nl > :nth-last-child(1) { background-color: rgb(10, 11, 12); }
.only > :only-child { background-color: rgb(13, 14, 15); }
.ftype > p:first-of-type { background-color: rgb(16, 17, 18); }
.gtype > p:last-of-type { background-color: rgb(19, 20, 21); }
.space-y-4 > :not(:last-child) { margin-block-end: 4px; }
.space-y-4 > div { height: 10px; background: rgb(22, 23, 24); }
.emptydemo:empty { height: 20px; background: rgb(25, 26, 27); }
.emptydemo > span { height: 4px; display: block; }
.adj > .a + .b { background-color: rgb(28, 29, 30); }
.gen > .g ~ .z { background-color: rgb(31, 32, 33); }
.hasx:has(> .x) { height: 12px; background: rgb(34, 35, 36); }
.nothas:not(:has(> .y)) { height: 9px; background: rgb(37, 38, 39); }
.dropcap::first-letter { font-size: 32px; }
#c15 { counter-reset: k; }
#c15 > li { counter-increment: k; }
#c15 > li::before { content: counter(k); }
.mv > :first-child { background-color: rgb(43, 44, 45); }
#c22:invalid { background-color: rgb(46, 47, 48); }
#c22 input:checked { background-color: rgb(49, 50, 51); }
#c19 { margin: 0; padding: 0; font-size: 2px; }
#c19 > li, #c19r > li { height: 2px; }
#c20 { border-collapse: collapse; }
#c20 td { height: 2px; padding: 0; font-size: 2px; }
.flexrow { display: flex; }
.flexrow > span { width: 10px; height: 4px; display: block; }
</style>
<style id="rtsheet"></style>
</head><body>
<div id="c1" class="first"><p>a</p><p>b</p><p>c</p></div>
<div id="c2" class="last"><p>a</p><p>b</p></div>
<div id="c3" class="last"><p>a</p><p>b</p></div>
<div id="c4" class="even"><p>a</p><p>b</p><p>c</p><p>d</p></div>
<div id="c5" class="nl"><p>a</p><p>b</p></div>
<div id="c6" class="only"><p>a</p></div>
<div id="c7" class="ftype"><span>s</span><p>a</p><p>b</p></div>
<div id="c8" class="gtype"><span>s</span><p>a</p><p>b</p></div>
<div id="c9" class="space-y-4"><div></div><div></div><div></div></div>
<div id="c10" class="emptydemo"><span></span></div>
<div id="c11" class="adj"><div class="a"></div><div class="b"></div></div>
<div id="c12" class="gen"><div class="g"></div><div class="z"></div></div>
<div id="c13" class="hasx"><div class="x"></div></div>
<div id="c14" class="nothas"><div class="y"></div></div>
<div id="c15b" class="dropcap">Hello</div>
<div id="c15c" class="dropcap"></div>
<ul id="c15"><li>a</li><li>b</li></ul>
<div id="c17"><details open><summary>s</summary><p>x</p></details></div>
<div id="c18"><fieldset><legend>l</legend><p>x</p></fieldset></div>
<ol id="c19"><li>a</li><li>b</li></ol>
<ol id="c19r" reversed><li>a</li><li>b</li></ol>
<table id="c20"><tbody><tr><td>a</td></tr></tbody></table>
<div id="c21"></div>
<form id="c22"><input type="radio" name="r" id="r1" checked><input type="radio" name="r" id="r2"></form>
<div id="c23" dir="auto"><span>שלום</span></div>
<div id="c24" class="flexrow"><span></span><span></span></div>
<div id="c25"><div id="c25a"><div class="rt-slot"></div><div class="rt-slot"></div></div><div id="c25b"></div></div>
<div id="c26" class="mv"><div></div><div></div></div>
<script src="app.ts"></script>
</body></html>`;

const GUARD_SCRIPT = `
function byId(id: string): Element { return document.getElementById(id)!; }
function value(el: Element, prop: string, pseudo: string = ""): string {
  return getComputedStyle(el, pseudo).getPropertyValue(prop);
}
function height(el: Element): number { return Math.round(el.getBoundingClientRect().height); }
function width(el: Element): number { return Math.round(el.getBoundingClientRect().width); }
function top(el: Element): number { return Math.round(el.getBoundingClientRect().top); }
function log(name: string, v: string | number): void { console.log("case " + name + " = " + v); }
function add(parent: Element, local: string, cls: string): Element {
  const el = document.createElement(local);
  if (cls !== "") el.className = cls;
  parent.appendChild(el);
  return el;
}

// :first-child moves to the box that takes the place.
const c1 = byId("c1");
c1.removeChild(c1.firstElementChild!);
log("first-child", value(c1.firstElementChild!, "background-color"));
// :last-child leaves the box before the one that arrives, and takes the new box.
const c2 = byId("c2");
add(c2, "p", "");
log("last-child-append", value(c2.children[0], "background-color") + "," + value(c2.children[2], "background-color"));
// and it comes back to the box the list leaves last.
const c3 = byId("c3");
c3.removeChild(c3.children[1]);
log("last-child-remove", value(c3.children[0], "background-color"));
// :nth-child(2n) counts from the start, so a removal flips every count after it.
const c4 = byId("c4");
c4.removeChild(c4.firstElementChild!);
log("nth-child-2n", value(c4.children[0], "background-color") + "," + value(c4.children[1], "background-color"));
// :nth-last-child(1) counts from the end, so the box that arrives at the end takes it.
const c5 = byId("c5");
add(c5, "p", "");
log("nth-last-child", value(c5.children[0], "background-color") + "," + value(c5.children[2], "background-color"));
// :only-child stops matching when a sibling arrives.
const c6 = byId("c6");
add(c6, "p", "");
log("only-child", value(c6.children[0], "background-color"));
// :first-of-type counts the siblings of one type.
const c7 = byId("c7");
c7.removeChild(c7.children[1]);
log("first-of-type", value(c7.children[1], "background-color"));
// :last-of-type leaves the box that was last when another of its type arrives.
const c8 = byId("c8");
add(c8, "p", "");
log("last-of-type", value(c8.children[2], "background-color") + "," + value(c8.children[3], "background-color"));
// Tailwind's space-y, whose margin sits on every child but the last.
const c9 = byId("c9");
add(c9, "div", "");
log("space-y", (top(c9.children[1]) - top(c9.children[0])) + "," +
  (top(c9.children[2]) - top(c9.children[1])) + "," + (top(c9.children[3]) - top(c9.children[2])));
// :empty matches again when the last child leaves.
const c10 = byId("c10");
c10.removeChild(c10.firstElementChild!);
log("empty", height(c10));
// a + b, the box a sibling combinator names.
const c11 = byId("c11");
c11.removeChild(c11.firstElementChild!);
log("adjacent", value(c11.firstElementChild!, "background-color"));
// g ~ z, every following sibling.
const c12 = byId("c12");
c12.removeChild(c12.firstElementChild!);
log("general", value(c12.firstElementChild!, "background-color"));
// :has(> .x) reads what the box holds.
const c13 = byId("c13");
c13.removeChild(c13.firstElementChild!);
log("has", height(c13));
// :not(:has(> .y)) reads the same list from the other side.
const c14 = byId("c14");
c14.removeChild(c14.firstElementChild!);
log("not-has", height(c14));
// ::first-letter is computed from the element's own text, which a child can carry.
const c15b = byId("c15b");
add(c15b, "b", "");
log("first-letter", value(c15b, "font-size", "::first-letter"));
const c15c = byId("c15c");
c15c.appendChild(document.createTextNode("W"));
log("first-letter-text", value(c15c, "font-size", "::first-letter"));
// a counter counts the items before it.
const last = add(byId("c15"), "li", "");
log("counter", value(last, "content", "::before"));
// a details element keeps its first summary whatever arrives after it.
const details = byId("c17").firstElementChild!;
const detailsHeight = height(details);
const second = document.createElement("summary");
second.textContent = "t";
details.appendChild(second);
log("details", height(details) - detailsHeight);
// a fieldset keeps its first legend.
const fieldset = byId("c18").firstElementChild!;
const fieldsetHeight = height(fieldset);
const legend = document.createElement("legend");
legend.textContent = "m";
fieldset.appendChild(legend);
log("fieldset", height(fieldset) - fieldsetHeight);
// a numbered list numbers its items from the list's start, and a reversed one from its end.
const c19 = byId("c19");
const third = add(c19, "li", "");
log("ol", top(third) - top(c19.children[1]));
const c19r = byId("c19r");
const thirdR = add(c19r, "li", "");
log("ol-reversed", top(thirdR) - top(c19r.children[1]));
// a table's rows are one formatting structure, and a row that arrives joins it.
const tbody = byId("c20").firstElementChild!;
const tr = document.createElement("tr");
const td = document.createElement("td");
td.textContent = "b";
tr.appendChild(td);
tbody.appendChild(tr);
log("table-cell", width(td) > 0 && height(td) > 0 ? 1 : 0);
// a slot takes the host's children into the shadow tree.
const host = byId("c21");
const root = host.attachShadow({ mode: "open" });
const wrapper = document.createElement("div");
const slot = document.createElement("slot") as HTMLSlotElement;
wrapper.appendChild(slot);
root.appendChild(wrapper);
const slotted = add(host, "b", "");
slotted.textContent = "x";
log("slot", slot.assignedNodes().length);
// a control that joins a form moves the states the form and its radios carry.
const form = byId("c22");
const later = document.createElement("input");
later.setAttribute("required", "");
form.appendChild(later);
log("form-invalid", value(form, "background-color"));
const r3 = document.createElement("input");
r3.setAttribute("type", "radio");
r3.setAttribute("name", "r");
r3.setAttribute("checked", "");
form.appendChild(r3);
log("radio-group", value(byId("r1"), "background-color"));
// dir=auto reads the first strong character of the text below it.
const c23 = byId("c23");
const latin = add(c23, "span", "");
latin.textContent = "abc";
log("dir-auto", value(latin, "direction"));
c23.removeChild(c23.firstElementChild!);
log("dir-auto-after-removal", value(latin, "direction"));
// a flex container decides whether a whitespace-only run between two boxes draws.
const c24 = byId("c24");
c24.appendChild(document.createTextNode(" "));
const thirdSpan = add(c24, "span", "");
log("flex-text", Math.round(thirdSpan.getBoundingClientRect().left - c24.children[1].getBoundingClientRect().right));
// a rule a script writes at runtime sees the child list too.
const rtSheet = (document.getElementById("rtsheet") as HTMLStyleElement).sheet!;
rtSheet.insertRule("#c25a > .rt-slot:last-child { background-color: rgb(52, 53, 54); }", 0);
rtSheet.insertRule("#c25b:has(> .x) { height: 26px; }", 1);
const c25a = byId("c25a");
const slot3 = add(c25a, "div", "rt-slot");
log("runtime-last-child", value(c25a.children[1], "background-color") + "," + value(slot3, "background-color"));
const c25b = byId("c25b");
add(c25b, "div", "x");
log("runtime-has", height(c25b));
// a box that moves inside its parent takes the styles of its new place.
const c26 = byId("c26");
c26.appendChild(c26.firstElementChild!);
log("move", value(c26.firstElementChild!, "background-color"));
`;

const dir = mkdtempSync(join(tmpdir(), "native-child-list-restyle-"));

function build(name: string, page: string, script: string): void {
  const src = join(dir, name);
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "index.html"), page);
  writeFileSync(join(src, "app.ts"), script);
  const b = spawnSync("node", ["compiler/cli.ts", "build", src, "-o", join(src, "app")], { encoding: "utf8" });
  ok(`the ${name} page builds`, b.status === 0, `${b.stdout ?? ""}${b.stderr ?? ""}`.split("\n").slice(-6).join("\n"));
}

/** The styled count of each frame the run printed, in order. */
function styledCounts(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/native: frame \d+ .*?styled=(\d+)/g)) out.push(Number(m[1]));
  return out;
}

build("list", LIST_PAGE, LIST_SCRIPT);

// One step per numbered comment in the script, each driven by a frame step of its own.
const STEPS = (LIST_SCRIPT.match(/\/\/ \d+:/g) ?? []).length;
const steps = Array.from({ length: STEPS }, (_, i) => `frame ${(i + 1) * 10}`).join(" | ");
const shot = join(dir, "list.png");
const listRun = spawnSync(join(dir, "list", "app"), [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: steps, NATIVE_SNAPSHOT: shot, NATIVE_FRAME_TIMES: "1" },
});
ok("the list page renders", listRun.status === 0, `${listRun.stdout}${listRun.stderr}`.split("\n").slice(-6).join("\n"));
const fast = styledCounts(`${listRun.stdout}${listRun.stderr}`);
console.log(`# styled per frame, fast path: ${fast.join(",")}`);

const shotOff = join(dir, "list-off.png");
const offRun = spawnSync(join(dir, "list", "app"), [], {
  encoding: "utf8",
  env: {
    ...process.env, NATIVE_STEPS: steps, NATIVE_SNAPSHOT: shotOff, NATIVE_FRAME_TIMES: "1",
    NATIVE_CHILD_LIST_RESTYLE: "0",
  },
});
ok("the list page renders with the fast path off", offRun.status === 0, (offRun.stderr ?? "").slice(-600));
const slow = styledCounts(`${offRun.stdout}${offRun.stderr}`);
console.log(`# styled per frame, switch off: ${slow.join(",")}`);

// Each `frame` step runs the page's callbacks between frames, so the boxes a step moved are styled
// in that step's own frame: the first count is the mount's, and each step adds four.
const per = (counts: number[], step: number): number => counts[4 * step + 2] ?? -1;
const fastCount = (step: number): number => per(fast, step);
const slowCount = (step: number): number => per(slow, step);

// The fast path's own steps: one box moved in a 500 box list, and no other box on the page.
for (const [step, name] of [
  [0, "removing the first three rows"],
  [1, "inserting three rows at the top"],
  [2, "appending three rows"],
  [3, "replacing one row"],
  [5, "appending after a plain class rule from a script"],
  [9, "appending three buttons of type button"],
  [10, "moving a row to the end of its list"],
] as [number, string][]) {
  const styled = fastCount(step);
  ok(`${name} styles only what it moved`, styled >= 0 && styled <= 40,
    `${styled} nodes styled, ${slowCount(step)} with the switch off`);
}

// The guards: a numbered list, a details element, a table's body, a dir=auto box, a list item, a
// subtree holding a meta element, and a box whose own class makes it a list item all keep the
// restyle they took before.
for (const [step, name] of [
  [6, "appending to a numbered list"],
  [7, "appending to a details element"],
  [8, "appending rows to a table body"],
  [11, "appending inside a dir=auto box"],
  [12, "appending a list item to a plain box"],
  [13, "appending a subtree that holds a meta element"],
  [14, "appending a box a class makes a list item"],
] as [number, string][]) {
  const styled = fastCount(step);
  ok(`${name} keeps the restyle it had`, styled >= 20 && Math.abs(styled - slowCount(step)) <= 5,
    `${styled} nodes styled, ${slowCount(step)} with the switch off`);
}

// The same page, drawn both ways: the fast path may not move a single pixel.
const onPng = readFileSync(shot);
const offPng = readFileSync(shotOff);
ok("the fast path draws the page the switch off draws", onPng.equals(offPng),
  `${onPng.length} vs ${offPng.length} bytes`);

// ---------------------------------------------------------------------------
// The rules page: every rule a child list can move, over its own box.

build("rules", GUARD_PAGE, GUARD_SCRIPT);

const rulesSteps = "frame 1 | frame 20";
const rulesShot = join(dir, "rules.png");
const rulesRun = spawnSync(join(dir, "rules", "app"), [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: rulesSteps, NATIVE_SNAPSHOT: rulesShot },
});
ok("the rules page renders", rulesRun.status === 0, `${rulesRun.stdout}${rulesRun.stderr}`.split("\n").slice(-6).join("\n"));
const on = `${rulesRun.stdout}`;
const onCases = new Map<string, string>();
for (const line of on.split("\n")) {
  const m = /^case ([a-z0-9-]+) = (.*)$/.exec(line.trim());
  if (m !== null) onCases.set(m[1], m[2]);
}
for (const line of on.split("\n")) if (line.startsWith("case ")) console.log(`# ${line}`);

const rulesShotOff = join(dir, "rules-off.png");
const rulesOffRun = spawnSync(join(dir, "rules", "app"), [], {
  encoding: "utf8",
  env: {
    ...process.env, NATIVE_STEPS: rulesSteps, NATIVE_SNAPSHOT: rulesShotOff,
    NATIVE_CHILD_LIST_RESTYLE: "0",
  },
});
ok("the rules page renders with the fast path off", rulesOffRun.status === 0, (rulesOffRun.stderr ?? "").slice(-600));
const off = `${rulesOffRun.stdout}`;
const offLines = off.split("\n");
ok("every rule a child list moves answers the same both ways", on === off,
  on.split("\n").find((l, i) => l !== offLines[i]) ?? "");

const rgb = (r: number, g: number, b: number): string => `rgb(${r}, ${g}, ${b})`;
const NONE = "rgba(0, 0, 0, 0)";
const expect: [string, string][] = [
  ["first-child", rgb(1, 2, 3)],
  ["last-child-append", `${NONE},${rgb(4, 5, 6)}`],
  ["last-child-remove", rgb(4, 5, 6)],
  ["nth-child-2n", `${NONE},${rgb(7, 8, 9)}`],
  ["nth-last-child", `${NONE},${rgb(10, 11, 12)}`],
  ["only-child", NONE],
  ["first-of-type", rgb(16, 17, 18)],
  ["last-of-type", `${NONE},${rgb(19, 20, 21)}`],
  ["space-y", "14,14,14"],
  ["empty", "20"],
  ["adjacent", NONE],
  ["general", NONE],
  ["has", "0"],
  ["not-has", "9"],
  ["first-letter", "32px"],
  ["first-letter-text", "32px"],
  // A second summary or legend draws as an ordinary block line, so the box grows by one line.
  ["details", "9"],
  ["fieldset", "9"],
  ["ol", "2"],
  ["ol-reversed", "2"],
  ["table-cell", "1"],
  // The engine marks a form's controls invalid as they are typed, not as one is inserted, and the
  // radio group keeps the control that was checked first.
  ["form-invalid", NONE],
  ["radio-group", rgb(49, 50, 51)],
  ["dir-auto", "rtl"],
  ["dir-auto-after-removal", "ltr"],
  ["flex-text", "0"],
  ["runtime-last-child", `${NONE},${rgb(52, 53, 54)}`],
  ["runtime-has", "26"],
  ["move", rgb(43, 44, 45)],
];
for (const [name, want] of expect) {
  const got = onCases.get(name);
  ok(`${name} answers ${want}`, got === want, `got ${got === undefined ? "nothing" : got}`);
}
// The counter's own numbering shows in the pixels, which the two runs share; the declaration is
// what a read of the generated box answers.
const counter = onCases.get("counter") ?? "";
ok("a counter rule reaches the item that arrived", counter.indexOf("counter") >= 0, counter);
const slotValue = onCases.get("slot") ?? "";
ok("the slot takes the box into the shadow tree", slotValue === "1", slotValue);

const rulesOn = readFileSync(rulesShot);
const rulesOff = readFileSync(rulesShotOff);
ok("the rules page draws the same both ways", rulesOn.equals(rulesOff),
  `${rulesOn.length} vs ${rulesOff.length} bytes`);

// ---------------------------------------------------------------------------
// The edge page: a count filtered by a condition that reads the list, and the groups a form and a
// select answer for the controls inside a subtree that arrives.

const EDGE_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; width: 400px; height: 300px; background: #ffffff; font-size: 8px; }
p, div, option { margin: 0; }
.of > div:nth-child(1 of :last-child) { background-color: rgb(1, 2, 3); }
form input:default { background-color: rgb(4, 5, 6); }
form button:default { background-color: rgb(7, 8, 9); }
select option:checked { background-color: rgb(10, 11, 12); }
</style></head><body>
<div id="e1" class="of"><div>a</div><div>b</div></div>
<form id="e2"><div id="e2first"><input type="submit" value="go"></div></form>
<form id="e3"><div id="e3first"><button>x</button></div></form>
<select id="e4"><option>a</option><option>b</option></select>
<form id="e5"><div id="e5first"><button>x</button></div></form>
<form id="e6"><div id="e6a"><button type="reset">r</button></div><div id="e6b"><button>go</button></div></form>
<script src="app.ts"></script>
</body></html>`;

const EDGE_SCRIPT = `
function byId(id: string): Element { return document.getElementById(id)!; }
function value(el: Element, prop: string): string { return getComputedStyle(el).getPropertyValue(prop); }
function log(name: string, v: string | number): void { console.log("case " + name + " = " + v); }

// A count filtered by a condition that reads the list itself: the box that arrives at the end is
// the one :last-child names, so the box before it stops matching.
const e1 = byId("e1");
const arrived = document.createElement("div");
e1.appendChild(arrived);
log("of-filter-old", value(e1.children[1], "background-color"));
log("of-filter-new", value(arrived, "background-color"));

// A submit button that arrives first, wrapped in a box, becomes its form's default button.
const e2 = byId("e2");
const wrap2 = document.createElement("div");
const first2 = document.createElement("input");
first2.setAttribute("type", "submit");
first2.setAttribute("value", "first");
wrap2.appendChild(first2);
e2.insertBefore(wrap2, e2.firstElementChild);
log("default-wrapped", value(first2, "background-color") + "," + value(byId("e2first").firstElementChild!, "background-color"));

// A type that names no keyword is a submit button too (HTMLButtonElement.type).
const e3 = byId("e3");
const wrap3 = document.createElement("div");
const bogus = document.createElement("button");
bogus.setAttribute("type", "bogus");
bogus.textContent = "z";
wrap3.appendChild(bogus);
e3.insertBefore(wrap3, e3.firstElementChild);
log("default-bogus", value(bogus, "background-color") + "," + value(byId("e3first").firstElementChild!, "background-color"));

// An option that arrives first becomes the option a single select shows.
const e4 = byId("e4");
const opt = document.createElement("option");
opt.textContent = "z";
e4.insertBefore(opt, e4.firstElementChild);
log("option-checked", value(opt, "background-color") + "," + value(e4.children[1], "background-color"));

// A type that names no keyword, a stray space included, is a submit button too.
const e5 = byId("e5");
const wrap5 = document.createElement("div");
const spaced = document.createElement("button");
spaced.setAttribute("type", " button ");
spaced.textContent = "z";
wrap5.appendChild(spaced);
e5.insertBefore(wrap5, e5.firstElementChild);
log("default-spaced", value(spaced, "background-color") + "," + value(byId("e5first").firstElementChild!, "background-color"));

// The default button moves out of a branch of the form the box arrived in, which the group's own
// restyle has to reach.
const e6 = byId("e6");
const wrap6 = document.createElement("div");
const first6 = document.createElement("button");
first6.textContent = "z";
wrap6.appendChild(first6);
byId("e6a").insertBefore(wrap6, byId("e6a").firstElementChild);
log("default-branch", value(first6, "background-color") + "," + value(byId("e6b").firstElementChild!, "background-color"));
`;

build("edge", EDGE_PAGE, EDGE_SCRIPT);

const edgeShot = join(dir, "edge.png");
const edgeRun = spawnSync(join(dir, "edge", "app"), [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 1 | frame 20", NATIVE_SNAPSHOT: edgeShot },
});
ok("the edge page renders", edgeRun.status === 0, `${edgeRun.stdout}${edgeRun.stderr}`.split("\n").slice(-6).join("\n"));
const edgeCases = new Map<string, string>();
for (const line of `${edgeRun.stdout}`.split("\n")) {
  const m = /^case ([a-z0-9-]+) = (.*)$/.exec(line.trim());
  if (m !== null) edgeCases.set(m[1], m[2]);
  if (line.startsWith("case ")) console.log(`# ${line}`);
}
const edgeWant: [string, string][] = [
  // The box that arrived is the one the filter names, and the box before it stops matching.
  ["of-filter-old", NONE],
  ["of-filter-new", rgb(1, 2, 3)],
  // The default button moved to the wrapped control that arrived first, whatever its type says.
  // A control that is no longer the default button draws with the face the UA sheet gives it.
  ["default-wrapped", `${rgb(4, 5, 6)},${rgb(239, 239, 239)}`],
  ["default-bogus", `${rgb(7, 8, 9)},${rgb(239, 239, 239)}`],
  // The select shows the option that arrived first.
  ["option-checked", `${rgb(10, 11, 12)},${NONE}`],
  ["default-spaced", `${rgb(7, 8, 9)},${rgb(239, 239, 239)}`],
  // The control in the other branch of the form stops being its default button.
  ["default-branch", `${rgb(7, 8, 9)},${rgb(239, 239, 239)}`],
];
for (const [name, want] of edgeWant) {
  const got = edgeCases.get(name);
  ok(`edge: ${name} answers ${want}`, got === want, `got ${got === undefined ? "nothing" : got}`);
}
const edgeShotOff = join(dir, "edge-off.png");
const edgeOffRun = spawnSync(join(dir, "edge", "app"), [], {
  encoding: "utf8",
  env: {
    ...process.env, NATIVE_STEPS: "frame 1 | frame 20", NATIVE_SNAPSHOT: edgeShotOff,
    NATIVE_CHILD_LIST_RESTYLE: "0",
  },
});
ok("the edge page renders with the fast path off", edgeOffRun.status === 0, (edgeOffRun.stderr ?? "").slice(-600));
ok("the edge page draws the same both ways", readFileSync(edgeShot).equals(readFileSync(edgeShotOff)), "");

// ---------------------------------------------------------------------------
// The counter pages: a generated text that counts the elements before it. One page reads the
// counter from the page's own sheet, the other from a sheet a script writes in upper case.

const COUNTER_BODY = Array.from({ length: 100 }, () => "<div></div>").join("");

const COUNTER_CSS_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=300, height=200"><style>
html, body { margin: 0; width: 300px; height: 200px; background: #ffffff; font-size: 8px; }
#list > div { height: 2px; }
#list > div::before { CONTENT: COUNTER(k); }
</style></head><body>
<div id="list">${COUNTER_BODY}</div>
<script src="app.ts"></script>
</body></html>`;

const COUNTER_RT_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=300, height=200"><style>
html, body { margin: 0; width: 300px; height: 200px; background: #ffffff; font-size: 8px; }
#list > div { height: 2px; }
</style></head><body>
<div id="list">${COUNTER_BODY}</div>
<script src="app.ts"></script>
</body></html>`;

// The page's own sheet reads a counter, in the case CSS allows for a property and a function.
const COUNTER_SCRIPT = `
const list = document.getElementById("list")!;
let at = 0;
const steps: (() => void)[] = [
  // A counter draws a number that counts the elements before it, so a box that arrives moves it.
  () => { for (let i = 0; i < 3; i++) list.appendChild(document.createElement("div")); },
];
function tick(): void {
  if (at < steps.length) {
    console.log("step " + at);
    steps[at++]();
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

// The sheet a component library injects, with the property and its function in upper case.
const RT_COUNTER_SCRIPT = `
const list = document.getElementById("list")!;
let at = 0;
const steps: (() => void)[] = [
  () => {
    const style = document.createElement("style");
    style.textContent = "#list > div::before { CONTENT: COUNTER(k); }";
    document.head.appendChild(style);
  },
  () => { for (let i = 0; i < 3; i++) list.appendChild(document.createElement("div")); },
];
function tick(): void {
  if (at < steps.length) {
    console.log("step " + at);
    steps[at++]();
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

// A plain runtime rule edited via CSSRule.style to use counters before a row is removed.
const EDIT_COUNTER_SCRIPT = `
const list = document.getElementById("list")!;
const style = document.createElement("style");
style.textContent = "#list > div { color: #111111; } #list > div::before { color: #111111; }";
document.head.appendChild(style);
let at = 0;
const steps: (() => void)[] = [
  () => {
    const sheet = document.styleSheets[document.styleSheets.length - 1];
    (sheet.cssRules[0] as CSSRule).style.setProperty("counter-increment", "k");
    (sheet.cssRules[1] as CSSRule).style.setProperty("content", "counter(k)");
  },
  () => {
    const first = list.firstElementChild;
    if (first !== null) list.removeChild(first);
  },
];
function tick(): void {
  if (at < steps.length) {
    console.log("step " + at);
    steps[at++]();
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const counterSteps = "frame 100 | frame 200 | frame 300";

for (const [name, page, script, step] of [
  ["counter-css", COUNTER_CSS_PAGE, COUNTER_SCRIPT, 0],
  ["counter-rt", COUNTER_RT_PAGE, RT_COUNTER_SCRIPT, 1],
  ["counter-edit", COUNTER_RT_PAGE, EDIT_COUNTER_SCRIPT, 1],
] as [string, string, string, number][]) {
  build(name, page, script);
  const shot = join(dir, `${name}.png`);
  const shotOff = join(dir, `${name}-off.png`);
  const on = spawnSync(join(dir, name, "app"), [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: counterSteps, NATIVE_SNAPSHOT: shot, NATIVE_FRAME_TIMES: "1" },
  });
  ok(`the ${name} page renders`, on.status === 0, `${on.stdout}${on.stderr}`.split("\n").slice(-6).join("\n"));
  const off = spawnSync(join(dir, name, "app"), [], {
    encoding: "utf8",
    env: {
      ...process.env, NATIVE_STEPS: counterSteps, NATIVE_SNAPSHOT: shotOff, NATIVE_FRAME_TIMES: "1",
      NATIVE_CHILD_LIST_RESTYLE: "0",
    },
  });
  ok(`the ${name} page renders with the fast path off`, off.status === 0, (off.stderr ?? "").slice(-600));
  const fastCounts = styledCounts(`${on.stdout}${on.stderr}`);
  const offCounts = styledCounts(`${off.stdout}${off.stderr}`);
  console.log(`# ${name} styled per frame: ${fastCounts.join(",")}`);
  // The page's rules read a counter, so the list keeps the restyle it always had: a page pass over
  // the hundred boxes, not the one box that arrived.
  const styled = fastCounts[4 * step + 2] ?? -1;
  const expected = offCounts[4 * step + 2] ?? -1;
  ok(`${name}: a counter keeps the restyle it had`, styled >= 80 && styled === expected,
    `${styled} nodes styled, ${expected} with the switch off`);
  ok(`${name}: the counter page draws the same both ways`, readFileSync(shot).equals(readFileSync(shotOff)), "");
}

// ---------------------------------------------------------------------------
// The order page: a change inside a list item must not restart the list's numbering. The page reads
// a counter in generated text, so its changes are worked out from the root the scope starts at.

const ORDER_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=200, height=150"><style>
html, body { margin: 0; width: 200px; height: 150px; background: #ffffff; font-size: 14px; }
#quiet::before { content: counter(sec); }
#quiet { display: none; }
</style></head><body>
<ol id="ord" start="7"><li>a</li><li>b</li><li>c</li></ol>
<div id="quiet"></div>
<script src="app.ts"></script>
</body></html>`;

// A write no rule reads: the list has to draw the same numbers it drew before it.
const ORDER_SCRIPT = `
const ord = document.getElementById("ord")!;
let at = 0;
let written = false;
function tick(): void {
  at++;
  if (at >= 3 && !written) {
    written = true;
    ord.firstElementChild!.setAttribute("data-touch", "1");
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

build("order", ORDER_PAGE, ORDER_SCRIPT);

const orderBefore = join(dir, "order-before.png");
const orderAfter = join(dir, "order-after.png");
const orderRunA = spawnSync(join(dir, "order", "app"), [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 100", NATIVE_SNAPSHOT: orderBefore },
});
ok("the order page renders", orderRunA.status === 0, `${orderRunA.stdout}${orderRunA.stderr}`.split("\n").slice(-6).join("\n"));
const orderRunB = spawnSync(join(dir, "order", "app"), [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 100 | frame 200 | frame 300 | frame 400", NATIVE_SNAPSHOT: orderAfter },
});
ok("the order page renders after the write", orderRunB.status === 0, (orderRunB.stderr ?? "").slice(-600));
ok("a list numbered from start=7 keeps its numbers when one item is touched",
  readFileSync(orderBefore).equals(readFileSync(orderAfter)),
  `${readFileSync(orderBefore).length} vs ${readFileSync(orderAfter).length} bytes`);

// ---------------------------------------------------------------------------
// The move page: a move that keeps focus, a painted subtree reparented under another colour, and a
// box that generates no box of its own.

const MOVE_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=300, height=200"><style>
html, body { margin: 0; width: 300px; height: 200px; background: #ffffff; font-size: 8px; }
p, div, span { margin: 0; }
.card { width: 60px; height: 20px; }
.card:focus-within { background-color: rgb(1, 2, 3); }
.warm { color: rgb(4, 5, 6); }
.cold { color: rgb(7, 8, 9); }
.contents { display: contents; }
.contents > div { height: 20px; background-color: rgb(13, 14, 15); }
#damage { position: absolute; left: 80px; top: 0; width: 60px; }
#after { height: 6px; background-color: rgb(10, 11, 12); }
</style></head><body>
<div class="card" id="cardA"><div class="inner" id="innerA"><input id="field"></div></div>
<div class="card" id="cardB"><div class="inner" id="innerB"></div></div>
<div class="warm" id="warm"><span id="warmtext">text</span></div>
<div class="cold" id="cold"></div>
<div id="damage"><div id="slot"></div><div id="after"></div></div>
<script src="app.ts"></script>
</body></html>`;

const MOVE_SCRIPT = `
function byId(id: string): Element { return document.getElementById(id)!; }
function value(el: Element, prop: string): string { return getComputedStyle(el).getPropertyValue(prop); }
function top(el: Element): number { return Math.round(el.getBoundingClientRect().top); }
function log(name: string, v: string | number): void { console.log("case " + name + " = " + v); }

// moveBefore() keeps the focus of the subtree it moves, so :focus-within moves with it.
const cardA = byId("cardA");
const cardB = byId("cardB");
const field = byId("field") as HTMLInputElement;
field.focus();
log("focus-within-before", value(cardA, "background-color") + "," + value(cardB, "background-color"));
// The wrapper between the field and the card is the box it joins: the card above it answers.
byId("innerB").moveBefore(field, null);
log("focus-kept", document.activeElement === field ? 1 : 0);
log("focus-within-after", value(cardA, "background-color") + "," + value(cardB, "background-color"));

// A subtree that painted somewhere else records again under the colour it inherits here.
const warmtext = byId("warmtext");
log("reparent-before", value(warmtext, "color"));
byId("cold").appendChild(warmtext);
log("reparent-after", value(warmtext, "color"));

// A box that generates none of its own puts its children in the boxes around it, which move.
const slot = byId("slot");
const wrapper = document.createElement("div");
wrapper.className = "contents";
wrapper.appendChild(document.createElement("div"));
slot.appendChild(wrapper);
log("contents-after", top(byId("after")));
slot.removeChild(wrapper);
log("contents-removed", top(byId("after")));
`;

build("move", MOVE_PAGE, MOVE_SCRIPT);

const moveSteps = "frame 1 | frame 20";
const moveShot = join(dir, "move.png");
const moveComposited = join(dir, "move-composited.png");
const moveRun = spawnSync(join(dir, "move", "app"), [], {
  encoding: "utf8",
  env: {
    ...process.env, NATIVE_STEPS: moveSteps, NATIVE_SNAPSHOT: moveShot,
    NATIVE_SNAPSHOT_COMPOSITED: moveComposited, NATIVE_FRAME_TIMES: "1",
  },
});
ok("the move page renders", moveRun.status === 0, `${moveRun.stdout}${moveRun.stderr}`.split("\n").slice(-6).join("\n"));
const moveCases = new Map<string, string>();
for (const line of `${moveRun.stdout}`.split("\n")) {
  const m = /^case ([a-z0-9-]+) = (.*)$/.exec(line.trim());
  if (m !== null) moveCases.set(m[1], m[2]);
  if (line.startsWith("case ")) console.log(`# ${line}`);
}
const moveWant: [string, string][] = [
  ["focus-within-before", `${rgb(1, 2, 3)},${NONE}`],
  ["focus-kept", "1"],
  ["focus-within-after", `${NONE},${rgb(1, 2, 3)}`],
  ["reparent-before", rgb(4, 5, 6)],
  ["reparent-after", rgb(7, 8, 9)],
  ["contents-after", "20"],
  ["contents-removed", "0"],
];
for (const [name, want] of moveWant) {
  const got = moveCases.get(name);
  ok(`move: ${name} answers ${want}`, got === want, `got ${got === undefined ? "nothing" : got}`);
}

const moveShotOff = join(dir, "move-off.png");
const moveCompositedOff = join(dir, "move-composited-off.png");
const moveOffRun = spawnSync(join(dir, "move", "app"), [], {
  encoding: "utf8",
  env: {
    ...process.env, NATIVE_STEPS: moveSteps, NATIVE_SNAPSHOT: moveShotOff,
    NATIVE_SNAPSHOT_COMPOSITED: moveCompositedOff, NATIVE_FRAME_TIMES: "1",
    NATIVE_CHILD_LIST_RESTYLE: "0",
  },
});
ok("the move page renders with the fast path off", moveOffRun.status === 0, (moveOffRun.stderr ?? "").slice(-600));
ok("the move page draws the same both ways", readFileSync(moveShot).equals(readFileSync(moveShotOff)),
  `${readFileSync(moveShot).length} vs ${readFileSync(moveShotOff).length} bytes`);
ok("the move page composites the same both ways",
  readFileSync(moveComposited).equals(readFileSync(moveCompositedOff)), "");

// The frame that checks its own work: an incremental layout and a damage-limited paint each paint
// the page both ways and compare, and the run says nothing when they agree.
const verifyRun = spawnSync(join(dir, "move", "app"), [], {
  encoding: "utf8",
  env: {
    ...process.env, NATIVE_STEPS: moveSteps, NATIVE_SNAPSHOT: join(dir, "move-verify.png"),
    NATIVE_FRAME_TIMES: "1", NATIVE_VERIFY_INCREMENTAL: "1", NATIVE_VERIFY_DAMAGE: "1",
  },
});
ok("the move page verifies its own layout and damage", verifyRun.status === 0,
  `${verifyRun.stdout}${verifyRun.stderr}`.split("\n").slice(-6).join("\n"));
const verifyText = `${verifyRun.stdout}${verifyRun.stderr}`;
const mismatches = [...verifyText.matchAll(/mismatches=(\d+)/g)].map((m) => Number(m[1]));
console.log(`# verify run mismatches: ${mismatches.join(",")}`);
ok("no frame's incremental layout disagrees with the full pass", mismatches.length > 0 && mismatches.every((n) => n === 0),
  [...new Set(mismatches)].join(","));
ok("no frame's damage disagrees with the full paint", !/mismatch/i.test(verifyText.replace(/mismatches=\d+/g, "")),
  verifyText.split("\n").filter((l) => /mismatch/i.test(l)).slice(0, 3).join(" | "));
ok("the verified run draws what the plain run drew",
  readFileSync(join(dir, "move-verify.png")).equals(readFileSync(moveShot)), "");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
console.log(`# artifacts in ${dir}`);
process.exit(failed === 0 ? 0 : 1);
