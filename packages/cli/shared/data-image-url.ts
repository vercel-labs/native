// Decoding `data:` image URLs, shared by the build and the runtime.
//
// The compiler decodes a data: image the markup or a style sheet names (compiler/data-url-image.ts)
// and the runtime decodes one a script sets after the build (runtime/data-image-url.ts). Both call
// this one decoder, so a URL the build accepts is exactly a URL the runtime accepts: the same media
// types, the same base64 and percent-encoding rules, the same byte limit and the same SVG check.
// It has no dependencies, so the runtime bundle carries it without any of the compiler.
//
// A page can write a data: URL at any length, so nothing here allocates more than the payload it
// decodes: the payload is measured and validated in one pass over the URL, the bytes are allocated
// at exactly that size (never over the limit) and filled in a second pass. No whitespace-stripped
// copy of the payload is made, and the media type and parameters are read only from a bounded
// prefix of the URL.

/** The most bytes a data: image URL may decode to. The whole payload is held in memory before it
 *  is written out, so a payload over this is refused like one that isn't an image. 16 MiB is
 *  larger than any icon or photo a page should inline. */
export const MAX_DATA_IMAGE_BYTES = 16 * 1024 * 1024;

/** The most characters the media type and its parameters (everything between `data:` and the
 *  comma) may take. Real ones are a few dozen; a longer header refuses the URL. */
const MAX_HEADER_CHARS = 256;

/** The file extension each image media type a data: URL can carry is written with. A Map, so a
 *  media type such as `__proto__` or `constructor` names nothing. */
const EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["image/png", ".png"],
  ["image/x-png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/pjpeg", ".jpg"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
  ["image/svg+xml", ".svg"],
  ["image/avif", ".avif"],
  ["image/bmp", ".bmp"],
  ["image/x-icon", ".ico"],
  ["image/vnd.microsoft.icon", ".ico"],
]);

/** The errors a Windows rename answers when its destination already exists (it does not replace
 *  a file the way a POSIX rename does): only these are worth removing the destination for. Both
 *  the build (compiler/compile.ts) and the runtime (runtime/data-image-url.ts) check this. */
const REPLACEABLE_RENAME_ERRORS: ReadonlySet<string> = new Set(["EEXIST", "EPERM", "EACCES"]);
export function isReplaceableRenameError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && REPLACEABLE_RENAME_ERRORS.has(code);
}

/** A data: URL that decoded to image bytes. */
export interface DataImage {
  /** The media type the URL named, lowercased (`image/svg+xml`). */
  mime: string;
  /** The extension the media type is written with (`.svg`), from the fixed table above. */
  ext: string;
  /** The decoded bytes; never empty, never over the limit. */
  bytes: Uint8Array;
}

/** Whether a code unit is ASCII whitespace as base64 and XML read it (tab, LF, FF, CR, space). */
function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

function hexDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

/** The 6-bit value of a base64 alphabet character, or -1. */
function base64Digit(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26;
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52;
  if (code === 0x2b) return 62;
  if (code === 0x2f) return 63;
  return -1;
}

/** How many UTF-8 bytes the code unit at `i` starts (0 for the low half of a surrogate pair, which
 *  its high half counted), as TextEncoder encodes it: a lone surrogate becomes U+FFFD. */
function utf8Width(text: string, i: number): number {
  const c = text.charCodeAt(i);
  if (c < 0x80) return 1;
  if (c < 0x800) return 2;
  if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
    const d = text.charCodeAt(i + 1);
    if (d >= 0xdc00 && d <= 0xdfff) return 4;
  }
  if (c >= 0xdc00 && c <= 0xdfff && i > 0) {
    const h = text.charCodeAt(i - 1);
    if (h >= 0xd800 && h <= 0xdbff) return 0;
  }
  return 3;
}

/** Writes the UTF-8 encoding of the code unit at `i` (as utf8Width measured it) at `out[at]`, and
 *  answers the index after it. */
