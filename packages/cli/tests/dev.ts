// The dev runtime's in-place updates, mounted headlessly. The native host is replaced by a stub
// of no-op functions, so this runs on any platform; the macOS window test is out/MAC-TEST.md.
//
//   node tests/dev.ts

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import type { HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement } from "../runtime/dom.ts";
import { removeDevState, prepareDevStateDir, takeDevState, writeDevState } from "../shared/dev-state.ts";

/** The host module's functions, as no-ops: mounting the DOM needs none of them to do work. */
function stubHost(dir: string): string {
  const source = readFileSync(new URL("../runtime/host.ts", import.meta.url), "utf8");
  const names = [...source.matchAll(/export declare function (\w+)/g)].map((m) => m[1]);
  const file = join(dir, "host-stub.mjs");
  // Constants (modifier bits and the like) are copied as they are written.
  const consts = [...source.matchAll(/^export const (\w+) = ([^;\n]+);/gm)].map((m) => `export const ${m[1]} = ${m[2]};`);
  writeFileSync(file, [...names.map((name) => `export function ${name}() { return 0; }`), ...consts].join("\n"));
  return pathToFileURL(file).href;
}

const dir = mkdtempSync(join(tmpdir(), "native-dev-"));
const hostStub = stubHost(dir);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context) as { url: string };
    if (resolved.url.endsWith("/runtime/host.ts")) return { url: hostStub, shortCircuit: true };
    return resolved;
  },
});

const { compileApp } = await import("../compiler/compile.ts");
const { Diagnostics } = await import("../compiler/diagnostics.ts");
const { writeDevData } = await import("../compiler/build.ts");
const { document, Event, setFocus } = await import("../runtime/dom.ts");
const { collectDevState, mountDev, onScripts, passwordPurpose } = await import("../runtime/app/dev.ts");
const { frame } = await import("../runtime/app/mount.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** Waits for a reload to land, up to a second. */
async function until(ok: () => boolean): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    if (ok()) return true;
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 20));
  }
  return ok();
}

const appDir = join(dir, "app");
mkdirSync(appDir, { recursive: true });
const stateDir = join(appDir, ".native", ".dev-state");
const statePath = join(stateDir, "state.json");
process.env.NATIVE_DEV_TABLES = join(appDir, ".native", "dev.json");
process.env.NATIVE_DEV_STATE = statePath;
process.env.NATIVE_DEV_CTL = join(appDir, ".native", "dev.ctl");
process.env.NATIVE_DEV_READY = join(appDir, ".native", "dev-ready");
process.env.NATIVE_DEV_SCRIPTS = join(appDir, ".native", "dev-scripts.token");
process.env.NATIVE_DEV_BUNDLE = join(appDir, ".native", "dev-bundle.js");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });

function compile(html: string) {
  writeFileSync(join(appDir, "index.html"), html);
  const diags = new Diagnostics();
  const app = compileApp(join(appDir, "index.html"), diags);
  if (diags.errorCount > 0) throw new Error(diags.format(false));
  return app;
}

const page = (heading: string, boxClass: string, extra: string): string => `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Dev</title><style>.a { color: red } .b { color: blue }</style></head>
  <body>
    <div id="box" class="${boxClass}"><h1>${heading}</h1>${extra}</div>
    <input id="field">
    <input id="secret" type="password">
    <input id="masked" type="PASSWORD">
    <input id="login" type="text" autocomplete="current-password">
    <input id="sectioned" type="text" autocomplete="section-signin current-password">
    <input id="newpw" type="text" autocomplete="section-signin new-password">
    <input id="upperToken" type="text" autocomplete="Current-Password">
    <input id="unrelated" type="text" autocomplete="section-signin username">
    <textarea id="notes">old</textarea>
    <select id="pick"><option value="a">A</option><option value="b">B</option></select>
    <button id="b">press</button>
  </body>
</html>`;

