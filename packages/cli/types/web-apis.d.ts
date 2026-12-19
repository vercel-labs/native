// Web APIs Chrome ships that TypeScript's `lib.dom.d.ts` does not declare yet (as of 5.9): the
// File System Access picker methods, a handle's permission methods, and drag-and-drop's
// getAsFileSystemHandle. The names and shapes are the WICG File System Access specification's, so
// code written against Chrome compiles unchanged. `webkitdirectory`, `showPicker()` and the
// handle classes are already in current lib.dom.d.ts; this file adds only what is missing there.

/** A directory a picker may open at. */
type WellKnownDirectory = "desktop" | "documents" | "downloads" | "music" | "pictures" | "videos";

/** One accepted file type: a description, and a map from MIME type (or "*") to extensions. */
interface FilePickerAcceptType {
  description?: string;
  accept: Record<string, string | string[]>;
}

interface FilePickerOptions {
  types?: FilePickerAcceptType[];
  excludeAcceptAllOption?: boolean;
  id?: string;
  startIn?: WellKnownDirectory | FileSystemHandle;
}

interface OpenFilePickerOptions extends FilePickerOptions {
  multiple?: boolean;
}

interface SaveFilePickerOptions extends FilePickerOptions {
  suggestedName?: string;
}

interface DirectoryPickerOptions {
  id?: string;
  startIn?: WellKnownDirectory | FileSystemHandle;
  mode?: "read" | "readwrite";
}

interface FileSystemHandlePermissionDescriptor {
  mode?: "read" | "readwrite";
}

interface FileSystemHandle {
  queryPermission(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>;
  requestPermission(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>;
}

interface DataTransferItem {
  getAsFileSystemHandle(): Promise<FileSystemHandle | null>;
}

declare function showOpenFilePicker(options?: OpenFilePickerOptions): Promise<FileSystemFileHandle[]>;
declare function showSaveFilePicker(options?: SaveFilePickerOptions): Promise<FileSystemFileHandle>;
declare function showDirectoryPicker(options?: DirectoryPickerOptions): Promise<FileSystemDirectoryHandle>;

interface Window {
  showOpenFilePicker: typeof showOpenFilePicker;
  showSaveFilePicker: typeof showSaveFilePicker;
  showDirectoryPicker: typeof showDirectoryPicker;
}
