// Hooks for features whose implementation the build links only when a page uses it. A page with
// no file input, no `<a download>` and no File System Access call doesn't carry the picker, the
// folder walk or the writable stream: runtime/install-file-input.ts (and, for the handles,
// runtime/install-fsa.ts) fills these in, and the compiler imports an installer only when the
// page can use what it installs. A null hook means the build left the feature out.

import type { HTMLInputElement } from "./dom.ts";
import type { FileList } from "./file-list.ts";

/** The file-field implementation: its selection, its value, its drawing and its picker. */
export interface FileInputHooks {
  files(el: HTMLInputElement): FileList;
  setFiles(el: HTMLInputElement, list: any): void;
  value(el: HTMLInputElement): string;
  directoryName(el: HTMLInputElement): string;
  clear(el: HTMLInputElement): void;
  typeChanged(el: HTMLInputElement, wasFile: boolean): void;
  missing(el: HTMLInputElement): boolean;
  width(el: HTMLInputElement): number;
  height(el: HTMLInputElement): number;
  paint(el: HTMLInputElement, x: number, y: number, opacity: number): void;
  open(el: HTMLInputElement): void;
  /** The ::file-selector-button carrier box of an element, made by the style pass. */
  pseudoBox(el: any): any;
  setPseudoBox(el: any, box: any): void;
  /** Throws the InvalidStateError a script sees when it writes a path to a file field. */
  throwValueError(): never;
}

let input: FileInputHooks | null = null;
let downloader: ((anchor: any) => void) | null = null;
let fsHandle: ((path: string) => Promise<any>) | null = null;
let fileList: (() => any) | null = null;
let dataTransferItems: ((dt: any) => any) | null = null;

/** The file-field hooks, or null when the build left file inputs out. */
export function fileInputHooks(): FileInputHooks | null {
  return input;
}

/** Installs the file-field hooks (runtime/install-file-input.ts). */
export function installFileInput(hooks: FileInputHooks): void {
  input = hooks;
}

/** The `<a download>` handler, or null when the build left downloads out. */
export function downloadHandler(): ((anchor: any) => void) | null {
  return downloader;
}

/** Installs the `<a download>` handler (runtime/install-file-input.ts). */
export function installDownloadHandler(fn: (anchor: any) => void): void {
  downloader = fn;
}

/** The File System Access handle factory, or null when the build left the API out. */
export function fsHandleFactory(): ((path: string) => Promise<any>) | null {
  return fsHandle;
}

/** Installs the File System Access handle factory (runtime/install-fsa.ts). */
export function installFsHandleFactory(fn: (path: string) => Promise<any>): void {
  fsHandle = fn;
}

/** The FileList constructor's factory, or null when the build left file payloads out. */
export function fileListFactory(): (() => any) | null {
  return fileList;
}

/** Installs the FileList factory (runtime/install-file-input.ts). */
export function installFileListFactory(fn: () => any): void {
  fileList = fn;
}

/** The DataTransferItemList factory, or null when the build left file payloads out. */
export function dataTransferItemsFactory(): ((dt: any) => any) | null {
  return dataTransferItems;
}

/** Installs the DataTransferItemList factory (runtime/install-file-input.ts). */
export function installDataTransferItems(fn: (dt: any) => any): void {
  dataTransferItems = fn;
}

/** The multipart encoder a FormData with files uses: its Content-Type and its bytes. */
export interface FormDataFileCodec {
  type(form: any): string;
  bytes(form: any): Promise<Uint8Array>;
}

let formDataFiles: FormDataFileCodec | null = null;

/** The file-aware FormData encoder, or null when the build left the file features out. */
export function formDataFileCodec(): FormDataFileCodec | null {
  return formDataFiles;
}

/** Installs the file-aware FormData encoder (runtime/install-file-input.ts). */
export function installFormDataFileCodec(codec: FormDataFileCodec): void {
  formDataFiles = codec;
}
