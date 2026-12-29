// A downloaded file on Windows carries the zone it came from, so the shell asks before it opens
// the file (the Mark of the Web). The mark is the file's Zone.Identifier stream. It is written
// while the bytes are still the temporary file beside the target, and the rename that publishes
// the target keeps the stream with the file, so the saved file never exists without it. Other
// platforms have no such mark, and write nothing.

import { writeFile } from "node:fs/promises";

/** The longest source address a mark repeats. A longer one is left out rather than cut short. */
const LONGEST_MARKED_ADDRESS = 2048;

/** The mark's content: the Internet zone, and the address the bytes came from when it is an
 *  http(s) address short enough to name. A blob: or data: address says nothing a later reader
 *  could act on and can be arbitrarily long, so only the zone is recorded for it. */
export function downloadMark(url: string): string {
  const named = /^https?:\/\//i.test(url) && url.length <= LONGEST_MARKED_ADDRESS;
  return "[ZoneTransfer]\nZoneId=3\n" + (named ? "HostUrl=" + url + "\n" : "");
}

/** Whether a platform records a download's zone in a stream beside the file. */
export function marksDownloads(platform: string): boolean {
  return platform === "win32";
}

/** Writes the mark as the file's Zone.Identifier stream. Called on the temporary file before the
 *  rename, so the saved file carries the mark from the moment it exists. */
export async function markDownloadedFile(path: string, url: string, platform: string = process.platform): Promise<void> {
  if (!marksDownloads(platform)) return;
  try {
    await writeFile(path + ":Zone.Identifier", downloadMark(url));
  } catch {
    // A filesystem without streams keeps the file itself, unmarked, as it was before the mark
    // existed: the download lands either way.
  }
}