const v1 = compile(page("Hello", "a", ""));
writeDevData(appDir, v1);
// A relaunched executable finds the state the previous one saved before it exited. A password
// field's entry is there too: an older writer could have left one, and restoring must still
// refuse to put it back on the page.
writeFileSync(process.env.NATIVE_DEV_STATE!, JSON.stringify({
  inputs: ["field", "restored", "0", "notes", "saved", "0", "pick", "b", "0",
    "secret", "hunter2", "0", "masked", "upper-secret", "0", "login", "login-secret", "0",
    "sectioned", "section-secret", "0", "newpw", "new-secret", "0", "upperToken", "token-secret", "0",
    "unrelated", "visible", "0"],
  scroll: [],
  focus: "field",
  caret: "6,7",
}));
mountDev(v1.tables);
frame();
check("the dev build reports its first frame", existsSync(process.env.NATIVE_DEV_READY!) && Number(readFileSync(process.env.NATIVE_DEV_READY!, "utf8")) > 0);

const box = document.getElementById("box");
const heading = document.querySelector("h1");
const field = document.getElementById("field") as HTMLInputElement | null;
const secret = document.getElementById("secret") as HTMLInputElement | null;
const masked = document.getElementById("masked") as HTMLInputElement | null;
const login = document.getElementById("login") as HTMLInputElement | null;
const sectioned = document.getElementById("sectioned") as HTMLInputElement | null;
const newpw = document.getElementById("newpw") as HTMLInputElement | null;
const upperToken = document.getElementById("upperToken") as HTMLInputElement | null;
const unrelated = document.getElementById("unrelated") as HTMLInputElement | null;
const button = document.getElementById("b");
check("the page mounts from the dev data", box !== null && heading !== null && field !== null && button !== null);
check("the markup builds the text", heading !== null && heading.textContent === "Hello");
check("the relaunch restores the saved value", field!.value === "restored", field!.value);
check("the relaunch restores focus and the caret", document.activeElement === field && field!.selectionStart === 6 && field!.selectionEnd === 7);
const notes = document.getElementById("notes") as HTMLTextAreaElement | null;
const pick = document.getElementById("pick") as HTMLSelectElement | null;
check("the relaunch restores a textarea's value", notes !== null && notes.value === "saved", notes?.value);
check("the relaunch restores a select's value", pick !== null && pick.value === "b", pick?.value);
check("a password field is never restored", secret !== null && secret.value === "", secret?.value);
check("an uppercase password field is never restored", masked !== null && masked.value === "", masked?.value);
check("a password-manager field is never restored", login !== null && login.value === "", login?.value);
// `autocomplete` is a token list, so a section prefix or another token before the purpose still
// names a password purpose; a field whose tokens name something else is not one.
check("a sectioned password purpose is never restored", sectioned !== null && sectioned.value === "", sectioned?.value);
check("a token-list new-password purpose is never restored", newpw !== null && newpw.value === "", newpw?.value);
check("a capitalized password token is never restored", upperToken !== null && upperToken.value === "", upperToken?.value);
check("a field with another autocomplete purpose is restored", unrelated !== null && unrelated.value === "visible", unrelated?.value);
check("the autocomplete predicate reads the token list", passwordPurpose("section-signin current-password")
  && passwordPurpose("section-signin new-password") && passwordPurpose("Current-Password")
  && !passwordPurpose("section-signin username") && !passwordPurpose(""));
check("the restored state file is removed", !existsSync(statePath));
// The caret is painted at caretEnd, so a restored selection has to move it too.
check("the caret is drawn at the restored selection", field!.caretEnd === 7, String(field!.caretEnd));
field!.setSelectionRange(2, 2);
check("setSelectionRange moves the caret", field!.caretEnd === 2, String(field!.caretEnd));
field!.setSelectionRange(6, 6);

// What a script does at startup: listeners on elements it looked up, and typed input.
let presses = 0;
button!.addEventListener("click", () => presses++);
field!.value = "typed";
button!.dispatchEvent(new Event("click"));
check("the listener runs before a reload", presses === 1);

