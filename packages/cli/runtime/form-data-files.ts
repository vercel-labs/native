// The multipart body a FormData with files becomes: the text entries as they are, and each
// file's actual bytes, read off the file the picker or the drop handed over. The build links
// this module only through the file features' installer, so an app without them serializes its
// forms with fetch.ts's own text-only encoder and carries none of this.

import { File, FormData } from "./dom.ts";

/** The boundary a form's body and its Content-Type share, made once per form. */
const boundaries = new WeakMap<FormData, string>();

function boundaryFor(form: FormData): string {
  let b = boundaries.get(form);
  if (b === undefined) {
    b = "----nativeFormBoundary";
    for (let i = 0; i < 16; i++) b += "0123456789abcdef"[Math.floor(Math.random() * 16)];
    boundaries.set(form, b);
  }
  return b;
}

/** A name or filename in a multipart part, with the characters a quoted-string escapes. */
function quoted(text: string): string {
  return text.replace(/[\r\n]/g, "").replace(/"/g, "%22").replace(/\\/g, "\\\\");
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], at);
    at += parts[i].length;
  }
  return out;
}

/** The Content-Type that names the multipart boundary a form's body uses. */
function contentType(form: FormData): string {
  return "multipart/form-data; boundary=" + boundaryFor(form);
}

/** The form's multipart bytes, reading each file's bytes as it goes. */
async function bodyBytes(form: FormData): Promise<Uint8Array> {
  const b = boundaryFor(form);
  const parts: Uint8Array[] = [];
  const pairs: [string, string | File][] = [];
  form.forEach((value, name) => { pairs.push([name, value]); });
  for (let i = 0; i < pairs.length; i++) {
    const name = String(pairs[i][0]);
    const value: any = pairs[i][1];
    let head = "--" + b + "\r\nContent-Disposition: form-data; name=\"" + quoted(name) + "\"";
    let body: Uint8Array;
    if (value instanceof File) {
      const type = value.type !== "" ? value.type : "application/octet-stream";
      head += "; filename=\"" + quoted(value.name) + "\"\r\nContent-Type: " + type + "\r\n\r\n";
      body = new Uint8Array(await value.arrayBuffer());
    } else {
      head += "\r\n\r\n";
      body = utf8(String(value));
    }
    parts.push(utf8(head));
    parts.push(body);
    parts.push(utf8("\r\n"));
  }
  parts.push(utf8("--" + b + "--\r\n"));
  return concat(parts);
}

/** What runtime/install-file-input.ts installs for fetch.ts's guarded FormData path. */
export const formDataFileCodec = { type: contentType, bytes: bodyBytes };
