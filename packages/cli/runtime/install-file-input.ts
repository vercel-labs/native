// The file features' installer: the build imports this module only for an app that can use a
// file input or an <a download> (see CompiledApp.usesPickers), so an app that can't doesn't link
// the picker, the folder walk, the download code or the file list.

import {
  File, HTMLInputElement, attributeFlag, consumeUserActivation, hasTransientActivation,
  inDisabledFormControl, setAttributeFlag,
} from "./dom.ts";
import { dateKindOf } from "./date-times.ts";
import { DataTransferItemList, FileList, dataTransferItems } from "./file-list.ts";
import { downloadFromLink } from "./download.ts";
import { formDataFileCodec } from "./form-data-files.ts";
import { hooks, relativePathOf, setRelativePath } from "./file-input.ts";
import {
  installDataTransferItems, installDownloadHandler, installFileInput, installFileListFactory,
  installFormDataFileCodec,
} from "./feature-hooks.ts";
import { window } from "./window.ts";

installFileInput(hooks);
installDownloadHandler(downloadFromLink);
installFileListFactory(() => new FileList());
installFormDataFileCodec(formDataFileCodec);
installDataTransferItems((dt) => dataTransferItems(dt));

// The classes a browser has because it has file support. The installer puts them on `window`
// for a page that looks for them there.
(window as any).FileList = FileList;
(window as any).DataTransferItemList = DataTransferItemList;

// The field's picker and a picked file's path on disk are members a page reads that the core
// classes don't carry: this module declares them (an erased interface merge) and installs them
// on the prototypes, so a build without the file features carries neither the code nor a slot.
declare module "./dom.ts" {
  interface HTMLInputElement {
    /** Opens the field's picker as a user's click would. */
    showPicker(): void;
    /** Whether the field chooses a folder and everything in it. */
    webkitdirectory: boolean;
  }
  interface File {
    /** The path a file picked from a folder has inside it. */
    webkitRelativePath: string;
  }
}

Object.defineProperty(HTMLInputElement.prototype, "showPicker", {
  configurable: true,
  writable: true,
  value: function (this: HTMLInputElement): void {
    const type = this.type.toLowerCase();
    if (type !== "file" && dateKindOf(type) === null && type !== "color") {
      throw new Error("NotSupportedError: Failed to execute 'showPicker' on 'HTMLInputElement': showPicker is not supported for this input type.");
    }
    if (inDisabledFormControl(this)) {
      throw new Error("InvalidStateError: Failed to execute 'showPicker' on 'HTMLInputElement': The element is disabled.");
    }
    if (type !== "file" && this.readOnly) {
      throw new Error("InvalidStateError: Failed to execute 'showPicker' on 'HTMLInputElement': The element is read-only.");
    }
    if (!hasTransientActivation()) {
      throw new Error("NotAllowedError: Failed to execute 'showPicker' on 'HTMLInputElement': showPicker() requires a user gesture.");
    }
    consumeUserActivation();
    if (type === "file") hooks.open(this);
  },
});

Object.defineProperty(HTMLInputElement.prototype, "webkitdirectory", {
  configurable: true,
  get: function (this: HTMLInputElement): boolean { return attributeFlag(this, "webkitdirectory"); },
  set: function (this: HTMLInputElement, value: any): void {
    setAttributeFlag(this, "webkitdirectory", value !== null && value !== undefined && value !== false);
  },
});

Object.defineProperty(File.prototype, "webkitRelativePath", {
  configurable: true,
  get: function (this: File): string { return relativePathOf(this); },
  set: function (this: File, value: any): void { setRelativePath(this, value === null || value === undefined ? "" : String(value)); },
});
