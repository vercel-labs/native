// Form owner association: a control's form attribute names its form owner in the control's own
// tree while the control is in a document, and an empty or unmatched form attribute leaves the
// control with no owner instead of falling back to the form around it. A form's elements
// collection, checkValidity(), reset() and FormData all work from that owner, so they reach a
// control the form attribute points at from outside the form and leave out one inside the form
// that points elsewhere. The collection lists HTML's listed category, less image buttons, which
// are still the form's default button when they come first; a meter and a progress bar are
// labelable but not listed. It is one live HTMLFormControlsCollection per form. A custom element
// is form-associated when its definition's flag says so, which lists and labels it and lets it
// submit, whether or not it attached internals. HTML §4.10.18.3, §4.10.3, §4.10.21.1, §4.13.3.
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
<form id="dflt">
  <input id="dflt-text" name="q">
  <input id="dflt-img" type="image" name="go">
  <button id="dflt-btn">Go</button>
</form>
<input id="ext-img" type="image" name="extgo" form="extf">
<form id="extf">
  <input id="ext-text" name="e">
  <button id="ext-btn">Go</button>
</form>
<form id="btnonly">
  <input id="btnonly-text" name="b">
  <button id="btnonly-btn">Go</button>
  <input id="btnonly-img" type="image" name="late">
</form>
<form id="cats">
  <label for="cat-meter">m</label>
  <input id="cat-in" name="ci">
  <meter id="cat-meter"></meter>
  <progress id="cat-prog"></progress>
  <input id="cat-hidden" type="hidden" name="ch">
  <fieldset id="cat-fs"><input id="cat-fs-in" name="cf"></fieldset>
  <output id="cat-out"></output>
  <object id="cat-obj"></object>
  <select id="cat-sel"></select>
  <textarea id="cat-ta"></textarea>
  <button id="cat-btn" type="button"></button>
  <label id="face-label" for="cat-face">face</label>
  <cat-field id="cat-face" name="face"></cat-field>
  <label id="plain-label" for="cat-plain">plain</label>
  <cat-plain id="cat-plain" name="plain"></cat-plain>
</form>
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

// A form's elements collection is one live object per form: every read hands out the same one, it
// follows the controls the form owns as they come and go, and item() and namedItem() read it.
const els = frm.elements;
log("collection same " + yes(frm.elements === els) + " item " + yes(els.item(0) === outside)
  + " named " + yes(els.namedItem("inside") === inside));
const grew = document.createElement("input") as HTMLInputElement;
grew.id = "grew";
grew.setAttribute("name", "grew");
frm.appendChild(grew);
log("collection grew " + names(els) + " length " + String(els.length));
grew.setAttribute("name", "renamed");
log("collection renamed " + names(els) + " named " + yes(els.namedItem("renamed") === grew));
frm.removeChild(grew);
log("collection shrank " + names(els) + " length " + String(els.length));
foreign.setAttribute("form", "frm");
log("collection moved in " + names(els));
foreign.setAttribute("form", "other");
log("collection moved out " + names(els));

function ids(list: HTMLElement[]): string {
  const out: string[] = [];
  for (const el of list) out.push(el.id === "" ? el.localName : el.id);
  return out.join(",");
}

