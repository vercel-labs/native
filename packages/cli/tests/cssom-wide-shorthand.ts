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

// --- cssText groups a run of longhands only into a shorthand it can spell in full, so the text
// parses back to the same values: flex-flow keeps its wrap, font keeps every part, and logical
// border sides that differ stay apart rather than merging into one border-block value.
const roundTrip = (src: HTMLElement): HTMLElement => {
  const copy = document.createElement("div");
  document.body.appendChild(copy);
  copy.style.cssText = src.style.cssText;
  return copy;
};
const q1 = document.createElement("div");
document.body.appendChild(q1);
q1.style.flexFlow = "column wrap";
const q1b = roundTrip(q1);
log("q1 " + JSON.stringify(q1.style.cssText) + " " + getComputedStyle(q1b).flexDirection + " " +
  getComputedStyle(q1b).flexWrap);
const q2 = document.createElement("div");
document.body.appendChild(q2);
q2.style.font = "italic bold 12px/20px serif";
const q2b = roundTrip(q2);
const q2cs = getComputedStyle(q2b);
log("q2 " + [q2cs.fontStyle, q2cs.fontWeight, q2cs.fontSize, q2cs.lineHeight, q2cs.fontFamily].join(" ") + " " +
  JSON.stringify(q2.style.cssText));
// The five longhands a font declaration resets, written one at a time, are no run font can
// spell (its serializer reads font-stretch too), so they serialize apart and parse back intact.
const q2c = document.createElement("div");
document.body.appendChild(q2c);
q2c.style.fontSize = "12px";
q2c.style.fontWeight = "700";
q2c.style.lineHeight = "20px";
q2c.style.fontStyle = "italic";
q2c.style.fontFamily = "serif";
const q2d = roundTrip(q2c);
const q2dcs = getComputedStyle(q2d);
log("q2 longhands " + [q2dcs.fontStyle, q2dcs.fontWeight, q2dcs.fontSize, q2dcs.lineHeight, q2dcs.fontFamily].join(" ") +
  " " + String(q2c.style.cssText.indexOf("font:") < 0));
const q3 = document.createElement("div");
document.body.appendChild(q3);
q3.style.borderBlockStart = "1px solid rgb(255, 0, 0)";
q3.style.borderBlockEnd = "2px dashed rgb(0, 0, 255)";
const q3b = roundTrip(q3);
log("q3 " + JSON.stringify(q3.style.getPropertyValue("border-block")) + " " +
  getComputedStyle(q3b).borderTopWidth + " " + getComputedStyle(q3b).borderBottomWidth + " " +
  getComputedStyle(q3b).borderBottomStyle);
const q3c = document.createElement("div");
document.body.appendChild(q3c);
q3c.style.borderBlock = "3px solid rgb(0, 0, 0)";
log("q3 equal " + JSON.stringify(q3c.style.cssText));

// --- A script write replacing a physical side moves after a later logical spelling of it, so it
// wins the cascade, as CSSOM's set-a-declaration step has it.
const q4 = document.createElement("div");
document.body.appendChild(q4);
q4.style.cssText = "margin: 1px; margin-block-start: 10px";
q4.style.marginTop = "5px";
log("q4 " + getComputedStyle(q4).marginTop + " " + JSON.stringify(q4.style.cssText));
// The same holds for a write of the value the side already has.
const q4b = document.createElement("div");
document.body.appendChild(q4b);
q4b.style.cssText = "margin: 1px; margin-block-start: 10px";
q4b.style.marginTop = "1px";
log("q4 same " + getComputedStyle(q4b).marginTop);

// --- The view inherits Object.prototype's members, as a browser's declaration does.
const q5 = document.createElement("div");
log("q5 " + ["constructor", "hasOwnProperty", "valueOf", "isPrototypeOf"]
  .map((name) => String(name in q5.style)).join(" ") + " " + String("notAProperty" in q5.style));
