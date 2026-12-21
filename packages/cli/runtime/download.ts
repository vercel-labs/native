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
import { suggestedDownloadName } from "./download-name.ts";
import { markDownloadedFile } from "./download-mark.ts";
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

/** Saves what `href` names under a name the user chooses; a dismissed dialog saves nothing. */
async function saveUrl(href: string, wanted: string): Promise<void> {
  if (href === "" || href.startsWith("#")) return;
  // Start the request so its headers can name the file, as Chrome does, but do not read the
  // body yet: the dialog opens first and the bytes are copied only after the user chooses. A
  // response that never ends therefore costs no memory and no body work before the dialog.
  let response;
  try {
    response = await runtimeFetch(href);
  } catch {
    return;
  }
  const headers: any = (response as any).headers;
  // The address the bytes really came from: a redirect that answered the request names it, and a
  // saved file is marked with that address rather than the one the link held.
  const answered = (response as any).url;
  const source = typeof answered === "string" && answered !== "" ? answered : href;
  const disposition = headers !== null && headers !== undefined && typeof headers.get === "function"
    ? headers.get("content-disposition") : null;
  const suggested = suggestedDownloadName(wanted, disposition, href);
  let reader: any = null;
  const body: any = (response as any).body;
  if (body !== null && body !== undefined && typeof body.getReader === "function") reader = body.getReader();
  const saved = pickSave({ suggestedName: suggested });
  if (saved.status !== "ok" || saved.paths.length === 0) {
    // Cancelling the dialog aborts the request instead of leaving its body to arrive.
    if (reader !== null) { try { await reader.cancel(); } catch {} }
    return;
  }
  const target = saved.paths[0];
  const partial = await openPartial(target);
  if (partial === null) {
    if (reader !== null) { try { await reader.cancel(); } catch {} }
    return;
  }
  try {
    if (reader !== null) {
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
    // The mark goes on the temporary file, so the rename that publishes the target carries it: no
    // moment exists where the saved file is visible without it.
    await markDownloadedFile(partial.path, source);
    await rename(partial.path, target);
  } catch {
    if (reader !== null) { try { await reader.cancel(); } catch {} }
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
