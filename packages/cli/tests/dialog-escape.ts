// Escape is a close request: the topmost modal dialog fires a cancelable cancel event and,
// unless a listener cancels it, closes with the close steps and an empty return value; the next
// press reaches the dialog under it, and an open auto popover keeps its light dismiss. A
// non-modal dialog and a manual popover take no part. The events and lines below are Chrome
// 158's for the same page and steps.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300">
<style>
#menu, #manual { position: fixed; top: 240px; left: 0; width: 120px; height: 40px; margin: 0; }
dialog { width: 240px; }
</style></head><body>
<button id="open-d1">open</button>
<button id="open-nonmodal">open non-modal</button>
<button id="open-menu">menu</button>
<button id="open-manual">manual</button>
<button id="close-nonmodal">close</button>
<button id="close-manual">close manual</button>
<button id="open-pd">popover dialog</button>
<dialog id="d1">
  <button id="guard">guard</button>
  <button id="inner">inner</button>
  <button id="menu-in-dialog">menu</button>
  <button id="pd-in-dialog">popover dialog</button>
  <dialog id="d2"></dialog>
</dialog>
<div id="menu" popover>menu</div>
<div id="manual" popover="manual">manual</div>
<dialog id="pd" popover>popover dialog</dialog>
<span id="pd-state">closed</span>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
var log = function (s: string): void { console.log(s); };
var d1 = document.getElementById("d1") as HTMLDialogElement;
var d2 = document.getElementById("d2") as HTMLDialogElement;
var menu = document.getElementById("menu") as HTMLElement;
var manual = document.getElementById("manual") as HTMLElement;
var pd = document.getElementById("pd") as HTMLDialogElement;
var guard = false;

// The first cancel reports the event's shape; a browser makes later ones plain, so the rest
// only say that they fired.
var firstCancel = true;
d1.addEventListener("cancel", function (e: Event) {
  if (firstCancel) {
    firstCancel = false;
    log("cancel d1 cancelable=" + e.cancelable + " bubbles=" + e.bubbles +
        " composed=" + e.composed + " trusted=" + e.isTrusted);
  }
  log("cancel d1");
  if (guard) {
    e.preventDefault();
    log("cancel d1 prevented");
  }
});
d2.addEventListener("cancel", function () {
  log("cancel d2");
});
d1.addEventListener("close", function () {
  log("close d1 open=" + d1.open + " returnValue=" + d1.returnValue);
});
d2.addEventListener("close", function () {
  log("close d2 open=" + d2.open);
});
menu.addEventListener("toggle", function (e: Event) {
  var t = e as ToggleEvent;
  log("toggle menu " + t.oldState + ">" + t.newState);
});
manual.addEventListener("toggle", function (e: Event) {
  var t = e as ToggleEvent;
  log("toggle manual " + t.oldState + ">" + t.newState);
});
pd.addEventListener("toggle", function (e: Event) {
  var t = e as ToggleEvent;
  log("toggle pd " + t.oldState + ">" + t.newState);
  (document.getElementById("pd-state") as HTMLElement).textContent = t.newState;
});

(document.getElementById("open-d1") as HTMLButtonElement).addEventListener("click", function () {
  d1.returnValue = "kept";
  d1.showModal();
  log("show d1 returnValue=" + d1.returnValue);
});
(document.getElementById("guard") as HTMLButtonElement).addEventListener("click", function () {
  guard = !guard;
  log("guard " + guard);
});
(document.getElementById("inner") as HTMLButtonElement).addEventListener("click", function () {
  d2.showModal();
  log("show d2");
});
(document.getElementById("menu-in-dialog") as HTMLButtonElement).addEventListener("click", function () {
  log("show menu");
  menu.showPopover();
});
(document.getElementById("open-menu") as HTMLButtonElement).addEventListener("click", function () {
  log("show menu");
  menu.showPopover();
});
(document.getElementById("open-manual") as HTMLButtonElement).addEventListener("click", function () {
  log("show manual");
  manual.showPopover();
});
(document.getElementById("open-pd") as HTMLButtonElement).addEventListener("click", function () {
  log("show pd");
  pd.showPopover();
});
(document.getElementById("pd-in-dialog") as HTMLButtonElement).addEventListener("click", function () {
  log("show pd");
  pd.showPopover();
});
(document.getElementById("close-manual") as HTMLButtonElement).addEventListener("click", function () {
  manual.hidePopover();
});
(document.getElementById("open-nonmodal") as HTMLButtonElement).addEventListener("click", function () {
  d1.show();
  log("show d1 nonmodal open=" + d1.open);
});
(document.getElementById("close-nonmodal") as HTMLButtonElement).addEventListener("click", function () {
  d1.close();
});
`;

const STEPS = [
  // A modal dialog closes: cancel, then close, with the return value emptied.
  "click #open-d1",
  "key Escape",
  // A listener that cancels the cancel event keeps the dialog open for that press.
  "click #open-d1",
  "click #guard",
  "key Escape",
  "click #guard",
  "key Escape",
  // Nested modals: each press reaches only the topmost.
  "click #open-d1",
  "click #inner",
  "key Escape",
  "key Escape",
  // An auto popover closes on its own, without reaching a dialog.
  "click #open-menu",
  "key Escape",
  // A popover opened over a modal dialog closes first; the dialog takes the next press.
  "click #open-d1",
  "click #menu-in-dialog",
  "key Escape",
  "key Escape",
  // A dialog element shown as an auto popover closes on its own, over a modal dialog too.
  "click #open-pd",
  "key Escape",
  "print #pd-state",
  "click #open-d1",
  "click #pd-in-dialog",
  "key Escape",
  "print #pd-state",
  "key Escape",
  // A non-modal dialog is not a close watcher.
  "click #open-nonmodal",
  "key Escape",
  "click #close-nonmodal",
  // A manual popover is not light-dismissed.
  "click #open-manual",
  "key Escape",
  "click #close-manual",
  "key Escape",
].join(" | ");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-dialog-escape-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: STEPS } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
const want = [
  "show d1 returnValue=kept",
  "cancel d1 cancelable=true bubbles=false composed=false trusted=true",
  "cancel d1",
  "close d1 open=false returnValue=",

  "show d1 returnValue=kept",
  "guard true",
  "cancel d1",
  "cancel d1 prevented",
  "guard false",
  "cancel d1",
  "close d1 open=false returnValue=",

  "show d1 returnValue=kept",
  "show d2",
  "cancel d2",
  "close d2 open=false",
  "cancel d1",
  "close d1 open=false returnValue=",

  "show menu",
  "toggle menu closed>open",
  "toggle menu open>closed",

  "show d1 returnValue=kept",
  "show menu",
  "toggle menu closed>open",
  "toggle menu open>closed",
  "cancel d1",
  "close d1 open=false returnValue=",

  "show pd",
  "toggle pd closed>open",
  "toggle pd open>closed",
  "closed",

  "show d1 returnValue=kept",
  "show pd",
  "toggle pd closed>open",
  "toggle pd open>closed",
  "closed",
  "cancel d1",
  "close d1 open=false returnValue=",

  "show d1 nonmodal open=true",
  "close d1 open=false returnValue=",

  "show manual",
  "toggle manual closed>open",
  "toggle manual open>closed",
];

check(`log lines (${want.length})`, got.length === want.length, `got ${got.length}: ${JSON.stringify(got.slice(want.length))}`);
const n = Math.min(got.length, want.length);
for (let i = 0; i < n; i++) check(want[i], got[i] === want[i], `got ${JSON.stringify(got[i])}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