// An image button belongs to its form, but the elements collection leaves it out; the form's
// default button still counts it, so Enter in a text field submits through an image that comes
// before a button, whether the image sits inside the form or outside it with form="id".
const dflt = document.getElementById("dflt") as HTMLFormElement;
const dfltImg = document.getElementById("dflt-img") as HTMLInputElement;
const extf = document.getElementById("extf") as HTMLFormElement;
const extImg = document.getElementById("ext-img") as HTMLInputElement;
const btnonly = document.getElementById("btnonly") as HTMLFormElement;
log("dflt elements " + ids(dflt.elements) + " length " + String(dflt.length));
log("dflt image " + yes(dfltImg.form === dflt) + " listed " + yes(dflt.elements.indexOf(dfltImg) >= 0));
log("extf elements " + ids(extf.elements) + " image " + yes(extImg.form === extf));
log("btnonly elements " + ids(btnonly.elements));
// :default names the form's default button, so it is the image here and not the button after it.
const dfltBtn = document.getElementById("dflt-btn") as HTMLButtonElement;
const btnonlyBtn = document.getElementById("btnonly-btn") as HTMLButtonElement;
const btnonlyImg = document.getElementById("btnonly-img") as HTMLInputElement;
log("dflt default image " + yes(dfltImg.matches(":default")) + " button " + yes(dfltBtn.matches(":default")));
log("btnonly default button " + yes(btnonlyBtn.matches(":default")) + " image " + yes(btnonlyImg.matches(":default")));

// The listed category is not the labelable one: a meter and a progress bar can be labelled but a
// form does not list them, a hidden input is listed, and a form-associated custom element is
// listed and labelable like a built-in control. A custom element is form-associated because its
// definition says so, not because it attached internals: the tag below that doesn't declare the
// flag is not listed and has no labels even though it attached internals and set a value, and
// the one that does declare it is listed and labelable before it attaches anything.
const cats = document.getElementById("cats") as HTMLFormElement;
const catMeter = document.getElementById("cat-meter") as HTMLMeterElement;
class CatField extends HTMLElement {
  internals: ElementInternals;
  constructor() {
    super();
    this.internals = this.attachInternals();
    this.internals.setFormValue("face-value");
  }
}
customElements.define("cat-field", CatField, { formAssociated: true });
class CatPlain extends HTMLElement {
  internals: ElementInternals;
  constructor() {
    super();
    this.internals = this.attachInternals();
    this.internals.setFormValue("plain-value");
  }
}
customElements.define("cat-plain", CatPlain);
const catFace = document.querySelector("cat-field") as CatField;
const catPlain = document.querySelector("cat-plain") as CatPlain;
const faceLabel = document.getElementById("face-label") as HTMLLabelElement;
const plainLabel = document.getElementById("plain-label") as HTMLLabelElement;
log("cats elements " + ids(cats.elements));
log("meter labelled " + String(catMeter.labels.length) + " listed " + yes(cats.elements.indexOf(catMeter) >= 0));
log("face form " + yes(catFace.internals.form === cats) + " listed " + yes(cats.elements.indexOf(catFace) >= 0)
  + " labels " + String(catFace.internals.labels.length) + " label " + yes(faceLabel.control === catFace));
log("plain form " + yes(catPlain.internals.form === cats) + " listed " + yes(cats.elements.indexOf(catPlain) >= 0)
  + " labels " + String(catPlain.internals.labels.length) + " label " + yes(plainLabel.control === null));
// Only a form-associated element submits what its internals say; the other one's value is left out.
log("face value " + String(new FormData(cats).get("face")) + " plain " + String(new FormData(cats).get("plain")));

// A form-associated element is listed from its definition, before it attaches internals, and its
// internals submit once they exist.
class CatLate extends HTMLElement {
}
customElements.define("cat-late", CatLate, { formAssociated: true });
const late = document.createElement("cat-late") as HTMLElement;
late.setAttribute("name", "late");
cats.appendChild(late);
log("late listed " + yes(cats.elements.indexOf(late) >= 0) + " data " + String(new FormData(cats).get("late")));
late.attachInternals().setFormValue("late-value");
log("late value " + String(new FormData(cats).get("late")));

// Defining the tag of an element already in the tree upgrades it, and the flag is recorded then
// too: an undefined <cat-early> becomes a listed form-associated element, while an element of a
// tag defined without the flag stays out of the list.
const early = document.createElement("cat-early") as HTMLElement;
early.setAttribute("name", "early");
cats.appendChild(early);
log("early before " + yes(cats.elements.indexOf(early) >= 0));
class CatEarly extends HTMLElement {
}
customElements.define("cat-early", CatEarly, { formAssociated: true });
const earlyNow = cats.querySelector("cat-early") as HTMLElement;
log("early after " + yes(cats.elements.indexOf(earlyNow) >= 0) + " stale " + yes(cats.elements.indexOf(early) >= 0));

