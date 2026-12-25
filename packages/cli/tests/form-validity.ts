// Constraint validation, WPT style: an email or url field's type mismatch, `pattern` (anchored,
// with the `v` flag, an invalid pattern ignored), a number field's `step`, `minlength`/`maxlength`
// after a user's edit, bad input and the custom error, each through `validity`, `:valid`/`:invalid`,
// `checkValidity()`, `reportValidity()`, `validationMessage` and form submission.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=600"></head><body>
<input id="em" type="email">
<input id="ems" type="email" multiple>
<input id="url" type="url">
<input id="pat" pattern="[0-9]+">
<input id="num" type="number">
<input id="rng" type="range" min="0" max="10" step="3">
<input id="rngtop" type="range" min="0" max="11" step="3">
<input id="rngbase" type="range" value="1" step="2">
<input id="rngfrac" type="range" min="0" max="0.0000017" step="0.0000008">
<input id="rngbig" type="range" min="100000000000" max="100000000000.875" step="0.125">
<input id="rngedge" type="range" min="0" max="0.29999999999" step="0.1">
<input id="rngulp" type="range" value="-1" max="2e-16" step="2.24e-16">
<form id="frange"><input id="rngfine" name="rngfine" type="range" min="0" max="100" step="3e-15"></form>
<input id="rngwide" type="range" min="0" max="10000000000000" step="0.001">
<input id="short" minlength="5">
<input id="long" maxlength="3">
<textarea id="tshort" minlength="4"></textarea>
<textarea id="tlong" maxlength="2"></textarea>
<input id="full" maxlength="2">
<textarea id="tfull" maxlength="2"></textarea>
<input id="ime" minlength="5">
<textarea id="imearea" minlength="4"></textarea>
<input id="imecancel" minlength="5" value="xy">
<form id="fime">
  <input id="imef" name="imef" minlength="5">
  <button id="imego">Go</button>
</form>
<input id="badnum" type="number">
<form id="f">
  <input id="fpat" name="fpat" pattern="[a-z]+" value="ABC">
  <button id="go">Go</button>
</form>
<form id="nv" novalidate>
  <input id="nvpat" name="nvpat" pattern="[a-z]+" value="ABC">
  <button id="nvgo">Go</button>
</form>
<button id="report" type="button">Report</button>
<p id="out">ready</p>
<form id="fd">
  <input id="disdate" type="date" min="2024-05-03" value="2024-05-01" disabled>
</form>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
let passed = 0;
const log = (s: string): void => { console.log(s); };
function eq(name: string, got: any, want: any): void {
  if (got === want) passed++;
  else log("FAIL " + name + ": got " + JSON.stringify(got) + ", want " + JSON.stringify(want));
}
const byId = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;
const FLAGS = ["valueMissing", "typeMismatch", "patternMismatch", "tooLong", "tooShort",
  "rangeUnderflow", "rangeOverflow", "stepMismatch", "badInput", "customError"];
/** The flags a field's validity sets, as "a,b", or "valid". */
function flags(el: any): string {
  const v = el.validity as any;
  const out: string[] = [];
  for (const f of FLAGS) if (v[f] === true) out.push(f);
  if (v.valid !== (out.length === 0)) out.push("valid-disagrees");
  return out.length === 0 ? "valid" : out.join(",");
}
/** Checks a value's flags, and that :valid/:invalid and checkValidity() agree with them. */
function expect(el: HTMLInputElement, value: string, want: string): void {
  el.value = value;
  const name = el.id + " [" + value + "]";
  eq(name + " flags", flags(el), want);
  eq(name + " :invalid", el.matches(":invalid"), want !== "valid");
  eq(name + " :valid", el.matches(":valid"), want === "valid");
  eq(name + " checkValidity", el.checkValidity(), want === "valid");
}

