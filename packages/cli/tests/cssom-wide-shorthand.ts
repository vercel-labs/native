// The declaration object's view: a shorthand written with a CSS-wide keyword serializes as the
// shorthand while its longhands still report the keyword, the corner radii keep both axes, and
// enumeration sees the indices and the camelCase property names a browser's view has.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>cssom-wide-shorthand</title></head><body>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };

// A shorthand written with a CSS-wide keyword serializes as the shorthand, and each longhand it
// covers still reports the keyword.
const a = document.createElement("div");
document.body.appendChild(a);
a.style.margin = "initial";
log("a " + JSON.stringify(a.style.cssText) + " " + JSON.stringify(a.getAttribute("style")) +
  " " + a.style.marginTop + " " + a.style.getPropertyValue("margin"));
a.style.marginTop = "5px";
log("a split " + JSON.stringify(a.style.cssText) + " " + a.style.marginTop + " " + a.style.marginRight);

const b = document.createElement("div");
document.body.appendChild(b);
b.style.placeContent = "initial";
log("b " + JSON.stringify(b.style.cssText) + " " + b.style.alignContent + " " +
  b.style.getPropertyValue("justify-content"));

// The same keyword written one longhand at a time serializes as the shorthand too, as a browser
// writes it once every longhand of a shorthand carries it.
const b2 = document.createElement("div");
document.body.appendChild(b2);
b2.style.marginTop = "inherit";
b2.style.marginRight = "inherit";
b2.style.marginBottom = "inherit";
b2.style.marginLeft = "inherit";
log("b2 " + JSON.stringify(b2.style.cssText));

const b3 = document.createElement("div");
document.body.appendChild(b3);
b3.style.borderTopLeftRadius = "inherit";
b3.style.borderTopRightRadius = "inherit";
b3.style.borderBottomRightRadius = "inherit";
b3.style.borderBottomLeftRadius = "inherit";
log("b3 " + JSON.stringify(b3.style.cssText));

// The priority of the keyword stays on the block and on every longhand it covers, and removing
// one longhand leaves the others behind.
const c = document.createElement("div");
document.body.appendChild(c);
c.style.setProperty("margin", "initial", "important");
log("c " + JSON.stringify(c.style.cssText) + " " + c.style.getPropertyPriority("margin") +
  " " + c.style.getPropertyPriority("margin-top"));
c.style.removeProperty("margin-top");
log("c removed " + JSON.stringify(c.style.cssText) + " " + JSON.stringify(c.style.marginTop));

// A corner radius written with a keyword keeps both of its axes.
const d = document.createElement("div");
document.body.appendChild(d);
d.style.borderRadius = "inherit";
log("d " + JSON.stringify(d.style.cssText) + " " + d.style.borderTopLeftRadius + " " +
  d.style.borderTopRightRadius);

// A child inherits the parent's corner shapes, vertical radii included.
const p = document.createElement("div");
p.style.borderRadius = "10px 20px / 30px 40px";
document.body.appendChild(p);
const k = document.createElement("div");
p.appendChild(k);
k.style.borderRadius = "inherit";
const cs = getComputedStyle(k);
log("k " + [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius,
  cs.borderBottomLeftRadius].join("|"));

// The view enumerates the indices of its declarations and every supported camelCase property,
// as a browser's view does; a hyphenated spelling answers a read but is no own key.
const v = document.createElement("div");
document.body.appendChild(v);
v.style.color = "rgb(1, 2, 3)";
v.style.marginTop = "4px";
const keys = Object.keys(v.style);
log("v indices " + String(keys[0]) + " " + String(keys[1]) + " " + String(keys.length > 300));
log("v names " + String(keys.indexOf("color") >= 0) + " " + String(keys.indexOf("marginTop") >= 0) +
  " " + String(keys.indexOf("placeContent") >= 0) + " " + String(keys.indexOf("margin-top") < 0));
log("v values " + v.style[0] + " " + v.style[1]);
const desc = Object.getOwnPropertyDescriptor(v.style, "color");
log("v descriptor " + String(desc !== undefined && desc.enumerable) + " " +
  String(Object.hasOwn(v.style, "margin-top")) + " " + String("color" in v.style));
log("v dynamic " + (v.style as any)["color"] + " " + (v.style as any)["marginTop"]);

// --- The widest shorthand a run covers wins, not the first narrower one it spells on the way:
// border is not four side shorthands, border-block is not its two sides, and grid is not
// grid-template plus three longhands.
const e = document.createElement("div");
document.body.appendChild(e);
e.style.setProperty("border", "inherit");
log("e " + JSON.stringify(e.style.cssText));
e.style.setProperty("border-block", "inherit");
log("e nested " + JSON.stringify(e.style.cssText));

