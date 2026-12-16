// A process that mounts more than one page (the WPT runner's batch) must not carry the previous
// page's fading scrollbars into the next page: those containers may already be detached, and the
// fade list would keep naming them. resetPage() clears it.
//   node tests/scrollbar-fade-reset.ts

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scrolling, noteScroll, resetScrollbarFades } from "../runtime/app/scrollbar.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const scroller = { lastScroll: 0 } as unknown as Parameters<typeof noteScroll>[0];
noteScroll(scroller);
check("a scrolled container joins the fade list", scrolling.active.indexOf(scroller) >= 0,
  String(scrolling.active.length));

resetScrollbarFades();
check("forgetting the fades empties it", scrolling.active.length === 0, String(scrolling.active.length));

// The unit above only matters if a page change reaches it: resetPage must call it, before the
// next page's scripts run.
const here = dirname(fileURLToPath(import.meta.url));
const mount = readFileSync(join(here, "../runtime/app/mount.ts"), "utf8");
const at = mount.indexOf("export function resetPage");
const end = at < 0 ? -1 : mount.indexOf("\n}", at);
const resetPage = at < 0 || end < 0 ? "" : mount.slice(at, end);
check("resetPage clears the fade list", resetPage.includes("resetScrollbarFades()"),
  resetPage === "" ? "resetPage not found" : resetPage.slice(0, 80));

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