function writeUtf8(text: string, i: number, out: Uint8Array, at: number): number {
  const width = utf8Width(text, i);
  let c = text.charCodeAt(i);
  if (width === 0) return at;
  if (width === 1) {
    out[at] = c;
    return at + 1;
  }
  if (width === 2) {
    out[at] = 0xc0 | (c >> 6);
    out[at + 1] = 0x80 | (c & 0x3f);
    return at + 2;
  }
  if (width === 4) {
    c = 0x10000 + ((c - 0xd800) << 10) + (text.charCodeAt(i + 1) - 0xdc00);
    out[at] = 0xf0 | (c >> 18);
    out[at + 1] = 0x80 | ((c >> 12) & 0x3f);
    out[at + 2] = 0x80 | ((c >> 6) & 0x3f);
    out[at + 3] = 0x80 | (c & 0x3f);
    return at + 4;
  }
  if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
  out[at] = 0xe0 | (c >> 12);
  out[at + 1] = 0x80 | ((c >> 6) & 0x3f);
  out[at + 2] = 0x80 | (c & 0x3f);
  return at + 3;
}

/**
 * The bytes the percent-encoded payload `url[start..]` names, or null when an escape is incomplete,
 * the payload is empty or it is over `maxBytes`. A character that isn't an escape stands for its
 * own UTF-8 encoding, which is what a URL parser does with a literal `<svg …>` in
 * `data:image/svg+xml;utf8,<svg …>`.
 */
function percentBytes(url: string, start: number, maxBytes: number): Uint8Array | null {
  // An escape is three characters for one byte and any other character is at least one byte, so
  // a payload over three times the limit is over it; the exact count below decides the rest.
  if (url.length - start > maxBytes * 3) return null;
  let total = 0;
  for (let i = start; i < url.length;) {
    if (url.charCodeAt(i) === 0x25) {
      if (i + 2 >= url.length) return null;
      if (hexDigit(url.charCodeAt(i + 1)) < 0 || hexDigit(url.charCodeAt(i + 2)) < 0) return null;
      total += 1;
      i += 3;
    } else {
      total += utf8Width(url, i);
      i += 1;
    }
    if (total > maxBytes) return null;
  }
  if (total === 0) return null;
  const out = new Uint8Array(total);
  let at = 0;
  for (let i = start; i < url.length;) {
    if (url.charCodeAt(i) === 0x25) {
      out[at++] = hexDigit(url.charCodeAt(i + 1)) * 16 + hexDigit(url.charCodeAt(i + 2));
      i += 3;
    } else {
      at = writeUtf8(url, i, out, at);
      i += 1;
    }
  }
  return out;
}

/**
 * The bytes the base64 payload `url[start..]` carries, or null when it isn't base64, is empty or
 * is over `maxBytes`. This is the forgiving-base64 decode of the HTML standard (what `atob` and a
 * browser's data: URL loader do): ASCII whitespace anywhere is ignored, padding may be left off,
 * but padding that is present must complete the last quantum (`AA==`, `AAA=`), so `AA=`, `A===`,
 * padding in the middle, a lone trailing character or anything outside the alphabet refuses the
 * URL rather than decoding whatever prefix happened to be valid.
 */
