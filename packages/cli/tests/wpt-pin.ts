// scripts/gate/bars.json carries the WPT revision the gate's coverage numbers are made at, and the
// published package carries the same value (compiler/wpt-pin.ts) for a `native wpt fetch` run
// outside the repository: this test fails when the two drift apart.
//   npm test

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WPT_REVISION } from "../compiler/wpt-pin.ts";

const here = dirname(fileURLToPath(import.meta.url));
const bars = join(here, "..", "..", "..", "scripts", "gate", "bars.json");
const parsed = JSON.parse(readFileSync(bars, "utf8")) as { coverage?: { wptRevision?: string } };
const pinned = String(parsed.coverage?.wptRevision ?? "");

if (!/^[0-9a-f]{40}$/.test(pinned)) {
  console.error(`FAIL ${bars} has no full coverage.wptRevision`);
  process.exit(1);
}
if (pinned !== WPT_REVISION) {
  console.error(`FAIL bars.json pins ${pinned} but the package carries ${WPT_REVISION}`);
  process.exit(1);
}
console.log(`ok   bars.json and the package both pin ${pinned}`);
