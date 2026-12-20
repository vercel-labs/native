// Headless process I/O: a `stub` step puts a program ahead of PATH that answers with the bytes
// and exit code the step names, so a screen whose data loader shells out to a command such as
// `gh` can be tested headlessly. The stub is installed as the page mounts, before its scripts
// run, and `processes` prints every call it saw.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-process-stubs-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=300">
<title>Process stubs</title></head>
<body><p id="out">-</p><script type="module" src="app.ts"></script></body></html>
`);
// The data loader runs as the module loads — before any step does — so it only sees a stub
// installed as the page mounts.
writeFileSync(join(dir, "app.ts"), `import { spawnSync } from "node:child_process";
// A shell finds the stub on both hosts: cmd looks .cmd up through PATHEXT on Windows, sh runs the
// executable file on POSIX.
const run = process.platform === "win32"
  ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "gh pr view 7 --json title"])
  : spawnSync("gh", ["pr", "view", "7", "--json", "title"]);
document.getElementById("out")!.textContent = JSON.stringify({
  stdout: run.stdout === null ? "" : String(run.stdout).trim(),
  stderr: run.stderr === null ? "" : String(run.stderr).trim(),
  status: run.status,
});
`);

const exe = join(dir, "process-stubs");
const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (built.status !== 0) {
  console.error(built.stderr);
  console.log("FAIL the app builds");
  process.exit(1);
}
ok("the app builds", true);

const answer = JSON.stringify({ stdout: "line one\nline two\n", stderr: "warn one\nwarn two\n", code: 3 });
const steps = `stub gh ${answer} | wait 20 | print #out | processes`;
const ran = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
if (ran.status !== 0) {
  console.error(ran.stderr);
  console.log("FAIL the headless run exits 0");
  process.exit(1);
}
const lines = ran.stdout.trim().split("\n");
ok("the stub answers with the stdout, stderr and exit code it named",
  lines[0] === '{"stdout":"line one\\nline two","stderr":"warn one\\nwarn two","status":3}', lines.join("\n"));
ok("the stub records the call, and the processes step prints it",
  lines.includes("gh\tpr view 7 --json title"), lines.join("\n"));

// A run with no stub step is untouched: the page's own command is the one it would have run.
const plain = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "wait 20 | processes" } });
ok("without a stub, nothing is recorded", plain.stdout.trim() === "<none>", plain.stdout);

process.exitCode = failed > 0 ? 1 : 0;
if (failed > 0) console.error(`${failed} check(s) failed`);
