// DOMParser: XML namespace scopes cost what a document declares, not a copy of everything in scope
// at every level, so a deep document that declares new prefixes as it nests stays linear in time
// and memory; and resolution answers Chrome's way for shadowed prefixes, the default namespace and
// an undeclared default.
//   npm test

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=320, height=200"></head><body>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const parser = new DOMParser();
function doc(text: string): any { return parser.parseFromString(text, "application/xml"); }

// A prefix resolved from an ancestor, and shadowed by a nearer declaration.
const outer = doc('<a:root xmlns:a="urn:outer"><a:child/><inner xmlns:a="urn:inner"><a:leaf/></inner></a:root>');
const kids = outer.documentElement.childNodes;
const child = kids[0] as any;
const inner = kids[1] as any;
const leaf = inner.childNodes[0] as any;
console.log("ancestor prefix=" + (child.namespaceURI === "urn:outer"));
console.log("shadowed prefix=" + (child.namespaceURI === "urn:outer" && leaf.namespaceURI === "urn:inner"));

// The default namespace, and an undeclared default on a descendant.
const def = doc('<root xmlns="urn:d"><child/><plain xmlns=""><grandchild/></plain></root>');
const defKids = def.documentElement.childNodes;
console.log("default namespace=" + (def.documentElement.namespaceURI === "urn:d" && (defKids[0] as any).namespaceURI === "urn:d"));
const plain = defKids[1] as any;
console.log("undeclared default=" + (plain.namespaceURI === null && (plain.childNodes[0] as any).namespaceURI === null));

// A prefix declared after the attribute that uses it in the same tag: the tag's declarations land
// first, so the attribute is in the namespace.
const lateAttr = doc('<a:root a:x="1" xmlns:a="urn:a"/>');
console.log("attribute namespace=" + (lateAttr.documentElement.getAttributeNS("urn:a", "x") === "1"));

// An undeclared prefix is not well-formed.
const bad = doc('<p:root/>');
console.log("undeclared prefix parsererror=" + (bad.documentElement.localName === "parsererror"));

// A deep document that declares eight new prefixes at every level: the scope at the deepest level
// holds about 32,000 bindings, and a copy-per-level parser holds tens of millions.
// root + LEVELS + leaf + the leaf's child is the deepest document the parser builds (4,096).
const LEVELS = 4093;
const PER_LEVEL = 8;
let src = "<root>";
for (let i = 0; i < LEVELS; i++) {
  src += "<e";
  for (let j = 0; j < PER_LEVEL; j++) src += ' xmlns:p' + i + '_' + j + '="urn:' + i + '-' + j + '"';
  src += ">";
}
src += '<leaf xmlns:last="urn:last"><last:x/></leaf>';
for (let i = 0; i < LEVELS; i++) src += "</e>";
src += "</root>";
const t0 = Date.now();
const deep = doc(src);
console.log("deep parse ms=" + (Date.now() - t0));
let depth = 0;
let at: any = deep.documentElement;
while (at !== null && at.childNodes.length > 0) { at = at.childNodes[0]; depth++; }
console.log("deep depth=" + (depth + 1));
// The walk ends on the innermost element, <last:x/>, whose prefix the leaf declared.
console.log("deep leaf namespace=" + (at.namespaceURI === "urn:last"));
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** Resident kilobytes of a process, or 0 when it has gone. */
function rssKb(pid: number): number {
  try {
    const status = readFileSync("/proc/" + pid + "/status", "utf8");
    const m = /VmRSS:\s+(\d+)\s+kB/.exec(status);
    return m === null ? 0 : Number(m[1]);
  } catch {
    return 0;
  }
}

/** Runs the app and returns its output and the peak resident memory of the process. */
async function run(exe: string): Promise<{ out: string; peakKb: number }> {
  const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
  delete env.NATIVE_SNAPSHOT;
  const child = spawn(exe, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  let peak = 0;
  const timer = setInterval(() => {
    if (child.pid === undefined) return;
    const kb = rssKb(child.pid);
    if (kb > peak) peak = kb;
  }, 50);
  const status = await new Promise<number | null>((resolve) => child.on("exit", (code: number | null) => resolve(code)));
  clearInterval(timer);
  if (status !== 0) throw new Error(`render failed with ${String(status)}\n${out}`);
  return { out, peakKb: peak };
}

const dir = mkdtempSync(join(tmpdir(), "native-domparser-namespaces-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = await new Promise<number | null>((resolve) => {
  const proc = spawn("node", ["compiler/cli.ts", "build", dir, "-o", exe], { stdio: "ignore" });
  proc.on("exit", (code: number | null) => resolve(code));
});
if (build !== 0) throw new Error(`build failed with ${String(build)}`);

const { out, peakKb } = await run(exe);
const mb = (kb: number): string => (kb / 1024).toFixed(1) + " MB";
const ms = /deep parse ms=(\d+)/.exec(out);
console.log(`deep parse peak ${mb(peakKb)}, time ${ms === null ? "?" : ms[1]} ms`);
check("a prefix resolves from an ancestor", out.includes("ancestor prefix=true"));
check("a nearer declaration shadows an outer one", out.includes("shadowed prefix=true"));
check("the default namespace reaches descendants", out.includes("default namespace=true"));
check("xmlns=\"\" undeclares the default namespace", out.includes("undeclared default=true"));
check("an attribute takes a prefix its own tag declares after it", out.includes("attribute namespace=true"));
check("an undeclared prefix gets the parsererror document", out.includes("undeclared prefix parsererror=true"));
check("a 4,096-level document that declares 8 prefixes per level parses", out.includes("deep parse ms=") && out.includes("deep depth=4096"));
check("the deepest prefix resolves", out.includes("deep leaf namespace=true"));
check("the deep parse stays linear in memory (peak under 512 MB)", peakKb < 512 * 1024, mb(peakKb));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
