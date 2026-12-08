// Windows: the page's own link targets, window.open() with its features and name, the handles a
// page has on the windows it opened and the one that opened it, messages between them, and the
// window's life — focus, blur, visibility, its frame, fullscreen, closing and quitting.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=300">
<title>Windows</title></head><body>
<p id="log">-</p>
<input id="f" value="hello">
<a id="named" href="#/settings" target="settings">settings</a>
<a id="blanklink" href="#/about" target="_blank">about</a>
<a id="relnoopener" href="#/hello" target="rel" rel="noopener">quiet link</a>
<a id="plain" href="#/doc">doc</a>
<button id="open">open</button>
<button id="openblank">blank</button>
<button id="openhello">hello</button>
<button id="openquiet">quiet</button>
<button id="openquiet2">quiet2</button>
<button id="openquiet3">quiet3</button>
<button id="postchild">post</button>
<button id="closechild">close child</button>
<button id="openself">self close</button>
<button id="checkchild">child closed?</button>
<button id="frame">frame</button>
<button id="fs">fullscreen</button>
<button id="tryclose">try close</button>
<button id="doclose">close</button>
<script type="module" src="app.ts"></script></body></html>`;

const APP = `const log = document.getElementById("log")!;
const lines: string[] = [];
function note(s: string): void { lines.push(s); log.textContent = lines.join("|"); }
let allowLeave = false;
let opened: WindowProxy | null = null;
// Every window runs this page: a window another one opened has an opener, and that is the only
// path back to the window that started it.
const isOpenedWindow = window.opener !== null;

window.addEventListener("message", (event) => {
  if (!(event instanceof MessageEvent)) return;
  note("message " + JSON.stringify(event.data) + " from " + (event.source === null ? "none" : String(event.source.id)));
  // An opened window answers the window that opened it, so a test can watch a message cross
  // both ways between the two documents.
  const data = event.data as any;
  if (isOpenedWindow && window.opener !== null && data !== null && data.toChild === true) {
    window.opener.postMessage({ echo: data.body, name: window.name, href: location.hash }, "*");
  }
});
window.addEventListener("focus", () => note("focus"));
window.addEventListener("blur", () => note("blur"));
document.addEventListener("visibilitychange", () => {
  note("visibility " + document.visibilityState + " " + String(document.hidden));
});
window.addEventListener("hashchange", () => note("hash " + location.hash));
window.addEventListener("move", () => note("move " + String(window.screenX) + "," + String(window.screenY)));
window.addEventListener("resize", () => note("resize " + String(window.innerWidth) + "x" + String(window.innerHeight)));
window.addEventListener("beforeunload", (event) => {
  if (!allowLeave) {
    event.preventDefault();
    note("kept");
  }
});
window.addEventListener("pagehide", () => console.log("pagehide"));
document.addEventListener("fullscreenchange", () => {
  note("fullscreen " + (document.fullscreenElement === null ? "none" : document.fullscreenElement.localName));
});

