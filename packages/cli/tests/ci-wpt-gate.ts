// The WPT gate: a passing run stays green, a lost pass or a build failure turns it red, and a page
// Chrome itself fails is not a regression.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "ci", "wpt-gate.mjs");
const dir = mkdtempSync(join(tmpdir(), "native-wpt-gate-"));

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function write(name: string, results: object[]): string {
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify({ wpt: "pin", results }));
  return path;
}

function gate(files: string[], baseline?: string, chrome?: string, extra: string[] = []): { status: number; text: string } {
  const args = [SCRIPT, "--results", ...files, ...extra];
  if (baseline !== undefined) args.push("--native-baseline", baseline);
  if (chrome !== undefined) args.push("--chrome-baseline", chrome);
  const run = spawnSync(process.execPath, args, { encoding: "utf8" });
  return { status: run.status ?? 1, text: `${run.stdout}${run.stderr}` };
}

const pass = (path: string) => ({ path, kind: "reftest", status: "pass" });
const fail = (path: string) => ({ path, kind: "reftest", status: "fail", reason: "pixels differ" });
const error = (path: string, reason: string) => ({ path, kind: "reftest", status: "error", reason });

const baseline = write("baseline", [pass("a.html"), pass("b.html"), pass("c.html")]);
check("an unchanged run passes", gate([write("same", [pass("a.html"), pass("b.html")])], baseline).status === 0);

const lost = gate([write("lost", [pass("a.html"), fail("b.html")])], baseline);
check("a lost pass fails", lost.status === 1);
check("the summary names the lost page", lost.text.includes("b.html"));

const allSkip = gate([write("all-skip", [{ path: "a.html", kind: "reftest", status: "skip", reason: "unsupported" }])]);
check("a run with only skips fails closed", allSkip.status === 1, allSkip.text);
check("an explicitly empty selection may pass", gate([write("empty-ok", [])], undefined, undefined, ["--allow-empty"]).status === 0);

const missing = gate([write("missing-baseline", [pass("a.html")])], join(dir, "no-such-baseline.json"));
check("a named but missing baseline fails loudly", missing.status === 2 && missing.text.includes("does not exist"), `${missing.status} ${missing.text}`);

const skipped = gate([write("skipped", [pass("a.html"), { path: "b.html", kind: "reftest", status: "skip", reason: "unsupported" }])], baseline);
check("a pass that became a skip fails", skipped.status === 1);

const blank = gate([write("blank", [])], baseline);
check("an empty result fails closed", blank.status === 1);

const absent = gate([write("absent", [pass("a.html"), error("new.html", "script threw")])], baseline);
check("an error on a page absent from the baseline fails", absent.status === 1);

const chrome = write("chrome", [fail("b.html")]);
check("a page Chrome fails is ignored", gate([write("chrome-now", [pass("a.html"), fail("b.html")])], baseline, chrome).status === 0);

const built = gate([write("built", [pass("a.html"), error("b.html", "ERROR scriptc build failed")])], baseline);
check("a build failure fails", built.status === 1);
check("the summary names the build failure", built.text.toLowerCase().includes("build"));

const many = Array.from({ length: 100 }, (_, at) => pass(`p${at}.html`));
many[0] = error("p0.html", "script threw");
check("an error rate over the cap fails", gate([write("rate", many)], write("rate-baseline", many.map((r) => pass(String(r.path))))).status === 1);

const merged = join(dir, "merged.json");
const run = spawnSync(process.execPath, [SCRIPT, "--results", write("s1", [pass("a.html")]), write("s2", [pass("b.html")]), "--out", merged], { encoding: "utf8" });
check("shards merge", run.status === 0 && JSON.parse(readFileSync(merged, "utf8")).results.length === 2);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
