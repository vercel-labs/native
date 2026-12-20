// Which media sources the host may open: a file in the app's bundle (a page-relative path, a
// "/" root path, or a file: URL). A video's frames are decoded by the platform's media stack,
// which a build may have given network protocol support; anything with another scheme —
// data:, http(s):, concat:, rtmp: — is refused here on every path, so a source a page didn't
// bundle can never make the decoder open a connection or block on one.

/** True when `src` names a local file the app was built with. An empty source, a URL with a
 *  scheme other than `file:`, and a Windows drive path's letter are decided here; a drive path
 *  like `C:\\clip.mp4` stays local. */
export function isLocalMediaSource(src: string): boolean {
  if (src === "") return false;
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(src);
  if (match === null) return true;
  if (match[1].length === 1 && /[\\/]/.test(src.charAt(match[0].length))) return true;
  return match[1].toLowerCase() === "file";
}