// A collection a page kept before the define() follows the upgrade itself: it lists the newly
// form-associated element and holds the instance the upgrade left in the tree, without the getter
// being read again in between.
const warm = document.createElement("cat-warm") as HTMLElement;
warm.setAttribute("name", "warm");
cats.appendChild(warm);
const keptWarm = cats.elements;
class CatWarm extends HTMLElement {
}
customElements.define("cat-warm", CatWarm, { formAssociated: true });
const warmNow = cats.querySelector("cat-warm") as HTMLElement;
log("warm kept " + yes(keptWarm.indexOf(warmNow) >= 0) + " stale " + yes(keptWarm.indexOf(warm) >= 0));

// Enter goes through the default button once the steps below type into each text field.
function onSubmit(where: string): (e: Event) => void {
  return (e: Event) => {
    const se = e as SubmitEvent;
    log(where + " submit by " + (se.submitter === null ? "null" : (se.submitter as HTMLElement).id));
  };
}
dflt.addEventListener("submit", onSubmit("dflt"));
extf.addEventListener("submit", onSubmit("extf"));
btnonly.addEventListener("submit", onSubmit("btnonly"));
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
  // The collection is one live object a form hands out on every read.
  "collection same yes item yes named yes",
  "collection grew outside,req,inside,empty,grew length 5",
  "collection renamed outside,req,inside,empty,renamed named yes",
  "collection shrank outside,req,inside,empty length 4",
  // A control the form attribute moves into the form joins the collection where it sits, and
  // leaves it when the attribute moves away.
  "collection moved in outside,req,inside,foreign,empty",
  "collection moved out outside,req,inside,empty",
  // The image button is owned by the form but is not in its elements collection, here and when
  // its form attribute names the form from outside it.
  "dflt elements dflt-text,dflt-btn length 2",
  "dflt image yes listed no",
  "extf elements ext-text,ext-btn image yes",
  "btnonly elements btnonly-text,btnonly-btn",
  "dflt default image yes button no",
  "btnonly default button yes image no",
  // The collection lists HTML's listed category: a meter and a progress bar are labelable but not
  // listed, a hidden input is listed, and a form-associated custom element is listed and labelable.
  "cats elements cat-in,cat-hidden,cat-fs,cat-fs-in,cat-out,cat-obj,cat-sel,cat-ta,cat-btn,cat-face",
  "meter labelled 1 listed no",
  "face form yes listed yes labels 1 label yes",
  // A tag defined without the form-associated flag takes no part in its form, though its elements
  // attach internals, and its internals value is not submitted.
  "plain form yes listed no labels 0 label yes",
  "face value face-value plain null",
  // The flag is the definition's, so an element is listed from its definition on, whether or not
  // it has attached internals yet.
  "late listed yes data null",
  "late value late-value",
  // An element upgraded by a later define() records the flag then; the element it replaced is stale.
  "early before no",
  "early after yes stale no",
  // A collection kept before a define() is refreshed by the upgrade: the form-associated element
  // joins it and the element the upgrade replaced is not in it.
  "warm kept yes stale no",
  // Enter submits through the default button: the image before the button inside the form, the
  // image that names the form from outside it, and the button that comes before its image.
  "dflt submit by dflt-img",
  "extf submit by ext-img",
  "btnonly submit by btnonly-btn",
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

// The steps type into each form's text field and press Enter, which is implicit submission.
const STEPS = "frame 0 | click #dflt-text | type a | key Enter | click #ext-text | type b | key Enter"
  + " | click #btnonly-text | type c | key Enter";
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: STEPS };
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
