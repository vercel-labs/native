// A build writes a page's `data:` payloads under the system temp directory, at names its sources
// decide. Another local user can take such a name first: a directory or file planted there would
// decide what the build embeds. The directory is per-user and private (0700, owned by the build's
// user), whatever sits at a payload's name is replaced rather than followed, and a directory that
// isn't ours fails the build instead of being trusted.
//   npm test

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writePrivateBytes } from "../compiler/compile.ts";
import { decodePng, encodePng } from "./png.ts";
import type { Image } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const uid = process.getuid?.() ?? 0;
/** The page fills its window with one 4x4 image, so one pixel tells which bytes were embedded. */
const BLUE: number[] = [0, 0, 255];
const RED: number[] = [255, 0, 0];
const solid = (rgb: number[]): Buffer => encodePng(4, 4, () => rgb);
const blue = solid(BLUE);
const red = solid(RED);
const url = `data:image/png;base64,${blue.toString("base64")}`;
const payloadName = createHash("sha1").update(url).digest("hex").slice(0, 20) + ".png";

const root = mkdtempSync(join(tmpdir(), "native-temp-images-"));
const appDir = join(root, "app");
mkdirSync(appDir);
writeFileSync(join(appDir, "index.html"), `<!doctype html>
<html><head><meta name="native-window" content="width=20, height=20"><style>
body { margin: 0; background: #fff; }
img { display: block; width: 20px; height: 20px; }
</style></head><body><img src="${url}"></body></html>`);

/** Builds the app with `TMPDIR` under our control, and returns the build's exit and stderr. */
function build(name: string): { status: number | null; stderr: string } {
  const r = spawnSync("node", ["compiler/cli.ts", "build", appDir, "-o", join(root, name)],
    { encoding: "utf8", env: { ...process.env, TMPDIR: root, NATIVE_NO_CACHE: "1" } });
  return { status: r.status, stderr: r.stderr ?? "" };
}

/** Runs a built app and answers the top-left pixel of its snapshot. */
function topLeft(exe: string): number[] {
  const png = join(root, "out.png");
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  const img: Image = decodePng(png);
  const o = (Math.floor(5 * 2) * img.w + Math.floor(5 * 2)) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
}

const near = (got: number[], want: number[]): boolean => got.every((g, i) => Math.abs(g - want[i]!) <= 8);
const privateDir = join(root, `native-images-${uid}`);
const payload = join(privateDir, payloadName);

// A file planted at the payload's name, in a directory an earlier version left world-readable,
// is replaced: the build embeds the bytes it decoded, and the directory ends up private.
mkdirSync(privateDir, { mode: 0o755 });
chmodSync(privateDir, 0o755);
writeFileSync(payload, red);
let b = build("planted-file");
check("the build succeeds over a planted file", b.status === 0, b.stderr);
check("the planted file is replaced by the decoded payload", near(topLeft(join(root, "planted-file")), BLUE),
  near(topLeft(join(root, "planted-file")), BLUE) ? "" : "the planted red image was rendered");
check("the payload directory is private", (statSync(privateDir).mode & 0o777) === 0o700,
  `mode ${(statSync(privateDir).mode & 0o777).toString(8)}`);
check("the payload is not group- or world-readable", (statSync(payload).mode & 0o077) === 0,
  `mode ${(statSync(payload).mode & 0o777).toString(8)}`);
check("the payload directory belongs to this user", uid === 0 || statSync(privateDir).uid === uid);

// A symlink planted at the payload's name is replaced, not followed: what it points at is left
// alone, and the build still embeds its own bytes.
rmSync(payload, { force: true });
const trap = join(root, "trap.png");
writeFileSync(trap, red);
symlinkSync(trap, payload);
b = build("planted-symlink");
check("the build succeeds over a planted symlink", b.status === 0, b.stderr);
check("the symlink is not followed", readFileSync(trap).equals(red), "the trap file was written through");
check("the build embeds its own payload", near(topLeft(join(root, "planted-symlink")), BLUE));
check("the symlink is gone", !lstatSync(payload).isSymbolicLink());

// A directory planted at the per-user name is not trusted: the build fails and says why, and the
// directory's contents are untouched.
rmSync(privateDir, { recursive: true, force: true });
const trapDir = join(root, "trap-dir");
mkdirSync(trapDir);
writeFileSync(join(trapDir, payloadName), red);
symlinkSync(trapDir, privateDir);
b = build("planted-dir");
check("a directory that is not ours fails the build", b.status !== 0, "the build succeeded");
check("the failure names the directory", b.stderr.includes("is not a private directory"), b.stderr.trim().split("\n").slice(-2).join(" | "));
check("the planted directory is untouched", readFileSync(join(trapDir, payloadName)).equals(red));

// With the planted name gone, the same build works again.
rmSync(privateDir, { force: true });
b = build("recovered");
check("the build recovers once the name is clean", b.status === 0, b.stderr);
check("the recovered build embeds its own payload", near(topLeft(join(root, "recovered")), BLUE));
check("the directory it wrote is a real one", existsSync(privateDir) && !lstatSync(privateDir).isSymbolicLink());

// ---------------------------------------------------------------------------
// A short write never publishes a partial payload

process.env.TMPDIR = root;
const unitBytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const unitUrl = `data:image/png;base64,${unitBytes.toString("base64")}`;
let writes = 0;
const partial = writePrivateBytes("native-images", unitUrl, ".png", unitBytes, (fd, buffer, offset, length) => {
  writes++;
  const n = Math.min(3, length);
  writeSync(fd, buffer, offset, n);
  return n;
});
check("a short write is repeated until the payload is complete", writes > 1 && readFileSync(partial).equals(unitBytes),
  `${writes} writes`);
check("the payload lands in the directory this test controls", partial.startsWith(`${privateDir}/`), partial);

// A writer that stops making progress after its first byte: the build stops with a named error,
// and neither the entry nor the staged file is left behind.
const stalledBytes = Buffer.from([9, 9, 9, 9, 9]);
const stalledUrl = `data:image/png;base64,${stalledBytes.toString("base64")}`;
const stalledTarget = join(privateDir, createHash("sha1").update(stalledUrl).digest("hex").slice(0, 20) + ".png");
let said = "";
try {
  writePrivateBytes("native-images", stalledUrl, ".png", stalledBytes, (fd, buffer, offset, length) => {
    if (offset === 0) {
      writeSync(fd, buffer, offset, 1);
      return 1;
    }
    return 0;
  });
} catch (error) {
  said = error instanceof Error ? error.message : String(error);
}
check("a write that makes no progress fails the build", /wrote 1 of 5 bytes/.test(said), said);
check("the partial payload is not published", !existsSync(stalledTarget));
check("no staged file is left behind", readdirSync(privateDir).filter((name) => name.startsWith(".")).length === 0);

rmSync(root, { recursive: true, force: true });
console.log(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
