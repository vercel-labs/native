// Form owner association: a control's form attribute names its form owner in the control's own
// tree while the control is in a document, and an empty or unmatched form attribute leaves the
// control with no owner instead of falling back to the form around it. A form's elements
// collection, checkValidity(), reset() and FormData all work from that owner, so they reach a
// control the form attribute points at from outside the form and leave out one inside the form
// that points elsewhere. HTML §4.10.18.3, §4.10.3.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=560"></head><body>
<input id="outside" name="outside" value="3" form="frm">
<input id="req" name="req" form="frm" required>
<form id="frm">
  <input id="inside" name="inside" value="1">
  <input id="foreign" name="foreign" value="2" form="other">
  <input id="empty" name="empty" value="4" form="">
  <input id="unmatched" name="unmatched" value="5" form="missing">
  <input id="image" type="image" name="img">
</form>
<form id="other"></form>
<span id="taken"></span>
<input id="byname" name="byname" form="taken">
<form id="two"><input id="away" name="away" form="det2"></form>
<div id="host"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
function names(list: HTMLElement[]): string {
  const out: string[] = [];
  for (const el of list) {
    const n = el.getAttribute("name");
    out.push(n === null ? "" : n);
  }
  return out.join(",");
}
function show(fd: FormData): string {
  const rows: string[] = [];
  fd.forEach((value: FormDataEntryValue, name: string) => { rows.push(name + "=" + String(value)); });
  return rows.join(",");
}
function yes(v: boolean): string { return v ? "yes" : "no"; }

const frm = document.getElementById("frm") as HTMLFormElement;
const other = document.getElementById("other") as HTMLFormElement;
const outside = document.getElementById("outside") as HTMLInputElement;
const req = document.getElementById("req") as HTMLInputElement;
const inside = document.getElementById("inside") as HTMLInputElement;
const foreign = document.getElementById("foreign") as HTMLInputElement;
const empty = document.getElementById("empty") as HTMLInputElement;
const unmatched = document.getElementById("unmatched") as HTMLInputElement;
const image = document.getElementById("image") as HTMLInputElement;
const byname = document.getElementById("byname") as HTMLInputElement;
const away = document.getElementById("away") as HTMLInputElement;
const host = document.getElementById("host") as HTMLElement;

// A control the form attribute points at from outside the form is in the collection, in tree
// order, and one inside the form that points at another form is not.
log("frm elements " + names(frm.elements) + " length " + String(frm.length));
log("other elements " + names(other.elements));

// The form around a control is used only when there is no form attribute, or none that counts.
log("owners " + yes(outside.form === frm) + " " + yes(foreign.form === other) + " "
  + yes(empty.form === null) + " " + yes(unmatched.form === null) + " "
  + yes(image.form === frm) + " " + yes(req.form === frm) + " "
  + yes(byname.form === null) + " " + yes(away.form === null));

// FormData walks the same controls, in the same order.
log("data " + show(new FormData(frm)));

// The form checks and resets the controls it owns, wherever they sit in its tree.
let invalid = 0;
req.addEventListener("invalid", () => { invalid++; });
log("valid " + yes(frm.checkValidity()) + " invalid " + String(invalid));
outside.value = "changed";
inside.value = "changed";
frm.reset();
log("reset " + outside.value + " " + inside.value + " " + yes(frm.checkValidity()) + " invalid " + String(invalid));

// Removing the form attribute hands the control back to the form around it.
empty.removeAttribute("form");
log("attr removed " + yes(empty.form === frm));

// The first element in tree order with the ID wins, and only a form element is an owner.
const tieForm = document.createElement("form") as HTMLFormElement;
tieForm.id = "tie";
const tieInput = document.createElement("input") as HTMLInputElement;
tieInput.id = "tie";
tieInput.setAttribute("form", "tie");
document.body.appendChild(tieForm);
document.body.appendChild(tieInput);
log("tie form " + yes(tieInput.form === tieForm));
const tieSpan = document.createElement("span");
tieSpan.id = "tie";
document.body.insertBefore(tieSpan, tieForm);
log("tie span " + yes(tieInput.form === null));

// Losing the form the attribute names leaves the control without an owner, not with the form it
// still sits inside.
const det = document.createElement("form") as HTMLFormElement;
det.id = "det2";
host.appendChild(det);
log("detached owner " + yes(away.form === det));
host.removeChild(det);
log("detached gone " + yes(away.form === null));
`;

const EXPECTED = [
  // outside and req come before the form in the document, so they come first, and inside follows.
  "frm elements outside,req,inside length 3",
  "other elements foreign",
  // A form attribute that is empty, names nothing, or names a non-form leaves no owner; an image
  // button is owned but is not in the elements collection.
  "owners yes yes yes yes yes yes yes yes",
  "data outside=3,req=,inside=1",
  "valid no invalid 1",
  "reset 3 1 no invalid 2",
  "attr removed yes",
  "tie form yes",
  "tie span yes",
  "detached owner yes",
  "detached gone yes",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-form-owner-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 0" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
