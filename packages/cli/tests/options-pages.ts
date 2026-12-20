// A page's live options collections die with the page: a runner runs many pages in one process,
// and a registry that keeps a page's selects makes the next page's mutations refresh them. The row
// puts a large select in one page and times a second page's mutations: if the first page's list is
// still in the registry, every mutation of the second page refills it.
//   npm test

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "native-options-pages-"));
mkdirSync(join(root, "resources"));
for (const dir of ["small", "big"]) mkdirSync(join(root, "pages", dir), { recursive: true });
for (const name of ["testharness.js", "testharnessreport.js"]) writeFileSync(join(root, "resources", name), "");

const HARNESS = `<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>`;

/** A page whose select carries `count` options in its markup, and which reports they are there. */
function selectPage(dir: string, name: string, count: number): void {
  let options = "";
  for (let i = 0; i < count; i++) options += "<option>option " + i + "</option>";
  writeFileSync(join(root, "pages", dir, name + ".html"), `<!doctype html>
<title>${name}</title>
${HARNESS}
<select id="s">${options}</select>
<script>
var s = document.getElementById("s") as HTMLSelectElement;
test(function () { assert_equals(s.options.length, ${count}); }, "${name} has its options");
</script>`);
}

/** A page that mutates its own small select many times and reports how long that took. */
function mutatePage(dir: string): void {
  writeFileSync(join(root, "pages", dir, "b-mutate.html"), `<!doctype html>
<title>mutate</title>
${HARNESS}
<select id="s"><option>one</option><option>two</option></select>
<script>
var s = document.getElementById("s") as HTMLSelectElement;
var o = document.createElement("option");
o.textContent = "extra";
var t0 = Date.now();
for (var i = 0; i < 3000; i++) {
  s.appendChild(o);
  s.removeChild(o);
}
var ms = Date.now() - t0;
test(function () { assert_true(ms < 1000, "3000 mutations took " + ms + " ms"); }, "mutations stay cheap");
test(function () { assert_equals(s.options.length, 2); }, "mutations leave the select with its options");
</script>`);
}

selectPage("small", "a-first", 2);
selectPage("big", "a-first", 40000);
mutatePage("small");
mutatePage("big");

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

/** Runs the batch in `dir` and returns the runner's output, peak resident memory and results. */
async function runBatch(dir: string): Promise<{ out: string; peakKb: number; results: { path: string; status: string; reason?: string }[] }> {
  const out = join(root, "results-" + dir + ".json");
  const child = spawn("node", ["compiler/cli.ts", "wpt", "run", "pages/" + dir, "--jobs", "1", "--batch", "20", "--out", out], {
    env: { ...process.env, NATIVE_WPT: root },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout?.on("data", (chunk: Buffer) => { text += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { text += chunk.toString(); });
  let peak = 0;
  const timer = setInterval(() => {
    if (child.pid === undefined) return;
    const kb = rssKb(child.pid);
    if (kb > peak) peak = kb;
  }, 100);
  const status = await new Promise<number | null>((resolve) => child.on("exit", (code: number | null) => resolve(code)));
  clearInterval(timer);
  if (status !== 0) throw new Error(`wpt run failed with ${String(status)}\n${text}`);
  const results = (JSON.parse(readFileSync(out, "utf8")) as { results: { path: string; status: string; reason?: string }[] }).results;
  return { out: text, peakKb: peak, results };
}

const small = await runBatch("small");
const big = await runBatch("big");
const mutateOf = (r: { results: { path: string; status: string; reason?: string }[] }, dir: string): { status: string; reason?: string } => {
  const page = r.results.find((x) => x.path === "pages/" + dir + "/b-mutate.html");
  return page === undefined ? { status: "missing" } : page;
};
const smallMutate = mutateOf(small, "small");
const bigMutate = mutateOf(big, "big");
console.log(`mutate page with a 2-option first page: ${smallMutate.status}${smallMutate.reason === undefined ? "" : " (" + smallMutate.reason + ")"}`);
console.log(`mutate page with a 40,000-option first page: ${bigMutate.status}${bigMutate.reason === undefined ? "" : " (" + bigMutate.reason + ")"}`);
console.log(`peak RSS: small batch ${(small.peakKb / 1024).toFixed(1)} MB, big batch ${(big.peakKb / 1024).toFixed(1)} MB`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

check("the mutation page runs with a small first page", smallMutate.status === "pass", smallMutate.status + (smallMutate.reason === undefined ? "" : " — " + smallMutate.reason));
// The previous page's list is not in the registry: 3,000 mutations of the next page's own select
// cost the same after a 40,000-option page as after a 2-option one.
check("a previous page's select is not refreshed on the next page's mutations", bigMutate.status === "pass",
  bigMutate.status + (bigMutate.reason === undefined ? "" : " — " + bigMutate.reason));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
