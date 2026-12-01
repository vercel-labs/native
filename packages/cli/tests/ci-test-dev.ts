// NATIVE_TEST_DEV only chooses the faster compile; it must not turn a production build into a dev
// build, and an explicit dev call still wins.
import { compilePosture } from "../compiler/build.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

check("a production build stays release", compilePosture(false, {}) === "release");
check("NATIVE_TEST_DEV asks for the fast compile", compilePosture(false, { NATIVE_TEST_DEV: "1" }) === "fast");
check("an explicit dev build stays dev", compilePosture(true, { NATIVE_TEST_DEV: "1" }) === "dev");
check("another value does nothing", compilePosture(false, { NATIVE_TEST_DEV: "yes" }) === "release");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