// The state a reload writes to disk never holds a value the page masks.
secret!.value = "hunter2";
masked!.value = "upper-secret";
login!.value = "login-secret";
sectioned!.value = "section-secret";
newpw!.value = "new-secret";
upperToken!.value = "token-secret";
unrelated!.value = "kept-visible";
const handover = collectDevState();
const handoverText = JSON.stringify(handover);
check("the hand-over keeps a typed text value", handover.inputs.includes("field") && handover.inputs.includes("typed"));
check("the hand-over omits a password value", !handoverText.includes("hunter2"));
check("the hand-over omits an uppercase password value", !handoverText.includes("upper-secret"));
check("the hand-over omits a password-manager value", !handoverText.includes("login-secret"));
check("the hand-over omits a sectioned password value", !handoverText.includes("section-secret"));
check("the hand-over omits a token-list new-password value", !handoverText.includes("new-secret"));
check("the hand-over omits a capitalized password token value", !handoverText.includes("token-secret"));
check("the hand-over keeps a field with another autocomplete purpose", handoverText.includes("kept-visible"));

// The caret is left out for the same fields, so a masked value's length is not written down.
setFocus(sectioned!);
sectioned!.setSelectionRange(3, 5);
const maskedFocus = collectDevState();
check("the hand-over names the focused password field", maskedFocus.focus === "sectioned", maskedFocus.focus);
check("the hand-over omits a password field's caret", maskedFocus.caret === "", maskedFocus.caret);
setFocus(field!);
const textFocus = collectDevState();
check("the hand-over keeps a text field's caret", textFocus.caret !== "" && textFocus.focus === "field", textFocus.caret);

// --- A style and text edit: the same nodes stay on the page --------------------------------

const v2 = compile(page("Hello again", "b", ""));
writeDevData(appDir, v2);
await until(() => heading!.textContent === "Hello again");

check("a style edit keeps the element", document.getElementById("box") === box);
check("the class comes from the new tables", box!.classList.value === "b", box!.classList.value);
check("a text edit updates in place", heading!.textContent === "Hello again", heading!.textContent);
check("the listener still runs", button!.parentNode !== null);
button!.dispatchEvent(new Event("click"));
check("the typed value is kept", field!.value === "typed", field!.value);
check("the listener still leaves the page alone", presses === 2);

// --- A structural edit: one element is added, and the rest keep their identity --------------

const v3 = compile(page("Hello again", "b", '<span id="s">new</span>'));
writeDevData(appDir, v3);
await until(() => document.getElementById("s") !== null);

check("an added element appears", document.getElementById("s") !== null);
check("its siblings are the same nodes", document.getElementById("box") === box && document.querySelector("h1") === heading);
check("the script's element and listener survive", document.getElementById("b") === button);
button!.dispatchEvent(new Event("click"));
check("the restored value survived too", field!.value === "typed" && presses === 3);

// --- A removal: the removed node leaves the tree, the others stay ---------------------------

const v4 = compile(page("Hello again", "b", ""));
writeDevData(appDir, v4);
await until(() => document.getElementById("s") === null);

check("the removed element is gone", document.getElementById("s") === null);
check("the remaining nodes are the same objects", document.getElementById("box") === box && document.querySelector("h1") === heading);
check("the field keeps its value", field!.value === "typed");

// --- A script reload: the page is remounted, and the hand-over crosses it --------------------

writeFileSync(process.env.NATIVE_DEV_BUNDLE!, "");
let reloadRan = false;
onScripts({
  run: () => {
    reloadRan = true;
    return "";
  },
  reset: () => {},
});
writeFileSync(process.env.NATIVE_DEV_SCRIPTS!, "reload-1");
const reloaded = await until(() => reloadRan && document.getElementById("field") !== field);
check("the script reload remounts the page", reloaded);
const afterField = document.getElementById("field") as HTMLInputElement | null;
const afterSecret = document.getElementById("secret") as HTMLInputElement | null;
const afterMasked = document.getElementById("masked") as HTMLInputElement | null;
const afterLogin = document.getElementById("login") as HTMLInputElement | null;
check("a reload keeps typed text", afterField !== null && afterField.value === "typed", afterField?.value);
check("a reload does not carry a password value", afterSecret !== null && afterSecret.value === "", afterSecret?.value);
check("a reload does not carry an uppercase password value", afterMasked !== null && afterMasked.value === "", afterMasked?.value);
check("a reload does not carry a password-manager value", afterLogin !== null && afterLogin.value === "", afterLogin?.value);
check("the hand-over file is gone after a reload", !existsSync(statePath));
const handoverDirMode = statSync(stateDir).mode & 0o777;
if (process.platform !== "win32") check("the dev hand-over directory is owner-only", handoverDirMode === 0o700, handoverDirMode.toString(8));

