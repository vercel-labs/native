// The canary workflow runs one validation at a time, and a running validation is never killed by
// the next push: without cancel-in-progress GitHub keeps the running run plus the latest pending
// run, so a merge that lands mid-run waits and the run before it still reports. The group is
// scoped to the ref, so a manual dispatch from another branch cannot displace canary's pending
// run. A later edit that turns cancel-in-progress back on, or drops the ref from the group, must
// fail here instead of quietly eating validation runs; see the run history in the workflow.
//   npm test

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const workflow = readFileSync(join(ROOT, ".github/workflows/ci-canary.yml"), "utf8");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// The workflow-level block is the one at column zero: job-level `concurrency:` keys are indented.
const lines = workflow.split("\n");
const starts = lines.reduce<number[]>((out, line, at) => (line === "concurrency:" ? [...out, at] : out), []);
check("the workflow sets one top-level concurrency group", starts.length === 1, `${starts.length} found`);

const block: string[] = [];
if (starts.length === 1) {
  for (let at = starts[0] + 1; at < lines.length; at++) {
    const line = lines[at];
    if (line !== "" && !/^\s/.test(line)) break;
    if (line.trim() !== "") block.push(line.trim());
  }
}
check("the group is scoped to the ref", block.includes("group: ci-canary-${{ github.ref }}"), block.join(" | "));
check("a running validation is not cancelled by the next push", block.includes("cancel-in-progress: false"),
  block.join(" | "));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
