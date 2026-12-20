// The time-boxed flake quarantine. A test that failed and then passed on a rerun of the same tree
// may be listed for at most fourteen days, with an owner, a reason, the date it was added, an
// expiry and the run that shows it. A quarantined test still runs; a shard whose only failures are
// quarantined tests passes with a warning, and an entry past its expiry fails the checks job.
//
//   node scripts/ci/ci-quarantine.mjs --check [--file packages/cli/tests/flaky-quarantine.json]
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_QUARANTINE = fileURLToPath(new URL("../../packages/cli/tests/flaky-quarantine.json", import.meta.url));

/** Today's date as YYYY-MM-DD (UTC), the form of an entry's `expires`. */
export function today(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/** Every entry, after checking the fields a gate relies on. */
export function loadQuarantine(path = DEFAULT_QUARANTINE) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  const entries = Array.isArray(data) ? data : data.entries;
  if (!Array.isArray(entries)) throw new Error(`${path} has no entries array`);
  for (const entry of entries) {
    for (const field of ["test", "path", "owner", "reason", "added", "expires", "evidence"]) {
      if (typeof entry[field] !== "string" || entry[field] === "")
        throw new Error(`${path}: entry ${JSON.stringify(entry.test)} is missing ${field}`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.expires)) throw new Error(`${path}: bad expiry ${entry.expires}`);
  }
  return entries;
}

/** The entry covering a failed test on `date`, if any. `path` wins; `test` covers a file by name. */
export function quarantineEntry(failure, entries, date = today()) {
  return entries.find(
    (entry) =>
      date <= entry.expires &&
      (entry.path === failure.path || entry.test === failure.path || entry.test === failure.path.split("/").at(-1)),
  );
}

/** Entries past their expiry on `date`; each one fails the checks job. */
export function expiredEntries(entries, date = today()) {
  return entries.filter((entry) => date > entry.expires);
}

/** Whether a shard whose `failed` files are all quarantined may pass. */
export function quarantineVerdict(failed, entries, date = today()) {
  const quarantined = [];
  const unquarantined = [];
  for (const failure of failed) {
    const entry = quarantineEntry(failure, entries, date);
    if (entry === undefined) unquarantined.push(failure);
    else quarantined.push({ ...failure, entry });
  }
  return { pass: failed.length > 0 && unquarantined.length === 0, quarantined, unquarantined };
}

function main() {
  const argv = process.argv.slice(2);
  if (!argv.includes("--check")) {
    console.error("usage: node scripts/ci/ci-quarantine.mjs --check [--file path] [--date YYYY-MM-DD]");
    process.exit(2);
  }
  const at = argv.indexOf("--file");
  const path = at < 0 ? DEFAULT_QUARANTINE : argv[at + 1];
  const dateAt = argv.indexOf("--date");
  const date = dateAt < 0 ? today() : argv[dateAt + 1];
  if (path === undefined || !existsSync(path)) {
    console.error(`no quarantine file at ${String(path)}`);
    process.exit(2);
  }
  const entries = loadQuarantine(path);
  const expired = expiredEntries(entries, date);
  for (const entry of expired) console.error(`expired quarantine: ${entry.test} (expired ${entry.expires})`);
  console.log(`${entries.length} quarantine entries, ${expired.length} expired on ${date}`);
  process.exit(expired.length === 0 ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
