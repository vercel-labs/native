// <a download>: a link that saves what it names to a file the user chooses, rather than
// navigating. What it names may be a blob: URL a page made (URL.createObjectURL(blob), the way
// every export button works), a data: URL, a file in the app's bundle, or an http(s) URL. The
// system's Save dialog opens pre-filled with the download attribute's name, or the name the
// server sends, or the URL's own, and the bytes are written where the user says.
//
// Nothing here runs until a link with a download attribute is clicked: an app with none takes
// the path it took before.

import { open, rename, unlink, type FileHandle } from "node:fs/promises";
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
 * Opens a new file beside `target`, created exclusively and owner-only, and answers its handle and
 * name. A link planted at a guessed name is not followed: the exclusive create fails and the next
 * name is tried. Null when no file could be made.
 */
async function openPartial(target: string): Promise<{ handle: FileHandle; path: string } | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const partial = partialName(target);
    try {
      return { handle: await open(partial, "wx", 0o600), path: partial };
    } catch {
      continue;
    }
  }
  return null;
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
  // The dialog opens before the response is read: a server that never finishes, or sends a huge
  // body, cannot make the app hold it in memory or do work the user didn't ask for. A dismissed
  // dialog makes no request at all.
  const suggested = safeFileName(wanted !== "" ? wanted : nameFromUrl(href, "download"), "download");
  const saved = pickSave({ suggestedName: suggested });
  if (saved.status !== "ok" || saved.paths.length === 0) return;
  const target = saved.paths[0];
  const partial = await openPartial(target);
  if (partial === null) return;
  let reader: any = null;
  try {
    const response = await runtimeFetch(href);
    // The body is copied one chunk at a time, so memory use follows the chunk size, not the
    // response size.
    const body: any = (response as any).body;
    if (body !== null && body !== undefined && typeof body.getReader === "function") {
      reader = body.getReader();
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const chunk = step.value;
        if (chunk !== null && chunk !== undefined && chunk.length > 0) await partial.handle.writeFile(chunk);
      }
    } else {
      await partial.handle.writeFile(new Uint8Array(await response.arrayBuffer()));
    }
    await partial.handle.close();
    await rename(partial.path, target);
  } catch (e) {
    if (reader !== null) {
      try { await reader.cancel(); } catch {}
    }
    try { await partial.handle.close(); } catch {}
    try { await unlink(partial.path); } catch {}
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
