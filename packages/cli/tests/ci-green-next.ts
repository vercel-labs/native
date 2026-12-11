// green-next keeps its exports and does not run when imported; it only moves green-next, and the
// generalized green-tag rejects conflicting branch flags.
//   npm test

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const GREEN_NEXT = join(ROOT, "scripts", "green-next.mjs");
const GREEN_TAG = join(ROOT, "scripts", "green-tag.mjs");
const SHA = "a".repeat(40);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// Importing runs nothing and keeps the old exports.
const imported = spawnSync(
  process.execPath,
  ["--input-type=module", "-e", `import(${JSON.stringify(pathToFileURL(GREEN_NEXT).href)}).then((m) => console.log(typeof m.tagAction, m.TAG_PATH, typeof m.currentTagSha, m.tagRequest("create", "o/r", "a".repeat(40)).fields.ref))`],
  { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: "/usr/bin:/bin" } },
);
check("importing green-next exposes the old exports without running", imported.status === 0 && imported.stdout.includes("function tags/green-next function refs/tags/green-next"), `${imported.status} ${imported.stdout}${imported.stderr}`);

// A stub gh that reports no tag, so a dry run only prints the request it would send.
const dir = mkdtempSync(join(tmpdir(), "native-green-"));
const bin = join(dir, "bin");
mkdirSync(bin);
const gh = join(bin, "gh");
writeFileSync(gh, "#!/bin/sh\necho '{\"message\":\"Not Found\"}' >&2\nexit 1\n");
chmodSync(gh, 0o755);
const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r" };

const wrapper = spawnSync(process.execPath, [GREEN_NEXT, SHA, "--branch", "canary", "--dry-run"], { encoding: "utf8", env });
check("green-next rejects --branch canary", wrapper.status === 2 && !wrapper.stdout.includes("POST"), `${wrapper.status} ${wrapper.stdout}${wrapper.stderr}`);

const next = spawnSync(process.execPath, [GREEN_NEXT, SHA, "--dry-run"], { encoding: "utf8", env });
check("green-next dry run targets green-next", next.status === 0 && next.stdout.includes("refs/tags/green-next"), next.stdout + next.stderr);

const conflict = spawnSync(process.execPath, [GREEN_TAG, SHA, "--branch", "next", "--branch", "canary", "--dry-run"], { encoding: "utf8", env });
check("green-tag rejects conflicting branches", conflict.status === 2, `${conflict.status} ${conflict.stdout}${conflict.stderr}`);

const canary = spawnSync(process.execPath, [GREEN_TAG, SHA, "--branch", "canary", "--dry-run"], { encoding: "utf8", env });
check("green-tag --branch canary targets green-canary", canary.status === 0 && canary.stdout.includes("refs/tags/green-canary"), canary.stdout + canary.stderr);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
