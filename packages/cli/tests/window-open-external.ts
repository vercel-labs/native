// An address that isn't one of the app's own routes — http, https or mailto — is another site,
// which the system's browser (or mail client) opens: from a link with a target, and from
// window.open() during a user gesture. Outside a gesture the call is a blocked popup and answers
// null, and any other scheme is refused, as a browser refuses the navigation. Chrome is the
// reference: window.open() answers with the window's handle, or null under "noopener".
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; }
#open, #file, #script, #noopener, #noreferrer, #link, #plain {
  display: block; width: 400px; height: 36px;
}
#plain { position: absolute; top: 260px; }
</style></head><body>
<button id="open">open</button>
<button id="file">file</button>
<button id="script">script</button>
<button id="noopener">noopener</button>
<button id="noreferrer">noreferrer</button>
<a id="link" href="https://example.com/link" target="_blank">link</a>
<a id="plain" href="mailto:hello@example.com">mail</a>
<script type="module" src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function show(w: WindowProxy | null): string {
  return w === null ? "null" : "window closed=" + String(w.closed) + " name=[" + w.name + "]";
}
const atLoad = window.open("https://example.com/load");
console.log("load=" + show(atLoad));
document.getElementById("open")!.addEventListener("click", () => {
  console.log("open=" + show(window.open("https://example.com/open")));
});
document.getElementById("file")!.addEventListener("click", () => {
  console.log("file=" + show(window.open("file:///etc/passwd")));
});
document.getElementById("script")!.addEventListener("click", () => {
  console.log("script=" + show(window.open("javascript:void 0")));
});
document.getElementById("noopener")!.addEventListener("click", () => {
  console.log("noopener=" + show(window.open("https://example.com/noopener", "_blank", "noopener")));
});
document.getElementById("noreferrer")!.addEventListener("click", () => {
  console.log("noreferrer=" + show(window.open("https://example.com/noreferrer", "", "noreferrer")));
});
`;

const dir = mkdtempSync(join(tmpdir(), "native-window-open-external-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function run(steps: string): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: `frame 0 | ${steps}` };
  delete env.NATIVE_SNAPSHOT;
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// No gesture: the load-time call is a blocked popup and answers null, as Chrome's does.
const load = run("");
check("window.open() at load answers null", load.stdout.includes("load=null"), JSON.stringify(load.stdout));

// Every gesture-driven case on its own click, so each call has the gesture a real click gives.
const CLICKS = "click #open | click #file | click #script | click #noopener | click #noreferrer | click #link | click #plain";
const behavior = run(CLICKS);
check("a gesture opens an http address and answers with a handle",
  behavior.stdout.includes("open=window closed=false name=[]"), JSON.stringify(behavior.stdout));
check("another scheme answers null during a gesture",
  behavior.stdout.includes("file=null") && behavior.stdout.includes("script=null"), JSON.stringify(behavior.stdout));
check("noopener and noreferrer answer null",
  behavior.stdout.includes("noopener=null") && behavior.stdout.includes("noreferrer=null"),
  JSON.stringify(behavior.stdout));

// The records come last from the `external` step, one per line, in the order the calls were made:
// the opened window, the two noopener calls (which opened without a handle), and the two links.
const expected = [
  "https://example.com/open",
  "https://example.com/noopener",
  "https://example.com/noreferrer",
  "https://example.com/link",
  "mailto:hello@example.com",
];
const records = run(`${CLICKS} | external`);
check("the external step ran", records.status === 0, records.stderr);
const lines = records.stdout.trim().split("\n");
const tail = lines.slice(-expected.length);
check("the system was handed each address, in the order the page opened them",
  records.status === 0 && tail.join("\n") === expected.join("\n"), JSON.stringify(tail));
check("the refused schemes and the blocked load-time call were never recorded",
  !records.stdout.includes("file:///etc/passwd") && !records.stdout.includes("javascript:") &&
    !records.stdout.includes("https://example.com/load"),
  JSON.stringify(records.stdout));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
