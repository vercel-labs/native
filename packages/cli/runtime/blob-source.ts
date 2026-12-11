// The path on disk behind a Blob's bytes, for the runtime modules that need it (the File System
// Access installer). The field is protected: this typed read keeps it off the dynamic tier and
// out of the page's surface. Only a feature build imports this module.

import type { Blob } from "./dom.ts";

/** The path on disk a Blob's bytes come from, or "" when the blob holds them itself. */
export function blobSource(blob: Blob): string {
  return (blob as unknown as { source: string }).source;
}
