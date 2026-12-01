// The diff-to-WPT mapping: a layout, paint or DOM file selects the directories that exercise it,
// shared ground selects the core smoke set, and docs or another host select nothing.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "ci", "select-wpt-dirs.mjs");
const dir = mkdtempSync(join(tmpdir(), "native-wpt-dirs-"));

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function select(paths: string[]): string[] {
  const file = join(dir, `changed-${Math.random().toString(16).slice(2)}.txt`);
  writeFileSync(file, paths.join("\n"));
  const run = spawnSync(process.execPath, [SCRIPT, "--changed", file, "--json"], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`${run.stdout}${run.stderr}`);
  return JSON.parse(run.stdout) as string[];
}

check("flexbox reaches flex and align", JSON.stringify(select(["packages/cli/runtime/layout/flex.ts"])) === JSON.stringify(["css/css-align", "css/css-flexbox"]));
check("tables reach both table suites", JSON.stringify(select(["packages/cli/runtime/layout/table.ts"])) === JSON.stringify(["css/CSS2/tables", "css/css-tables"]));
check("text reaches the text and font suites", select(["packages/cli/runtime/layout/text.ts"]).includes("css/css-fonts"));
check("a smooth scroll file matches its pattern", select(["packages/cli/runtime/smooth.ts"]).includes("css/css-scroll-snap"));
check("a device file matches its pattern", select(["packages/cli/runtime/device-pixel.ts"]).includes("css/cssom"));
check(
  "shared ground selects the six core directories",
  JSON.stringify(select(["packages/cli/compiler/build.ts"])) ===
    JSON.stringify(["css/css-box", "css/css-cascade", "css/css-display", "css/css-position", "dom/events", "html/dom"]),
);
check("the gate itself selects the core set", select(["scripts/ci/select-pr.mjs"]).length === 6);
check("the root package.json selects the core set", select(["package.json"]).length === 6);
check("turbo.json selects the core set", select(["turbo.json"]).length === 6);
check("tsconfig.base.json selects the core set", select(["tsconfig.base.json"]).length === 6);
check("an unknown runtime file falls back to the core set", select(["packages/cli/runtime/new-thing.ts"]).length === 6);
check("docs select nothing", select(["README.md", "packages/cli/docs/wpt.md"]).length === 0);
check("examples select nothing", select(["examples/counter/app.ts"]).length === 0);
check("the Windows host selects nothing", select(["packages/cli/host/windows.cpp"]).length === 0);
check("the macOS host selects nothing", select(["packages/cli/host/macos.m"]).length === 0);
check("an unrelated file selects nothing", select(["CHANGELOG.md"]).length === 0);

const union = select([  "packages/cli/runtime/layout/flex.ts",
  "packages/cli/runtime/layout/grid.ts",
  "README.md",
]);
check("a pull request unions its directories", union.includes("css/css-flexbox") && union.includes("css/css-grid") && union.includes("css/css-align"));
check("the list is sorted and unique", JSON.stringify(union) === JSON.stringify([...new Set(union)].sort()));

const badFile = join(dir, "bad.txt");
writeFileSync(badFile, "README.md\n");
const bad = spawnSync(process.execPath, [SCRIPT, "--changed", badFile, "--bogus"], { encoding: "utf8" });
check("an unknown flag is rejected", bad.status === 2, `${bad.status} ${bad.stdout}${bad.stderr}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
