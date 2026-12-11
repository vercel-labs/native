// The quarantine check: an empty or current entry passes, an expired entry fails the checks job,
// and an entry without its evidence is rejected.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "ci", "ci-quarantine.mjs");
const dir = mkdtempSync(join(tmpdir(), "native-quarantine-"));

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function quarantine(entries: object[]): number | null {
  const file = join(dir, `q-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(file, JSON.stringify({ entries }));
  const run = spawnSync(process.execPath, [SCRIPT, "--check", "--file", file], { encoding: "utf8" });
  return run.status;
}

const entry = (expires: string): object => ({
  test: "table-layout.ts",
  path: "packages/cli/tests/table-layout.ts",
  owner: "ctate",
  reason: "a flaky pixel run",
  added: "2026-11-01",
  expires,
  evidence: "https://example.invalid/run/1",
});

check("an empty quarantine passes", quarantine([]) === 0);
check("a current entry passes", quarantine([entry("2099-01-01")]) === 0);
check("an expired entry fails", quarantine([entry("2000-01-01")]) === 1);
check("an entry missing evidence fails", quarantine([{ test: "x.ts", path: "x.ts" }]) !== 0);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
