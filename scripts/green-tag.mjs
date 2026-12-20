#!/usr/bin/env node
// Moves a branch's green tag to the commit of a passing full post-merge run: `green-next` from
// `.github/workflows/ci.yml`, `green-canary` from `.github/workflows/ci-canary.yml`.
//
// `green-next` names the newest commit on next whose whole CI suite passed: the commit a
// prerelease, a baseline or a pre-warmed image may cut from. `green-canary` names the newest
// commit on canary whose post-merge suite passed, and is the only promotion source for next. The
// tag is the only ref this writes; it never touches a branch, and the workflow grants the job
// `contents: write` for that one tag with GitHub Actions' own GITHUB_TOKEN.
//
// usage: node scripts/green-tag.mjs <commit-sha> --branch <next|canary> [--dry-run]
// environment: GITHUB_REPOSITORY (owner/repo), GH_TOKEN (set by the workflow's token)
import { execFileSync } from "node:child_process";

export const GREEN_TAG_BRANCHES = ["next", "canary"];

/** The tag a branch's passing full run moves, as `green-next`. */
export function tagName(branch) {
  if (!GREEN_TAG_BRANCHES.includes(branch)) throw new Error(`no green tag for branch ${JSON.stringify(branch)}`);
  return `green-${branch}`;
}

/** The API names a tag by the path below "refs/", and creates one by its full ref. */
export function tagPath(branch) {
  return `tags/${tagName(branch)}`;
}

export function tagRef(branch) {
  return `refs/${tagPath(branch)}`;
}

/** Kept for callers that imported the old name. */
export const GREEN_NEXT_TAG = "green-next";

/**
 * What moving the tag from `currentSha` to `nextSha` takes: create it, move it forward, leave it, or
 * stale when the tag already names a newer commit. `ancestor` says `nextSha` descends from
 * `currentSha`; a rerun of an older push passes an older commit and must never drag the tag back.
 */
export function tagAction(currentSha, nextSha, { ancestor = false } = {}) {
  if (typeof nextSha !== "string" || !/^[0-9a-f]{40}$/.test(nextSha))
    throw new Error(`green tag needs a full commit sha, got ${JSON.stringify(nextSha)}`);
  if (currentSha === nextSha) return "unchanged";
  if (typeof currentSha !== "string" || currentSha.length === 0) return "create";
  return ancestor ? "update" : "stale";
}

/** The REST request that performs `action` for `sha` in `repo`: a tag ref, and nothing else. */
export function tagRequest(action, repo, sha, branch) {
  if (!/^[^/]+\/[^/]+$/.test(repo)) throw new Error(`invalid repository ${JSON.stringify(repo)}`);
  const path = tagPath(branch);
  if (action === "create")
    return {
      method: "POST",
      path: `repos/${repo}/git/refs`,
      fields: { ref: `refs/${path}`, sha },
    };
  if (action === "update")
    return {
      method: "PATCH",
      path: `repos/${repo}/git/refs/${path}`,
      // `force` is a boolean in the API's request body; `gh api -F` sends it as one.
      fields: { sha, force: true },
    };
  throw new Error(`nothing to request for ${action}`);
}

/** The `gh api` arguments for a request: strings with `-f`, booleans and numbers with `-F`. */
export function ghArgs({ method, path, fields }) {
  const args = ["api", "--method", method, path];
  for (const [name, value] of Object.entries(fields))
    args.push(
      typeof value === "boolean" || typeof value === "number" ? "-F" : "-f",
      `${name}=${value}`,
    );
  return args;
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function git(args, cwd = process.cwd()) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Whether `ancestor` is an ancestor of `descendant` in the repository at `cwd`. */
export function isAncestor(ancestor, descendant, cwd = process.cwd()) {
  try {
    git(["merge-base", "--is-ancestor", ancestor, descendant], cwd);
    return true;
  } catch (error) {
    // 1 is "not an ancestor"; anything else is a missing object or a broken repository.
    if (error.status === 1) return false;
    throw error;
  }
}

/** Makes sure the commit is present locally: a rerun's checkout may not reach the tag's commit. */
function ensureCommit(sha) {
  try {
    git(["cat-file", "-e", `${sha}^{commit}`]);
  } catch {
    git(["fetch", "--no-tags", "--quiet", "origin", sha]);
  }
}

/** The commit the tag names now, or undefined when it does not exist yet. */
export function currentTagSha(repo, branch) {
  try {
    const ref = JSON.parse(gh(["api", `repos/${repo}/git/ref/${tagPath(branch)}`]));
    return ref?.object?.sha;
  } catch (error) {
    const text = `${error.stderr ?? ""}${error.message ?? ""}`;
    // A 404 is the first run: the tag is created below. Any other failure is real.
    if (/HTTP 404|Not Found/.test(text)) return undefined;
    throw error;
  }
}

/** Moves `branch`'s tag for the first commit in `argv`; `--branch` pairs in `argv` are ignored, so
 *  a wrapper can pass the branch itself. Throws for a bad sha or an invalid branch. */
export function runTag(argv, branch) {
  if (!GREEN_TAG_BRANCHES.includes(branch)) throw new Error(`no green tag for branch ${JSON.stringify(branch)}`);
  const rest = [];
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === "--branch") {
      at++;
      continue;
    }
    rest.push(argv[at]);
  }
  const [sha] = rest.filter((arg) => !arg.startsWith("--"));
  const dryRun = rest.includes("--dry-run");
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha))
    throw new Error(`green tag needs a full commit sha, got ${JSON.stringify(sha)}`);
  const name = tagName(branch);
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  // Reading the tag is read-only; a dry run still reports whether it would create or update.
  const current = currentTagSha(repo, branch);
  let ancestor = false;
  if (typeof current === "string" && current.length > 0 && current !== sha) {
    ensureCommit(current);
    ancestor = isAncestor(current, sha);
  }
  const action = tagAction(current, sha, { ancestor });
  if (action === "unchanged") {
    console.log(`${name} already names ${sha}`);
    return;
  }
  if (action === "stale") {
    console.log(
      `::notice::${name} already names a newer passing commit (${current}); leaving it rather than moving ` +
        `it back to ${sha}`,
    );
    return;
  }
  const request = tagRequest(action, repo, sha, branch);
  if (dryRun) {
    console.log(`${request.method} ${request.path} ${JSON.stringify(request.fields)}`);
    return;
  }
  gh([...ghArgs(request), "--silent"]);
  console.log(`${name} now names ${sha} (${action})`);
}

function main() {
  const argv = process.argv.slice(2);
  const branches = [];
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === "--branch") branches.push(argv[at + 1]);
  }
  const unique = [...new Set(branches)];
  if (unique.length !== 1 || !GREEN_TAG_BRANCHES.includes(unique[0])) {
    console.error("usage: node scripts/green-tag.mjs <commit-sha> --branch <next|canary> [--dry-run]");
    process.exit(2);
  }
  try {
    runTag(argv, unique[0]);
  } catch (error) {
    console.error(`green tag: ${error.message}`);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
