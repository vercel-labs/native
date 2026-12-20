#!/usr/bin/env node
// Lists the test files that failed and then passed on a rerun of the same tree: a run with a second
// attempt whose job failed on attempt 1 and succeeded on the latest attempt. Samples the newest
// runs instead of crawling the history and reads attempt 1's log. Read-only; needs `gh`.
//
//   node scripts/ci/ci-flakes.mjs [--pages N] [--repo owner/name] [--workflow ci.yml]
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadQuarantine, quarantineEntry } from "./ci-quarantine.mjs";

/** The files the suite reported as failed: `# name.ts FAILED (exit 1, 2.3s)`. */
export function failedFiles(log) {
  const text = log.replaceAll(String.fromCharCode(27), "").replace(/\[[0-9;]*m/g, "");
  const found = new Set();
  for (const line of text.split("\n")) {
    const match = /^(?:\d{4}-\d\d-\d\dT\S+\s+)?# (\S+\.ts) FAILED/.exec(line);
    if (match !== null) found.add(match[1]);
  }
  return [...found];
}

function gh(path, repo) {
  return execFileSync("gh", ["api", "--allow-escape-sequences", `repos/${repo}/${path}`], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

function jobs(path, repo) {
  const all = [];
  for (let page = 1; ; page++) {
    const { jobs: batch } = JSON.parse(gh(`${path}${path.includes("?") ? "&" : "?"}per_page=50&page=${page}`, repo));
    all.push(...batch);
    if (batch.length < 50) return all;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback) => {
    const at = process.argv.indexOf(name);
    return at === -1 ? fallback : process.argv[at + 1];
  };
  const repo = arg("--repo", "vercel-labs/native");
  const workflow = arg("--workflow", "ci.yml");
  const pages = Number(arg("--pages", "1"));
  const entries = loadQuarantine();
  const flakes = new Map();
  let reruns = 0;
  for (let page = 1; page <= pages; page++) {
    const { workflow_runs: runs } = JSON.parse(gh(`actions/workflows/${workflow}/runs?per_page=100&page=${page}`, repo));
    for (const run of runs.filter((candidate) => candidate.run_attempt > 1)) {
      reruns++;
      const latest = new Map(jobs(`actions/runs/${run.id}/jobs?filter=latest`, repo).map((job) => [job.name, job.conclusion]));
      for (const job of jobs(`actions/runs/${run.id}/attempts/1/jobs`, repo)) {
        if (job.conclusion !== "failure" || latest.get(job.name) !== "success") continue;
        for (const file of failedFiles(gh(`actions/jobs/${job.id}/logs`, repo))) {
          const flake = flakes.get(file) ?? { file, seen: [] };
          flake.seen.push(`run ${run.id} job ${job.id} ${job.name} (${run.created_at.slice(0, 10)})`);
          flakes.set(file, flake);
        }
      }
    }
  }
  console.log(`${reruns} reruns in the newest ${pages * 100} runs; files that failed, then passed on a rerun:`);
  for (const flake of [...flakes.values()].sort((a, b) => b.seen.length - a.seen.length)) {
    const entry = quarantineEntry({ path: flake.file }, entries);
    console.log(`${flake.seen.length}x ${flake.file}${entry ? ` [quarantined until ${entry.expires}]` : ""}`);
    for (const seen of flake.seen) console.log(`    ${seen}`);
  }
}
