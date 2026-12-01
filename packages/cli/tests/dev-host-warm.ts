// The dev host's warm-up: a new executable runs once, headless, so macOS's first-launch check
// happens inside the build; a prebuilt host's marker makes that happen once per copy.
//
//   node tests/dev-host-warm.ts

import { chmodSync, existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env["NATIVE_CACHE_DIR"] = mkdtempSync(join(tmpdir(), "native-dev-warm-cache-"));

const { warmHost, warmPrebuiltHost, warmedHostMarker } = await import("../compiler/dev-host.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

if (process.platform === "win32") {
  console.log("ok   (skipped) the warm-up: no test executable runs on this platform");
  process.exit(failed === 0 ? 0 : 1);
}

const dir = mkdtempSync(join(tmpdir(), "native-dev-warm-"));
const countFile = join(dir, "runs.jsonl");

/** The launches the fake host recorded, in order. */
function runs(): { steps: string | null; libnode: string | null }[] {
  try {
    return readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** A fake host that records how it was started, then exits after a short sleep. */
function fakeHost(name: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(countFile)}, JSON.stringify({ steps: process.env.NATIVE_STEPS ?? null, libnode: process.env.SCRIPTC_LIBNODE ?? null }) + "\\n");
setTimeout(() => {}, 150);
`);
  chmodSync(file, 0o755);
  return file;
}

// ---------------------------------------------------------------------------
// warmHost runs the executable once, headless, with the environment it was given

const host = fakeHost("fake-host");
const ms = warmHost(host, { ...process.env, SCRIPTC_LIBNODE: "/pack" }, "darwin");
check("warmHost runs the executable", runs().length === 1, `${runs().length} runs`);
check("warmHost waits for it to exit", ms >= 100, `${Math.round(ms)}ms`);
check("warmHost asks for the headless path", runs()[0]?.steps === "frame 0", String(runs()[0]?.steps));
check("warmHost passes its environment through", runs()[0]?.libnode === "/pack", String(runs()[0]?.libnode));
check("warmHost does nothing on a platform with no first-launch check",
  warmHost(host, process.env, "linux") === 0 && runs().length === 1);

// ---------------------------------------------------------------------------
// A prebuilt host warms once, and the marker suppresses every later launch

const prebuilt = fakeHost("prebuilt-host");
const messages: string[] = [];
const first = warmPrebuiltHost(prebuilt, process.env, (message) => messages.push(message), "darwin");
check("the first launch warms a prebuilt host", first >= 100 && runs().length === 2, `${Math.round(first)}ms, ${runs().length} runs`);
check("the first launch says why it takes a moment",
  messages.some((message) => message.includes("first launch of the dev host: macOS checks a new executable once (about 10 s)")),
  messages.join(" | "));
const marker = warmedHostMarker(prebuilt);
check("the marker is kept beside the host cache", marker.startsWith(join(process.env["NATIVE_CACHE_DIR"] ?? "", "dev-host")), marker);
const second = warmPrebuiltHost(prebuilt, process.env, (message) => messages.push(message), "darwin");
check("the marker suppresses the next warm-up", second === 0 && runs().length === 2, `${Math.round(second)}ms, ${runs().length} runs`);
check("a suppressed launch says nothing", messages.length === 1, messages.join(" | "));

// A replaced copy is a new executable: the OS checks it again, so it warms once more.
const later = new Date(Date.now() + 5000);
utimesSync(prebuilt, later, later);
const third = warmPrebuiltHost(prebuilt, process.env, () => {}, "darwin");
check("a replaced executable warms once more", third >= 100 && runs().length === 3, `${Math.round(third)}ms, ${runs().length} runs`);

// A platform with no first-launch check neither runs the host nor writes a marker.
const untouched = fakeHost("untouched-host");
const other = warmPrebuiltHost(untouched, process.env, () => {}, "linux");
check("another platform warms nothing", other === 0 && runs().length === 3);
check("another platform writes no marker", !existsSync(warmedHostMarker(untouched)));

process.exit(failed === 0 ? 0 : 1);
