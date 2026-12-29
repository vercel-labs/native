// The file field's implementation: the selection it holds, its fake value, the events a pick
// sends, its drawn button and name, and the system picker behind a click. The build links this
// module only for an app that can use a file input (see CompiledApp.usesPickers); dom.ts reaches
// it through runtime/feature-hooks.ts, so an app without one pays nothing for it.

import * as P from "../shared/props.ts";
import { File, dispatch, inDisabledFormControl, noteControlChange, trusted, Event } from "./dom.ts";
import type { HTMLInputElement } from "./dom.ts";
import { FileList, baseNameOf, fileListOf } from "./file-list.ts";
import { pickFiles } from "./file-picker.ts";
import type { FilePickerResult } from "./file-picker.ts";
import { filesUnder } from "./file-dir.ts";
import { fileTypeNamed } from "./file-types.ts";
import { hostFileSize } from "./host.ts";
import { hostClipPop, hostClipPush, hostFillRect, hostFillRing, hostText } from "./host.ts";
import { fontKey, lineHeightPx } from "./style.ts";
import { letterSpacingPx, textWidth, wordSpacingPx } from "./layout/text.ts";
import { borderBottom, borderLeft, borderRight, borderTop, len, zeroIfNaN } from "./layout/box-model.ts";
import type { FileInputHooks } from "./feature-hooks.ts";

/** A file field's state: the files it holds and the folder a directory pick chose. */
interface FileState {
  list: any;
  dir: string;
}

const states = new WeakMap<any, FileState>();

/** The ::file-selector-button carrier boxes, one per element the style pass made one for. */
const pseudoBoxes = new WeakMap<any, any>();

// The style pass asks every element for this carrier, whatever the element is: a rule can name the
// pseudo on any selector, and one that names no file field matches nothing. So these two take the
// element the pass asks about, not only a file field (see feature-hooks.ts, which types the seam
// this way).
function pseudoBox(el: any): any {
  const box = pseudoBoxes.get(el);
  return box === undefined ? null : box;
}

function setPseudoBox(el: any, box: any): void {
  if (box === null) pseudoBoxes.delete(el);
  else pseudoBoxes.set(el, box);
}

/** The path a picked file has inside its folder; the File member the installer adds reads it. */
const relativePaths = new WeakMap<any, string>();

/** The path a File picked from a folder has inside it, or "". */
export function relativePathOf(file: any): string {
  const path = relativePaths.get(file);
  return path === undefined ? "" : path;
}

/** The runtime's way to give a picked file its path inside the folder. */
export function setRelativePath(file: any, path: string): void {
  relativePaths.set(file, path);
}

function stateOf(el: HTMLInputElement): FileState {
  let state = states.get(el);
  if (state === undefined) {
    state = { list: fileListOf([]), dir: "" };
    states.set(el, state);
  }
  return state;
}

/** Empties a field's selection: no files, no folder name, and the fake path gone. */
function clear(el: HTMLInputElement): void {
  const state = stateOf(el);
  state.list = fileListOf([]);
  state.dir = "";
  noteControlChange(el);
}

/** The events a picker's choice sends: input, then change, both trusted and bubbling. */
function chosen(el: HTMLInputElement): void {
  noteControlChange(el);
  dispatch(trusted(new Event("input", { bubbles: true })), el);
  dispatch(trusted(new Event("change", { bubbles: true })), el);
}

/** The files a file field holds (the same list until it changes), or null for another field. */
function files(el: HTMLInputElement): FileList {
  return stateOf(el).list;
}

/** Sets the field's list: a script hands over a FileList, which two fields then share. */
function setFiles(el: HTMLInputElement, list: any): void {
  if (list === null || list === undefined) return;
  if (!(list instanceof FileList)) {
    throw new TypeError("Failed to set the 'files' property on 'HTMLInputElement': The provided value is not of type 'FileList'.");
  }
  stateOf(el).list = list;
  noteControlChange(el);
}

/** A file field's value: HTML's fake path, the chosen folder's name or the first file's. */
function value(el: HTMLInputElement): string {
  const state = stateOf(el);
  const name = state.dir !== "" ? state.dir
    : state.list !== undefined && state.list.length > 0 ? state.list[0].name : "";
  return name === "" ? "" : "C:\\fakepath\\" + name;
}

function directoryName(el: HTMLInputElement): string {
  return stateOf(el).dir;
}

/** Whether the field chooses a folder and everything in it (the attribute the installer reads). */
function webkitdirectory(el: HTMLInputElement): boolean {
  return el.getAttribute("webkitdirectory") !== null;
}