// --- typeMismatch: email
const em = byId("em");
expect(em, "", "valid");
expect(em, "a@b", "valid");
expect(em, "first.last+tag@example.co.uk", "valid");
expect(em, "a@b-c.d", "valid");
expect(em, "abc", "typeMismatch");
expect(em, "a@", "typeMismatch");
expect(em, "@b", "typeMismatch");
expect(em, "a@b..c", "typeMismatch");
expect(em, "a@-b.c", "typeMismatch");
expect(em, "a@b-.c", "typeMismatch");
expect(em, "a b@c", "typeMismatch");
expect(em, "a@b@c", "typeMismatch");
expect(em, "a@b.com,c@d.com", "typeMismatch");
expect(em, "  a@b.com  ", "valid");
// A domain label is ASCII letters, digits and inner hyphens only: a zero-width joiner or any
// other non-ASCII code unit makes the address invalid.
expect(em, "a@b\\u200Dc", "typeMismatch");
expect(em, "a@b.c\\u200D", "typeMismatch");
expect(em, "a@b\\u00FCc.d", "typeMismatch");
expect(em, "a@\\u0431.d", "typeMismatch");
em.value = "abc";
eq("email message missing @", em.validationMessage, "Please include an '@' in the email address. 'abc' is missing an '@'.");
em.value = "abc@";
eq("email message empty domain", em.validationMessage, "Please enter a part following '@'. 'abc@' is incomplete.");
em.value = "@abc";
eq("email message empty local", em.validationMessage, "Please enter a part followed by '@'. '@abc' is incomplete.");
const ems = byId("ems");
expect(ems, "a@b.com,c@d.com", "valid");
expect(ems, "a@b.com , c@d.com", "valid");
eq("multiple email sanitized", ems.value, "a@b.com,c@d.com");
expect(ems, "a@b.com,nope", "typeMismatch");
expect(ems, "a@b.com,", "typeMismatch");

// --- typeMismatch: url
const url = byId("url");
expect(url, "", "valid");
expect(url, "https://example.com/path?q=1", "valid");
expect(url, "mailto:someone@example.com", "valid");
expect(url, "a:b", "valid");
expect(url, "example.com", "typeMismatch");
expect(url, "/relative", "typeMismatch");
expect(url, "http://", "typeMismatch");
url.value = "nope";
eq("url message", url.validationMessage, "Please enter a URL.");

// --- patternMismatch
const pat = byId("pat");
eq("pattern reflects", pat.pattern, "[0-9]+");
expect(pat, "", "valid");
expect(pat, "123", "valid");
expect(pat, "12a", "patternMismatch");
expect(pat, "a12", "patternMismatch");
pat.value = "x";
eq("pattern message", pat.validationMessage, "Please match the requested format.");
pat.pattern = "a|b";
expect(pat, "a", "valid");
expect(pat, "ab", "patternMismatch");
pat.pattern = "(";
expect(pat, "anything", "valid");
pat.pattern = "a)(b";
expect(pat, "a)(b", "valid");
// The v flag: set subtraction works, and a "(" a character class leaves unescaped is a syntax
// error, so the pattern is ignored.
pat.pattern = "[\\\\p{L}--[a-z]]";
expect(pat, "A", "valid");
expect(pat, "a", "patternMismatch");
pat.pattern = "[(]";
expect(pat, "x", "valid");
pat.pattern = "\\\\p{Lu}+";
expect(pat, "ÀB", "valid");
expect(pat, "Àb", "patternMismatch");
pat.removeAttribute("pattern");
expect(pat, "anything", "valid");
// pattern applies to email (each address of a multiple one) and not to a number field.
ems.pattern = "[a-z]+@x\\\\.com";
expect(ems, "a@x.com,b@x.com", "valid");
expect(ems, "a@x.com,b@y.com", "patternMismatch");
ems.removeAttribute("pattern");
const num = byId("num");
num.pattern = "9";
expect(num, "1", "valid");
num.removeAttribute("pattern");

