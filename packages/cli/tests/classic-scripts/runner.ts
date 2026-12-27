// The page builder and its checks, shared by the classic-scripts tests. The classic-script
// surface is split across three files (scope sharing, statement splitting, and the globals a
// sloppy script writes) because each page build is a scriptc compile: one file of nine builds ran
// 1975 s, within two minutes of the unit job's 35-minute cap. Not a test of its own: the suite's
// NOT_TESTS names it, as it names png.ts.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
export function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** Builds a page directory and runs it one frame, checking its log lines. */
export function run(name: string, files: Record<string, string>, expected: string[], stderrHas = "",
  steps: string = "frame 1"): void {
  const dir = mkdtempSync(join(tmpdir(), `native-classic-scripts-${name}-`));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  const exe = join(dir, "app");
  const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (build.status !== 0) throw new Error(`${name}: build failed\n${build.stderr}`);
  const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: steps };
  delete env.NATIVE_SNAPSHOT;
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`${name}: render failed\n${r.stderr}`);
  const got = r.stdout.split("\n").slice(0, -1);
  for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
  if (stderrHas !== "") check(`${name}: the throw reaches the console`, r.stderr.includes(stderrHas), JSON.stringify(r.stderr));
  check(`${name}: log lines (${expected.length})`, got.length === expected.length, `got ${got.length}`);
  for (let i = 0; i < Math.min(got.length, expected.length); i++) {
    check(`${name}: ${expected[i]}`, got[i] === expected[i], `got ${JSON.stringify(got[i])}`);
  }
}

/** Prints the file's result and exits: a suite runs one test file per process. */
export function finish(): never {
  console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}
