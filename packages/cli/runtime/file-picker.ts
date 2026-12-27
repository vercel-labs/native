// The native file dialogs behind the web's pickers: <input type="file">, the File System Access
// API's showOpenFilePicker/showSaveFilePicker/showDirectoryPicker and <a download>. The runtime
// picks the options, the host (host/macos.m, host/windows.cpp, host/linux.c) shows the system's
// own dialog, and what comes back is absolute paths. A test run's NATIVE_PICKER_FILES answers the
// dialog instead (see host/picker-stub.h), so headless runs drive the same seam.
//
// Nothing here runs until a page opens a picker: an app that never does takes the same path it
// took before the dialog existed.


import { pickExtensions, pickFlags, splitPaths } from "./file-picker-options.ts";
import type { FilePickerOptions, FilePickerResult } from "./file-picker-options.ts";

export type { FilePickerOptions, FilePickerResult } from "./file-picker-options.ts";
export { acceptExtensions, pickExtensions, pickFlags, splitPaths } from "./file-picker-options.ts";

/**
 * The native dialogs themselves (see runtime/host.ts's manifest notes): the host shows the
 * system's dialog and hands the chosen paths over inside the call. They are declared here, not
 * in runtime/host.ts, so an app that never opens a picker doesn't reference them and the build
 * doesn't link their host code.
 */
export declare function hostPickOpen(title: string, extensions: string, startIn: string, flags: number,
  receive: (paths: string) => void): number;
export declare function hostPickSave(title: string, suggestedName: string, extensions: string, startIn: string,
  receive: (path: string) => void): number;
export declare function hostPickDir(title: string, startIn: string, receive: (path: string) => void): number;

/** The returned byte of host_pick_*: paths were chosen. */
const PICKED = 0;
/** The returned byte of host_pick_*: the dialog was dismissed. */
const DISMISSED = 1;

/** A host answer as the picker result the web APIs read. */
function resultOf(code: number, text: string): FilePickerResult {
  if (code === PICKED) return { status: "ok", paths: splitPaths(text) };
  if (code === DISMISSED) return { status: "cancel", paths: [] };
  return { status: "error", paths: [] };
}

/** Opens the system's open dialog and answers the paths it chose. */
export function pickFiles(options: FilePickerOptions = {}): FilePickerResult {
  let received = "";
  const code = hostPickOpen(options.title ?? "", pickExtensions(options), options.startIn ?? "",
    pickFlags(options), (paths: string) => {
      received = paths;
    });
  return resultOf(code, received);
}

/** Opens the system's save dialog and answers the path it chose. */
export function pickSave(options: FilePickerOptions = {}): FilePickerResult {
  let received = "";
  const code = hostPickSave(options.title ?? "", options.suggestedName ?? "", pickExtensions(options),
    options.startIn ?? "", (path: string) => {
      received = path;
    });
  return resultOf(code, received);
}

/** Opens the system's folder dialog and answers the directory it chose. */
export function pickDirectory(options: FilePickerOptions = {}): FilePickerResult {
  let received = "";
  const code = hostPickDir(options.title ?? "", options.startIn ?? "", (path: string) => {
    received = path;
  });
  return resultOf(code, received);
}