// --- stepMismatch, rangeUnderflow, rangeOverflow on number
expect(num, "1", "valid");
expect(num, "1.5", "stepMismatch");
num.step = "0.1";
expect(num, "0.3", "valid");
expect(num, "1.7", "valid");
expect(num, "0.35", "stepMismatch");
num.step = "any";
expect(num, "1.2345", "valid");
num.step = "0";
expect(num, "1.5", "stepMismatch");
num.step = "-2";
expect(num, "3", "valid");
num.step = "2";
num.min = "1";
expect(num, "5", "valid");
expect(num, "4", "stepMismatch");
expect(num, "-1", "rangeUnderflow");
expect(num, "0", "rangeUnderflow,stepMismatch");
num.value = "4";
eq("step message two values", num.validationMessage, "Please enter a valid value. The two nearest valid values are 3 and 5.");
num.max = "4";
expect(num, "5", "rangeOverflow");
num.value = "4";
eq("step message one value", num.validationMessage, "Please enter a valid value. The nearest valid value is 3.");
num.value = "0";
eq("underflow message first", num.validationMessage, "Value must be greater than or equal to 1.");
num.removeAttribute("min");
num.removeAttribute("max");
// With no min, the value attribute is the step base.
num.setAttribute("value", "1");
expect(num, "3", "valid");
expect(num, "4", "stepMismatch");
num.removeAttribute("value");
expect(num, "4", "valid");
num.removeAttribute("step");
expect(num, "1e20", "valid");
// A range field's value is kept on its steps, so it never mismatches.
const rng = byId("rng");
expect(rng, "4", "valid");
eq("range valueAsNumber snapped", rng.valueAsNumber, 3);
// Past the last whole step the value comes back to that step, not to max, and is valid there.
const rngtop = byId("rngtop");
expect(rngtop, "11", "valid");
eq("range snaps below max to last step", rngtop.valueAsNumber, 9);
expect(rngtop, "100", "valid");
eq("range above max snaps to last step", rngtop.valueAsNumber, 9);
// With no min, the value attribute is the step base for both sanitization and validity.
const rngbase = byId("rngbase");
expect(rngbase, "4", "valid");
eq("range steps from the value attribute", rngbase.valueAsNumber, 5);
expect(rngbase, "0", "valid");
eq("range lowest step above min", rngbase.valueAsNumber, 1);
expect(rngbase, "100", "valid");
eq("range highest step below max", rngbase.valueAsNumber, 99);
rngbase.stepUp();
eq("range stepUp keeps the base", rngbase.valueAsNumber, 99);
rngbase.stepDown();
eq("range stepDown keeps the base", rngbase.valueAsNumber, 97);
// A tiny fractional step keeps its own precision: past the last step the value comes back to it.
const rngfrac = byId("rngfrac");
expect(rngfrac, "0.0000017", "valid");
eq("range fractional step snaps to last step", rngfrac.valueAsNumber, 0.0000016);
// A large exact value on its last step stays there, not rounded past max.
const rngbig = byId("rngbig");
expect(rngbig, "100000000000.875", "valid");
eq("range large value keeps its exact step", rngbig.valueAsNumber, 100000000000.875);
// A max a hair under a step stays the top value: the step past it is never taken.
const rngedge = byId("rngedge");
expect(rngedge, "0.29999999999", "valid");
eq("range near-boundary max not exceeded", rngedge.valueAsNumber <= 0.29999999999, true);
expect(rngedge, "1", "valid");
eq("range above near-boundary max stays within max", rngedge.valueAsNumber <= 0.29999999999, true);
// A step that overshoots the whole range from its base still leaves the value inside min..max.
const rngulp = byId("rngulp");
rngulp.value = "1";
eq("range sub-step range stays within min..max", rngulp.valueAsNumber >= 0 && rngulp.valueAsNumber <= 2e-16, true);
eq("range sub-step range no overflow", rngulp.validity.rangeOverflow, false);
// A step finer than a double can hold is still one the value was rounded onto: the field reports
// no step mismatch of its own, and the form it sits in submits.
const rngfine = byId("rngfine");
expect(rngfine, "17", "valid");
eq("range fine step value near 17", rngfine.valueAsNumber > 16.999999999999 && rngfine.valueAsNumber < 17.000000000001, true);
const frange = document.getElementById("frange") as HTMLFormElement;
eq("range fine step form valid", frange.checkValidity(), true);
// Snapping is exact rather than rounded to twelve significant digits, so a large value keeps its
// own digits.
const rngwide = byId("rngwide");
expect(rngwide, "1234567890123.456", "valid");
eq("range wide value keeps its digits", rngwide.valueAsNumber, 1234567890123.456);
// A script's over-long value, for a typed character maxlength turns away.
const full = byId("full");
full.value = "abcd";
const tfull = document.getElementById("tfull") as HTMLTextAreaElement;
tfull.value = "abcd";

