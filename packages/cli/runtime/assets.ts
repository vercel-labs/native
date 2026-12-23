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

/** Whether a path names another machine rather than this one: a Windows UNC path
 *  (`\\server\share\…`), its `\\?\` and `\\.\` device forms, or the same with forward
 *  slashes (`//server/share`), which Windows reads the same way. Opening one makes the system
 *  connect to that server, so no image, font or other file the runtime reads may be one. */
export function isRemotePath(path: string): boolean {
  return path.length >= 2 && (path[0] === "\\" || path[0] === "/") && (path[1] === "\\" || path[1] === "/");
}

/** Whether a path is absolute rather than relative to the bundle: a POSIX path or a Windows drive
 *  path (`C:\…`, `C:/…`), which starts with its drive letter rather than a slash. A remote path
 *  (see isRemotePath) is neither: assetPath refuses it. */
export function isAbsolutePath(path: string): boolean {
  return (path.startsWith("/") && !isRemotePath(path)) || /^[A-Za-z]:[\\/]/.test(path);
}

/** The place on disk a path the build wrote names: the bundle's copy of a relative path, or the
 *  absolute path itself (a dev build's, one a script built from a directory, or one the data:
 *  decoder wrote into the temporary directory). "" for a remote path, which names no file of the
 *  app's and is never opened. */
export function assetPath(path: string): string {
  if (isRemotePath(path)) return "";
  if (path === "" || isAbsolutePath(path) || root === "") return path;
  return root + "/" + path;
}
