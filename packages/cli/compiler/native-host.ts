// The host a build links against: host/windows.cpp when the target is Windows, host/macos.m on
// macOS, and the headless host/linux.c elsewhere, plus the portable sources every host shares
// (the Web Audio engine and its decoders). Each is compiled to an object file the FFI manifest
// points scriptc at.
//
// A Windows target is the build host's own when native runs on Windows, and the one scriptc is
// cross-compiling for when SCRIPTC_TARGET names it. Either way scriptc links the app with zig, so
// the host is built with zig as well, for the target that link names.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { clearToolOutput, ensureBuildRoot, writeBuildFile } from "./build-dir.ts";

export const MACOS = process.platform === "darwin";
export const WINDOWS = process.platform === "win32";

/** The target scriptc builds for: SCRIPTC_TARGET when it is set, else this platform's own. */
export function buildTarget(): string | null {
  const target = process.env.SCRIPTC_TARGET;
  return target !== undefined && target.trim() !== "" ? target.trim() : null;
}

/** Whether a target names Windows, either the GNU or the MSVC flavor. */
export function isWindowsTarget(target: string | null): boolean {
  return target !== null && /windows/.test(target);
}

/** Whether this build makes a Windows executable. */
export function buildingWindows(platform: NodeJS.Platform = process.platform, target = buildTarget()): boolean {
  return platform === "win32" || isWindowsTarget(target);
}

/** The host source for this platform and target. */
export function hostSource(hostDir: string, platform: NodeJS.Platform = process.platform, target = buildTarget()): string {
  if (buildingWindows(platform, target)) return join(hostDir, "windows.cpp");
  return join(hostDir, platform === "darwin" ? "macos.m" : "linux.c");
}

/** The portable parts of the host: the Web Audio engine, its decoders, and the SVG filter
 *  pixel engine. */
export const HOST_COMMON_SOURCES = ["audio.c", "audio-decode.c", "stb_vorbis_impl.c", "svg-filter.c"];

/**
 * The compositor's shared core and its C++ backends (D3D11 today, D3D12 as the GPU rasterizer
 * lands), for a Windows target. macOS and Linux include the core into their own host source;
 * Windows compiles it into objects of its own, since its host is C++ and the core is C.
 */
export const WINDOWS_COMPOSITOR_SOURCES = [
  "compositor/compositor.c",
  "compositor/layers.c",
  "compositor/tiles.c",
  "compositor/chunks.c",
  "compositor/d3d11.cpp",
  // The backend-neutral GPU scene and its D3D12 device: gpu_scene_win.c compiles the shared
  // builder as C against the Windows command struct, and gpu_d3d12.cpp draws it. Both are inert
  // unless NATIVE_GPU_RASTER=1 makes a frame take that path.
  "compositor/gpu_atlas.c",
  "compositor/gpu_scene_win.c",
  "compositor/gpu_d3d12.cpp",
];

/** The Wayland window layer and its checked-in protocol glue, for a Linux target. It is a
 *  separate translation unit so a headless or X11 build never pulls the Wayland code in. */
export const LINUX_WINDOW_SOURCES = [
  "linux_window.c",
  "linux_window_backend.c",
  "linux_window_x11.c",
  "linux_wayland.c",
  "clipboard_transfer.c",
  "vendor/xcb/xcb_dyn.c",
  "vendor/wayland/wayland_dyn.c",
  "vendor/wayland/wayland-client-protocol.c",
  "vendor/wayland/xdg-shell-client-protocol.c",
  "vendor/wayland/xdg-decoration-unstable-v1-client-protocol.c",
  "vendor/wayland/fractional-scale-v1-client-protocol.c",
  "vendor/wayland/viewporter-client-protocol.c",
  "vendor/wayland/presentation-time-client-protocol.c",
  "vendor/wayland/text-input-unstable-v3-client-protocol.c",
  "vendor/wayland/cursor-shape-v1-client-protocol.c",
  "vendor/wayland/tablet-v2-client-protocol.c",
];

/** The Vulkan compositor backend, for a Linux target: the window presenter and the GPU rasterizer
 *  draw through it, and libvulkan.so.1 is only ever opened at run time. The compositor core it
 *  calls is part of the host source itself, as on macOS. */
