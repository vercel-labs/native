// The custom properties an element starts from (its parent's, less the registered ones that don't
// inherit, plus registered initial values) are made once per parent map and shared. Siblings and a
// subtree that sets nothing of its own read the same values as before, also after an inline change
// or a move once the bases are kept; an animated parent's value reaches its grandchildren, including
// after the run wrote the parent's map in place; and a registration made after the first style pass
// takes effect on the next one rather than serving the base made before it.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>custom-base-shared</title><style>
@property --tw-x { syntax: "*"; inherits: false; initial-value: init; }
@property --len { syntax: "<length>"; inherits: false; initial-value: 7px; }
@property --keep { syntax: "*"; inherits: true; initial-value: kept; }
:root { --theme: rgb(0, 0, 255); }
#p { --tw-x: set; --len: 3px; --plain: p; --keep: mine; }
#q { --len: red; }
@keyframes k { from { --plain: a; } to { --plain: b; } }
#anim { --plain: start; --tw-x: own; animation: k 100ms linear both; }
#lp { --late: parent; }
</style></head><body>
<div id="p">
  <span id="c1">c1</span><span id="c2">c2</span>
  <div><div id="mid"><div><i id="leaf">leaf</i></div></div></div>
</div>
<div id="q"><b id="qc">qc</b></div>
<div id="anim"><div id="am"><span id="ac">ac</span></div></div>
<div id="lp"><div><span id="lc">lc</span></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const names = ["--tw-x", "--len", "--keep", "--theme", "--plain", "--late"];
const dump = (id: string): string => {
  const cs = getComputedStyle(document.getElementById(id)!);
  return id + " " + names.map((n) => n + "=" + JSON.stringify(cs.getPropertyValue(n))).join(" ");
};
for (const id of ["p", "c1", "c2", "leaf", "q", "qc"]) console.log(dump(id));
console.log("frame0 " + dump("ac"));
// With the bases warm: an inline change on #p reaches the subtree, one on a node in between reaches
// only what is under it, and a node moved under #q starts from #q's values.
document.getElementById("p")!.style.setProperty("--plain", "p2");
console.log("inline " + dump("c1"));
document.getElementById("mid")!.style.setProperty("--plain", "m");
console.log("inline " + dump("leaf"));
console.log("inline " + dump("c2"));
document.getElementById("q")!.appendChild(document.getElementById("leaf")!);
console.log("moved " + dump("leaf"));
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    console.log("before " + dump("lc"));
    CSS.registerProperty({ name: "--late", syntax: "*", inherits: false, initialValue: "fresh" });
    console.log("after " + dump("lc"));
    console.log("after " + dump("lp"));
  });
});
// Once the 100 ms run has ended, its end value (filled forwards) is what #anim holds.
let first = -1;
const late = (time: number): void => {
  if (first < 0) first = time;
  if (time - first >= 150) {
    // The run writes #anim's map in place; restyling the node under it, which sets nothing of its
    // own, must start from the run's end value rather than a base kept from before.
    document.getElementById("am")!.className = "restyle";
    console.log("later " + dump("am"));
    console.log("later " + dump("ac"));
    return;
  }
  requestAnimationFrame(late);
};
requestAnimationFrame(late);
`;

const EXPECTED_LOG = [
  'p --tw-x="set" --len="3px" --keep="mine" --theme="rgb(0, 0, 255)" --plain="p" --late=""',
  // Siblings and a deep subtree with nothing of their own: the non-inheriting registrations are
  // back to their initial values, everything else is the parent's.
  'c1 --tw-x="init" --len="7px" --keep="mine" --theme="rgb(0, 0, 255)" --plain="p" --late=""',
  'c2 --tw-x="init" --len="7px" --keep="mine" --theme="rgb(0, 0, 255)" --plain="p" --late=""',
  'leaf --tw-x="init" --len="7px" --keep="mine" --theme="rgb(0, 0, 255)" --plain="p" --late=""',
  // A value outside the registered syntax leaves the property at its initial value.
  'q --tw-x="init" --len="7px" --keep="kept" --theme="rgb(0, 0, 255)" --plain="" --late=""',
  'qc --tw-x="init" --len="7px" --keep="kept" --theme="rgb(0, 0, 255)" --plain="" --late=""',
  // An animated parent's value reaches a grandchild that sets nothing.
  'frame0 ac --tw-x="init" --len="7px" --keep="kept" --theme="rgb(0, 0, 255)" --plain="a" --late=""',
  // With the bases warm: inline changes on #p and on a node in between, then a move under #q.
  'inline c1 --tw-x="init" --len="7px" --keep="mine" --theme="rgb(0, 0, 255)" --plain="p2" --late=""',
  'inline leaf --tw-x="init" --len="7px" --keep="mine" --theme="rgb(0, 0, 255)" --plain="m" --late=""',
  'inline c2 --tw-x="init" --len="7px" --keep="mine" --theme="rgb(0, 0, 255)" --plain="p2" --late=""',
  'moved leaf --tw-x="init" --len="7px" --keep="kept" --theme="rgb(0, 0, 255)" --plain="" --late=""',
  // Before the registration --late inherits; after it, it doesn't and starts from its initial value.
  'before lc --tw-x="init" --len="7px" --keep="kept" --theme="rgb(0, 0, 255)" --plain="" --late="parent"',
  'after lc --tw-x="init" --len="7px" --keep="kept" --theme="rgb(0, 0, 255)" --plain="" --late="fresh"',
  'after lp --tw-x="init" --len="7px" --keep="kept" --theme="rgb(0, 0, 255)" --plain="" --late="parent"',
  // After the run, the restyled node in between and the grandchild under it read its end value.
  'later am --tw-x="init" --len="7px" --keep="kept" --theme="rgb(0, 0, 255)" --plain="b" --late="fresh"',
  'later ac --tw-x="init" --len="7px" --keep="kept" --theme="rgb(0, 0, 255)" --plain="b" --late="fresh"',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `: ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-custom-base-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0|frame 30|frame 60|frame 90|frame 200|frame 300" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").filter((l) => l !== "");
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
if (got.length === EXPECTED_LOG.length) {
  for (let i = 0; i < got.length; i++) check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);
} else {
  check(`log lines (${EXPECTED_LOG.length})`, false, `got ${got.length}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
