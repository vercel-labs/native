// A damaged frame is the page clipped to the damaged rectangles. When those rectangles are small
// but spread over the window, their bounding box is nearly the whole frame — a damaged frame must
// still patch them over the previous picture, not present the clipped list as a whole frame,
// which blanks everything outside them. This runs the page in a real window (a headless snapshot
// never takes the damaged path): four white cards at the window's edges stay put while four
// near-black corner cards turn white at 1.5 s. The changed rectangles are four small corners whose
// bounding box is the whole window, so a damaged frame that presented the clipped list as a whole
// frame would blank the four white cards. The captures at 1.0 s and 3.5 s are compared for pixels
// that were bright and went dark, which the wallpaper and Dock never do. Skipped unless
// NATIVE_WINDOW_TESTS=1 (it needs a logged-in macOS display).
//   NATIVE_WINDOW_TESTS=1 node tests/suite.ts damage-picture
import { spawnSync } from "node:child_process";
import { mkdtempSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { decodePng } from "./png.ts";

if (process.platform !== "darwin" || process.env.NATIVE_WINDOW_TESTS !== "1") {
  console.log("ok   damage-picture: skipped (needs macOS and NATIVE_WINDOW_TESTS=1)");
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "native-damage-picture-"));
// A build on the test machine is slow; NATIVE_DAMAGE_PICTURE_APP points at an app built from this
// page elsewhere, so a window-only run reuses it.
const prebuilt = process.env.NATIVE_DAMAGE_PICTURE_APP;
if (prebuilt === undefined) {
  copyFileSync(join(here, "damage-picture", "index.html"), join(dir, "index.html"));
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", join(dir, "app")], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
}
const app = prebuilt ?? join(dir, "app.app", "Contents", "MacOS", "app");
const before = join(dir, "before.png"), after = join(dir, "after.png");
const run = spawnSync("sh", ["-c",
  `"${app}" & pid=$!; sleep 1; screencapture -x "${before}"; sleep 2.5; screencapture -x "${after}"; kill $pid`],
  { encoding: "utf8", env: { ...process.env } });
if (run.status !== 0) throw new Error(`run failed\n${run.stderr}`);

const a = decodePng(before), b = decodePng(after);
let lost = 0, gained = 0;
if (a.w === b.w && a.h === b.h) {
  for (let i = 0; i < a.rgba.length; i += 4) {
    const brightBefore = a.rgba[i] > 200 && a.rgba[i + 1] > 200 && a.rgba[i + 2] > 200;
    const brightAfter = b.rgba[i] > 200 && b.rgba[i + 1] > 200 && b.rgba[i + 2] > 200;
    if (brightBefore && !brightAfter) lost++;
    if (!brightBefore && brightAfter) gained++;
  }
}
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
// The four corner cards turning white cover about 1.1 % of a 1x screen (31k pixels) and 2 % of a
// 2x one (123k), and the four white cards that must survive are the same size; the no-fix build
// loses that whole area while the fixed one loses only antialiasing. Fractions of the capture keep
// the check honest on both display scales.
const total = a.w * a.h;
check("the corner cards did change", gained > total * 0.005, `${gained} of ${total} pixels became bright`);
check("the cards outside the changed rectangles are still there", lost < total * 0.004, `${lost} of ${total} bright pixels were lost`);
if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