export const LINUX_GPU_SOURCES = [
  "compositor/vulkan.c",
];

/** Every source a build compiles into the host, the platform's own first. */

/** The source that shows the platform's own file dialogs (host/picker-*), compiled the way the
 *  platform's host source is. */
export function pickerSource(hostDir: string, platform: NodeJS.Platform = process.platform,
                             target = buildTarget()): string {
  if (buildingWindows(platform, target)) return join(hostDir, "picker-windows.cpp");
  return join(hostDir, platform === "darwin" ? "picker-macos.m" : "picker-linux.c");
}

/** Whether a source is compiled like the platform's host source (as Objective-C on macOS, C++
 *  on Windows): the platform host itself, and the file dialogs beside it. */
export function isPlatformSource(source: string, hostDir: string, platform: NodeJS.Platform = process.platform,
                                 target = buildTarget()): boolean {
  return resolve(source) === resolve(hostSource(hostDir, platform, target)) ||
    resolve(source) === resolve(pickerSource(hostDir, platform, target));
}

/** Every source a build compiles into the host, the platform's own first. A build links the file
 *  dialogs only when the app can open a picker (`withPickers`), and the File System Access API's
 *  folder handles only when the app can hold one (`withFsa`); everything else is shared. */

export function hostSources(hostDir: string, platform: NodeJS.Platform = process.platform,
                             target = buildTarget(), withPickers: boolean = true,
                             withFsa: boolean = withPickers): string[] {
  const sources = [hostSource(hostDir, platform, target)];
  if (withPickers || withFsa) {
    sources.push(pickerSource(hostDir, platform, target));
    // The folder walk is only reachable from the file features; an app without them links none
    // of it, just as it links none of the picker.
    sources.push(join(hostDir, "file-walk.c"));
  }
  // A folder handle is the File System Access API's own code: an app that can open a picker but
  // never holds a handle links none of it, just as it links none of a feature it never calls.
  if (withFsa) sources.push(join(hostDir, "fsa-dir.c"));
  sources.push(...HOST_COMMON_SOURCES.map((name) => join(hostDir, name)));
  if (buildingWindows(platform, target)) {
    for (const name of WINDOWS_COMPOSITOR_SOURCES) sources.push(join(hostDir, name));
  } else if (platform !== "darwin") {
    for (const name of LINUX_WINDOW_SOURCES) sources.push(join(hostDir, name));
    for (const name of LINUX_GPU_SOURCES) sources.push(join(hostDir, name));
  }
  return sources;
}

/** The content of a host source and every file it includes by quoted path, in one digest. The
 *  macOS host includes the compositor's sources, so a change to metal.m is a change to it even
 *  though macos.m itself is byte for byte the same. */
