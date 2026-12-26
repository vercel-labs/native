// The Linux host's image decoders and image table (tests/linux-image-limits.c drives them): a
// GIF, PNG or JPEG whose header names a picture past the size limits is refused before its pixels
// are allocated, whatever its GIF signature says, and an image the runtime releases frees its
// entry for the next decode. This builds the harness with the host's own sources and libraries.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

if (process.platform !== "linux") {
  console.log("ok   the Linux host's image table is Linux's (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

const cli = join(import.meta.dirname, "..");
const host = join(cli, "host");
const dir = mkdtempSync(join(tmpdir(), "native-image-limits-"));
const bin = join(dir, "linux-image-limits");

const packages = ["cairo", "freetype2", "fontconfig", "harfbuzz", "libpng", "libjpeg", "libgif", "dbus-1", "alsa",
  "sqlite3", "egl", "gl", "zlib"];
const cflags = spawnSync("pkg-config", ["--cflags", ...packages], { encoding: "utf8" });
const libs = spawnSync("pkg-config", ["--libs", ...packages], { encoding: "utf8" });
ok("the host's pkg-config flags are available", cflags.status === 0 && libs.status === 0,
  `${cflags.error?.message ?? ""} ${libs.error?.message ?? ""} ${((cflags.stderr ?? "") + (libs.stderr ?? "")).trim().slice(-600)}`);

if (cflags.status === 0 && libs.status === 0) {
  const wayland = ["wayland-client-protocol", "xdg-shell-client-protocol",
    "xdg-decoration-unstable-v1-client-protocol", "fractional-scale-v1-client-protocol",
    "viewporter-client-protocol", "presentation-time-client-protocol",
    "text-input-unstable-v3-client-protocol", "cursor-shape-v1-client-protocol",
    "tablet-v2-client-protocol"].map((name) => join(host, "vendor", "wayland", `${name}.c`));
  // AddressSanitizer's leak check is what finds a decode that leaves an allocation behind.
  const build = spawnSync("cc", ["-O1", "-g", "-Wall", "-std=gnu11", "-fsanitize=address", "-fno-omit-frame-pointer",
    "-DNATIVE_NO_FFMPEG", "-DNATIVE_NO_VULKAN", "-DNATIVE_IMAGE_TEST",
    "-I", host, "-I", join(host, "vendor", "xcb"), "-I", join(host, "vendor", "xkbcommon"),
    ...cflags.stdout.trim().split(/\s+/).filter(Boolean),
    join(import.meta.dirname, "linux-image-limits.c"),
    join(host, "linux.c"), join(host, "audio.c"), join(host, "audio-decode.c"),
    join(host, "stb_vorbis_impl.c"), join(host, "svg-filter.c"),
    ...["linux_window.c", "linux_window_backend.c", "linux_window_x11.c", "linux_wayland.c",
      "clipboard_transfer.c", "compositor/vulkan.c", "compositor/gpu_vulkan.c"].map((name) => join(host, name)),
    join(host, "vendor", "xcb", "xcb_dyn.c"), join(host, "vendor", "wayland", "wayland_dyn.c"),
    ...wayland, ...libs.stdout.trim().split(/\s+/).filter(Boolean), "-ldl", "-lpthread", "-lm", "-o", bin],
  { encoding: "utf8" });
  ok("the image harness builds", build.status === 0 && build.error === undefined,
    `${build.error?.message ?? ""} ${(build.stderr ?? "").slice(-1400)}`);

  if (build.status === 0) {
    // A single allocation is capped well below what a refused header names: a decoder that
    // allocated the picture anyway fails here rather than leaning on overcommit.
    const asan = "detect_leaks=1:allocator_may_return_null=1:max_allocation_size_mb=4000";
    const run = spawnSync(bin, [dir], { encoding: "utf8", timeout: 120000, env: { ...process.env, ASAN_OPTIONS: asan } });
    const failure = (r: typeof run): string =>
      `${r.status} ${r.error?.message ?? ""} ${(r.stderr ?? "").slice(-800)}`;
    ok("the harness runs", run.status === 0 && run.error === undefined, failure(run));
    const rows = new Map<string, number[]>();
    let released: number[] | null = null;
    for (const line of (run.stdout ?? "").trim().split("\n")) {
      const [name, ...rest] = line.split(" ");
      const values = rest.map(Number);
      if (name === "released") released = values;
      else if (name !== undefined && !rows.has(name)) rows.set(name, values);
      else if (name !== undefined) rows.set(`${name}#2`, values);
    }
    const row = (name: string): number[] => rows.get(name) ?? [];
    const decoded = (name: string, w: number, h: number): boolean => row(name)[0]! >= 0 && row(name)[1] === w && row(name)[2] === h;
    const refused = (name: string): boolean => row(name)[0] === -1;
    ok("a small GIF decodes", decoded("small.gif", 2, 2), JSON.stringify(row("small.gif")));
    ok("a GIF whose screen is past the limits is refused", refused("screen.gif"), JSON.stringify(row("screen.gif")));
    ok("a GIF with another signature is held to the same limits", refused("signature.gif"), JSON.stringify(row("signature.gif")));
    ok("a GIF whose frame is past the limits is refused", refused("frame.gif"), JSON.stringify(row("frame.gif")));
    ok("a small PNG decodes", decoded("small.png", 4, 4), JSON.stringify(row("small.png")));
    ok("a PNG whose header is past the limits is refused", refused("big.png"), JSON.stringify(row("big.png")));
    ok("a small JPEG decodes", decoded("small.jpg", 16, 16), JSON.stringify(row("small.jpg")));
    ok("a JPEG whose frame is past the limits is refused", refused("big.jpg"), JSON.stringify(row("big.jpg")));
    ok("a released image reports no size", released !== null && released[1] === 0 && released[2] === 0, JSON.stringify(released));
    const again = row("small.gif#2");
    ok("loading a released image's path decodes it afresh, into the freed entry",
      again[0] === row("small.gif")[0] && again[1] === 3 && again[2] === 3, JSON.stringify(again));

    // A fatal error partway through a JPEG's scanlines frees the pixels and the scanline buffer.
    const fatal = spawnSync(bin, [dir, "jpeg-fatal"], { encoding: "utf8", timeout: 120000,
      env: { ...process.env, ASAN_OPTIONS: asan, NATIVE_TEST_JPEG_FATAL: "1" } });
    ok("a JPEG decode that fails partway is refused", (fatal.stdout ?? "").includes("fatal.jpg -1 "), failure(fatal));
    ok("a JPEG decode that fails partway leaks nothing", fatal.status === 0 && fatal.error === undefined &&
      !(fatal.stderr ?? "").includes("LeakSanitizer"), failure(fatal));
  }
}

if (failed > 0) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall passed");
