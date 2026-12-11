// A headless run with no runtime directory keeps its clipboard on disk. That file is the user's
// clipboard, so it lives in a directory only the user can enter and is itself owner-only — a
// shared /tmp would let another user read it or plant it first.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=200"><style>
body { margin: 0; }
#word { position: absolute; left: 40px; top: 40px; margin: 0; }
</style></head><body>
<p id="word">alpha</p>
</body></html>`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-clip-private-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

// No XDG_RUNTIME_DIR and no NATIVE_PASTEBOARD: the host has to choose a private place itself.
const runtime = join(dir, "tmp");
mkdirSync(runtime, { recursive: true });
const env: NodeJS.ProcessEnv = {
  ...process.env,
  TMPDIR: runtime,
  NATIVE_STEPS: "dblclick #word | key Meta+Copy | wait 50",
};
delete env.XDG_RUNTIME_DIR;
delete env.NATIVE_PASTEBOARD;
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
check("the run copies without a runtime directory", r.status === 0, `exit ${r.status}`);

const folder = join(runtime, `native-pasteboard-${(process.getuid === undefined ? 0 : process.getuid())}`);
const file = join(folder, "clipboard.txt");
check("the clipboard is written", existsSync(file), `${file} missing`);
if (existsSync(file)) {
  const folderMode = statSync(folder).mode & 0o777;
  const fileMode = statSync(file).mode & 0o777;
  check("its directory is owner-only", folderMode === 0o700, `mode ${folderMode.toString(8)}`);
  check("the file itself is owner-only", fileMode === 0o600, `mode ${fileMode.toString(8)}`);
  const copied = readFileSync(file, "utf8");
  check("it holds the copy", copied === "alpha", `got ${JSON.stringify(copied)}`);
}
check("nothing lands loose in the temporary directory",
  !existsSync(join(runtime, `native-pasteboard-${(process.getuid === undefined ? 0 : process.getuid())}.txt`)), "a bare clipboard file exists");

// A symbolic link planted at the directory's name — even one pointing at a 0700 directory of the
// same user — is not followed: the clipboard must not be written through it.
const linked = join(dir, "tmp-linked");
const elsewhere = join(dir, "elsewhere");
mkdirSync(linked, { recursive: true });
mkdirSync(elsewhere, { mode: 0o700 });
const linkName = join(linked, "native-pasteboard-" + (process.getuid === undefined ? 0 : process.getuid()));
symlinkSync(elsewhere, linkName);
const linkedEnv: NodeJS.ProcessEnv = { ...env, TMPDIR: linked };
const lr = spawnSync(exe, [], { encoding: "utf8", env: linkedEnv });
check("a run with a symlinked clipboard directory still runs", lr.status === 0, `exit ${lr.status}`);
check("the link is not followed", !existsSync(join(elsewhere, "clipboard.txt")), "a clipboard file appeared through the link");
check("the link is left as it was", lstatSync(linkName).isSymbolicLink(), "the name is no longer a symbolic link");

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall private clipboard checks passed");