export function hostSourceDigest(source: string): string {
  const hash = createHash("sha256");
  const seen = new Set<string>();
  const visit = (file: string): void => {
    const path = resolve(file);
    if (seen.has(path)) return;
    seen.add(path);
    const text = readFileSync(path, "utf8");
    hash.update(path).update("\0").update(text).update("\0");
    for (const match of text.matchAll(/^[ \t]*#[ \t]*include[ \t]*"([^"]+)"[ \t]*$/gm)) {
      const included = resolve(dirname(path), match[1]);
      if (existsSync(included)) visit(included);
    }
  };
  visit(source);
  return hash.digest("hex");
}

/** The import library a Windows build links for winsqlite3.dll, made from the .def beside the
 *  host sources with the toolchain's own dlltool. The DLL is Windows' own (Windows 10 and later
 *  ship it), and zig's sysroot carries no import library for it. */
export function windowsSqliteImportLibrary(hostDir: string, buildDir: string): string {
  const def = join(hostDir, "vendor", "winsqlite3.def");
  const lib = join(buildDir, "winsqlite3.a");
  // Only a regular file of this build's own is reused: a link planted at the name is removed
  // itself below, so dlltool writes a file rather than through it.
  try {
    const held = lstatSync(lib);
    if (held.isFile() && held.mtimeMs >= statSync(def).mtimeMs) return lib;
  } catch {
    // Nothing usable is there yet; the import library is made below.
  }
  clearToolOutput(buildDir, lib);
  const made = spawnSync("zig", ["dlltool", "-d", def, "-l", lib]);
  if (made.error !== undefined || made.status !== 0 || !existsSync(lib)) {
    const why = made.error !== undefined ? made.error.message : `zig dlltool exited ${made.status}`;
    throw new Error(`failed to make the winsqlite3 import library: ${why}`);
  }
  return lib;
}

/** Whether a host source is one of the compositor's C++ backends, which need the C++ toolchain. */
export function isCompositorBackend(hostSrc: string): boolean {
  return /compositor[\\/][^\\/]+\.cpp$/.test(hostSrc);
}

/** The compiler and flags for the compositor's C++ backend: the same toolchain the Windows host
 *  uses, since its objects link into the same program. */
export function hostCompositorCompileCommand(hostSrc: string, outObj: string, platform: NodeJS.Platform = process.platform,
                                             target = buildTarget()): { cc: string; args: string[] } {
  return windowsHostCommand(hostSrc, outObj, target);
}

/** The libraries the Linux host links, as names for the linker. */
export const LINUX_HOST_LIBRARIES = ["cairo", "freetype", "fontconfig", "harfbuzz", "png", "jpeg", "gif", "dbus-1", "asound", "EGL", "GL", "pthread", "sqlite3", "m"];

/** The libraries the Windows host links: Direct2D, DirectWrite, Direct3D 11 and the platform's own. */
export const WINDOWS_HOST_LIBRARIES = [
  "d2d1", "dwrite", "d3d11", "dxgi", "windowscodecs", "uuid", "user32", "gdi32", "ole32",
  "oleaut32", "shcore", "advapi32", "shell32", "uiautomationcore", "imm32", "winmm",
];

/** Packages the Linux host's headers come from, through pkg-config. */
const LINUX_HOST_PACKAGES = ["cairo", "freetype2", "fontconfig", "harfbuzz", "libpng", "libjpeg", "libgif", "dbus-1", "alsa", "sqlite3", "egl", "gl"];

/** What a build tells the user to install when pkg-config itself is missing. */
const LINUX_HOST_INSTALL = "install build-essential (for cc), clang, pkg-config, libcairo2-dev, libfreetype-dev, libfontconfig-dev, libharfbuzz-dev, libpng-dev, libjpeg-dev, libgif-dev, libdbus-1-dev, libasound2-dev, libsqlite3-dev, libegl-dev and libgl-dev";

/** The compile flags those packages name. A release can ship a package's headers without a .pc
 *  file — Ubuntu 22.04's libgif-dev has no libgif.pc, while 24.04 and later ship one — and one
 *  such package fails the query for all of them. Its header is in the compiler's default include
 *  path, so the package contributes no flags; a dev package missing altogether then fails at its
 *  first include, which names the header. */
function linuxHostCflags(): string[] {
  const all = spawnSync("pkg-config", ["--cflags", ...LINUX_HOST_PACKAGES], { encoding: "utf8" });
  if (all.error !== undefined) throw new Error(`failed to run pkg-config; ${LINUX_HOST_INSTALL}`);
  if (all.status === 0) return all.stdout.trim().split(/\s+/).filter(Boolean);
  // The package without a .pc file fails the one query, so ask each on its own and take the flags
  // of the ones pkg-config names.
  const flags: string[] = [];
  for (const name of LINUX_HOST_PACKAGES) {
    const one = spawnSync("pkg-config", ["--cflags", name], { encoding: "utf8" });
    if (one.error !== undefined) throw new Error(`failed to run pkg-config; ${LINUX_HOST_INSTALL}`);
    if (one.status === 0) flags.push(...one.stdout.trim().split(/\s+/).filter(Boolean));
  }
  return [...new Set(flags)];
}

/** Whether a command is on the PATH, which decides how the Windows host is compiled. */
function onPath(command: string): boolean {
  const probe = process.platform === "win32"
    ? spawnSync("where.exe", [command], { stdio: "ignore" })
    : spawnSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
  return !probe.error && probe.status === 0;
}

/** The name of the generated header the macOS host includes, in the build directory. */
export const METAL_SHADER_HEADER = "native-metal-shaders.h";

/** The compositor's shaders, compiled for this Mac: the header the host compiles in carries the
 *  metallib and the source the app falls back to, and the key covers both. */
export interface MetalShaders {
  header: string;
  /** Digest of everything the header was made from; the host objects' key includes it. */
  key: string;
  /** Whether the header carries a metallib. Without one the app compiles at launch. */
  precompiled: boolean;
  /** What to tell the user when the build could not precompile the shaders. */
  note: string;
}

/** Whether the Mac's Xcode toolchain has the offline Metal compiler, `xcrun metal`. A Mac with
 *  only the command line tools has the compiler itself but no way to ask it for a metallib. */
function hasMetalTools(): boolean {
  for (const tool of ["metal", "metallib"]) {
    const probe = spawnSync("xcrun", ["--sdk", "macosx", "--find", tool], { encoding: "utf8" });
    if (probe.error !== undefined || probe.status !== 0 || probe.stdout.trim() === "") return false;
  }
  return true;
}

/** A C string literal for `text`, one source line at a time, which is what the generated header
 *  holds so a build without a metallib can still compile the shaders at launch. */
function cString(text: string): string {
  const lines = text.split("\n");
  return lines.map((line, i) => {
    let out = '"';
    for (const ch of line) {
      if (ch === "\\") out += "\\\\";
      else if (ch === '"') out += '\\"';
      else if (ch === "\t") out += "\\t";
      else if (ch >= " " && ch <= "~") out += ch;
      else out += "\\" + ch.codePointAt(0)!.toString(8).padStart(3, "0");
    }
    out += i === lines.length - 1 ? '"' : '\\n"';
    return out;
  }).join("\n  ");
}

/** The shaders compile at Metal 3.0, which macOS 13 provides and every newer macOS runs. The build
 *  Mac's toolchain otherwise takes its own newest version (Metal 4.0 from the runtime compiler on
 *  macOS 26 and 27, 4.1 from Xcode 27's `metal`), and a library that asks for a language version
 *  the running OS does not have is rejected. */
export const METAL_LANGUAGE_VERSION = { major: 3, minor: 0 } as const;
/** The app's macOS deployment floor. Only `xcrun metal` can record it: Xcode's toolchain targets
 *  an older OS than the Mac it runs on, while the runtime compiler used by the capture helper has
 *  no deployment-target option and always targets the build OS. */
const METAL_MACOS_MIN = "14.0";
/** The flags `xcrun metal` needs to record the floor and the language version. */
const METAL_TOOLCHAIN_FLAGS = [`-mmacosx-version-min=${METAL_MACOS_MIN}`,
                               `-std=metal${METAL_LANGUAGE_VERSION.major}.${METAL_LANGUAGE_VERSION.minor}`];

/** What the VERS records in a metallib ask of the OS: the newest Metal language version, and the
 *  newest macOS deployment target (Darwin major - 17; null when the record names no target). A
 *  metallib carries one record per AIR module. */
export interface MetallibVers {
  language: { major: number; minor: number } | null;
  deployment: number | null;
  records: number;
}

/** Reads the VERS records a metallib carries, so the build can refuse one that asks for a newer
 *  Metal language version than the app supports (a record is marked "VERS", then an 8-byte size
 *  and the macOS platform, then the target and language version). */
export function metallibVers(bytes: Buffer): MetallibVers {
  let records = 0;
  let deployment: number | null = null;
  let language: { major: number; minor: number } | null = null;
  for (let at = bytes.indexOf("VERS"); at >= 0; at = bytes.indexOf("VERS", at + 1)) {
    // Platform 2 is macOS; a record for another platform is not an ask this app has to meet.
    if (at + 14 > bytes.length || bytes.readUInt16LE(at + 4) !== 8 || bytes.readUInt16LE(at + 6) !== 2) continue;
    records++;
    const target = bytes.readUInt16LE(at + 8);
    if (deployment === null || target > deployment) deployment = target;
    const major = bytes.readUInt16LE(at + 10);
    const minor = bytes.readUInt16LE(at + 12);
    if (language === null || major > language.major || (major === language.major && minor > language.minor)) {
      language = { major, minor };
    }
  }
  return { language, deployment, records };
}

/** Whether a metallib asks for a newer Metal language version than the app's floor. */
export function metallibTooNew(bytes: Buffer): boolean {
  const { language } = metallibVers(bytes);
  if (language === null) return false;
  return language.major > METAL_LANGUAGE_VERSION.major ||
    (language.major === METAL_LANGUAGE_VERSION.major && language.minor > METAL_LANGUAGE_VERSION.minor);
}

/** The header's text for a metallib (which may be empty) and the shader source. */
function shaderHeader(bytes: Buffer | null, source: string): string {
  const byteLines: string[] = [];
  if (bytes === null) {
    byteLines.push("  0,");
  } else {
    for (let i = 0; i < bytes.length; i += 16) {
      byteLines.push("  " + Array.from(bytes.subarray(i, i + 16), (b) => "0x" + b.toString(16).padStart(2, "0")).join(", ") + ",");
    }
  }
  return [
    "// Generated by native from host/compositor/shaders.metal. Do not edit.",
    "#ifndef NATIVE_METAL_SHADERS_H",
    "#define NATIVE_METAL_SHADERS_H",
    "",
    "#include <stddef.h>",
    "",
    "// The compositor's shaders, compiled when the app was built. Empty when the build could",
    "// not precompile them, in which case the source below is compiled at launch.",
    "static const unsigned char native_quad_metallib[] = {",
    ...byteLines,
    "};",
    `static const size_t native_quad_metallib_len = ${bytes === null ? 0 : bytes.length};`,
    "",
    "// The same shaders in source, for a build that could not carry the compiled form.",
    "static const char native_quad_shader_source[] =",
    "  " + cString(source) + ";",
    "",
    "#endif",
    "",
  ].join("\n");
}

/**
 * Compiles the compositor's Metal shaders into the build directory, as the header the host
 * includes. `xcrun metal` and `metallib` make the metallib when Xcode's toolchain is installed.
 * Without it, the Metal compiler every Mac has still produces one at build time: capture-shaders
 * takes the AIR library it writes. When neither can, the header carries only the source, and the
 * app compiles that at launch.
 *
 * Both compile at Metal 3.0, the language version every macOS the host supports has. Xcode's
 * `xcrun metal` can also record the macOS 14.0 deployment floor; the runtime compiler the capture
 * helper uses cannot target an older OS than the build Mac, so a library captured on a newer Mac
 * only runs there. The app falls back to compiling the source when opening the library or building
 * its pipelines fails, which covers an app carried to an older macOS.
 */
/** Inlines quoted includes from the shader's directory into its text. The Metal compiler opens a
 *  file's includes by path, but `newLibraryWithSource` (the launch-time fallback) and the capture
 *  helper receive the text alone, so the header's source must already carry the shared layouts. */
function inlineLocalIncludes(source: string, dir: string): string {
  return source.replace(/^[ \t]*#[ \t]*include[ \t]*"([^"]+)"[ \t]*$/gm, (line, name: string) => {
    const path = join(dir, name);
    if (!existsSync(path)) return line;
    return inlineLocalIncludes(readFileSync(path, "utf8"), dir);
  });
}

