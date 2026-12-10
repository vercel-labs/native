// A file a script names to the Audio constructor travels with a built app the way one a script
// fetches does, so `new Audio("clip.wav")` finds it in the bundle at run time.
//   npm test

import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AssetBundle } from "../compiler/bundle.ts";
import { collectScriptAssets } from "../compiler/build.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-audio-assets-"));
writeFileSync(join(dir, "clip.wav"), "RIFF");
const collected = (text: string): string[] => {
  const bundle = new AssetBundle(dir);
  collectScriptAssets(dir, bundle, [{ path: join(dir, "app.ts"), text }]);
  return bundle.files.map((file) => file.source);
};

const made = collected(`const a = new Audio("clip.wav");\n`);
check("new Audio(url) adds the file", made.includes(join(dir, "clip.wav")), JSON.stringify(made));
check("new window.Audio(url) adds the file",
  collected(`const a = new window.Audio("clip.wav");\n`).includes(join(dir, "clip.wav")));
check("a bare Audio(url) call adds the file",
  collected(`const a = Audio("clip.wav");\n`).includes(join(dir, "clip.wav")));
check("a missing file is left alone",
  !collected(`const a = new Audio("missing.wav");\n`).includes(join(dir, "missing.wav")));
check("another scheme is left alone",
  !collected(`const a = new Audio("https://example.com/clip.wav");\n`).includes(join(dir, "clip.wav")));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
