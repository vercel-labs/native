// The name a save dialog starts with: the download attribute, then Content-Disposition (RFC 5987
// first), then the URL's last segment. Kept apart from the downloader so it can be tested without
// the network runtime.

/** A filename from a Content-Disposition header: the RFC 5987 form first, then the plain one. */
function nameFromDisposition(value: string | null): string {
  if (value === null || value === "") return "";
  const extended = /filename\*\s*=\s*([^;]+)/i.exec(value);
  if (extended !== null) {
    let raw = extended[1].trim();
    if (raw.startsWith("\"")) raw = raw.replace(/^"/, "").replace(/"$/, "");
    const quote = raw.indexOf("''");
    const encoded = quote >= 0 ? raw.slice(quote + 2) : raw;
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\r\n]+))/i.exec(value);
  if (plain === null) return "";
  const name = plain[1] !== undefined ? plain[1] : plain[2] !== undefined ? plain[2] : "";
  return name.trim();
}

/** The last segment of a URL's path, decoded, or `fallback` when it names none. */
function nameFromUrl(url: string, fallback: string): string {
  let path = url;
  const cut = path.search(/[?#]/);
  if (cut >= 0) path = path.slice(0, cut);
  // A scheme and authority don't hold the name: only the path does.
  const scheme = path.indexOf("://");
  if (scheme >= 0) {
    const slash = path.indexOf("/", scheme + 3);
    path = slash < 0 ? "" : path.slice(slash);
  }
  const at = path.lastIndexOf("/");
  const name = at >= 0 ? path.slice(at + 1) : path;
  if (name === "") return fallback;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** A name a save dialog can start with: no directory parts, nothing that can't be a filename. */
function safeFileName(name: string, fallback: string): string {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    const c = name[i];
    if (c === "/" || c === "\\" || c === "\u0000") continue;
    out += c;
  }
  out = out.trim();
  return out === "" || out === "." || out === ".." ? fallback : out;
}

/** The name a save dialog starts with: the download attribute, then Content-Disposition, then
 *  the URL's last segment. */
export function suggestedDownloadName(wanted: string, disposition: string | null, href: string): string {
  const named = wanted !== "" ? wanted : nameFromDisposition(disposition) || nameFromUrl(href, "download");
  return safeFileName(named, "download");
}