export function prepareMetalShaders(hostDir: string, buildDir: string,
                                    platform: NodeJS.Platform = process.platform): MetalShaders | null {
  if (platform !== "darwin") return null;
  // The objects directory is a cache's own and a fresh cache has none: it is made here, and a
  // link planted at its name is refused rather than written through.
  ensureBuildRoot(buildDir);
  const shaderPath = join(hostDir, "compositor", "shaders.metal");
  const source = inlineLocalIncludes(readFileSync(shaderPath, "utf8"), join(hostDir, "compositor"));
  const helperPath = join(hostDir, "compositor", "capture-shaders.m");
  const helperSource = readFileSync(helperPath, "utf8");
  // The helper archives the pipelines shader_manifest.h names, so a change to the manifest (or to
  // the Metal descriptor built from it) is a change to what the build captures.
  const manifestSource = readFileSync(join(hostDir, "compositor", "shader_manifest.h"), "utf8") +
    "\0" + readFileSync(join(hostDir, "compositor", "shader_manifest_metal.h"), "utf8");
  const headerPath = join(buildDir, METAL_SHADER_HEADER);
  const metallibPath = join(buildDir, "native-metal-shaders.metallib");
  const keyPath = headerPath + ".key";
  const tools = hasMetalTools();
  // The toolchain and the flags belong in the key: a build that had no Metal compiler is worth
  // redoing once one is installed, and a header built with different flags must be rebuilt.
  const key = createHash("sha256")
    .update(source).update("\0").update(helperSource).update("\0")
    .update(manifestSource).update("\0")
    .update(METAL_TOOLCHAIN_FLAGS.join(" ")).update("\0")
    .update(tools ? "xcrun" : "capture")
    .digest("hex");
  if (existsSync(headerPath) && existsSync(keyPath) && readFileSync(keyPath, "utf8") === key) {
    const header = readFileSync(headerPath, "utf8");
    const precompiled = /native_quad_metallib_len = [1-9]/.test(header);
    return {
      header,
      key: createHash("sha256").update(key).update(header).digest("hex"),
      precompiled,
      note: precompiled ? "" : "no Metal toolchain was available, so the compositor's shaders were not precompiled",
    };
  }
  // Both compilers get this file: its includes are already inlined, so a header the build did not
  // precompile still compiles at launch from the source string the header carries.
  const compiledShaderPath = join(buildDir, "shaders-inlined.metal");
  writeBuildFile(buildDir, compiledShaderPath, source);
  let bytes: Buffer | null = null;
  let note = "";
  if (tools) {
    const air = join(buildDir, "native-metal-shaders.air");
    // The toolchain writes each output: a link or a directory planted at its name is removed
    // first, so it writes a file of its own.
    clearToolOutput(buildDir, air);
    const compiled = spawnSync("xcrun", ["--sdk", "macosx", "metal", ...METAL_TOOLCHAIN_FLAGS, "-c", compiledShaderPath, "-o", air],
                                { encoding: "utf8" });
    // `metallib` links the AIR the compile step wrote and takes no deployment-target flag: the
    // target is recorded in the AIR by `metal -mmacosx-version-min=14.0` above. The clang-style
    // flag is not a metallib option, and passing it makes the link fail (which would drop this
    // build to the capture path and lose the macOS 14-targeted library).
    let linked = compiled;
    if (compiled.status === 0 && !compiled.error) {
      clearToolOutput(buildDir, metallibPath);
      linked = spawnSync("xcrun", ["--sdk", "macosx", "metallib", air, "-o", metallibPath], { encoding: "utf8" });
    }
    if (compiled.status === 0 && linked.status === 0 && !linked.error && existsSync(metallibPath)) {
      const built = readFileSync(metallibPath);
      if (metallibTooNew(built)) {
        const asked = metallibVers(built).language;
        note = `the Metal toolchain produced a ${asked === null ? "?" : asked.major + "." + asked.minor} library, newer than the ` +
          `${METAL_LANGUAGE_VERSION.major}.${METAL_LANGUAGE_VERSION.minor} the app supports; using the pinned capture instead`;
      } else {
        bytes = built;
      }
    } else {
      note = `the Metal toolchain did not compile the shaders: ${(compiled.stderr || linked.stderr || "").trim() || "no output"}`;
    }
  }
  if (bytes === null) {
    // The Metal compiler is part of every Mac even where its command line tools are not. A small
    // helper compiles the source with it and takes the AIR metallib it writes.
    const helperBin = join(buildDir, "capture-shaders");
    clearToolOutput(buildDir, helperBin);
    const toolchain = macosToolchain();
    const helper = spawnSync(toolchain.cc, [...macosSdkFlags(), "-fobjc-arc", "-O2", "-Wall", "-framework", "Metal",
                                            "-framework", "Foundation", helperPath, "-o", helperBin], { encoding: "utf8" });
    if (helper.status === 0 && !helper.error) {
      clearToolOutput(buildDir, metallibPath);
      const captured = spawnSync(helperBin, [compiledShaderPath, metallibPath], { encoding: "utf8" });
      if (captured.status === 0 && !captured.error && existsSync(metallibPath)) {
        const capturedBytes = readFileSync(metallibPath);
        if (metallibTooNew(capturedBytes)) {
          const asked = metallibVers(capturedBytes).language;
          if (note === "") {
            note = `the Metal compiler produced a ${asked === null ? "?" : asked.major + "." + asked.minor} library, newer than the ` +
              `${METAL_LANGUAGE_VERSION.major}.${METAL_LANGUAGE_VERSION.minor} the app supports`;
          }
        } else {
          bytes = capturedBytes;
          note = "";
        }
      } else if (note === "") {
        note = `the Metal compiler could not make the shaders' library: ${(captured.stderr || "").trim() || "no output"}`;
      }
    } else if (note === "") {
      note = `the shader capture helper did not build: ${(helper.stderr || "").trim() || "no output"}`;
    }
  }
  const header = shaderHeader(bytes, source);
  writeBuildFile(buildDir, headerPath, header);
  writeBuildFile(buildDir, keyPath, key);
  return {
    header,
    key: createHash("sha256").update(key).update(header).digest("hex"),
    precompiled: bytes !== null,
    note,
  };
}