function base64Bytes(url: string, start: number, maxBytes: number): Uint8Array | null {
  const maxDigits = Math.ceil(maxBytes / 3) * 4;
  let digits = 0;
  let pad = 0;
  for (let i = start; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (isSpace(code)) continue;
    if (code === 0x3d) {
      pad++;
      if (pad > 2) return null;
      continue;
    }
    // A digit after padding is padding in the middle.
    if (pad > 0 || base64Digit(code) < 0) return null;
    digits++;
    if (digits > maxDigits) return null;
  }
  if (pad > 0 && (digits + pad) % 4 !== 0) return null;
  const rest = digits % 4;
  if (rest === 1) return null;
  const length = (digits >> 2) * 3 + (rest === 0 ? 0 : rest - 1);
  if (length === 0 || length > maxBytes) return null;
  const out = new Uint8Array(length);
  let at = 0;
  let acc = 0;
  let bits = 0;
  for (let i = start; i < url.length && at < length; i++) {
    const value = base64Digit(url.charCodeAt(i));
    if (value < 0) continue;
    acc = ((acc << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

/** How many bytes of a legacy charset are decoded at a time when an SVG is transcoded to UTF-8:
 *  the text held at once is one chunk's, not the whole payload's. */
const TRANSCODE_CHUNK_BYTES = 64 * 1024;

/**
 * `bytes` decoded as `charset` and re-encoded as UTF-8, or null for an unknown label, invalid
 * text, or a re-encoding over `maxBytes`. A byte of a legacy charset can take three in UTF-8, so
 * nothing is decoded whole: a first pass streams the payload through the decoder a chunk at a
 * time and only measures the UTF-8 it makes, stopping at the first chunk that takes the total past
 * `maxBytes`; a second pass decodes it again into a buffer of exactly that size. The most held at
 * once is that buffer (never over the limit) and one chunk's text.
 */
function toUtf8(bytes: Uint8Array, charset: string, maxBytes: number): Uint8Array | null {
  let total = 0;
  try {
    const measure = new TextDecoder(charset, { fatal: true });
    for (let from = 0; ; from += TRANSCODE_CHUNK_BYTES) {
      const last = from + TRANSCODE_CHUNK_BYTES >= bytes.length;
      const text = measure.decode(bytes.subarray(from, from + TRANSCODE_CHUNK_BYTES), { stream: !last });
      for (let i = 0; i < text.length; i++) {
        total += utf8Width(text, i);
        if (total > maxBytes) return null;
      }
      if (last) break;
    }
  } catch {
    return null;
  }
  if (total === 0) return null;
  const out = new Uint8Array(total);
  let at = 0;
  const decoder = new TextDecoder(charset, { fatal: true });
  for (let from = 0; ; from += TRANSCODE_CHUNK_BYTES) {
    const last = from + TRANSCODE_CHUNK_BYTES >= bytes.length;
    const text = decoder.decode(bytes.subarray(from, from + TRANSCODE_CHUNK_BYTES), { stream: !last });
    for (let i = 0; i < text.length; i++) at = writeUtf8(text, i, out, at);
    if (last) break;
  }
  return out;
}

/** Whether a code point is a character XML 1.0 allows in a document (its `Char` production): tab,
 *  LF, CR and everything from U+0020 up except surrogates, U+FFFE and U+FFFF. NUL and the other
 *  C0 controls are not. */
function isXmlChar(cp: number): boolean {
  if (cp < 0x20) return cp === 0x09 || cp === 0x0a || cp === 0x0d;
  if (cp >= 0xd800 && cp <= 0xdfff) return false;
  return cp !== 0xfffe && cp !== 0xffff && cp <= 0x10ffff;
}

/** Whether `bytes` is well-formed UTF-8 (no overlong forms, surrogates or values past U+10FFFF)
 *  that holds only characters XML 1.0 allows, so a NUL or another control character refuses it. */
function isXmlText(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i]!;
    if (b < 0x80) {
      if (!isXmlChar(b)) return false;
      i++;
      continue;
    }
    let need: number;
    let min: number;
    let cp: number;
    if (b >= 0xc2 && b <= 0xdf) { need = 1; min = 0x80; cp = b & 0x1f; }
    else if (b >= 0xe0 && b <= 0xef) { need = 2; min = 0x800; cp = b & 0x0f; }
    else if (b >= 0xf0 && b <= 0xf4) { need = 3; min = 0x10000; cp = b & 0x07; }
    else return false;
    if (i + need >= bytes.length) return false;
    for (let k = 1; k <= need; k++) {
      const c = bytes[i + k]!;
      if ((c & 0xc0) !== 0x80) return false;
      cp = (cp << 6) | (c & 0x3f);
    }
    if (cp < min || !isXmlChar(cp)) return false;
    i += need + 1;
  }
  return true;
}

function isXmlSpace(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

/** Whether a code point can start (`first`) or continue an XML name: XML 1.0's `NameStartChar`
 *  and `NameChar` productions, except that `:` is left to the caller. */
function isNameChar(cp: number, first: boolean): boolean {
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f) return true;
  if (cp < 0x80) return !first && ((cp >= 0x30 && cp <= 0x39) || cp === 0x2d || cp === 0x2e);
  if (
    (cp >= 0xc0 && cp <= 0xd6) || (cp >= 0xd8 && cp <= 0xf6) || (cp >= 0xf8 && cp <= 0x2ff) ||
    (cp >= 0x370 && cp <= 0x37d) || (cp >= 0x37f && cp <= 0x1fff) || cp === 0x200c || cp === 0x200d ||
    (cp >= 0x2070 && cp <= 0x218f) || (cp >= 0x2c00 && cp <= 0x2fef) || (cp >= 0x3001 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfdcf) || (cp >= 0xfdf0 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0xeffff)
  ) {
    return true;
  }
  return !first && (cp === 0xb7 || (cp >= 0x300 && cp <= 0x36f) || cp === 0x203f || cp === 0x2040);
}

/** The code point of the UTF-8 sequence at `i` and its length in bytes, packed as
 *  `cp * 8 + length`; `bytes` has already passed isXmlText, so the sequence is well formed. */
function codePointAt(bytes: Uint8Array, i: number): number {
  const b = bytes[i]!;
  if (b < 0x80) return b * 8 + 1;
  const need = b >= 0xf0 ? 3 : b >= 0xe0 ? 2 : 1;
  let cp = b & (0x3f >> need);
  for (let k = 1; k <= need; k++) cp = (cp << 6) | (bytes[i + k]! & 0x3f);
  return cp * 8 + need + 1;
}

/** Whether `bytes` holds the ASCII text `ascii` at `at`. */
function hasAt(bytes: Uint8Array, at: number, ascii: string): boolean {
  if (at < 0 || at + ascii.length > bytes.length) return false;
  for (let k = 0; k < ascii.length; k++) if (bytes[at + k] !== ascii.charCodeAt(k)) return false;
  return true;
}

/** The index of the first `ascii` at or after `from`, or -1. */
function indexAt(bytes: Uint8Array, ascii: string, from: number): number {
  for (let i = from; i + ascii.length <= bytes.length; i++) if (hasAt(bytes, i, ascii)) return i;
  return -1;
}

/** Where the comment that starts at `i` (at its `<!--`) ends, past its `-->`, or -1 when it is
 *  unterminated or malformed: XML allows no `--` inside a comment, so `<!-- a--b -->` and a
 *  comment that ends `--->` are refused. */
function commentEnd(bytes: Uint8Array, i: number): number {
  const dashes = indexAt(bytes, "--", i + 4);
  return dashes >= 0 && bytes[dashes + 2] === 0x3e ? dashes + 3 : -1;
}

/** Where the entity or character reference that starts at `i` (at its `&`) ends, past its `;`, or
 *  -1 when it isn't one: a bare `&`, `&name` with no `;`, `&#;`, `&#x;`, a digit that isn't one,
 *  or a character reference to a character XML doesn't allow (`&#0;`). Named references aren't
 *  resolved, only their shape is checked. */
function referenceEnd(bytes: Uint8Array, i: number): number {
  let j = i + 1;
  if (bytes[j] !== 0x23) {
    j = nameEnd(bytes, j);
    return j >= 0 && bytes[j] === 0x3b ? j + 1 : -1;
  }
  j++;
  const hex = bytes[j] === 0x78;
  if (hex) j++;
  const start = j;
  let cp = 0;
  for (; j < bytes.length && bytes[j] !== 0x3b; j++) {
    const b = bytes[j]!;
    const digit = hex ? hexDigit(b) : b >= 0x30 && b <= 0x39 ? b - 0x30 : -1;
    if (digit < 0) return -1;
    cp = cp * (hex ? 16 : 10) + digit;
    if (cp > 0x10ffff) return -1;
  }
  if (j === start || j >= bytes.length || !isXmlChar(cp)) return -1;
  return j + 1;
}

/** Skips the misc an XML document allows around its root (whitespace, comments, processing
 *  instructions, and with `doctype` a DOCTYPE), and answers where the next markup starts, or -1
 *  for an unterminated construct. */
function skipMisc(bytes: Uint8Array, i: number, doctype: boolean): number {
  for (;;) {
    while (i < bytes.length && isXmlSpace(bytes[i]!)) i++;
    if (hasAt(bytes, i, "<!--")) {
      const end = commentEnd(bytes, i);
      if (end < 0) return -1;
      i = end;
    } else if (hasAt(bytes, i, "<?")) {
      const end = indexAt(bytes, "?>", i + 2);
      if (end < 0) return -1;
      i = end + 2;
    } else if (doctype && hasAt(bytes, i, "<!DOCTYPE")) {
      // The internal subset is bracketed and may hold quoted `>`s, comments and processing
      // instructions; the DOCTYPE ends at the first `>` outside all of them. A comment or processing
      // instruction in it is held to the same rule as anywhere else.
      let depth = 0;
      let quote = 0;
      let j = i + 9;
      for (; j < bytes.length; j++) {
        const b = bytes[j]!;
        if (quote !== 0) { if (b === quote) quote = 0; continue; }
        if (depth > 0 && b === 0x3c && hasAt(bytes, j, "<!--")) {
          const end = commentEnd(bytes, j);
          if (end < 0) return -1;
          j = end - 1;
          continue;
        }
        if (depth > 0 && b === 0x3c && bytes[j + 1] === 0x3f) {
          const end = indexAt(bytes, "?>", j + 2);
          if (end < 0) return -1;
          j = end + 1;
          continue;
        }
        if (b === 0x22 || b === 0x27) quote = b;
        else if (b === 0x5b) depth++;
        else if (b === 0x5d) depth--;
        else if (b === 0x3e && depth <= 0) break;
      }
      if (j >= bytes.length) return -1;
      i = j + 1;
      doctype = false;
    } else {
      return i;
    }
  }
}

/** Where the XML name at `i` ends, or -1 when no name starts there. Its characters are read by code
 *  point: it starts with a `NameStartChar` (other than `:`) and continues with `NameChar`s or `:`,
 *  so `·` (U+00B7) may continue a name but not start one. */
function nameEnd(bytes: Uint8Array, i: number): number {
  if (i >= bytes.length) return -1;
  let unit = codePointAt(bytes, i);
  if (!isNameChar(unit >> 3, true)) return -1;
  let j = i + (unit & 7);
  while (j < bytes.length) {
    unit = codePointAt(bytes, j);
    const cp = unit >> 3;
    if (cp !== 0x3a && !isNameChar(cp, false)) break;
    j += unit & 7;
  }
  return j;
}

/** Whether the names at `a` and `b`, both `length` bytes long, are the same. */
function sameName(bytes: Uint8Array, a: number, b: number, length: number): boolean {
  for (let k = 0; k < length; k++) if (bytes[a + k] !== bytes[b + k]) return false;
  return true;
}

/**
 * Reads the tag that starts with the name at `i` (just past its `<`): its attributes, each a
 * name, `=` and a single- or double-quoted value with no `<` in it, separated from the name and
 * each other by whitespace, then `>` or `/>`. Answers the index past the tag, negated when it is
 * an empty-element tag (`/>`), or 0 when the tag is malformed: an attribute with no value or an
 * unquoted one, a missing `=` or separator, a `<` or a bare `&` in a value, the same attribute
 * name twice, or no end at all.
 */
function readStartTag(bytes: Uint8Array, i: number): number {
  let j = nameEnd(bytes, i);
  if (j < 0) return 0;
  // The attribute names read so far, as [name start, name end] pairs.
  const names: number[] = [];
  for (;;) {
    const spaced = j < bytes.length && isXmlSpace(bytes[j]!);
    while (j < bytes.length && isXmlSpace(bytes[j]!)) j++;
    if (j >= bytes.length) return 0;
    if (bytes[j] === 0x3e) return j + 1;
    if (bytes[j] === 0x2f) return bytes[j + 1] === 0x3e ? -(j + 2) : 0;
    // An attribute: it has to be set off from what came before it.
    if (!spaced) return 0;
    const nameAt = j;
    j = nameEnd(bytes, j);
    if (j < 0) return 0;
    for (let k = 0; k < names.length; k += 2) {
      const length = names[k + 1]! - names[k]!;
      if (length === j - nameAt && sameName(bytes, names[k]!, nameAt, length)) return 0;
    }
    names.push(nameAt, j);
    while (j < bytes.length && isXmlSpace(bytes[j]!)) j++;
    if (bytes[j] !== 0x3d) return 0;
    j++;
    while (j < bytes.length && isXmlSpace(bytes[j]!)) j++;
    const quote = bytes[j];
    if (quote !== 0x22 && quote !== 0x27) return 0;
    j++;
    while (j < bytes.length && bytes[j] !== quote) {
      if (bytes[j] === 0x3c) return 0;
      if (bytes[j] === 0x26) {
        j = referenceEnd(bytes, j);
        if (j < 0) return 0;
        continue;
      }
      j++;
    }
    if (j >= bytes.length) return 0;
    j++;
  }
}

/**
 * Whether `bytes` is an SVG document: well-formed UTF-8 XML with exactly one root element, named
 * `svg` (namespaced or not). Before the root only a byte-order mark, an XML declaration, comments,
 * processing instructions and a DOCTYPE may come, and after it only comments, processing
 * instructions and whitespace. Inside it every tag must be well formed (attributes are `name="…"`
 * or `name='…'`), every element closed by its own end tag in order, and the content between them
 * text, comments, processing instructions or CDATA sections with no stray `<`. An `<svg` inside
 * other markup or a comment, a valueless, unquoted or repeated attribute, an unbalanced element, a
 * second root, a `--` inside a comment, a bare `&` (one that doesn't start an entity or character
 * reference) and a NUL or other character XML doesn't allow are all refused. Entities and namespaces are not resolved: this decides only whether the
 * payload is shaped like an SVG document, not what it draws.
 */
export function isSvgDocument(bytes: Uint8Array): boolean {
  if (!isXmlText(bytes)) return false;
  let i = hasAt(bytes, 0, "\xef\xbb\xbf") ? 3 : 0;
  i = skipMisc(bytes, i, true);
  if (i < 0 || bytes[i] !== 0x3c) return false;
  // The root's qualified name: an optional prefix and `svg`.
  const rootAt = i + 1;
  const rootEnd = nameEnd(bytes, rootAt);
  if (rootEnd < 0) return false;
  let colon = -1;
  for (let k = rootEnd - 1; k >= rootAt; k--) {
    if (bytes[k] === 0x3a) { colon = k; break; }
  }
  const local = colon < 0 ? rootAt : colon + 1;
  if (rootEnd - local !== 3 || !hasAt(bytes, local, "svg")) return false;
  if (colon === rootAt) return false;
  // The open elements, as [name start, name end] pairs.
  const open: number[] = [];
  i = rootAt - 1;
  for (;;) {
    // At a `<` that starts a tag, comment, processing instruction or CDATA section.
    if (hasAt(bytes, i, "<!--")) {
      const end = commentEnd(bytes, i);
      if (end < 0) return false;
      i = end;
    } else if (hasAt(bytes, i, "<?")) {
      const end = indexAt(bytes, "?>", i + 2);
      if (end < 0) return false;
      i = end + 2;
    } else if (hasAt(bytes, i, "<![CDATA[")) {
      const end = indexAt(bytes, "]]>", i + 9);
      if (end < 0) return false;
      i = end + 3;
    } else if (bytes[i + 1] === 0x2f) {
      // An end tag: it has to close the innermost open element.
      const at = i + 2;
      const end = nameEnd(bytes, at);
      if (end < 0 || open.length === 0) return false;
      const openEnd = open.pop()!;
      const openAt = open.pop()!;
      if (end - at !== openEnd - openAt || !sameName(bytes, at, openAt, end - at)) return false;
      let j = end;
      while (j < bytes.length && isXmlSpace(bytes[j]!)) j++;
      if (bytes[j] !== 0x3e) return false;
      i = j + 1;
    } else {
      const at = i + 1;
      const end = readStartTag(bytes, at);
      if (end === 0) return false;
      if (end > 0) open.push(at, nameEnd(bytes, at));
      i = Math.abs(end);
    }
    // The root has closed: only misc may follow it, so a second root is refused.
    if (open.length === 0) return skipMisc(bytes, i, false) === bytes.length;
    // Character data up to the next markup; every `&` in it starts a reference.
    while (i < bytes.length && bytes[i] !== 0x3c) {
      if (bytes[i] === 0x26) {
        i = referenceEnd(bytes, i);
        if (i < 0) return false;
      } else {
        i++;
      }
    }
    if (i >= bytes.length) return false;
  }
}

/**
 * Decodes a `data:` URL that carries an image, or answers null for anything else: a URL that isn't
 * a data: URL, a header past its bound, a media type that isn't an image this table names, a
 * malformed, empty or oversized payload, or an SVG that isn't a document. `maxBytes` is the payload
 * bound; a caller that reads a URL from an untrusted page can lower it.
 */
export function decodeDataImageUrl(url: string, maxBytes: number = MAX_DATA_IMAGE_BYTES): DataImage | null {
  if (url.length < 5 || url.slice(0, 5).toLowerCase() !== "data:") return null;
  let comma = -1;
  const scanEnd = Math.min(url.length, 5 + MAX_HEADER_CHARS + 1);
  for (let i = 5; i < scanEnd; i++) {
    if (url.charCodeAt(i) === 0x2c) { comma = i; break; }
  }
  if (comma < 0) return null;
  // Bounded by MAX_HEADER_CHARS, so splitting it allocates only a few short strings.
  const parts = url.slice(5, comma).split(";");
  const mime = parts[0]!.trim().toLowerCase();
  const ext = EXTENSIONS.get(mime);
  if (ext === undefined) return null;
  let base64 = false;
  let charset = "";
  for (let p = 1; p < parts.length; p++) {
    const param = parts[p]!.trim().toLowerCase();
    if (param === "base64") base64 = true;
    else if (charset === "" && (param === "utf8" || param === "utf-8")) charset = "utf-8";
    else if (charset === "") {
      const eq = param.indexOf("=");
      if (eq > 0 && param.slice(0, eq).trim() === "charset") {
        charset = param.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      }
    }
  }
  let bytes = base64 ? base64Bytes(url, comma + 1, maxBytes) : percentBytes(url, comma + 1, maxBytes);
  if (bytes === null) return null;
  if (mime === "image/svg+xml") {
    if (charset !== "" && charset !== "utf-8" && charset !== "us-ascii") {
      // Percent escapes name bytes in the declared charset; the file written out is UTF-8.
      bytes = toUtf8(bytes, charset, maxBytes);
      if (bytes === null) return null;
    }
    if (!isSvgDocument(bytes)) return null;
  }
  return { mime, ext, bytes };
}
