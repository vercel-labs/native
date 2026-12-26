// The empty custom property value. A custom property holds a <declaration-value>, and one that
// is only whitespace — or written as nothing at all, like `--x:;` — is a valid empty value, not
// the guaranteed-invalid value (CSS Variables 1 §2.2). It serializes as one space, so a script
// can tell it from an absent property, and CSSOM §6.7.2's setProperty(property, value) adds it
// to the declaration block like any other value. The style object must then compare the write
// with the declaration it holds rather than with the string the empty value reads back as:
// an absent custom property reads back as the empty string too.
//
// The cases are the ones WPT's css/css-variables/variable-definition.html covers for an empty
// value: cssText, setProperty on a style object that already has a declaration, and the
// computed value an element and its child report.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>custom-property-empty-value</title>
<style>
#sheet { --sheet: ; }
#over { --over: value; --over:; }
</style>
</head><body>
<div id="sheet"></div>
<div id="over"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const q = (v: string): string => JSON.stringify(v);
const mk = (): HTMLElement => document.createElement("div") as HTMLElement;
// A whitespace-only value is a value, and a cssText block keeps it as an empty declaration.
let el = mk();
el.style.cssText = "--var: ";
log("a " + q(el.style.getPropertyValue("--var")) + " " + el.style.length + " " + q(el.style.cssText));
el = mk();
el.style.cssText = "--var:value;--var:;";
log("b " + q(el.style.getPropertyValue("--var")) + " " + el.style.length);
el = mk();
el.style.cssText = "--var:value;--var: ;";
log("c " + q(el.style.getPropertyValue("--var")) + " " + el.style.length);
// setProperty of a whitespace-only value on a style object that already holds a declaration.
el = mk();
el.style.color = "red";
el.style.setProperty("--x", " ");
log("d " + q(el.style.getPropertyValue("--x")) + " " + el.style.length);
// The same value again changes nothing: one declaration, not two.
el.style.setProperty("--x", " ");
log("e " + q(el.style.getPropertyValue("--x")) + " " + el.style.length);
el.style.setProperty("--y", " ", "important");
log("f " + q(el.style.getPropertyValue("--y")) + " " + q(el.style.getPropertyPriority("--y")));
// An empty string removes the property; the empty value is the one space of text.
el.style.setProperty("--y", "");
log("g " + q(el.style.getPropertyValue("--y")) + " " + el.style.length);
// The computed value of the empty declaration, and the value a child inherits from it.
const parent = mk();
parent.style.setProperty("--p", " ");
document.body.appendChild(parent);
const child = mk();
parent.appendChild(child);
log("h " + q(getComputedStyle(parent).getPropertyValue("--p")) + " " + q(getComputedStyle(child).getPropertyValue("--p")));
// The same values from a stylesheet, where the declaration is compiled with the rule.
const sheet = document.getElementById("sheet") as HTMLElement;
const over = document.getElementById("over") as HTMLElement;
log("i " + q(getComputedStyle(sheet).getPropertyValue("--sheet")) + " " + q(getComputedStyle(over).getPropertyValue("--over")));
// A parsed block holds one declaration per property, so an !important declaration is the
// declaration a later normal one can't override, whichever order the two are written in.
const imp = mk();
imp.style.cssText = "--var:value1!important;--var:value2;";
document.body.appendChild(imp);
const impChild = mk();
imp.appendChild(impChild);
log("j " + q(imp.style.getPropertyValue("--var")) + " " + imp.style.length + " " +
  q(getComputedStyle(imp).getPropertyValue("--var")) + " " + q(getComputedStyle(impChild).getPropertyValue("--var")) +
  " " + q(imp.style.cssText));
// A name with room around it names no property, custom or not.
const padded = mk();
padded.style.setProperty("--pad ", "green");
padded.style.setProperty(" --pad2", "green");
log("k " + padded.style.length + " " + q(padded.style.getPropertyValue("--pad")) + " " + q(padded.style.getPropertyValue("--pad2")));
// The same empty value written through the style attribute.
const attr = mk();
attr.setAttribute("style", "--attr: ;");
document.body.appendChild(attr);
log("l " + q(attr.style.getPropertyValue("--attr")) + " " + q(getComputedStyle(attr).getPropertyValue("--attr")));
// An empty declaration after an important one is dropped at parse, so the block counts one
// property, writes it back once, and reads value and priority from that one declaration.
const dup = mk();
dup.style.cssText = "--x: priority !important; --x:;";
log("m " + dup.style.length + " " + q(dup.style.cssText) + " " + q(dup.style.getPropertyPriority("--x")) +
  " " + q(dup.style.getPropertyValue("--x")) + " " + q(dup.style.item(0)) + " " + q(dup.style.item(1)));
// Writing the empty value over it replaces that declaration: still one property, no priority.
dup.style.setProperty("--x", " ");
log("n " + dup.style.length + " " + q(dup.style.cssText) + " " + q(dup.style.getPropertyPriority("--x")) +
  " " + q(dup.style.getPropertyValue("--x")) + " " + q(dup.style.item(1)));
// A longhand written twice is one declaration too, whichever form its value takes.
const twice = mk();
twice.style.cssText = "margin-top: 10px !important; margin-top: var(--m)";
log("o " + twice.style.length + " " + q(twice.style.cssText) + " " + q(twice.style.getPropertyPriority("margin-top")));
`;

const EXPECTED_LOG = [
  // One space, one declaration, and the block writes the empty value back with its space.
  'a " " 1 "--var: ;"',
  // `--var:;` is a valid empty value, so it overwrites the value before it.
  'b " " 1',
  'c " " 1',
  // The style object already had a declaration, and writing the empty value adds the custom
  // property instead of matching the empty string it would read back as while absent.
  'd " " 2',
  'e " " 2',
  'f " " "important"',
  'g "" 2',
  'h " " " "',
  'i " " " "',
  // The important declaration is the one declaration the block holds, and its value is what the
  // element and its child compute.
  'j "value1" 1 "value1" "value1" "--var: value1 !important;"',
  'k 0 "" ""',
  'l " " " "',
  // One property, its important declaration, readable by name and by index.
  'm 1 "--x: priority !important;" "important" "priority" "--x" ""',
  // The empty write replaces that declaration, and the block still counts one property.
  'n 1 "--x: ;" "" " " ""',
  // One declaration for the longhand, the important numeric one, written back once.
  'o 1 "margin-top: 10px !important;" "important"',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-custom-empty-"));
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