/** Extra flags a test build adds to every host compile or link, from NATIVE_HOST_CFLAGS and
 *  NATIVE_HOST_LDFLAGS (space separated). A sanitizer test sets them; a normal build leaves them
 *  unset, so the shipped host is compiled exactly as before. */
function hostExtraFlags(name: string): string[] {
  const raw = process.env[name];
  if (raw === undefined) return [];
  return raw.trim().split(/\s+/).filter(Boolean);
}

/**
 * The clang a macOS host build uses. A developer's PATH often has Homebrew LLVM ahead of Apple's
 * clang, and the two build and link against different toolchains: objects built by one do not
 * link with the other's runtime (an AddressSanitizer build fails with
 * ___asan_version_mismatch_check_apple_clang_<version>), and the newer compiler's defaults are
 * stricter. So the toolchain is resolved the way Xcode intends: xcrun names the clang and its SDK.
 * NATIVE_CLANG overrides the compiler and NATIVE_SDKROOT the SDK; a machine without xcrun falls
 * back to `clang` on PATH.
 */
export function macosToolchain(): { cc: string; sdk: string | null } {
  const xcrun = (args: string[]): string | null => {
    const r = spawnSync("xcrun", args, { encoding: "utf8" });
    const out = (r.stdout ?? "").trim();
    return r.status === 0 && out !== "" ? out : null;
  };
  const override = (name: string): string | null => {
    const value = process.env[name];
    return value !== undefined && value.trim() !== "" ? value.trim() : null;
  };
  return {
    cc: override("NATIVE_CLANG") ?? xcrun(["--find", "clang"]) ?? "clang",
    sdk: override("NATIVE_SDKROOT") ?? xcrun(["--show-sdk-path"]),
  };
}

