// The page's structuredClone: a Blob or a File — objects only this runtime holds — is copied with its
// bytes, name, type and last-modified time; everything else is the host's clone.
import { Blob, File } from "./dom.ts";
import { hostClone } from "./structured-clone-host.ts";

export function structuredClone<T>(value: T, options?: { transfer?: unknown[] }): T {
  if (value instanceof File) {
    return new File([value], value.name, { type: value.type, lastModified: value.lastModified }) as unknown as T;
  }
  if (value instanceof Blob) {
    return new Blob([value], { type: value.type }) as unknown as T;
  }
  return hostClone(value, options);
}
