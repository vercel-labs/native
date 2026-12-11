// A copied declaration's bare import is matched against an exports map the way Node matches it:
// PATTERN_KEY_COMPARE picks the pattern with the longest prefix before `*`, then the longer
// pattern — not the longest pattern overall, which lets a broad prefix shadow a narrower one.
//   npm test

import { exportsEntry } from "../compiler/build.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// --- Node's PATTERN_KEY_COMPARE.
const broadLongerSuffix = {
  "./a/*/tail-very-long": "./broad.js",
  "./a/b/*": "./narrow.js",
};
const picked = exportsEntry(broadLongerSuffix, "./a/b/tail-very-long");
check("the longest prefix before the star wins, not the longest pattern",
  picked?.value === "./narrow.js" && picked.match === "tail-very-long", JSON.stringify(picked));

const samePrefix = {
  "./x/*.js": "./suffix-a.js",
  "./x/*.mjs": "./suffix-b.js",
};
check("with equal prefixes the longer suffix wins",
  exportsEntry(samePrefix, "./x/a.mjs")?.value === "./suffix-b.js",
  JSON.stringify(exportsEntry(samePrefix, "./x/a.mjs")));

check("an exact key still beats every pattern",
  exportsEntry({ "./x/a": "./exact.js", "./x/*": "./pattern.js" }, "./x/a")?.value === "./exact.js");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
