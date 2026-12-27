// What `--release` does for a build: Linux packages the bundle a build writes into a .deb and an
// AppImage, macOS signs and packages inside the build, and Windows has no release packaging yet.
//
// The host and the target both answer. `SCRIPTC_TARGET` can name another platform, and finishing a
// build for one platform with another platform's packager would label the app wrongly (a Linux
// packager writing a .deb for a macOS target, the macOS signing path for a Linux target), so a
// target that isn't the host's is refused rather than packaged.
//
// Kept apart from cli.ts so the decision can be reasoned about (and tested) without a build.

import { buildTarget, isWindowsTarget } from "./native-host.ts";

/** A platform `--release` knows how to finish a build on. */
export type ReleasePlatform = "macos" | "linux" | "windows";

/** What `--release` reaches for, or the refusal to print before anything compiles. */
export type ReleasePlan =
  | { kind: "macos" }
  | { kind: "linux" }
  | { kind: "refused"; message: string };

/** What a Windows build is told, whichever side of the build names Windows. */
export const WINDOWS_RELEASE_UNSUPPORTED =
  "native: --release has no Windows packaging yet; build without --release to make a Windows executable";

/** What a build run on Windows is told, since no release path of its own exists there. */
export const WINDOWS_HOST_RELEASE_UNSUPPORTED =
  "native: --release isn't supported when the CLI runs on Windows; build without --release";

/** The platform a scriptc target names, or null when it names none of the three. */
export function releasePlatformOf(target: string): ReleasePlatform | null {
  if (isWindowsTarget(target)) return "windows";
  if (/darwin|macos|apple/.test(target)) return "macos";
  if (/linux/.test(target)) return "linux";
  return null;
}

/** The platform the CLI runs on, as a release platform. */
export function hostReleasePlatform(platform: NodeJS.Platform): ReleasePlatform {
  if (platform === "win32") return "windows";
  return platform === "darwin" ? "macos" : "linux";
}

/** What `--release` should do for a build of `platform` aimed at `target`. */
export function releasePlan(platform: NodeJS.Platform = process.platform,
                            target: string | null = buildTarget()): ReleasePlan {
  const host = hostReleasePlatform(platform);
  if (host === "windows") return { kind: "refused", message: WINDOWS_HOST_RELEASE_UNSUPPORTED };
  if (target !== null && releasePlatformOf(target) === "windows") {
    return { kind: "refused", message: WINDOWS_RELEASE_UNSUPPORTED };
  }
  const wanted = target === null ? host : releasePlatformOf(target);
  if (wanted !== host) {
    return {
      kind: "refused",
      message: "native: --release packages a macOS or Linux build on the platform it runs on, " +
               `and this build targets ${target}`,
    };
  }
  return { kind: host === "macos" ? "macos" : "linux" };
}
