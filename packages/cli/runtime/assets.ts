// Where a built app's own files live at runtime.
//
// A release build copies everything the app reads (images, @font-face files, files a script
// fetches, its style sheets) into a bundle beside the executable and records the paths in its
// tables relative to that bundle. The host reports the bundle's directory at startup — the .app's
// Resources on macOS, the directory beside the executable elsewhere — and every path a host call
// receives goes through here. A dev build keeps the files where the source has them, and a path
// that is already absolute passes through untouched.

let root = "";

/** Records the directory the app's files were copied into; "" for a build that isn't bundled. */
export function setAssetRoot(dir: string): void {
  root = dir === "" ? "" : dir.replace(/\/+$/, "");
}

/** The directory the app's files were copied into, or "" for a build that isn't bundled. */
export function assetRoot(): string {
  return root;
}

/** Whether a path is absolute rather than relative to the bundle: a POSIX path, a Windows drive
 *  path (`C:\…`, `C:/…`), which starts with its drive letter rather than a slash, or a Windows
 *  UNC path (`\\server\share\…`, and the `\\?\` form), which starts with two backslashes. */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** The place on disk a path the build wrote names: the bundle's copy of a relative path, or the
 *  absolute path itself (a dev build's, one a script built from a directory, or one the data:
 *  decoder wrote into the temporary directory). */
export function assetPath(path: string): string {
  if (path === "" || isAbsolutePath(path) || root === "") return path;
  return root + "/" + path;
}
