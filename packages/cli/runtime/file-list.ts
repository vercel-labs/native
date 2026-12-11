// The file list and the payload entries a file feature hands a page: `FileList`, the
// `DataTransferItemList` a drag's `items` is, and the extra `File` members. The build links this
// module only through runtime/install-file-input.ts (and the File System Access installer), so an
// app that can't reach a file feature doesn't carry any of it. Where a page reads these off a
// core class (`input.files`, `dataTransfer.items`), runtime/feature-hooks.ts is the seam and this
// module's installers put the members on the prototype.

import { DataTransfer, DataTransferItem, File } from "./dom.ts";

/**
 * A list of files: what a file field holds, and what a drag or a paste carries. It is an array
 * here, so indexing and the array methods work, where a browser's list has its indices and
 * item(); it is the same object until the field's selection changes, and a FileList handed to
 * two fields is shared.
 */
export class FileList extends Array<File> {
  get [Symbol.toStringTag](): string { return "FileList"; }
  item(index: number): File | null {
    return index >= 0 && index < this.length ? this[index] : null;
  }
}

/** A FileList over `files`, in order. The runtime builds these; page code reads them. */
export function fileListOf(files: readonly File[]): FileList {
  const list = new FileList();
  for (const f of files) list.push(f);
  return list;
}

/** The empty FileList a file field starts with. */
export function emptyFileList(): FileList {
  return new FileList();
}

/** The last segment of a path, "/" or "\" separated: the file or folder's own name. */
export function baseNameOf(path: string): string {
  let cut = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    const c = path[i];
    if (c === "/" || c === "\\") { cut = i; break; }
  }
  const name = cut < 0 ? path : path.slice(cut + 1);
  return name === "" ? path : name;
}

/**
 * The payload's entries as a browser lists them: its files first, then its string formats. A
 * script adds a file to a payload through this list (dragstart handlers do), and the payload's
 * `files` grows with it.
 */
export class DataTransferItemList extends Array<DataTransferItem> {
  get [Symbol.toStringTag](): string { return "DataTransferItemList"; }
  /** The payload these entries belong to, as the class itself so the reference is kept. */
  private owner: DataTransfer | null;

  constructor(owner: DataTransfer | null = null) {
    super();
    this.owner = owner;
  }

  /** Adds a file to the payload. A string can't be added here (a drag's strings use setData). */
  add(data: File): DataTransferItem | null {
    if (!(data instanceof File)) {
      throw new TypeError("Failed to execute 'add' on 'DataTransferItemList': A drag item is a File here.");
    }
    if (this.owner === null) return null;
    const item = new DataTransferItem("file", data.type, data);
    this.owner.files.push(data);
    this.push(item);
    return item;
  }

  remove(index: number): void {
    if (index < 0 || index >= this.length) return;
    const item = this[index];
    const file = item.getAsFile();
    if (file !== null && this.owner !== null) {
      const at = this.owner.files.indexOf(file);
      if (at >= 0) this.owner.files.splice(at, 1);
    }
    this.splice(index, 1);
  }

  clear(): void {
    if (this.owner !== null) this.owner.files.length = 0;
    this.length = 0;
  }
}

/** The payload's entries, files first then string formats, as one list a handler can add to. */
export function dataTransferItems(dt: DataTransfer): DataTransferItemList {
  // A payload a page made starts with an ordinary list here; a browser's is a FileList, so the
  // first file-aware read makes it one.
  if (!(dt.files instanceof FileList)) dt.files = fileListOf(dt.files);
  const list = new DataTransferItemList(dt);
  const files = dt.files;
  for (let i = 0; i < files.length; i++) list.push(new DataTransferItem("file", files[i].type, files[i]));
  const types = dt.types;
  // `types` puts "Files" first when the payload holds files, and the rest are its string formats.
  for (let i = files.length > 0 ? 1 : 0; i < types.length; i++) {
    list.push(new DataTransferItem("string", types[i].toLowerCase()));
  }
  return list;
}