// --- The hand-over file's own location: owner-only, and never through a link ----------------

const privateDir = join(dir, "private-state");
const privateFile = join(privateDir, "state.json");
const wrote = writeDevState(privateFile, { inputs: ["a", "b", "0"], scroll: [], focus: "", caret: "" });
check("the state writer creates its directory", wrote);
const privateDirMode = existsSync(privateDir) ? statSync(privateDir).mode & 0o777 : -1;
const privateFileMode = existsSync(privateFile) ? statSync(privateFile).mode & 0o777 : -1;
if (process.platform !== "win32") {
  check("the state directory is owner-only", privateDirMode === 0o700, privateDirMode.toString(8));
  check("the state file is owner-only", privateFileMode === 0o600, privateFileMode.toString(8));
}
const taken = takeDevState(privateFile);
check("the state reads back", taken !== null && taken.inputs.join(",") === "a,b,0");
check("reading the state removes it", !existsSync(privateFile));

check("the writer writes the state again", writeDevState(privateFile, { inputs: [], scroll: [], focus: "", caret: "" }));
const firstIno = existsSync(privateFile) ? statSync(privateFile).ino : -1;
check("the writer publishes the next state too", writeDevState(privateFile, { inputs: ["b"], scroll: [], focus: "", caret: "" }));
const secondIno = existsSync(privateFile) ? statSync(privateFile).ino : -1;
// The state is published as a fresh file: an earlier inode is replaced, never rewritten in place,
// so new data cannot end up at the permissions of a file whose chmod failed.
check("a second write publishes a fresh file", firstIno !== -1 && secondIno !== -1 && firstIno !== secondIno, `${firstIno} vs ${secondIno}`);
if (process.platform !== "win32") {
  const publishedMode = existsSync(privateFile) ? statSync(privateFile).mode & 0o777 : -1;
  check("the published state file is owner-only", publishedMode === 0o600, publishedMode.toString(8));
}
writeFileSync(privateFile, "{ not json");
check("a corrupt state reads as nothing", takeDevState(privateFile) === null);
check("a corrupt state file is removed", !existsSync(privateFile));

// A name that holds something other than the state file is inspected and left where it is: a
// directory is never removed, so a read cannot take the state directory's contents with it.
const directoryState = join(privateDir, "as-directory.json");
mkdirSync(directoryState);
check("a directory at the state name reads as nothing", takeDevState(directoryState) === null);
check("a directory at the state name is left alone", existsSync(directoryState));
removeDevState(directoryState);
check("cleanup leaves a directory at the state name", existsSync(directoryState));

// A publish that cannot replace the name cleans up the temporary file it created, and only that.
const blockedName = join(privateDir, "blocked.json");
mkdirSync(blockedName);
const beforeRefused = readdirSync(privateDir).sort().join(",");
check("a write to a directory name is refused",
  writeDevState(blockedName, { inputs: [], scroll: [], focus: "", caret: "" }) === false);
check("a refused write leaves no temporary file", readdirSync(privateDir).sort().join(",") === beforeRefused,
  readdirSync(privateDir).join(","));
check("a refused write leaves the directory at the name alone", existsSync(blockedName));