/** The flags every macOS host or harness compile carries after the compiler: the SDK xcrun names,
 *  so a clang found elsewhere still builds against the same headers and libraries. */
export function macosSdkFlags(): string[] {
  const { sdk } = macosToolchain();
  return sdk === null ? [] : ["-isysroot", sdk];
}

/** The compiler and flags that build the host source. `includeDirs` are searched before the
 *  source's own directory, which is how the generated shader header reaches the macOS host. */
export function hostCompileCommand(hostSrc: string, outObj: string, platform: NodeJS.Platform = process.platform,
                                   target = buildTarget(), includeDirs: string[] = []): { cc: string; args: string[] } {
  if (buildingWindows(platform, target)) return windowsHostCommand(hostSrc, outObj, target);
  if (platform === "darwin") {
    return { cc: macosToolchain().cc, args: ["-c", "-O2", "-fobjc-arc", "-Wall", ...macosSdkFlags(),
                                             ...hostExtraFlags("NATIVE_HOST_CFLAGS"),
                                             ...includeDirs.map((dir) => "-I" + dir), hostSrc, "-o", outObj] };
  }
  const flags: string[] = ["-c", "-O2", "-Wall", ...hostExtraFlags("NATIVE_HOST_CFLAGS")];
  // The video backend needs the FFmpeg headers from host/ffmpeg/prefix, which build.sh makes; a
  // tree without them still builds, with a video element that has no backend.
  const ffmpeg = join(dirname(hostSrc), "ffmpeg", "prefix");
  const ffmpegHeader = join(ffmpeg, "include", "libavformat", "avformat.h");
  if (existsSync(ffmpegHeader)) flags.push("-I" + join(ffmpeg, "include"));
  else flags.push("-DNATIVE_NO_FFMPEG");
  flags.push(...linuxHostCflags());
  flags.push(hostSrc, "-o", outObj);
  return { cc: "cc", args: flags };
}

