// The parts of the file pickers that are pure: the accept list a page writes, turned into the
// extensions a dialog offers, and the paths a host callback hands back. They live apart from
// runtime/file-picker.ts so a Node test can read them without the host's own module.

/** An open picker that may choose more than one file (PICK_MULTIPLE in host/picker-stub.h). */
export const PICK_MULTIPLE = 1;
/** An open picker that chooses a directory rather than files. */
export const PICK_DIRECTORY = 2;
/** A picker with no "All files" filter beside the accept list. */
export const PICK_EXCLUDE_ALL = 4;

/** The options a picker's dialog takes, as the web APIs name them. */
export interface FilePickerOptions {
  /** The dialog's title; "" for the dialog's own. */
  title?: string;
  /** Whether several files may be chosen. */
  multiple?: boolean;
  /** Whether a directory is what is chosen. */
  directory?: boolean;
  /** Whether the picker leaves out its "All files" filter. */
  excludeAcceptAllOption?: boolean;
  /** The name a save dialog starts with. */
  suggestedName?: string;
  /** A well-known folder to start in: "desktop", "documents", "downloads", "music", "pictures"
   *  or "videos". */
  startIn?: string;
  /** The `accept` strings an `<input type="file">` takes: MIME types, wildcards ("image/*") and
   *  dot extensions (".png"). */
  accept?: readonly string[];
}

/** What a picker answered. */
export interface FilePickerResult {
  /** "ok" chose the paths, "cancel" is a dismissed dialog, "error" is a dialog that failed. */
  status: "ok" | "cancel" | "error";
  /** The chosen absolute paths, in the order the dialog gave them; empty unless "ok". */
  paths: string[];
}

/** MIME types a dialog can offer, and the comma-separated extensions each names. */
const MIME_TYPES: readonly string[] = [
  "image/*", "image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/bmp",
  "image/avif", "audio/*", "audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "audio/aac",
  "audio/flac", "video/*", "video/mp4", "video/quicktime", "video/webm", "video/ogg", "text/plain",
  "text/html", "text/css", "text/csv", "text/markdown", "text/javascript", "application/json",
  "application/pdf", "application/zip", "application/gzip", "application/xml",
  "application/octet-stream", "font/*",
];
/** The extensions MIME_TYPES names, in the same order. */
const MIME_TYPE_EXTS: readonly string[] = [
  "png,jpg,jpeg,gif,webp,svg,bmp,ico,tif,tiff,avif,heic",
  "png", "jpg,jpeg", "gif", "webp", "svg", "bmp", "avif",
  "mp3,wav,ogg,oga,m4a,aac,flac,opus",
  "mp3", "wav", "ogg,oga", "m4a", "aac", "flac",
  "mp4,m4v,mov,webm,ogv,avi,mkv",
  "mp4,m4v", "mov", "webm", "ogv", "txt", "html,htm", "css", "csv", "md", "js,mjs", "json",
  "pdf", "zip", "gz", "xml", "bin", "woff,woff2,ttf,otf",
];

/** Whether a name is a bare extension a dialog can offer: letters and digits, no dot. */
function cleanExtension(name: string): string {
  if (name === "") return "";
  for (let i = 0; i < name.length; i++) {
    const c = name[i];
    const ok = (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9");
    if (!ok) return "";
  }
  return name.toLowerCase();
}

/**
 * The bare extensions an `accept` list names, deduplicated in the order they were written. A
 * dot extension is taken as it is; a MIME type or wildcard names the extensions of its files;
 * a token that names neither (an invalid accept entry) is ignored, as browsers ignore it.
 */
export function acceptExtensions(accept: readonly string[]): string[] {
  const out: string[] = [];
  const add = (name: string): void => {
    const ext = cleanExtension(name);
    if (ext !== "" && out.indexOf(ext) < 0) out.push(ext);
  };
  for (const raw of accept) {
    const token = raw.trim().toLowerCase();
    if (token === "") continue;
    if (token.startsWith(".")) {
      add(token.slice(1));
      continue;
    }
    if (token.indexOf("/") < 0) continue;
    const semi = token.indexOf(";");
    const type = (semi < 0 ? token : token.slice(0, semi)).trim();
    for (let i = 0; i < MIME_TYPES.length; i++) {
      if (MIME_TYPES[i] !== type) continue;
      for (const ext of MIME_TYPE_EXTS[i].split(",")) add(ext);
    }
  }
  return out;
}

/** The paths a host callback handed over: NUL-separated, with none at all for a dismissal. */
export function splitPaths(text: string): string[] {
  const out: string[] = [];
  if (text === "") return out;
  let at = 0;
  while (at <= text.length) {
    let end = text.indexOf("\u0000", at);
    if (end < 0) end = text.length;
    if (end > at) out.push(text.slice(at, end));
    at = end + 1;
  }
  return out;
}

/** The flags the PICK_* bits spell for a picker's options. */
export function pickFlags(options: FilePickerOptions): number {
  let flags = 0;
  if (options.multiple === true) flags |= PICK_MULTIPLE;
  if (options.directory === true) flags |= PICK_DIRECTORY;
  if (options.excludeAcceptAllOption === true) flags |= PICK_EXCLUDE_ALL;
  return flags;
}

/** The dialog's file filter: its extensions, NUL-separated as the host takes them. */
export function pickExtensions(options: FilePickerOptions): string {
  return acceptExtensions(options.accept === undefined ? [] : options.accept).join("\u0000");
}