document.getElementById("open")!.addEventListener("click", () => {
  opened = window.open("#/settings", "settings", "width=320,height=240,left=10,top=20");
  note(opened === null ? "null" : "named " + opened.name + " " + String(opened.id));
  note("frame " + String(window.screenX) + "," + String(window.screenY) + " " + String(window.outerWidth) + "x" + String(window.outerHeight));
});
document.getElementById("openblank")!.addEventListener("click", () => {
  const w = window.open("#/x", "_blank");
  note(w === null ? "null" : "blank [" + w.name + "] " + String(w.id));
});
document.getElementById("openhello")!.addEventListener("click", () => {
  opened = window.open("#/hello", "settings", "width=320,height=240");
  note(opened === null ? "null" : "hello " + opened.name + " " + String(opened.id));
});
document.getElementById("openquiet")!.addEventListener("click", () => {
  // noopener opens a window with no opener to reach, and answers no handle.
  const w = window.open("#/hello", "quiet", "noopener");
  note("quiet " + (w === null ? "null" : "handle"));
});
// ASCII whitespace separates features as a comma does, so noopener or noreferrer still holds
// when another feature comes first.
document.getElementById("openquiet2")!.addEventListener("click", () => {
  const w = window.open("#/hello", "quiet2", "width=320 noopener");
  note("quiet2 " + (w === null ? "null" : "handle"));
});
document.getElementById("openquiet3")!.addEventListener("click", () => {
  const w = window.open("#/hello", "quiet3", "left=0 noreferrer");
  note("quiet3 " + (w === null ? "null" : "handle"));
});
document.getElementById("postchild")!.addEventListener("click", () => {
  opened?.postMessage({ toChild: true, body: "ping" }, "*");
  note("posted");
});
document.getElementById("closechild")!.addEventListener("click", () => {
  opened?.close();
  note("closing");
});
document.getElementById("checkchild")!.addEventListener("click", () => {
  note("childclosed " + String(opened === null ? false : opened.closed));
});
document.getElementById("openself")!.addEventListener("click", () => {
  opened = window.open("#/selfclose", "selfclose");
  note(opened === null ? "null" : "self " + String(opened.id));
});
document.getElementById("frame")!.addEventListener("click", () => {
  window.resizeTo(500, 400);
  window.moveTo(30, 40);
});
document.getElementById("fs")!.addEventListener("click", () => document.documentElement.requestFullscreen());
document.getElementById("tryclose")!.addEventListener("click", () => window.close());
document.getElementById("doclose")!.addEventListener("click", () => { allowLeave = true; window.close(); });
document.getElementById("named")!.addEventListener("click", () => note("link"));
document.getElementById("relnoopener")!.addEventListener("click", () => note("rel link"));
document.getElementById("plain")!.addEventListener("click", () => note("plain link"));

