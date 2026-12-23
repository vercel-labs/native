// `data:` image URLs.
//
// A data: URL carries its own bytes, so a build decodes it once, writes the bytes into its private
// temporary directory (see writePrivateBytes in compile.ts) and hands the runtime and the host a
// file path like every other image. The decoding itself — the media type, the parameters a URL
// may carry (`;base64`, `;charset=utf-8`, the `;utf8` shorthand Tailwind emits), the payload as
// base64 or as percent-encoded bytes, and the validation that keeps a malformed or oversized URL
// out of the build — lives in shared/data-image-url.ts, which the runtime uses for a data: URL a
// script builds after the build, so the two accept exactly the same URLs. The bytes never name a
// path: the file name a payload is written under is a hash of its URL and an extension from that
// module's fixed table, so a URL cannot steer the write.

export { MAX_DATA_IMAGE_BYTES, decodeDataImageUrl, decodeDataUrlPayload, isReplaceableRenameError, isSvgDocument, type DataImage } from "../shared/data-image-url.ts";