/** The compiler and flags for one of the portable host sources: plain C, built with the same
 *  toolchain as the platform's own source so the objects link into one program. */
export function hostCommonCompileCommand(hostSrc: string, outObj: string, hostDir: string,
  platform: NodeJS.Platform = process.platform, target = buildTarget()): { cc: string; args: string[] } {
  if (buildingWindows(platform, target)) {
    if (!onPath("zig")) {
      throw new Error(`building for Windows needs zig on the PATH, because scriptc links Windows apps with it: install it from https://ziglang.org/download`);
    }
    const gnu = target === null || /-gnu$/.test(target);
    const triple = gnu ? "x86_64-windows-gnu" : "x86_64-windows-msvc";
    return { cc: "zig", args: ["cc", "-target", triple, "-c", "-O2", "-Wall", "-std=gnu11", "-I", hostDir, hostSrc, "-o", outObj] };
  }
  const vendorIncludes = MACOS || buildingWindows(platform, target)
    ? []
    : ["-I", join(hostDir, "vendor", "xcb"), "-I", join(hostDir, "vendor", "xkbcommon")];
  return {
    cc: MACOS ? macosToolchain().cc : "cc",
    args: ["-c", "-O2", "-Wall", "-std=gnu11", ...(MACOS ? macosSdkFlags() : []), ...hostExtraFlags("NATIVE_HOST_CFLAGS"),
           "-I", hostDir, ...vendorIncludes, hostSrc, "-o", outObj],
  };
}

