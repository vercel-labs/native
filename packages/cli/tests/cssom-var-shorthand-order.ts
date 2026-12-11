// A CSSOM write of a longhand has to stay after a shorthand that covers it, or the shorthand's
// var() expansion puts the old value back. The order rules here are the ones Chrome 158 shows for
// the same sequences, and so are the priority and CSS-wide keyword rules.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>cssom-var-shorthand-order</title><style>
:root { --m: 8px; --t: 4px; }
</style></head><body>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const mk = (): HTMLElement => { const el = document.createElement("div"); document.body.appendChild(el); return el; };
const margins = (el: HTMLElement): string => {
  const cs = getComputedStyle(el);
  return cs.marginTop + " " + cs.marginLeft;
};

// A normal longhand before a var() shorthand is replaced by the shorthand.
const a = mk();
a.style.cssText = "margin-top: 10px; margin: var(--m)";
log("a " + margins(a) + " " + JSON.stringify(a.style.cssText));

// A write after the parse lands after the shorthand, so it is not undone.
a.style.marginTop = "20px";
log("a-write " + margins(a));

// An important longhand survives the shorthand.
const b = mk();
b.style.cssText = "margin-top: 10px !important; margin: var(--m)";
log("b " + margins(b));
b.style.marginTop = "20px";
log("b-write " + margins(b));

// Three CSSOM writes: longhand, shorthand, longhand.
const c = mk();
c.style.marginTop = "10px";
c.style.margin = "8px";
c.style.marginTop = "20px";
log("c " + margins(c));

// A scripted shorthand write replaces the important longhand it covers, priority included.
const d = mk();
d.style.marginTop = "10px";
d.style.setProperty("margin-top", "10px", "important");
d.style.margin = "8px";
log("d " + margins(d) + " " + JSON.stringify(d.style.getPropertyPriority("margin-top")));

const e = mk();
e.style.marginTop = "10px";
e.style.setProperty("margin-top", "10px", "important");
e.style.margin = "var(--m)";
log("e " + margins(e) + " " + JSON.stringify(e.style.getPropertyPriority("margin-top")));

const f = mk();
f.style.marginTop = "10px";
f.style.setProperty("margin-top", "10px", "important");
f.style.setProperty("margin", "8px", "important");
log("f " + margins(f) + " " + JSON.stringify(f.style.getPropertyPriority("margin-top")));

// A shorthand carries the priority of every longhand it covers, so it is important only when
// each of them is written and each at important; one important longhand is no important
// shorthand, and a longhand the shorthand never wrote leaves it without one.
const g = mk();
g.style.margin = "8px";
g.style.setProperty("margin-top", "10px", "important");
log("g " + JSON.stringify([g.style.getPropertyPriority("margin"),
  g.style.getPropertyPriority("margin-top"), g.style.margin]));

const h = mk();
h.style.setProperty("margin-top", "10px", "important");
log("h " + JSON.stringify([h.style.getPropertyPriority("margin"), h.style.getPropertyPriority("margin-top")]));

const i = mk();
i.style.setProperty("margin", "8px", "important");
log("i " + JSON.stringify(i.style.getPropertyPriority("margin")));

// A var() shorthand answers for its longhands from its own declaration.
const j = mk();
j.style.setProperty("margin", "var(--m)", "important");
j.style.setProperty("margin-top", "2px", "important");
log("j " + JSON.stringify(j.style.getPropertyPriority("margin")));

// A CSS-wide keyword replaces a var() shorthand, priority included: the old declaration is gone,
// so the keyword is the computed margin and reads back.
const k = mk();
k.style.setProperty("margin", "var(--m)", "important");
k.style.setProperty("margin", "initial");
log("k " + margins(k) + " " + JSON.stringify(k.style.cssText) + " " +
  JSON.stringify(k.style.getPropertyValue("margin")));

// A parsed block keeps an important var() shorthand that a later keyword only covers at the
// default priority, as it keeps an important longhand.
const l = mk();
l.style.cssText = "margin: var(--m) !important; margin: initial";
log("l " + margins(l) + " " + JSON.stringify(l.style.getPropertyValue("margin")));

