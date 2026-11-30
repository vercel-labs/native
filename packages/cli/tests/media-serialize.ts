// MediaQueryList.media reads back normalized, as a browser serializes the query: whitespace
// collapsed, a function left open closed, an invalid query "not all", and a resolution calc()
// written in dppx with its numbers folded. The expectations are the ones WPT's
// match-media-parsing asserts.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>media-serialize</title></head><body>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
for (const q of ["", " ", "all", " all , all ", " ( color  )  ", " ( color   ", "color)", " foo,", ",", "(min-resolution: calc(1x))", "(resolution: calc(1x + 2x))", "(resolution: calc(6x / 2))", "screen and (min-width: 10px)"]) {
  log(JSON.stringify(q) + " -> " + JSON.stringify(matchMedia(q).media));
}
// A serialized query is asked again: it has to match the way the original did.
for (const q of ["(min-aspect-ratio: calc(400/600))", "(max-aspect-ratio: calc(400/600))", "(min-width: calc(10em + 2px))"]) {
  const first = matchMedia(q);
  const again = matchMedia(first.media);
  log(JSON.stringify(q) + " -> " + JSON.stringify(first.media) + " again " + (first.matches === again.matches));
}
for (const q of ["not print", "only screen", "not (color)"]) {
  const first = matchMedia(q);
  const again = matchMedia(first.media);
  log(JSON.stringify(q) + " -> " + JSON.stringify(first.media) + " again " + (first.matches === again.matches));
}
`;

const EXPECTED_LOG = [
  '"" -> ""',
  '" " -> ""',
  '"all" -> "all"',
  '" all , all " -> "all, all"',
  '" ( color  )  " -> "(color)"',
  '" ( color   " -> "(color)"',
  '"color)" -> "not all"',
  '" foo," -> "foo, not all"',
  '"," -> "not all, not all"',
  '"(min-resolution: calc(1x))" -> "(min-resolution: calc(1dppx))"',
  '"(resolution: calc(1x + 2x))" -> "(resolution: calc(3dppx))"',
  '"(resolution: calc(6x / 2))" -> "(resolution: calc(3dppx))"',
  '"screen and (min-width: 10px)" -> "screen and (min-width: 10px)"',
  '"(min-aspect-ratio: calc(400/600))" -> "(min-aspect-ratio: calc(400/600))" again true',
  '"(max-aspect-ratio: calc(400/600))" -> "(max-aspect-ratio: calc(400/600))" again true',
  '"(min-width: calc(10em + 2px))" -> "(min-width: calc(10em + 2px))" again true',
  '"not print" -> "not print" again true',
  '"only screen" -> "only screen" again true',
  '"not (color)" -> "not (color)" again true',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-media-serialize-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
if (got.length === EXPECTED_LOG.length) {
  for (let i = 0; i < got.length; i++) check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);
} else {
  check(`log lines (${EXPECTED_LOG.length})`, false, `got ${got.length}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
