// A file a script names to the Audio constructor travels with a built app the way one a script
// fetches does, so `new Audio("clip.wav")` finds it in the bundle at run time. Every way a script
// can name the constructor counts: a bare call, `new`, a member of the window, and a name an
// alias holds it in.
//   npm test

import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { AssetBundle } from "../compiler/bundle.ts";
import { collectScriptAssets, programCreatesMedia } from "../compiler/build.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-audio-assets-"));
writeFileSync(join(dir, "clip.wav"), "RIFF");
writeFileSync(join(dir, ".env"), "SECRET=1");
// A file beside the page, which "../" would name if the path were not kept inside the page.
const outside = join(dirname(dir), `outside-${basename(dir)}.wav`);
writeFileSync(outside, "RIFF");
let linked = false;
try {
  symlinkSync(outside, join(dir, "escape.wav"));
  linked = true;
} catch {
  // A platform without symlinks has nothing to escape through.
}
const collected = (text: string): string[] => {
  const bundle = new AssetBundle(dir);
  collectScriptAssets(dir, bundle, [{ path: join(dir, "app.ts"), text }]);
  return bundle.files.map((file) => file.source);
};
const clip = join(dir, "clip.wav");

// Every construction form bundles the literal it is given.
const forms: [string, string][] = [
  ["new Audio(url)", `const a = new Audio("clip.wav");`],
  ["a bare Audio(url) call", `const a = Audio("clip.wav");`],
  ["new window.Audio(url)", `const a = new window.Audio("clip.wav");`],
  ["window.Audio(url)", `const a = window.Audio("clip.wav");`],
  ["self.Audio(url)", `const a = new self.Audio("clip.wav");`],
  ["globalThis.Audio(url)", `const a = new globalThis.Audio("clip.wav");`],
  ["an alias of Audio", `const A = Audio; const a = new A("clip.wav");`],
  ["an alias of window.Audio", `const A = window.Audio; const a = A("clip.wav");`],
  ["an alias of an alias", `const A = Audio; const B = A; const a = new B("clip.wav");`],
  ["a member of a window alias", `const root = window; const a = new root.Audio("clip.wav");`],
  ["a destructured alias", `const { Audio: A } = window; const a = new A("clip.wav");`],
];
for (const [name, text] of forms) {
  check(`${name} adds the file`, collected(text).includes(clip), JSON.stringify(collected(text)));
}

// A constructor the scan can't name — a computed member or generated code — links the loader
// through the dynamic-global scan, but its call's literal is not taken as an asset path.
check("a computed constructor does not bundle the file",
  !collected(`const read = (window as any)["Aud" + "io"]; const a = read("clip.wav");`).includes(clip));
check("a computed member call does not bundle the file",
  !collected(`const a = (window as any)["Aud" + "io"]("clip.wav");`).includes(clip));

// A literal from an ordinary call is never an asset, however dynamic the program is: a selector
// like ".env" must not copy a dotenv file into the bundle.
check("a selector literal does not bundle a dotenv file",
  !collected(`const key = "x"; const root = (window as any)[key]; document.querySelector(".env");`).includes(join(dir, ".env")));
check("fetch does not bundle a dotenv file", !collected(`fetch(".env");`).includes(join(dir, ".env")));
check("an Audio source does not bundle a dotenv file", !collected(`new Audio(".env");`).includes(join(dir, ".env")));
check("an Audio source does not bundle a file above the page",
  !collected(`new Audio("../${basename(outside)}");`).includes(outside));
check("an Audio source does not bundle through a symlink out of the page",
  !linked || !collected(`new Audio("escape.wav");`).includes(join(dir, "escape.wav")));

check("a legitimate Audio source is still bundled", collected(`new Audio("clip.wav");`).includes(clip));
check("a legitimate fetch is still bundled", collected(`fetch("clip.wav");`).includes(clip));
check("a missing file is left alone",
  !collected(`const a = new Audio("missing.wav");`).includes(join(dir, "missing.wav")));
check("another scheme is left alone",
  !collected(`const a = new Audio("https://example.com/clip.wav");`).includes(clip));

// The same forms make a build link the runtime file loader.
const detects = (text: string): boolean => {
  const app = mkdtempSync(join(tmpdir(), "native-audio-detect-"));
  writeFileSync(join(app, "app.ts"), text + "\n");
  return programCreatesMedia(app);
};
for (const [name, text] of forms) check(`${name} creates media`, detects(text));
check("HTMLAudioElement is not the constructor", !detects(`const a = new HTMLAudioElement();`));
check("AudioContext is not the constructor", !detects(`const c = new AudioContext();`));
check("a plain page creates no media", !detects(`document.title = "plain";`));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