// A temporary name another session already holds is not this call's to remove: the exclusive
// create fails before any bytes are written, and cleanup must not unlink the file it found.
const plantedName = `.blocked.json.${process.pid}.${(0.5).toString(36).slice(2)}`;
const planted = join(privateDir, plantedName);
writeFileSync(planted, "other session");
const savedRandom = Math.random;
Math.random = () => 0.5;
let refusedTaken = false;
try {
  refusedTaken = writeDevState(blockedName, { inputs: [], scroll: [], focus: "", caret: "" }) === false;
} finally {
  Math.random = savedRandom;
}
check("a write whose temporary name is taken is refused", refusedTaken);
check("a temporary file this call did not create is left alone",
  existsSync(planted) && readFileSync(planted, "utf8") === "other session");
unlinkSync(planted);

if (process.platform !== "win32") {
  const target = join(dir, "state-target.json");
  writeFileSync(target, "keep");
  const linkedFile = join(privateDir, "linked.json");
  symlinkSync(target, linkedFile);
  check("a symlinked state file is not written", writeDevState(linkedFile, { inputs: [], scroll: [], focus: "", caret: "" }) === false);
  check("the symlink's target is untouched", readFileSync(target, "utf8") === "keep");
  check("a symlinked state file reads as nothing", takeDevState(linkedFile) === null);
  check("the symlink is unlinked, not followed", !existsSync(linkedFile) && existsSync(target));

  const realDir = join(dir, "state-real");
  mkdirSync(realDir);
  const linkedDir = join(dir, "state-link");
  symlinkSync(realDir, linkedDir);
  check("a symlinked state directory is refused", !prepareDevStateDir(join(linkedDir, "state.json")).ok);
  check("nothing is written through a linked directory",
    writeDevState(join(linkedDir, "state.json"), { inputs: [], scroll: [], focus: "", caret: "" }) === false
    && !existsSync(join(realDir, "state.json")));

  // A link where the parent directory should be: reading and cleanup must refuse it rather than
  // act on the directory it names.
  const outside = join(dir, "outside-state");
  const outsideFile = join(outside, "state.json");
  check("the state writer fills the directory a link will name", writeDevState(outsideFile, { inputs: ["outside"], scroll: [], focus: "", caret: "" }));
  const linkedParent = join(dir, "linked-parent");
  symlinkSync(outside, linkedParent);
  const throughLink = join(linkedParent, "state.json");
  check("a state file under a linked directory reads as nothing", takeDevState(throughLink) === null);
  check("reading through a linked directory leaves the file", existsSync(outsideFile));
  removeDevState(throughLink);
  check("cleanup through a linked directory leaves the file", existsSync(outsideFile));
}

// --- A legacy state file is removed without changing the build directory's mode --------------
// The state moved into `.native/.dev-state`; a file an earlier session left directly under
// `.native` is removed at startup. Opening the build directory for that removal must not tighten
// it, with or without a legacy file there.

const buildNative = join(dir, "legacy-app", ".native");
mkdirSync(buildNative, { recursive: true });
chmodSync(buildNative, 0o755);
const legacyFile = join(buildNative, "dev-state.json");
const buildStateFile = join(buildNative, ".dev-state", "state.json");
check("the state directory is prepared inside the build directory", prepareDevStateDir(buildStateFile).ok);
removeDevState(legacyFile);
if (process.platform !== "win32") {
  const buildMode = statSync(buildNative).mode & 0o777;
  check("removing an absent legacy state leaves the build directory's mode alone", buildMode === 0o755, buildMode.toString(8));
}
writeFileSync(legacyFile, "{}");
removeDevState(buildStateFile);
removeDevState(legacyFile);
check("the legacy state file is removed", !existsSync(legacyFile));
check("the writer still accepts the prepared state file",
  writeDevState(buildStateFile, { inputs: [], scroll: [], focus: "", caret: "" }));
if (process.platform !== "win32") {
  const buildMode = statSync(buildNative).mode & 0o777;
  const stateDirMode = statSync(join(buildNative, ".dev-state")).mode & 0o777;
  check("removing legacy state leaves the build directory's mode alone", buildMode === 0o755, buildMode.toString(8));
  check("the state directory itself is still owner-only", stateDirMode === 0o700, stateDirMode.toString(8));
}
check("the prepared state file reads back",
  takeDevState(buildStateFile) !== null);

console.log(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
