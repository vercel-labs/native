// WebGL 2's validation corners: framebuffer completeness and format rules for blits, readback
// bounds, immutable storage, buffer ranges, queries, samplers, sync and transform feedback. The
// page logs each row's numeric error code; the expected rows are what Chrome 158 answers for the
// same page, read from its DOM. A mismatch names the first row that differs.
//   node tests/suite.ts webgl2-spec

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "native-webgl2-spec-"));
mkdirSync(join(dir, "bin"));

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const rows = [
  "blit-empty-read 1286",
  "blit-empty-draw 1286",
  "blit-format-mismatch 1282",
  "blit-depth-missing 0",
  "blit-depth-formats 1282",
  "blit-zero-src 1282",
  "blit-inverted-src 1282",
  "blit-negative-src 1282",
  "readbuffer-unattached 0",
  "readpixels-unattached 1282",
  "readpixels-none 1282",
  "copy-past-texture 1281",
  "copy-past-source 1281",
  "texstorage-twice 1282",
  "teximage-immutable 1282",
  "texstorage-too-many-levels 1282",
  "texstorage-zero-width 1281",
  "clearbuffer-draw-range 1281",
  "clearbuffer-draw-negative 1281",
  "clearbuffer-bad-buffer 1280",
  "clearbuffer-depth-missing 0",
  "clearbuffer-iv-float 1282",
  "clearbuffer-uiv-float 1282",
  "bindrange-index 1281",
  "bindrange-offset-unaligned 1281",
  "bindrange-zero-size 1281",
  "bindrange-null 0",
  "bindbase-bad-target 1280",
  "getbuffersub-oob 1281",
  "msaa-zero-samples 0",
  "rb-param-bad-target 1280",
  "query-nested 1282",
  "query-end-unbegun 1282",
  "query-result-early 0",
  "query-result-early-error 0",
  "sampler-unit-range 1281",
  "sampler-bad-value 1280",
  "sampler-bad-pname 1280",
  "waitsync-flush-flag 1281",
  "waitsync-bad-timeout 1281",
  "tf-bind-bad-target 1280",
  "tf-begin-no-program 1282",
  "tf-begin-bad-mode 1280",
  "blit-format-nons 0",
  "blit-out-nons 0",
  "blit-inverted-nons 0",
  "blit-zero-nons 0",
  "blit-depth-same 1282",
  "blit-depth-ds-vs-depth 1282",
  "blit-ms-to-ms 1282",
  "bindrange-tf-offset 1281",
  "bindrange-tf-size 1281",
  "bindbase-tf-index 1281",
  "bindbase-ubo-index 1281",
  "bindrange-past-buffer 1281",
  "getindexed-compute-count 1280",
  "getindexed-compute-null true",
  "getindexed-compute-size 1280",
  "getindexed-ubo-start 0",
  "getbuffersub-edge 1282",
  "sampler-valid 0",
  "sampler-wrap-value 1280",
  "blit-depth-distinct 1282",
  "blit-same-object 1282",
  "blit-ms-same-samples 1282",
  "blit-stencil-missing 0",
  "getbuffersub-edge-fresh 0",
  "getbuffersub-bad-target 1280",
  "blit-depth-distinct-rbs 0",
  "blit-color-distinct 0",
  "bindrange-ubo-size2 0",
  "bindrange-ubo-offset4 1281",
  "getbuffersub-ubo-edge 1282",
  "getbuffersub-no-binding 1282",
  "blit-over-single 0",
  "readbuffer-none-other-framebuffer 0",
  "readbuffer-unattached-other-framebuffer 0",
  "clearbufferfi-valid 0",
  "clearbufferfi-depth 1280",
  "clearbufferfi-color 1280",
  "clearbufferfi-missing 0",
  "clear-depth-one 0",
  "clear-stencil-one 0",
  "compressed-image2d 0",
  "compressed-sub2d 0",
  "compressed-image3d 0",
  "compressed-sub3d 0",
  "bigblock-linked true",
  "bigblock-count 300",
  "bigblock-indices 300",
  "bigblock-error 0",
  "compressed-u16-byte-off16 0",
  "compressed-u16-byte-off8 1281",
  "compressed-u32-byte-off16 0",
  "compressed-u32-byte-off4-len4 1281",
  // A view shorter than the region and the pixel storage parameters need is refused with
  // INVALID_OPERATION and nothing is uploaded; an exact one is accepted.
  "sub3d-short 1282",
  "sub3d-exact 0",
  "image3d-short 1282",
  "image3d-exact 0",
  "sub3d-short-error 1282",
  "sub3d-short-unchanged true",
  "sub2d-short 1282",
  "sub2d-exact 0",
  "image2d-short 1282",
  "image2d-exact 0",
  "unpack-row-skip-short 1282",
  "unpack-row-skip-exact 1282",
  "unpack-align-short 1282",
  "unpack-align-exact 0",
  "imageheight-missing 1282",
  "imageheight-39 1282",
  "imageheight-40 0",
  "imageheight-63 0",
  "imageheight-160 0",
  "imageheight-skipimage-103 1282",
  "imageheight-skipimage-104 0",
  "image3d-imageheight-missing 1282",
  "image3d-imageheight-40 0",
  "imageheight-2d-39 1282",
  "imageheight-2d-40 0",
  "imageheight-2d-img2-40 0",
  "imageheight-2d-skipimages-7 1282",
  "imageheight-2d-skipimages-8 0",
  // A rejected pixel-store value leaves the driver's state and the runtime's count as they were.
  "unpack-negative-skip 1281",
  "unpack-negative-skip-short 1282",
  "unpack-negative-skip-exact 0",
  "unpack-negative-skip-state 0",
  // Packed pairs the count used to miss read four bytes a pixel; unknown pairs are refused.
  "rgb9e5-short 1282",
  "rgba-integer-2-10-10-10-short 1282",
];

const app = join(dir, "spec");
cpSync(join(HERE, "fixtures", "webgl2-spec"), app, { recursive: true });
const exe = join(dir, "bin", "spec");
const build = spawnSync("node", ["compiler/cli.ts", "build", app, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const run = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "spec.png"), NATIVE_STEPS: "frame 0 | print #log" },
});
if (run.status !== 0) throw new Error(`run failed (exit ${run.status})\n${run.stderr}`);
const out = (run.stdout as string).split("\n").map((line) => line.trim()).filter((line) => line !== "");
const got = out.slice(-rows.length);
const wrong: string[] = [];
for (let i = 0; i < rows.length; i++) {
  if (got[i] !== rows[i]) wrong.push(`row ${i}: got ${JSON.stringify(got[i])} want ${JSON.stringify(rows[i])}`);
}
check("every validation row answers as Chrome does", wrong.length === 0,
  wrong.slice(0, 12).join("; ") + (wrong.length > 12 ? `; and ${wrong.length - 12} more` : ""));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