/** The error a script sees when it writes a path to a file field's value. */
function throwValueError(): never {
  throw new Error("InvalidStateError: Failed to set the 'value' property on 'HTMLInputElement': This input element accepts a filename, which may only be programmatically set to the empty string.");
}

/** A type change through the file state: the selection goes either way. */
function typeChanged(el: HTMLInputElement, wasFile: boolean): void {
  void wasFile;
  clear(el);
}

/** A required file field is missing until it holds a file. */
function missing(el: HTMLInputElement): boolean {
  return stateOf(el).list.length === 0;
}

/**
 * Opens the system's picker and takes what it chose, as a user's click on the field does. The
 * accept attribute decides what the dialog offers, `multiple` lets it choose several files, and
 * `webkitdirectory` chooses a folder and everything in it. A dismissed dialog sends `cancel`
 * and leaves the field as it was.
 */
function open(el: HTMLInputElement): void {
  if (el.type.toLowerCase() !== "file" || inDisabledFormControl(el)) return;
  const directory = webkitdirectory(el);
  const multiple = el.multiple;
  const accept = el.accept === "" ? [] : el.accept.split(",");
  const result: FilePickerResult = pickFiles({ multiple, directory, accept });
  if (result.status === "cancel") {
    dispatch(trusted(new Event("cancel", { bubbles: true })), el);
    return;
  }
  if (result.status !== "ok" || result.paths.length === 0) return;
  const state = stateOf(el);
  if (directory) {
    const folder = result.paths[0];
    state.dir = baseNameOf(folder);
    const root = state.dir;
    filesUnder(folder).then((found) => {
      // The field may have been removed, retyped or emptied while the walk ran; then the walk's
      // answer is stale and nothing changes.
      if (el.type.toLowerCase() !== "file" || !el.isConnected || stateOf(el).dir !== root) return;
      const picked: File[] = [];
      for (const f of found) {
        const file = File.fromPath(f.name, f.size, fileTypeNamed(f.name), Date.now(), f.path);
        // The path a directory upload gives a file starts with the folder the user picked, as
        // Chrome's does ("folder/sub/a.txt"), so a server can rebuild the folder's shape.
        setRelativePath(file, root === "" ? f.relativePath : root + "/" + f.relativePath);
        picked.push(file);
      }
      state.list = fileListOf(picked);
      chosen(el);
    });
    return;
  }
  const picked: File[] = [];
  const wanted = multiple ? result.paths : result.paths.slice(0, 1);
  for (const path of wanted) {
    const name = baseNameOf(path);
    const size = hostFileSize(path);
    picked.push(File.fromPath(name, size < 0 ? 0 : size, fileTypeNamed(name), Date.now(), path));
  }
  state.dir = "";
  state.list = fileListOf(picked);
  chosen(el);
}

// ---------------------------------------------------------------------------
// The drawn field

/** The gap between a file field's button and the name after it, as Chrome leaves one. */
const FILE_BUTTON_GAP = 4;
/** The space the name part keeps even when nothing is chosen, so an empty field is about as wide
 *  as Chrome's rather than as wide as its button. */
const FILE_STATUS_MIN = 141;
/** The corner radius a file field's button draws with, as Chrome's button has one. */
const FILE_BUTTON_RADIUS = 3;
const BOX_EDGE = 0x767676ff;
const DISABLED = 0x999999ff;

/** The word a file field's button shows. Chrome says "Choose Files" when the field takes more
 *  than one file, and for a folder the button chooses everything in it. */
function buttonLabel(el: HTMLInputElement): string {
  return el.multiple || webkitdirectory(el) ? "Choose Files" : "Choose File";
}

/** What a file field shows beside its button: nothing chosen, the chosen file's name, the number
 *  of files a multiple pick holds, or the folder a directory pick chose. */
function statusText(el: HTMLInputElement): string {
  const list = files(el);
  if (list === null || list.length === 0) return "No file chosen";
  if (webkitdirectory(el)) {
    const folder = directoryName(el);
    if (folder !== "") return folder;
  }
  if (!el.multiple) return list[0].name;
  return list.length === 1 ? list[0].name : list.length + " files";
}

/** The style the button is drawn in: the field's ::file-selector-button box (the UA sheet always
 *  gives a file field one), or the field's own style when it has none. */
function buttonStyle(el: HTMLInputElement): any {
  const box = pseudoBox(el);
  return box === null ? el : box;
}

/** The button's box inside the field's content box: [width, height, padding left, padding top,
 *  padding right, padding bottom, border left, border top, line height]. */
