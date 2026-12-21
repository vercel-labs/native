// The page's URL: the host's URL, wrapped so the object-URL pair works with the runtime's Blobs as
// it does with a browser's. Everything a URL does is the host's; createObjectURL names a blob this
// page holds, and revokeObjectURL forgets it.
import { Blob } from "./dom.ts";
import { FEATURE_DROP_FILES, FEATURE_FILE_INPUT } from "@native/features";
import { URL as NodeURL, URLSearchParams as NodeURLSearchParams } from "node:url";

/** The object URLs this page made and has not revoked, by their number. */
const heldBlobs: (Blob | null)[] = [null];

/** How the URL names a blob: `blob:native/<number>`. */
const OBJECT_URL_PREFIX = "blob:native/";

export class URL {
  private readonly inner: NodeURL;

  constructor(input: string | URL, base?: string | URL) {
    this.inner = base === undefined
      ? new NodeURL(String(input))
      : new NodeURL(String(input), String(base));
  }

  get href(): string { return this.inner.href; }
  set href(value: string) { this.inner.href = value; }
  get origin(): string { return this.inner.origin; }
  get protocol(): string { return this.inner.protocol; }
  set protocol(value: string) { this.inner.protocol = value; }
  get host(): string { return this.inner.host; }
  set host(value: string) { this.inner.host = value; }
  get hostname(): string { return this.inner.hostname; }
  set hostname(value: string) { this.inner.hostname = value; }
  get port(): string { return this.inner.port; }
  set port(value: string) { this.inner.port = value; }
  get pathname(): string { return this.inner.pathname; }
  set pathname(value: string) { this.inner.pathname = value; }
  get search(): string { return this.inner.search; }
  set search(value: string) { this.inner.search = value; }
  get hash(): string { return this.inner.hash; }
  set hash(value: string) { this.inner.hash = value; }
  get username(): string { return this.inner.username; }
  set username(value: string) { this.inner.username = value; }
  get password(): string { return this.inner.password; }
  set password(value: string) { this.inner.password = value; }
  get searchParams(): NodeURLSearchParams { return this.inner.searchParams; }

  toString(): string { return this.inner.href; }
  toJSON(): string { return this.inner.href; }

  static canParse(input: string, base?: string): boolean { return NodeURL.canParse(input, base); }

  /** A URL naming a Blob or File this page holds, as Chrome's does. */
  static createObjectURL(blob: Blob): string {
    const at = heldBlobs.length;
    heldBlobs.push(blob);
    return OBJECT_URL_PREFIX + at;
  }

  /** Forgets a URL an earlier createObjectURL made; anything else is ignored, as Chrome ignores it. */
  static revokeObjectURL(url: string): void {
    if (!url.startsWith(OBJECT_URL_PREFIX)) return;
    const at = Number(url.slice(OBJECT_URL_PREFIX.length));
    if ((FEATURE_FILE_INPUT || FEATURE_DROP_FILES ? at >= 0 : at > 0) && at < heldBlobs.length) heldBlobs[at] = null;
  }
}

/** The blob an object URL names, while this page holds it and has not revoked it. */
export function objectUrlBlob(url: string): Blob | null {
  if (!url.startsWith(OBJECT_URL_PREFIX)) return null;
  const at = Number(url.slice(OBJECT_URL_PREFIX.length));
  return (FEATURE_FILE_INPUT || FEATURE_DROP_FILES ? at >= 0 : at > 0) && at < heldBlobs.length ? heldBlobs[at] : null;
}