// --- tooLong / tooShort only follow a user's edit
const short = byId("short");
const long = byId("long");
eq("minLength reflects", short.minLength, 5);
eq("maxLength reflects", long.maxLength, 3);
expect(short, "ab", "valid");
expect(long, "abcdef", "valid");
const tlong = document.getElementById("tlong") as HTMLTextAreaElement;
tlong.value = "abcdef";
eq("textarea script value not tooLong", flags(tlong), "valid");
short.value = "";
long.value = "";

// --- a field barred from validation still reports what its value fails, as Chrome reports it,
// --- but takes no part in checkValidity() or a form's submission
pat.pattern = "[0-9]+";
pat.value = "x";
pat.disabled = true;
eq("disabled willValidate", pat.willValidate, false);
eq("disabled flags", flags(pat), "patternMismatch");
eq("disabled :invalid", pat.matches(":invalid"), false);
eq("disabled :valid", pat.matches(":valid"), false);
eq("disabled checkValidity", pat.checkValidity(), true);
eq("disabled message", pat.validationMessage, "");
pat.disabled = false;
pat.readOnly = true;
eq("readonly flags", flags(pat), "patternMismatch");
eq("readonly checkValidity", pat.checkValidity(), true);
pat.readOnly = false;
eq("re-enabled flags", flags(pat), "patternMismatch");
// The controls these checks need are the page's own, and none of them moves another: a disabled
// number fails its range, a disabled date its minimum in a form of its own.
num.min = "5";
num.value = "1";
num.disabled = true;
eq("disabled number rangeUnderflow flag", flags(num), "rangeUnderflow");
eq("disabled number checkValidity", num.checkValidity(), true);
num.setCustomValidity("custom");
eq("disabled customError flag", flags(num), "rangeUnderflow,customError");
eq("disabled custom message empty", num.validationMessage, "");
eq("disabled custom checkValidity", num.checkValidity(), true);
num.setCustomValidity("");
num.disabled = false;
num.removeAttribute("min");
const disdate = byId("disdate");
eq("disabled date rangeUnderflow flag", flags(disdate), "rangeUnderflow");
eq("disabled date checkValidity", disdate.checkValidity(), true);
const fd = document.getElementById("fd") as HTMLFormElement;
let fdSubmits = 0;
fd.addEventListener("submit", (e) => { fdSubmits++; e.preventDefault(); });
eq("form of a disabled date checks valid", fd.checkValidity(), true);
fd.requestSubmit();
eq("form of a disabled date submits", fdSubmits, 1);
// --- the step base a value attribute gives, for the step check and for stepUp()/stepDown()
num.setAttribute("value", "1");
num.step = "2";
num.value = "3";
eq("value-attribute base steps valid", flags(num), "valid");
num.stepUp();
eq("number stepUp keeps the value base", num.valueAsNumber, 5);
eq("number stepUp stays on a step", flags(num), "valid");
num.stepDown();
eq("number stepDown keeps the value base", num.valueAsNumber, 3);
// --- a value many steps from the base is off its steps: the quotient's rounding no longer hides it
num.removeAttribute("value");
num.step = "3e-15";
num.value = "17";
eq("tiny step mismatch", flags(num), "stepMismatch");
num.value = "16.5";
eq("tiny step multiple", flags(num), "valid");
// --- the remainder is exact in decimal: a step with many digits once scaled keeps them all, and a
// value a hair off a step is off it
num.step = "7e-16";
num.value = "0.14";
eq("high-precision step multiple", flags(num), "valid");
num.value = "0.1400000000000007";
eq("high-precision step next multiple", flags(num), "valid");
num.value = "0.14000000000000035";
eq("high-precision step half step", flags(num), "stepMismatch");
num.step = "1";
num.value = "1.00000001";
eq("near-step value mismatch", flags(num), "stepMismatch");
num.min = "0.1";
num.step = "0.2";
num.value = "0.7";
eq("decimal base and step multiple", flags(num), "valid");
num.value = "0.8";
eq("decimal base and step mismatch", flags(num), "stepMismatch");
num.min = "100000000000";
num.step = "0.125";
num.value = "100000000000.875";
eq("large base fractional step multiple", flags(num), "valid");
num.value = "100000000000.8";
eq("large base fractional step mismatch", flags(num), "stepMismatch");
num.removeAttribute("min");
num.removeAttribute("step");