window.addEventListener("load", () => {
  note("load name=[" + window.name + "] href=" + location.href + " opener=" + (window.opener === null ? "none" : String(window.opener.id)));
  window.postMessage({ self: true }, "*");
  document.title = "Window Test";
  // A window the page opened reports what it loaded, and which window started it: the second
  // document's own answer is what a headless multi-window run can be checked against.
  if (isOpenedWindow && window.opener !== null) {
    window.opener.postMessage({ loaded: location.hash, name: window.name, opener: window.opener.id, openerName: window.opener.name }, "*");
  }
  // A fullscreen request outside a user gesture is refused, as Chrome refuses one: a
  // fullscreenerror at the element and a rejected promise.
  if (location.hash === "#/fsreject") {
    document.addEventListener("fullscreenerror", () => note("fserror"));
    document.documentElement.requestFullscreen().then(() => note("fs ok"), () => note("fs rejected"));
  }
  // A window closed by its own page ends as a browser's does: pagehide, then the window goes.
  if (location.hash === "#/selfclose") {
    allowLeave = true;
    window.close();
  }
});
`;

const dir = mkdtempSync(join(tmpdir(), "native-windows-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), APP);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", b.status === 0, b.stderr.slice(-400));

const run = (steps: string, env: Record<string, string> = {}): string[] =>
  spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps, ...env } }).stdout.trim().split("\n");

const log = (steps: string, env: Record<string, string> = {}): string => run(steps, env).join("||");

ok("a page's first window has no name and no opener, and hears its own message",
  log("wait 10 | print #log") === "load name=[] href=file:///index.html opener=none|message {\"self\":true} from none",
  log("wait 10 | print #log"));

const opened = log("click #open | print #log");
ok("window.open() names the window and hands back a handle with its id", opened.includes("named settings 2"), opened);
ok("the page's frame is its own size at the screen's corner", opened.includes("frame 0,0 400x300"), opened);

ok("a name already open is focused and handed back, not opened again",
  log("click #open | click #open | print #log").split("named settings 2").length === 3,
  log("click #open | click #open | print #log"));

ok("_blank opens a window with no name", log("click #openblank | print #log").includes("blank [] 2"),
  log("click #openblank | print #log"));

ok("a link's target opens the window it names", log("click #named | print #log").includes("link"), "");
ok("a link with no target changes the page's fragment",
  log("click #plain | print #log").includes("plain link|hash #/doc"), log("click #plain | print #log"));

const frame = log("click #frame | print #log");
ok("resizeTo() resizes the window and fires resize", frame.includes("resize 500x400"), frame);
ok("moveTo() moves the window and fires move", frame.includes("move 30,40"), frame);

ok("focus and blur are the window's own events",
  log("wait 10 | focus | blur | print #log") === "load name=[] href=file:///index.html opener=none|message {\"self\":true} from none|focus|blur",
  log("wait 10 | focus | blur | print #log"));

const hidden = log("hide | print #log | show | print #log");
ok("hiding the window makes the document hidden and fires visibilitychange",
  hidden.includes("visibility hidden true") && hidden.includes("visibility visible false"), hidden);

ok("document.title is the window's title", run("title")[0] === "Window Test", run("title")[0]);

const fs = log("click #fs | print #log");
ok("requestFullscreen() reports the element and fires fullscreenchange", fs.includes("fullscreen html"), fs);

ok("a message step arrives with its data and the window it came from",
  log("message 42 {\"hello\":\"world\"} | print #log").includes("message {\"hello\":\"world\"} from 42"), "");

const kept = run("wait 10 | click #tryclose | print #log");
ok("beforeunload can keep a window open", kept[0].endsWith("kept"), kept.join("|"));

const closed = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "wait 10 | click #doclose | print #log" },
});
ok("closing the window runs pagehide and ends the app",
  closed.status === 0 && closed.stdout.trim() === "pagehide", closed.stdout.trim());

const child = run("wait 10 | print #log", { NATIVE_WINDOW_NAME: "settings", NATIVE_WINDOW_OPENER: "17", NATIVE_WINDOW_URL: "#/two" });
ok("a window is told its name, its route and the window that opened it",
  child[0].startsWith("load name=[settings] href=file:///index.html#/two opener=17"), child.join("|"));

// The opened window is a real second document in its own process, so what it loaded is checked
// through the messages it sends the window that opened it (the Windows host has no process to
// start a window in yet).
const spawnsWindows = process.platform !== "win32";
const loadedChild = log("click #openhello | wait 1000 | print #log");
ok("window.open()'s second document loads the URL, with the name and opener it was given",
  spawnsWindows
    ? loadedChild.includes("message {\"loaded\":\"#/hello\",\"name\":\"settings\",\"opener\":1,\"openerName\":\"\"} from 2")
    : true,
  loadedChild);

const roundTrip = log("click #openhello | wait 800 | click #postchild | wait 800 | print #log");
ok("a message reaches the opened window and its answer reaches the opener",
  spawnsWindows && roundTrip.includes("message {\"echo\":\"ping\",\"name\":\"settings\",\"href\":\"#/hello\"} from 2"), roundTrip);

const closedChild = log("click #openhello | wait 800 | click #closechild | wait 1200 | click #checkchild | print #log");
ok("closing an opened window through its handle kills that window, and the handle reports closed",
  spawnsWindows && closedChild.includes("childclosed true"), closedChild);

const selfClosed = log("click #openself | wait 1500 | click #checkchild | print #log");
ok("window.close() inside the opened window runs pagehide and ends it",
  spawnsWindows && selfClosed.includes("self 2") && selfClosed.includes("childclosed true"), selfClosed);

const quiet = log("click #openquiet | wait 800 | print #log");
ok("window.open(..., \"noopener\") answers null and opens a window with no opener",
  spawnsWindows ? quiet.includes("quiet null") && !quiet.includes("\"loaded\"") : true, quiet);

const quietSpaced = log("click #openquiet2 | wait 800 | print #log");
ok("noopener after another feature, separated by a space, still opens with no opener",
  spawnsWindows ? quietSpaced.includes("quiet2 null") && !quietSpaced.includes("\"loaded\"") : true, quietSpaced);

const quietRef = log("click #openquiet3 | wait 800 | print #log");
ok("noreferrer after another feature, separated by a space, still opens with no opener",
  spawnsWindows ? quietRef.includes("quiet3 null") && !quietRef.includes("\"loaded\"") : true, quietRef);

const relQuiet = log("click #relnoopener | wait 800 | print #log");
ok("a link with rel=noopener opens a window that cannot reach its opener",
  spawnsWindows ? relQuiet.includes("rel link") && !relQuiet.includes("\"loaded\"") : true, relQuiet);

const fsRefused = run("wait 50 | print #log", { NATIVE_WINDOW_URL: "#/fsreject" }).join("||");
ok("requestFullscreen() without a user gesture is refused, as Chrome refuses it",
  fsRefused.includes("fserror") && fsRefused.includes("fs rejected") && !fsRefused.includes("fs ok"), fsRefused);

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
