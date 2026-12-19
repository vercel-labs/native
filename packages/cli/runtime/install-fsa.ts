// The File System Access API's installer: the build imports this module only for an app whose
// scripts can reach the API (see CompiledApp.usesFsa), so an app that never calls it doesn't link
// runtime/fsa.ts or its filesystem code.

import * as fsa from "./fsa.ts";
import { DataTransferItem } from "./dom.ts";
import { blobSource } from "./blob-source.ts";
import { fsHandleFactory } from "./feature-hooks.ts";
import { installFsHandleFactory } from "./feature-hooks.ts";
import { window } from "./window.ts";

installFsHandleFactory((path) => fsa.fileSystemHandleForPath(path));

const globals: any = window;
globals.FileSystemHandle = fsa.FileSystemHandle;
globals.FileSystemFileHandle = fsa.FileSystemFileHandle;
globals.FileSystemDirectoryHandle = fsa.FileSystemDirectoryHandle;
globals.FileSystemWritableFileStream = fsa.FileSystemWritableFileStream;
globals.showOpenFilePicker = fsa.showOpenFilePicker;
globals.showSaveFilePicker = fsa.showSaveFilePicker;
globals.showDirectoryPicker = fsa.showDirectoryPicker;


// The handle for a dropped or picked file is a member a page reads that the core class doesn't
// carry: this module declares it (an erased interface merge) and installs it on the prototype,
// so an app that can't use the API carries neither the code nor a slot.
declare module "./dom.ts" {
  interface DataTransferItem {
    /** The File System Access handle for the file behind this item, or null for a made file. */
    getAsFileSystemHandle(): Promise<any>;
  }
}

Object.defineProperty(DataTransferItem.prototype, "getAsFileSystemHandle", {
  configurable: true,
  writable: true,
  value: function (this: DataTransferItem): Promise<any> {
    const file = this.getAsFile();
    const path = file === null ? "" : blobSource(file);
    const factory = fsHandleFactory();
    if (path === "" || factory === null) return Promise.resolve(null);
    return factory(path);
  },
});