// --- customError and the invalid event
pat.setCustomValidity("custom");
eq("custom flags", flags(pat), "patternMismatch,customError");
eq("custom message wins", pat.validationMessage, "custom");
pat.setCustomValidity("");
let invalids = 0;
let bubbles = true;
let cancelable = false;
pat.addEventListener("invalid", (e) => { invalids++; bubbles = e.bubbles; cancelable = e.cancelable; });
eq("checkValidity false", pat.checkValidity(), false);
eq("reportValidity false", pat.reportValidity(), false);
eq("invalid events", invalids, 2);
eq("invalid bubbles", bubbles, false);
eq("invalid cancelable", cancelable, true);
pat.value = "1";
eq("checkValidity true", pat.checkValidity(), true);
eq("reportValidity true", pat.reportValidity(), true);
eq("no invalid when valid", invalids, 2);
pat.value = "";

// --- form submission is blocked by a constraint failure, unless novalidate
const f = document.getElementById("f") as HTMLFormElement;
const fpat = byId("fpat");
let fSubmits = 0;
let fInvalid = 0;
f.addEventListener("submit", (e) => { fSubmits++; e.preventDefault(); });
fpat.addEventListener("invalid", () => { fInvalid++; });
eq("form checkValidity", f.checkValidity(), false);
eq("form reportValidity", f.reportValidity(), false);
f.requestSubmit();
eq("requestSubmit blocked", fSubmits, 0);
eq("invalid events from form", fInvalid, 3);
const nv = document.getElementById("nv") as HTMLFormElement;
let nvSubmits = 0;
nv.addEventListener("submit", (e) => { nvSubmits++; e.preventDefault(); });
nv.requestSubmit();
eq("novalidate submits", nvSubmits, 1);
// A composition an input method commits is the user's edit, so it blocks a submission too.
const fime = document.getElementById("fime") as HTMLFormElement;
let imeSubmits = 0;
fime.addEventListener("submit", (e) => { imeSubmits++; e.preventDefault(); });

