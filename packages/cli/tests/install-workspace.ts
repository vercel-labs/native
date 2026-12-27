// The install check's workspace is made unguessably and written exclusively: a directory or
// symlink another user planted at the old PID-based path, or a link planted at a name the check
// writes, cannot receive its files or redirect them outside the workspace.
//   npm test

import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInstallWorkspace, writeWorkspaceFile } from "../scripts/check-install.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const base = mkdtempSync(join(tmpdir(), "native-install-workspace-test-"));
const victim = join(base, "victim.json");
writeFileSync(victim, "SAFE\n");

// What an attacker plants at the old predictable path: a directory holding a `package.json`
// symlink to a file of the developer's, so a write to that name overwrites it.
const planted = join(tmpdir(), `native-cli-install-${process.pid}`);
rmSync(planted, { recursive: true, force: true });
mkdirSync(planted, { recursive: true });
symlinkSync(victim, join(planted, "package.json"));

try {
  const dir = createInstallWorkspace();
  ok("the workspace is a new directory, not the planted predictable one", dir !== planted, dir);
  ok("the workspace is private to this process", (statSync(dir).mode & 0o777) === 0o700,
    (statSync(dir).mode & 0o777).toString(8));

  writeWorkspaceFile(dir, "package.json", "{}\n");
  ok("an ordinary file is written inside the workspace",
    readFileSync(join(dir, "package.json"), "utf8") === "{}\n");
  ok("the planted directory is left as it was", lstatSync(planted).isDirectory());
  ok("the planted link's target is untouched", readFileSync(victim, "utf8") === "SAFE\n");

  // A link planted at a name the check writes must be refused, not followed.
  const second = createInstallWorkspace();
  symlinkSync(victim, join(second, "package.json"));
  let refused = false;
  try {
    writeWorkspaceFile(second, "package.json", "{\"x\":1}\n");
  } catch {
    refused = true;
  }
  ok("writing a name that is a planted symlink is refused", refused);
  ok("the symlink's target is unchanged", readFileSync(victim, "utf8") === "SAFE\n");
  rmSync(second, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
} finally {
  rmSync(planted, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