// A shorthand family that the registry left out would expand in cssText and getAttribute("style").
const f = document.createElement("div");
document.body.appendChild(f);
f.style.setProperty("grid", "inherit");
f.style.setProperty("background", "inherit");
log("f " + JSON.stringify(f.style.cssText));
const g = document.createElement("div");
document.body.appendChild(g);
g.style.setProperty("transition", "inherit");
g.style.setProperty("animation", "initial");
log("g " + JSON.stringify(g.style.cssText));
log("g attr " + JSON.stringify(g.getAttribute("style")));
const h = document.createElement("div");
document.body.appendChild(h);
h.style.setProperty("border-inline-start", "inherit");
h.style.setProperty("border-radius", "inherit");
log("h " + JSON.stringify(h.style.cssText) + " " + JSON.stringify(h.style.borderTopLeftRadius));

// --- A substitution that is still pending belongs to the shorthand it was written on, not to
// the longhands the shorthand will resolve to.
const i = document.createElement("div");
document.body.appendChild(i);
i.style.margin = "var(--m)";
log("i " + JSON.stringify(i.style.getPropertyValue("margin")) + " " +
  JSON.stringify(i.style.getPropertyValue("margin-top")) + " " + JSON.stringify(i.style.cssText));

// --- The view enumerates every name it answers, the spellings beyond the property table and the
// DOM's own alias included. A name in the view is always one of its own keys.
const j = document.createElement("div");
document.body.appendChild(j);
const keys2 = Object.keys(j.style);
const names = ["transition", "animation", "cssFloat", "webkitFlex", "gridColumnGap", "wordWrap", "aspectRatio"];
log("j " + names.map((n) => String(keys2.indexOf(n) >= 0) + "/" + String(n in j.style)).join(" ") + " " +
  String(Object.getOwnPropertyDescriptor(j.style, "gridColumnGap") !== undefined));

// --- A rewrite of a property whose text declaration it replaces keeps its place in the cascade
// against the logical spelling of the same side, which is later in the block.
const k2 = document.createElement("div");
document.body.appendChild(k2);
k2.style.cssText = "margin-top: initial; margin-block-start: 10px";
k2.style.marginTop = "5px";
log("k2 " + JSON.stringify(k2.style.cssText) + " " + getComputedStyle(k2).marginTop);

// --- A later all is a cascade barrier for the property it resets: a numeric write that replaces
// an earlier declaration of the same property has to land after the reset, or the reset wins the
// cascade even though the block writes the property after it.
const m = document.createElement("div");
document.body.appendChild(m);
m.style.cssText = "margin-top: initial; all: initial; margin-top: 20px";
log("m " + getComputedStyle(m).marginTop);

// --- all leaves direction alone, so a direction written after it still replaces the earlier
// declaration where that declaration stands.
const n = document.createElement("div");
document.body.appendChild(n);
n.style.cssText = "direction: rtl; all: initial; direction: ltr";
log("n " + getComputedStyle(n).direction);

// --- all is a barrier for the numeric path too: a width compiled to a number and written before
// the reset has to be written again after it, or the reset wins the cascade.
const o = document.createElement("div");
document.body.appendChild(o);
o.style.cssText = "width: 10px; all: initial; width: 20px";
log("o " + getComputedStyle(o).width);
`;

const EXPECTED_LOG = [
  'a "margin: initial;" "margin: initial;" initial initial',
  'a split "margin-top: 5px; margin-right: initial; margin-bottom: initial; margin-left: initial;" 5px initial',
  'b "place-content: initial;" initial initial',
  'b2 "margin: inherit;"',
  'b3 "border-radius: inherit;"',
  'c "margin: initial !important;" important important',
  'c removed "margin-right: initial !important; margin-bottom: initial !important; margin-left: initial !important;" ""',
  'd "border-radius: inherit;" inherit inherit',
  "k 10px 30px|20px 40px|10px 30px|20px 40px",
  "v indices 0 1 true",
  "v names true true true true",
  "v values color margin-top",
  "v descriptor true true true",
  "v dynamic rgb(1, 2, 3) 4px",
  'e "border: inherit;"',
  'e nested "border: inherit; border-block: inherit;"',
  'f "grid: inherit; background: inherit;"',
  'g "transition: inherit; animation: initial;"',
  'g attr "transition: inherit; animation: initial;"',
  'h "border-inline-start: inherit; border-radius: inherit;" "inherit"',
  'i "var(--m)" "" "margin: var(--m);"',
  "j true/true true/true true/true true/true true/true true/true true/true true",
  'k2 "margin-block-start: 10px; margin-top: 5px;" 5px',
  "m 20px",
  "n ltr",
  "o 20px",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-cssom-wide-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
if (got.length === EXPECTED_LOG.length) {
  for (let i = 0; i < got.length; i++) check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);
} else {
  check(`log lines (${EXPECTED_LOG.length})`, false, `got ${got.length}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