/** How the Windows host is compiled: the toolchain scriptc's own link is built with. */
function windowsHostCommand(hostSrc: string, outObj: string, target: string | null): { cc: string; args: string[] } {
  // scriptc links a Windows app with zig, for the GNU target, on every platform -- the link line
  // it runs is `zig cc -target x86_64-windows-gnu …` even when the build runs on Windows and the
  // target is its own. The host object has to come from the same toolchain: an MSVC-built object
  // asks the linker for libLIBCMT/libLIBCPMT, which a GNU link has no such archives for. So zig is
  // not a convenience here, it is what the link is made of, and cl alone cannot stand in for it.
  if (!onPath("zig")) {
    throw new Error(`building for Windows needs zig on the PATH, because scriptc links Windows apps with it: install it from https://ziglang.org/download`);
  }
  const gnu = target === null || /-gnu$/.test(target);
  const triple = gnu ? "x86_64-windows-gnu" : "x86_64-windows-msvc";
  // MinGW-w64's d3d12.h must describe MSVC's hidden-pointer return for the COM methods that
  // return a descriptor handle by value; every C++ host source is built with this so a compositor
  // backend that includes the header never disagrees with the device's ABI.
  return { cc: "zig", args: ["c++", "-target", triple, "-c", "-O2", "-Wall", "-fno-exceptions",
                             "-fno-rtti", "-DWIDL_EXPLICIT_AGGREGATE_RETURNS", hostSrc, "-o", outObj] };
}

/** Points a manifest at the platform's libraries and frameworks. */
export function applyHostLink(manifest: { system_libraries?: string[]; frameworks?: string[] },
                              platform: NodeJS.Platform = process.platform, target = buildTarget()): void {
  if (buildingWindows(platform, target)) {
    // AppKit and the other frameworks belong to the macOS host.
    manifest.frameworks = [];
    manifest.system_libraries = [...WINDOWS_HOST_LIBRARIES];
    return;
  }
  if (platform === "darwin") return;
  manifest.frameworks = [];
  manifest.system_libraries = [...LINUX_HOST_LIBRARIES, ...hostExtraFlags("NATIVE_HOST_LDFLAGS")];
}
