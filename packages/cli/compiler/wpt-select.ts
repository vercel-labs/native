// Selects the pages a WPT run covers when a CI job runs one slice of the suite: `--shard i/n`
// splits the runnable pages of every selected directory across n jobs, and `--smoke <fraction>`
// keeps a deterministic sample of each directory so a post-merge run can cover all of them in a
// fraction of the time. Both selections are pure, so a test can pin them without a WPT checkout.
//
// The rules follow the CI design: shards take the sorted pages round-robin, and smoke takes at
// least fifteen pages per directory (or all of them when a directory has fewer) with the rest
// chosen by the SHA-256 of the page's path, so every run picks the same pages.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

/** `--shard i/n`, with `index` zero-based. */
export interface Shard {
  index: number;
  count: number;
}

/** A run with no `--shard` covers everything. */
export const WHOLE: Shard = { index: 0, count: 1 };

/** Parses `--shard i/n`, as `1/4`. Throws a message fit for a command line. */
export function parseShard(spec: string | undefined): Shard {
  if (spec === undefined) return WHOLE;
  const match = /^(\d+)\/(\d+)$/.exec(spec);
  if (match === null) throw new Error(`--shard takes <index>/<count>, as 1/4; got ${JSON.stringify(spec)}`);
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (!Number.isInteger(count) || count < 1) throw new Error(`--shard needs a count of at least 1; got ${count}`);
  if (!Number.isInteger(index) || index < 1 || index > count)
    throw new Error(`--shard index ${index} is outside 1..${count}`);
  return { index: index - 1, count };
}

/** Parses `--smoke <fraction>`, as `0.2`. Null means no smoke sample. */
export function parseSmoke(spec: string | undefined): number | null {
  if (spec === undefined) return null;
  const fraction = Number(spec);
  if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1)
    throw new Error(`--smoke takes a fraction above 0 and at most 1, as 0.2; got ${JSON.stringify(spec)}`);
  return fraction;
}

/**
 * The pages the base branch's committed results mark `skip`. A pull-request smoke sample leaves
 * them out: they were never expected to run on this platform, and running one can error for
 * reasons the pull request cannot affect. The list comes from the base commit, never the pull
 * request's tree; a missing or empty base answers nothing, and the sample then includes them as
 * before.
 */
export function baseSkipPages(baseRef: string | undefined, cwd = process.cwd()): Set<string> {
  if (typeof baseRef !== "string" || baseRef === "" || baseRef.startsWith("-")) return new Set();
  if (spawnSync("git", ["check-ref-format", "--branch", baseRef]).status !== 0) return new Set();
  const git = (args: string[]): string | null => {
    const run = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return run.status === 0 && run.error === undefined ? run.stdout : null;
  };
  const rev = `origin/${baseRef}`;
  if (git(["rev-parse", "--verify", "--quiet", rev]) === null) return new Set();
  const out = git(["show", `${rev}:packages/cli/wpt/results.json`]);
  if (out === null || out.trim() === "") return new Set();
  try {
    const data = JSON.parse(out);
    const results = Array.isArray(data) ? data : data.results;
    if (!Array.isArray(results)) return new Set();
    return new Set(
      results
        .filter((result) => result?.status === "skip" && typeof result.path === "string")
        .map((result) => result.path as string),
    );
  } catch {
    return new Set();
  }
}

/** The longest configured directory that holds `path`, else the path's own directory. */
export function directoryOf(path: string, directories: readonly string[]): string {
  let best = "";
  for (const directory of directories) {
    if ((path === directory || path.startsWith(`${directory}/`)) && directory.length > best.length) best = directory;
  }
  if (best !== "") return best;
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function byPath<T>(pathOf: (item: T) => string): (a: T, b: T) => number {
  return (a, b) => {
    const pa = pathOf(a);
    const pb = pathOf(b);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  };
}

/** Whether a results entry belongs in a shard's report: selected runnable pages, plus every
 *  non-runnable verdict (skip, error, crash). A page that used to pass and became unsupported is a
 *  skip, and dropping it would let the regression checker pass a real regression. */
export function keepResult(path: string, status: string, selectedRunnable: ReadonlySet<string>): boolean {
  return selectedRunnable.has(path) || status === "error" || status === "crash" || status === "skip";
}

/** The pages of one shard: the sorted list taken round-robin, so even one directory splits evenly. */
export function shardPages<T>(items: readonly T[], pathOf: (item: T) => string, shard: Shard): T[] {
  if (shard.count === 1) return [...items].sort(byPath(pathOf));
  return [...items].sort(byPath(pathOf)).filter((_, at) => at % shard.count === shard.index);
}

/**
 * A deterministic sample of each configured directory: at least `minimum` pages, else
 * `ceil(fraction * pages)`, chosen by the SHA-256 of the page's path. A directory with no more
 * pages than the minimum keeps all of them, so a small suite is never sampled away.
 */
export function smokePages<T>(
  items: readonly T[],
  pathOf: (item: T) => string,
  directories: readonly string[],
  fraction: number,
  minimum = 15,
): T[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const directory = directoryOf(pathOf(item), directories);
    const group = groups.get(directory);
    if (group === undefined) groups.set(directory, [item]);
    else group.push(item);
  }
  const selected: T[] = [];
  for (const directory of [...groups.keys()].sort()) {
    const group = groups.get(directory)!;
    const keep = Math.min(group.length, Math.max(minimum, Math.ceil(group.length * fraction)));
    if (keep >= group.length) {
      selected.push(...group);
      continue;
    }
    const ranked = [...group].sort((a, b) => {
      const ha = createHash("sha256").update(pathOf(a)).digest("hex");
      const hb = createHash("sha256").update(pathOf(b)).digest("hex");
      return ha < hb ? -1 : ha > hb ? 1 : 0;
    });
    selected.push(...ranked.slice(0, keep));
  }
  return selected.sort(byPath(pathOf));
}