// An important declaration wins over a normal one wherever it sits, so the shorthand it covers is
// important even when a var() longhand it covers comes first.
const m = mk();
m.style.cssText = "margin-top: var(--t); margin: var(--m) !important";
log("m " + JSON.stringify([m.style.getPropertyPriority("margin"),
  m.style.getPropertyPriority("margin-top"), margins(m)]));

// Writing a shorthand sets every longhand it covers, priority included, so the no-op shortcut
// can't answer for a shorthand whose longhands disagree: it would leave a stale priority behind.
const n = mk();
n.style.setProperty("margin", "8px");
n.style.setProperty("margin-top", "8px", "important");
n.style.setProperty("margin", "8px");
log("n " + JSON.stringify([n.style.getPropertyPriority("margin-top"),
  n.style.getPropertyPriority("margin"), margins(n)]));

const o = mk();
o.style.setProperty("margin", "8px", "important");
o.style.setProperty("margin-top", "8px");
o.style.setProperty("margin", "8px");
log("o " + JSON.stringify([o.style.getPropertyPriority("margin-right"),
  o.style.getPropertyPriority("margin"), margins(o)]));

// An important CSS-wide keyword replaces an important var() shorthand too.
const p = mk();
p.style.cssText = "margin: var(--m) !important; margin: initial !important";
log("p " + margins(p) + " " + JSON.stringify(p.style.getPropertyValue("margin")));

// In a parsed block an important declaration beats a normal one that follows it, however the
// CSS-wide keyword spread it: the keyword's important longhands stay, and a later normal
// longhand cannot read back over an important one.
const r = mk();
r.style.cssText = "margin: initial !important; margin-top: 20px";
log("r " + margins(r) + " " + JSON.stringify(r.style.marginTop));

const s = mk();
s.style.cssText = "margin-top: 10px !important; margin: initial";
log("s " + margins(s) + " " + JSON.stringify(s.style.marginTop));

// font-synthesis keeps a slot of its own, but it is a shorthand: the kinds it writes decide.
const q = mk();
q.style.setProperty("font-synthesis", "weight", "important");
q.style.setProperty("font-synthesis-style", "none");
log("q " + JSON.stringify([q.style.getPropertyPriority("font-synthesis"),
  q.style.getPropertyPriority("font-synthesis-style")]));
`;

const EXPECTED_LOG = [
  // Chrome: cssText "margin: var(--m);", top and left 8px.
  'a 8px 8px "margin: var(--m);"',
  "a-write 20px 8px",
  "b 10px 8px",
  "b-write 20px 8px",
  "c 20px 8px",
  // Chrome: one normal shorthand, computed 8px on every side, no priority left.
  'd 8px 8px ""',
  'e 8px 8px ""',
  // An important shorthand write keeps its own priority.
  'f 8px 8px "important"',
  // A shorthand is important only when every longhand it covers is important; with the longhands
  // at mixed priorities it has no value to serialize.
  'g ["","important",""]',
  'h ["","important"]',
  'i "important"',
  'j "important"',
  // The keyword replaces the important var() shorthand instead of leaving it to win the cascade.
  'k 0px 0px "margin: initial;" "initial"',
  // In a parsed block the important declaration still wins.
  'l 8px 8px "var(--m)"',
  // An important declaration wins over a normal one wherever it sits.
  'm ["important","important","8px 8px"]',
  // A shorthand write replaces its longhands' priorities instead of taking the no-op shortcut.
  'n ["","","8px 8px"]',
  'o ["","","8px 8px"]',
  // An important keyword replaces an important var() shorthand.
  'p 0px 0px "initial"',
  // A parsed block keeps the important declaration whichever order the two are written in.
  'r 0px 0px "initial"',
  's 10px 0px "10px"',
  // A shorthand with a slot of its own answers from the longhands it writes.
  'q ["",""]',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-cssom-order-"));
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
