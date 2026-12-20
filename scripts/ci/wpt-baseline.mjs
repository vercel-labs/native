// Selects the WPT baseline artifact from a trusted workflow run. An artifact's name is not proof of
// where it came from: a pull request from a fork can upload one with the same name. A baseline is
// taken only from a successful push (or schedule/workflow_dispatch) run of the expected workflow,
// on the trusted branch, whose head repository is this repository, and only from an unexpired
// artifact of that run. Trusted runs are walked newest-first, so an expired artifact on the newest
// run does not hide an older usable one.
//
// With no run history at all the command continues without a baseline: the gate then runs with no
// exemptions (every failure counts) and the trusted push publishes the first baseline. If runs
// exist but none is trusted, it exits 1 rather than falling back. --optional exits 0 when no trusted
// artifact exists at all (for a baseline no workflow produces yet); untrusted artifacts are still
// never used.
//
//   node scripts/ci/wpt-baseline.mjs --repo o/r --branch next --workflow ci-next.yml \
//     --prefix wpt-results-linux --name wpt-results-linux.json --out DIR [--optional]
//
// Fixture mode, for tests: --runs-json FILE --artifacts-json FILE --select-only
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const TRUSTED_EVENTS = new Set(["push", "schedule", "workflow_dispatch"]);

/** Whether a run is the trusted producer of a baseline for `branch`. */
export function trustedRun(run, { repository, branch, workflow }) {
  if (run === null || typeof run !== "object") return false;
  if (!TRUSTED_EVENTS.has(run.event)) return false;
  if (run.head_branch !== branch) return false;
  if (run.status !== "completed" || run.conclusion !== "success") return false;
  // A deleted fork reports a null head_repository; only the actual head repository counts.
  if (run.head_repository?.full_name !== repository) return false;
  // The path must be this repository's workflow, not any path that ends with its name.
  const expected = workflow.includes("/") ? workflow : `.github/workflows/${workflow}`;
  if (run.path !== expected) return false;
  return true;
}

/** The trusted runs, newest first. */
export function trustedRuns(runs, options) {
  return (runs ?? [])
    .filter((run) => trustedRun(run, options))
    .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
}

/** The unexpired artifact of `runId` whose name starts with `prefix`, or null. */
export function selectArtifact(artifacts, { runId, prefix }) {
  return (artifacts ?? []).find((artifact) => {
    if (artifact.workflow_run !== undefined && artifact.workflow_run?.id !== runId) return false;
    if (typeof artifact.name !== "string" || !artifact.name.startsWith(prefix)) return false;
    if (artifact.expired !== false) return false;
    return true;
  }) ?? null;
}

function gh(args) {
  return execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function ghBinary(args) {
  return execFileSync("gh", ["api", ...args], { maxBuffer: 256 * 1024 * 1024 });
}

function usage(message) {
  console.error(message);
  process.exit(2);
}

function main() {
  const argv = process.argv.slice(2);
  const value = (name) => {
    const at = argv.indexOf(name);
    return at < 0 ? undefined : argv[at + 1];
  };
  const repo = value("--repo");
  const branch = value("--branch");
  const workflow = value("--workflow");
  const prefix = value("--prefix");
  const name = value("--name");
  if (repo === undefined || branch === undefined || workflow === undefined || prefix === undefined)
    usage("usage: wpt-baseline.mjs --repo o/r --branch BRANCH --workflow FILE --prefix PREFIX [--name FILE] --out DIR [--optional]");

  const fixtures = value("--artifacts-json") === undefined
    ? undefined
    : (() => { const data = JSON.parse(readFileSync(value("--artifacts-json"), "utf8")); return data.artifacts ?? data; })();
  const runsJson = value("--runs-json");
  const selectOnly = argv.includes("--select-only");
  const optional = argv.includes("--optional");
  const runs = runsJson !== undefined
    ? (() => { const data = JSON.parse(readFileSync(runsJson, "utf8")); return data.workflow_runs ?? data; })()
    : (() => {
        try {
          return JSON.parse(gh([`repos/${repo}/actions/workflows/${workflow}/runs?branch=${branch}&status=completed&per_page=50`])).workflow_runs ?? [];
        } catch (error) {
          const text = `${error.stderr ?? ""}${error.message ?? ""}`;
          // The workflow file may not exist on this branch yet: that is no run history, which
          // bootstraps without a baseline rather than failing the job.
          if (/HTTP 404|Not Found/.test(text)) return [];
          throw error;
        }
      })();
  const completed = runs.filter((r) => r !== null && typeof r === "object" && r.status === "completed" && r.conclusion !== "cancelled");
  const candidates = trustedRuns(runs, { repository: repo, branch, workflow });
  if (candidates.length === 0) {
    if (completed.length === 0) {
      console.log(`wpt-baseline: no ${workflow} run on ${branch} yet; continuing without a baseline`);
      return;
    }
    if (optional) {
      console.log(`wpt-baseline: no trusted ${prefix} baseline; continuing without it`);
      return;
    }
    console.error(`wpt-baseline: ${completed.length} completed run(s) exist but none is a trusted ${workflow} run on ${branch} in ${repo}`);
    process.exit(1);
  }

  let run;
  let artifact;
  for (const candidate of candidates) {
    const artifacts = fixtures ?? JSON.parse(gh([`repos/${repo}/actions/runs/${candidate.id}/artifacts?per_page=100`])).artifacts ?? [];
    const found = selectArtifact(artifacts, { runId: candidate.id, prefix });
    if (found !== null) {
      run = candidate;
      artifact = found;
      break;
    }
  }
  if (run === undefined) {
    if (optional) {
      console.log(`wpt-baseline: no trusted unexpired ${prefix} artifact; continuing without it`);
      return;
    }
    console.error(`wpt-baseline: no trusted run has an unexpired ${prefix} artifact`);
    process.exit(1);
  }
  if (selectOnly) {
    console.log(JSON.stringify({ run: { id: run.id, head_branch: run.head_branch, event: run.event, path: run.path }, artifact: { id: artifact.id, name: artifact.name, expired: artifact.expired } }));
    return;
  }

  const out = value("--out");
  if (out === undefined) usage("--out is required unless --select-only");
  mkdirSync(out, { recursive: true });
  const zip = join(out, `${prefix}.zip`);
  writeFileSync(zip, ghBinary([`repos/${repo}/actions/artifacts/${artifact.id}/zip`]));
  execFileSync("unzip", ["-q", "-o", zip, "-d", out], { encoding: "utf8" });
  if (name !== undefined) {
    const target = join(out, name);
    if (!existsSync(target)) {
      console.error(`wpt-baseline: artifact ${artifact.name} did not contain ${name}`);
      process.exit(1);
    }
    console.log(target);
  } else {
    console.log(out);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
