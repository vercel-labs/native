// <a download>: a link that saves what it names to a file the user chooses, rather than
// navigating. What it names may be a blob: URL a page made (URL.createObjectURL(blob), the way
// every export button works), a data: URL, a file in the app's bundle, or an http(s) URL. The
// system's Save dialog opens pre-filled with the download attribute's name, or the name the
// server sends, or the URL's own, and the bytes are written where the user says.
//
// Nothing here runs until a link with a download attribute is clicked: an app with none takes
// the path it took before.

import { open, rename, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fetch as runtimeFetch } from "./fetch.ts";
import { pickSave } from "./file-picker.ts";
import type { HTMLAnchorElement } from "./dom.ts";

/** An unguessable name beside the target for the bytes a download is still writing. */
function partialName(target: string): string {
  const bytes = randomBytes(12);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
  return join(dirname(target), ".native-download-" + hex);
}

/**
 * Writes `bytes` to a new file beside `target`, created exclusively and owner-only, and answers
 * its name. A link planted at a guessed name is not followed: the exclusive create fails and the
 * next name is tried. Null when no file could be made.
 */
async function writePartial(target: string, bytes: Uint8Array): Promise<string | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const partial = partialName(target);
    let handle;
    try {
      handle = await open(partial, "wx", 0o600);
    } catch {
      continue;
    }
    try {
      await handle.writeFile(bytes);
      await handle.close();
      return partial;
    } catch {
      try { await handle.close(); } catch {}
      try { await unlink(partial); } catch {}
      return null;
    }
  }
  return null;
}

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

/** Saves what `href` names under a name the user chooses; a dismissed dialog saves nothing. */
async function saveUrl(href: string, wanted: string): Promise<void> {
  if (href === "" || href.startsWith("#")) return;
  let response;
  try {
    response = await runtimeFetch(href);
  } catch {
    return;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  // The response may be the runtime's own or the platform client's; both carry a Headers, and
  // reading it through a dynamic member keeps a static build from typing the platform's method.
  const headers: any = (response as any).headers;
  let disposition: string | null = null;
  if (headers !== null && headers !== undefined && typeof headers.get === "function") {
    disposition = headers.get("content-disposition");
  }
  const named = wanted !== "" ? wanted
    : nameFromDisposition(disposition) || nameFromUrl(href, "download");
  const suggested = safeFileName(named, "download");
  const saved = pickSave({ suggestedName: suggested });
  if (saved.status !== "ok" || saved.paths.length === 0) return;
  const target = saved.paths[0];
  // The bytes land in a new sibling file first and are renamed over the target, so a download
  // that fails halfway leaves the file the user already had, as a browser's .crdownload does.
  // The partial file's name is unguessable and it is created exclusively: another process can
  // neither pre-create it nor point a link at a file of its choosing. The rename replaces the
  // target itself, so a link at the target is replaced rather than written through.
  const partial = await writePartial(target, bytes);
  if (partial === null) return;
  try {
    await rename(partial, target);
  } catch {
    // A path the user chose but the app can't write (a read-only folder) leaves no file, as a
    // browser's failed download does; nothing else is owed to the page.
    try { await unlink(partial); } catch {}
  }
}

/**
 * Runs a click on a link with a download attribute: the link's address is read now (a script may
 * change it before the save finishes), and the dialog opens as the fetch answers. The runtime
 * calls this from the link's click; a page doesn't.
 */
export function downloadFromLink(anchor: HTMLAnchorElement): void {
  const href = anchor.getAttribute("href") ?? "";
  const wanted = anchor.getAttribute("download") ?? "";
  void saveUrl(href, wanted);
}
