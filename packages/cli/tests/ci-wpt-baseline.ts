// Baseline artifact selection: only a successful run of the expected workflow, on the trusted
// branch, in this repository, with an unexpired artifact, may supply a WPT baseline.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "ci", "wpt-baseline.mjs");
const dir = mkdtempSync(join(tmpdir(), "native-wpt-baseline-"));

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const run = (overrides: object = {}): object => ({
  id: 1,
  event: "push",
  head_branch: "next",
  status: "completed",
  conclusion: "success",
  head_repository: { full_name: "o/r" },
  path: ".github/workflows/ci-next.yml",
  created_at: "2026-12-01T00:00:00Z",
  ...overrides,
});

const artifact = (overrides: object = {}): object => ({
  id: 10,
  name: "wpt-results-linux",
  expired: false,
  workflow_run: { id: 1 },
  ...overrides,
});

function select(runs: object[], artifacts: object[], extra: string[] = []): { status: number | null; stdout: string } {
  const runsFile = join(dir, `runs-${Math.random().toString(16).slice(2)}.json`);
  const artifactsFile = join(dir, `artifacts-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(runsFile, JSON.stringify({ workflow_runs: runs }));
  writeFileSync(artifactsFile, JSON.stringify({ artifacts }));
  const result = spawnSync(
    process.execPath,
    [SCRIPT, "--repo", "o/r", "--branch", "next", "--workflow", "ci-next.yml", "--prefix", "wpt-results-linux", "--name", "wpt-results-linux.json", "--runs-json", runsFile, "--artifacts-json", artifactsFile, "--select-only", ...extra],
    { encoding: "utf8" },
  );
  return { status: result.status, stdout: result.stdout };
}

check("a trusted push run is accepted", select([run()], [artifact()]).status === 0);
check("the newest trusted run wins", select([run({ id: 1 }), run({ id: 2, created_at: "2026-12-02T00:00:00Z" })], [artifact({ id: 20, workflow_run: { id: 2 } })]).stdout.includes('"id":20'));
check("a fork run is rejected", select([run({ head_repository: { full_name: "fork/r" } })], [artifact()]).status === 1);
check("a deleted fork run with a null head repository is rejected", select([run({ head_repository: null, repository: { full_name: "o/r" } })], [artifact()]).status === 1);
check("a pull_request run is rejected", select([run({ event: "pull_request" })], [artifact()]).status === 1);
check("a run on another branch is rejected", select([run({ head_branch: "canary" })], [artifact()]).status === 1);
check("a run of another workflow is rejected", select([run({ path: ".github/workflows/ci-pr.yml" })], [artifact()]).status === 1);
check("a path that merely ends with the workflow name is rejected", select([run({ path: "evil/ci-next.yml" })], [artifact()]).status === 1);
check("a failed run is rejected", select([run({ conclusion: "failure" })], [artifact()]).status === 1);
check("an expired artifact is rejected", select([run()], [artifact({ expired: true })]).status === 1);
check("an older trusted run is used when the newest artifact expired", select(
  [run({ id: 1 }), run({ id: 2, created_at: "2026-12-02T00:00:00Z" })],
  [artifact({ id: 10, workflow_run: { id: 1 } }), artifact({ id: 21, workflow_run: { id: 2 }, expired: true })],
).stdout.includes('"id":10'));
check("no run history bootstraps without a baseline", select([], []).status === 0);
check("the in-progress self run bootstraps without a baseline", select([run({ status: "in_progress", conclusion: null })], []).status === 0);
check("a cancelled-only history bootstraps without a baseline", select([run({ status: "completed", conclusion: "cancelled" })], []).status === 0);
check("an untrusted-only chrome baseline is optional", select([run({ event: "pull_request" })], [], ["--optional"]).status === 0);
check("an artifact from another run is rejected", select([run()], [artifact({ workflow_run: { id: 9 } })]).status === 1);
check("no trusted baseline fails closed", select([run({ head_repository: { full_name: "fork/r" } })], []).status === 1);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