function buttonBox(el: HTMLInputElement): number[] {
  const p = pseudoBox(el);
  const style = buttonStyle(el);
  const lh = lineHeightPx(style);
  const padL = zeroIfNaN(len(style, P.P_PADDING_LEFT, NaN));
  const padR = zeroIfNaN(len(style, P.P_PADDING_RIGHT, NaN));
  const padT = zeroIfNaN(len(style, P.P_PADDING_TOP, NaN));
  const padB = zeroIfNaN(len(style, P.P_PADDING_BOTTOM, NaN));
  // Without a box of its own, the button is drawn like the UA sheet's: 1px padding, a 1px border.
  const bl = p === null ? 1 : borderLeft(p);
  const br = p === null ? 1 : borderRight(p);
  const bt = p === null ? 1 : borderTop(p);
  const bb = p === null ? 1 : borderBottom(p);
  const left = p === null ? 6 : padL;
  const right = p === null ? 6 : padR;
  const top = p === null ? 1 : padT;
  const bottom = p === null ? 1 : padB;
  const w = bl + br + left + right + textWidth(style, buttonLabel(el));
  const h = bt + bb + top + bottom + lh;
  return [w, h, left, top, right, bottom, bl, bt, lh];
}

/** The width a file field's content takes: its button, the gap, and the name's room. */
function contentWidth(el: HTMLInputElement): number {
  const box = buttonBox(el);
  const status = textWidth(el, statusText(el));
  return box[0] + FILE_BUTTON_GAP + Math.max(status, FILE_STATUS_MIN);
}

/** The height a file field's content takes: the button is taller than a line of its font. */
function contentHeight(el: HTMLInputElement): number {
  return Math.max(lineHeightPx(el), buttonBox(el)[1]);
}

function dim(color: number, opacity: number): number {
  if (opacity >= 1) return color;
  const a = Math.round((color & 255) * opacity);
  return color - (color & 255) + a;
}

/** Draws the field: the button in its own style, then the name or count of what it holds. */
function paint(el: HTMLInputElement, x: number, y: number, opacity: number): void {
  const p = pseudoBox(el);
  const style = buttonStyle(el);
  const box = buttonBox(el);
  const bx = x + el.contentX;
  const by = y + el.contentY;
  const bw = box[0];
  const bh = box[1];
  const padL = box[2];
  const padT = box[3];
  const bl = p === null ? 1 : borderLeft(p);
  const bt = p === null ? 1 : borderTop(p);
  const br = p === null ? 1 : borderRight(p);
  const bb = p === null ? 1 : borderBottom(p);
  const ring = Math.max(bl, bt, br, bb);
  const disabled = inDisabledFormControl(el);
  const bg = p === null ? 0xefefefff : p.sv[P.P_BACKGROUND_COLOR];
  const edge = p === null ? BOX_EDGE : p.sv[P.P_BORDER_TOP_COLOR];
  if (bw > 0 && bh > 0) {
    if ((bg & 255) !== 0) hostFillRect(bx, by, bw, bh, FILE_BUTTON_RADIUS, dim(bg, opacity));
    if (ring > 0) hostFillRing(bx, by, bw, bh, FILE_BUTTON_RADIUS, ring, dim(edge, opacity));
  }
  const buttonColor = disabled ? DISABLED : style.sv[P.P_COLOR];
  const buttonSize = style.sv[P.P_FONT_SIZE];
  if (buttonSize > 0) {
    const lh = lineHeightPx(style);
    hostText(buttonLabel(el), bx + bl + padL, by + bt + padT, lh, buttonSize, fontKey(style),
      dim(buttonColor, opacity), letterSpacingPx(style), wordSpacingPx(style), 0, 0);
  }
  // The name part: what the field holds, drawn after the button across the gap.
  const sx = bx + bw + FILE_BUTTON_GAP;
  const room = el.contentX + el.contentW - (sx - x);
  if (room <= 0) return;
  const size = el.sv[P.P_FONT_SIZE];
  if (size <= 0) return;
  const lh = lineHeightPx(el);
  const sy = y + el.contentY + (el.contentH - lh) / 2;
  const color = disabled ? DISABLED : el.sv[P.P_COLOR];
  hostClipPush(el.serial, P.PK_CLIP_RECT, sx - 1, y + el.contentY, room + 1, el.contentH, 0);
  hostText(statusText(el), sx, sy, lh, size, fontKey(el), dim(color, opacity),
    letterSpacingPx(el), wordSpacingPx(el), 0, 0);
  hostClipPop();
}

/** Everything the runtime calls for the file field (runtime/install-file-input.ts). */
export const hooks: FileInputHooks = {
  files,
  setFiles,
  value,
  directoryName,
  clear,
  typeChanged,
  missing,
  width: contentWidth,
  height: contentHeight,
  paint,
  open,
  pseudoBox,
  setPseudoBox,
  throwValueError,
};