const q5s: any = q5.style;
log("q5 members " + typeof q5s.hasOwnProperty + " " + String(q5s.hasOwnProperty("color")) + " " +
  String(q5s.hasOwnProperty("cssText")) + " " + typeof q5s.valueOf + " " + typeof q5s.constructor + " " +
  typeof q5s.__lookupGetter__ + " " + typeof q5s.__defineSetter__);

// --- font written with a CSS-wide keyword reads back as that keyword.
const q6 = document.createElement("div");
document.body.appendChild(q6);
q6.style.font = "inherit";
const q6a = q6.style.font;
q6.style.font = "initial";
log("q6 " + q6a + " " + q6.style.font + " " + JSON.stringify(q6.style.cssText));
// font-stretch is one of the longhands font resets: a stretch written after the keyword leaves
// the shorthand no single value, and the keyword written after a stretch resets it.
q6.style.font = "inherit";
q6.style.fontStretch = "expanded";
const q6b = JSON.stringify(q6.style.font);
const q6c = document.createElement("div");
document.body.appendChild(q6c);
q6c.style.fontStretch = "expanded";
q6c.style.font = "inherit";
log("q6 stretch " + q6b + " " + q6c.style.fontStretch + " " + q6c.style.font);

// --- A family list reads back whole, in the longhand, the shorthand and cssText, and a
// font-family written before the other font longhands still lets them group as font.
const q7 = document.createElement("div");
document.body.appendChild(q7);
q7.style.font = "12px serif, monospace";
const q7b = roundTrip(q7);
log("q7 " + q7.style.fontFamily + " | " + q7.style.font + " | " + JSON.stringify(q7.style.cssText) + " | " +
  q7b.style.fontFamily);
const q7c = document.createElement("div");
document.body.appendChild(q7c);
q7c.style.fontFamily = "serif, monospace";
q7c.style.fontStyle = "italic";
q7c.style.fontWeight = "700";
q7c.style.fontStretch = "normal";
q7c.style.fontSize = "12px";
q7c.style.lineHeight = "20px";
log("q7 family first " + JSON.stringify(q7c.style.cssText));

// --- A family keeps the quotes and case it was written with: a name with a slash or spaces, a
// quoted keyword, an installed family and one the page never loaded, through the longhand, the
// font shorthand and a copy of cssText.
const q8 = document.createElement("div");
document.body.appendChild(q8);
q8.style.font = '12px / 20px "A / B", serif';
const q8b = roundTrip(q8);
log("q8 " + q8.style.fontFamily + " | " + q8.style.font + " | " + JSON.stringify(q8.style.cssText) + " | " +
  q8b.style.fontFamily + " | " + getComputedStyle(q8b).lineHeight);
const q8c = document.createElement("div");
document.body.appendChild(q8c);
q8c.style.fontFamily = "DejaVu Sans, 'serif', NoSuchFace, monospace";
log("q8 list " + q8c.style.fontFamily + " | " + roundTrip(q8c).style.fontFamily);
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
  'q1 "flex-direction: column; flex-wrap: wrap;" column wrap',
  'q2 italic 700 12px 20px serif "font: italic 700 12px / 20px serif;"',
  "q2 longhands italic 700 12px 20px serif true",
  'q3 "" 1px 2px dashed',
  'q3 equal "border-block: 3px solid rgb(0, 0, 0);"',
  'q4 5px "margin-right: 1px; margin-bottom: 1px; margin-left: 1px; margin-block-start: 10px; margin-top: 5px;"',
  "q4 same 1px",
  "q5 true true true true false",
  "q5 members function true false function function function function",
  'q6 inherit initial "font: initial;"',
  'q6 stretch "" inherit inherit',
  'q7 serif, monospace | 12px serif, monospace | "font: 12px serif, monospace;" | serif, monospace',
  'q7 family first "font: italic 700 12px / 20px serif, monospace;"',
  'q8 "A / B", serif | 12px / 20px "A / B", serif | "font: 12px / 20px \\"A / B\\", serif;" | "A / B", serif | 20px',
  'q8 list "DejaVu Sans", "serif", NoSuchFace, monospace | "DejaVu Sans", "serif", NoSuchFace, monospace',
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
