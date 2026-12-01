#!/usr/bin/env node
// Kept for existing workflows and callers: green-next is green-tag.mjs on the next branch. The
// module keeps its old exports, and importing it does nothing.
//   node scripts/green-next.mjs <commit-sha> [--dry-run]
import {
  GREEN_TAG_BRANCHES,
  ghArgs,
  isAncestor,
  runTag,
  tagAction,
  tagPath,
  tagRef,
  tagRequest as tagRequestFor,
  currentTagSha as currentTagShaFor,
} from "./green-tag.mjs";

export { GREEN_TAG_BRANCHES, ghArgs, isAncestor, tagAction };

/** The old three-argument signature targets green-next when no branch is named. */
export function tagRequest(action, repo, sha, branch = "next") {
  return tagRequestFor(action, repo, sha, branch);
}
export const GREEN_NEXT_TAG = "green-next";
export const TAG_PATH = tagPath("next");
export const TAG_REF = tagRef("next");

/** The commit green-next names now, or undefined when it does not exist yet. */
export function currentTagSha(repo) {
  return currentTagShaFor(repo, "next");
}

function main() {
  const argv = process.argv.slice(2);
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] !== "--branch") continue;
    if (argv[at + 1] !== "next") {
      console.error(`green-next only moves green-next; got --branch ${String(argv[at + 1])}`);
      process.exit(2);
    }
  }
  try {
    runTag(argv, "next");
  } catch (error) {
    console.error(`green-next: ${error.message}`);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
