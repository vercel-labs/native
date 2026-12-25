// A JPEG's EXIF APP1 segment names its TIFF IFD with a 32-bit offset the file supplies. An offset
// near the top of that range must read as no orientation, not as a read past the segment: the
// Windows host reads this itself before it decodes the pixels, so a crafted file could crash the
// app. The other hosts hand the file to the system's image stack.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// A one-pixel JPEG, as a file's own bytes: valid image data with no EXIF of its own.
const BASE = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==",
  "base64",
);

/** The one-pixel JPEG with an APP1 EXIF segment whose TIFF IFD sits at `offset`, big-endian. */
function withIfd(offset: number): Buffer {
  const tiff = Buffer.alloc(10); // header and two more bytes: an IFD offset of zero would read a count
  tiff.write("MM", 0, "ascii");
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(offset, 4);
  const app1 = Buffer.alloc(20);
  app1.writeUInt16BE(0xffe1, 0); // APP1
  app1.writeUInt16BE(2 + 6 + tiff.length, 2); // the length counts its own two bytes
  app1.write("Exif\0\0", 4, "latin1");
  tiff.copy(app1, 10);
  // The segment goes right after SOI.
  return Buffer.concat([BASE.subarray(0, 2), app1, BASE.subarray(2)]);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=120, height=40"><style>
body { margin: 0; background: #ffffff; }
img { position: absolute; top: 0; }
#a { left: 0; }
#b { left: 40px; }
</style></head><body>
<div style="position: absolute; left: 80px; top: 0; width: 20px; height: 20px; background: #ff0000"></div>
<img id="a" src="top.jpg"><img id="b" src="near.jpg">
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-jpeg-exif-"));
writeFileSync(join(dir, "top.jpg"), withIfd(0xffffffff));
writeFileSync(join(dir, "near.jpg"), withIfd(0xfffffffe));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame 0 | frame 16" } });
check("a JPEG whose EXIF names an IFD at the top of the 32-bit range renders without a crash",
  r.status === 0 && existsSync(png), r.status === 0 ? "no snapshot" : `exit ${String(r.status ?? r.signal)}\n${r.stderr}`);

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
