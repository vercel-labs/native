// The page's structuredClone: a Blob or a File — objects only this runtime holds — is copied with its
// bytes, name, type and last-modified time; everything else is the host's clone.
import { Blob, File } from "./dom.ts";
import { hostClone } from "./structured-clone-host.ts";

/** The standard's generic signature, implemented once: a generic *function* is instantiated per
 *  call type, and the Blob branch's cast then reads a Blob where the caller's type is expected. */
type StructuredClone = <T>(value: T, options?: { transfer?: unknown[] }) => T;

function structuredCloneValue(value: unknown, options?: { transfer?: unknown[] }): unknown {
  const blob = cloneBlob(value);
  return blob !== null ? blob : hostClone(value, options);
}

export const structuredClone: StructuredClone = structuredCloneValue as StructuredClone;

/** A Blob or File copied with its bytes and metadata, or null for a value the host clones. This is
 *  deliberately not generic: scriptc instantiates a generic per call type, and narrowing a `T` to
 *  File inside the generic produces a `T & File` it cannot read. */
function cloneBlob(value: unknown): Blob | null {
  if (value instanceof File) {
    return new File([value], value.name, { type: value.type, lastModified: value.lastModified });
  }
  if (value instanceof Blob) return new Blob([value], { type: value.type });
  return null;
}