// --- after the steps: what a user's typing did
(document.getElementById("report") as HTMLElement).addEventListener("click", () => {
  eq("go click blocked", fSubmits, 0);
  eq("typed short value", short.value, "ab");
  eq("typed short flags", flags(short), "tooShort");
  eq("typed short :invalid", short.matches(":invalid"), true);
  eq("typed short message", short.validationMessage,
    "Please lengthen this text to 5 characters or more (you are currently using 2 characters).");
  eq("typed long clipped", long.value, "abc");
  eq("typed long flags", flags(long), "valid");
  eq("edited long value", tlong.value, "abcde");
  eq("edited long flags", flags(tlong), "tooLong");
  eq("edited long message", tlong.validationMessage,
    "Please shorten this text to 2 characters or less (you are currently using 5 characters).");
  const tshort = document.getElementById("tshort") as HTMLTextAreaElement;
  eq("textarea typed short", flags(tshort), "tooShort");
  eq("textarea :invalid", tshort.matches(":invalid"), true);
  const badnum = byId("badnum");
  eq("bad number flags", flags(badnum), "badInput");
  eq("bad number message", badnum.validationMessage, "Please enter a number.");
  // A typed character maxlength turned away changed nothing, so it is no user edit.
  eq("rejected typing keeps value", full.value, "abcd");
  eq("rejected typing not tooLong", flags(full), "valid");
  eq("textarea rejected typing keeps value", tfull.value, "abcd");
  eq("textarea rejected typing not tooLong", flags(tfull), "valid");
  // setRangeText() is a script's write: the length bounds stop applying.
  short.setRangeText("c", 2, 2);
  eq("setRangeText value", short.value, "abc");
  eq("setRangeText clears tooShort", flags(short), "valid");
  tshort.setRangeText("y", 1, 1);
  eq("textarea setRangeText value", tshort.value, "xy");
  eq("textarea setRangeText clears tooShort", flags(tshort), "valid");
  eq("textarea setRangeText clears tooLong", (tlong.setRangeText("z", 0, 0), flags(tlong)), "valid");
  // A script's write is no user edit: the length bounds stop applying.
  short.value = "ab";
  eq("script write clears tooShort", flags(short), "valid");
  tshort.value = "x";
  eq("script write clears textarea tooShort", flags(tshort), "valid");
  // Text an input method commits is the user's own edit, though it arrives through the value
  // setter, so minlength constrains it and the form it sits in refuses to submit.
  const ime = byId("ime");
  eq("ime commit value", ime.value, "ab");
  eq("ime commit flags", flags(ime), "tooShort");
  eq("ime commit :invalid", ime.matches(":invalid"), true);
  eq("ime commit message", ime.validationMessage,
    "Please lengthen this text to 5 characters or more (you are currently using 2 characters).");
  const imearea = document.getElementById("imearea") as HTMLTextAreaElement;
  eq("ime textarea commit flags", flags(imearea), "tooShort");
  // A cancelled composition leaves the value it started from, which is no edit at all.
  const imecancel = byId("imecancel");
  eq("ime cancel value", imecancel.value, "xy");
  eq("ime cancel flags", flags(imecancel), "valid");
  const imef = byId("imef");
  eq("ime form field flags", flags(imef), "tooShort");
  eq("ime form blocked", imeSubmits, 0);
  log("passed " + passed);
});
`;

// #short gets two characters, #long six (it keeps three), #tlong a script's long value less one,
// #tshort one character, #badnum text that isn't a number, an input method composes two characters
// into #ime and commits them, three into #imearea, and starts and cancels one over #imecancel's
// value, then #imego tries to submit #fime and #go tries to submit #f.
const STEPS = [
  "click #short", "type ab",
  "click #long", "type abcdef",
  "click #tlong", "key End", "key Backspace",
  "click #tshort", "type x",
  "click #full", "type x",
  "click #tfull", "type x",
  "click #ime", "compose ab", "commit ab",
  "click #imearea", "compose xyz", "commit xyz",
  "click #imecancel", "compose ab", "cancelcompose",
  "click #badnum", "type 1e",
  "click #fpat", "click #go",
  "click #imef", "compose ab", "commit ab", "click #imego",
  "click #report",
].join(" | ");

// Every eq() the script makes; a run that skips one fails the count.
const EXPECTED_PASSED = 419;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-form-validity-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: STEPS },
});
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const lines = r.stdout.split("\n").filter((l) => l !== "");
for (const l of lines) if (l.startsWith("FAIL ")) check(l.slice(5), false);
const last = lines.find((l) => l.startsWith("passed "));
check("the steps ran to the report", last !== undefined,
  last !== undefined ? "" : `${JSON.stringify(lines.slice(-3))} stderr ${JSON.stringify(r.stderr)}`);
if (last !== undefined) {
  const n = Number(last.slice("passed ".length));
  check(`assertions passed (${n})`, n === EXPECTED_PASSED);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
