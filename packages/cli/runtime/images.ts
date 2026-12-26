// Images: decoding lives in the host; this caches per path and asks for the intrinsic size.
// Every entry is cached twice, oriented by its EXIF data and not, because image-orientation
// decides which one an element uses (and a rotated image's intrinsic size is swapped).

import * as P from "../shared/props.ts";
import { assetPath } from "./assets.ts";
import { invalidatePaint } from "./invalidation.ts";
import { hostImageDraw, hostImageDrawPart, hostImageFailed, hostImageLoad, hostImageReady, hostImageRelease, hostImageWidth, hostImageHeight } from "./host.ts";
import { drawSvgPart, drawSvgProgram, drawSvgWindow, parseSvgProgram, releaseSvgProgram, type SvgProgram } from "./svg-image.ts";
import { dataImagePath, dataImageWeight, forgetDataImagePath } from "./data-image-url.ts";
import { RuntimeDataCache, RUNTIME_DATA_BYTES, RUNTIME_DATA_LIMIT, type RuntimeDataFile } from "./data-image-cache.ts";
import { compileRuntimeSvg } from "./svg-data-url.ts";
import { releaseLater } from "./deferred-release.ts";
import type { Node } from "./dom.ts";

/** Whether the element applies its images' EXIF orientation (image-orientation: from-image). */
export function orientedImage(el: Node): boolean {
  return el.sv[P.P_IMAGE_ORIENTATION] !== P.IO_NONE;
}

/** The file an image handle names, for CSSOM's text of an image. */
export function imageFilePath(handle: number): string {
  const index = fileSlot(handle);
  return index >= 0 && index < files.length ? files[index] : "";
}

/**
 * The IMAGE_FILES entry an image handle names, or -1. A style holds a handle where it names an
 * image: a build-time entry's bare index, or for a data: URL a script set, the entry's index with
 * its generation (see HANDLE_STRIDE in data-image-cache.ts). An entry a dropped URL gave back is
 * taken by the next URL a page sets, and a style still holding the dropped URL's handle must not
 * paint that one: its handle names an older generation and resolves to nothing. Every function
 * below that takes an image `handle` resolves it here once; the ones that take an `index` are
 * handed the entry itself.
 */
function fileSlot(handle: number): number {
  return handle < 0 ? -1 : runtimeData.resolve(handle);
}

/** The cache key for a path: the unoriented form is a separate host image. */
function cacheKey(path: string, oriented: boolean): string {
  return oriented ? path : "none:" + path;
}

const ids: Map<string, number> = new Map();
const sizes: Map<string, number[]> = new Map();
const byId: Map<number, number[]> = new Map();

// The compiled IMAGE_FILES table: build-time resolved paths, indexed by the numbers a
// background-image layer holds. The host ids are filled in on first use.
let files: string[] = [];
const fileHostIds: Map<string, number> = new Map();

// The image URLs a style="" attribute names (IMAGE_URLS) and the IMAGE_FILES entry each one
// resolved to at build time. The tables are short, so a lookup is a linear scan.
let inlineUrls: string[] = [];
let inlineUrlFiles: number[] = [];

// A data: URL a script sets is written out and added to the image file table, since the build
// never saw it. The cache remembers the file and table entry each URL got, for at most
// RUNTIME_DATA_LIMIT distinct URLs and RUNTIME_DATA_BYTES of decoded pictures, least recently used
// first: a page that sets a fresh one every frame would otherwise hold every payload it wrote, the
// draw program of every SVG among them and the files themselves for the life of the app. A URL
// that falls off the end leaves the table at once; its picture lives on only while something shows
// it (see RuntimeImage below), and a page that sets it once more decodes and writes it afresh.
const runtimeData = new RuntimeDataCache(RUNTIME_DATA_LIMIT, dropRuntimeDataFile);

// What the runtime's pictures hold, reserved before it is allocated: each host decode of a file
// (as EXIF orients it and not, each its own copy, reserved before the host is asked, so a decode
// still queued counts), and each SVG's bitmap at the size it is about to be rasterized at. Every
// live record counts, the ones the cache dropped but something still shows included. A reservation
// that would pass RUNTIME_DATA_BYTES first drops the least recently used URLs; if what is left
// still doesn't fit (everything is on show), the allocation is refused: the decode isn't made, or
// the SVG isn't rasterized, until room is made.
let reservedBytes = 0;

/** Reserves `bytes` for `record`, dropping other URLs to make room; false when it can't fit. */
function reserve(record: RuntimeImage, bytes: number): boolean {
  if (bytes <= 0) return true;
  while (reservedBytes + bytes > RUNTIME_DATA_BYTES && runtimeData.dropOldestExcept(record.path, files)) {
    // each drop releases what an unshown picture held
  }
  if (reservedBytes + bytes > RUNTIME_DATA_BYTES) return false;
  reservedBytes += bytes;
  return true;
}

/** How many bytes the runtime's pictures hold reserved: what a test reads. */
export function reservedImageBytes(): number {
  return reservedBytes;
}

/**
 * One data: file a page set at run time, and everything made of it: the host's decodes of it (as
 * its EXIF data orients it, and not) and, for an SVG, its draw program. Everything that reads the
 * file by its path (an element's paint and layout, a decode() or load) goes through this record,
 * so the picture is the one the record holds even after the cache dropped the URL and removed the
 * file: the path is never opened again, and nothing can re-cache a decode the record is about to
 * give back. The record lives while the cache holds the URL, while an owner shows it (an element,
 * the cursor; an owner the page lets go of is reclaimed when it is collected) and while a load
 * that will report on it is in flight; then the host's decodes are released and the record goes.
 */
interface RuntimeImage {
  path: string;
  /** The host's ids, oriented first: NOT_LOADED until asked for, -1 for a file it can't decode. */
  ids: number[];
  /** An SVG's draw program text, and its parse once something draws it. */
  program: string | null;
  parsed: SvgProgram | null;
  /** Whether the cache still holds the URL, and with it the file. */
  cached: boolean;
  /** The owners that show the picture, and the loads in flight that will report on it. */
  owners: number;
  pins: number;
  /** What one host decode of the file holds (four bytes a pixel of what its header declares), what
   *  each variant has reserved, and what the SVG's bitmap has reserved. */
  decodeBytes: number;
  reserved: number[];
  bitmapBytes: number;
}

const NOT_LOADED = -2;

/** The runtime files' records, by path, and by each host id they hold. */
const records: Map<string, RuntimeImage> = new Map();
const recordOfId: Map<number, RuntimeImage> = new Map();

/** The record each owner holds. */
const ownerRecords: WeakMap<object, RuntimeImage> = new WeakMap();
/** An owner the page lets go of without clearing its source (an <img> it drops, a new Image() it
 *  never connects) gives its record back when it is collected. */
const ownerFinalizer: FinalizationRegistry<RuntimeImage> = new FinalizationRegistry((record: RuntimeImage) => {
  record.owners--;
  releaseIfUnowned(record);
});

/**
 * Records that `owner` shows the picture at `path` ("" for none), in place of whatever it showed
 * before. A path that isn't a runtime data: file needs no record: the build's files live as long as
 * the app. An <img> holds its source's picture from the moment it starts loading it, so a decode
 * in flight for it is never released.
 */
export function holdImagePath(owner: object, path: string): void {
  const next = path === "" ? undefined : records.get(path);
  const old = ownerRecords.get(owner);
  if (old === next) return;
  if (old !== undefined) {
    ownerFinalizer.unregister(owner);
    ownerRecords.delete(owner);
    old.owners--;
  }
  if (next !== undefined) {
    next.owners++;
    ownerRecords.set(owner, next);
    ownerFinalizer.register(owner, next, owner);
  }
  if (old !== undefined) releaseIfUnowned(old);
}

/** The host's id for a record's file, loading it while the file is still there. */
function recordId(record: RuntimeImage, oriented: boolean): number {
  const k = oriented ? 0 : 1;
  const have = record.ids[k]!;
  if (have !== NOT_LOADED) return have;
  // A dropped URL's file is gone: a decode nobody asked for before then is never made.
  if (!record.cached) return -1;
  const file = assetPath(record.path);
  if (file === "") return -1;
  // The decode is reserved before the host is asked for it; one that can't fit isn't made yet.
  if (!reserve(record, record.decodeBytes)) return -1;
  const id = hostImageLoad(file, oriented ? 1 : 0);
  record.ids[k] = id;
  if (id >= 0) {
    recordOfId.set(id, record);
    record.reserved[k] = record.decodeBytes;
  } else {
    reservedBytes -= record.decodeBytes;
  }
  return id;
}

/** A record's SVG program, parsed on first use. */
function recordProgram(record: RuntimeImage): SvgProgram | null {
  if (record.program === null) return null;
  if (record.parsed === null) {
    const parsed = parseSvgProgram(record.program);
    // The program asks before its bitmap grows, and says when it shrinks or goes.
    if (parsed !== null) {
      parsed.reserve = (bytes: number): boolean => {
        if (bytes > 0 && !reserve(record, bytes)) return false;
        if (bytes < 0) reservedBytes += bytes;
        record.bitmapBytes += bytes;
        return true;
      };
    }
    record.parsed = parsed;
  }
  return record.parsed;
}

/**
 * Gives a record's picture back once nothing uses it: the cache dropped the URL, no owner shows it
 * and no load waits on it. The host frees its decodes (a decode still running is cancelled) and may
 * give the ids to later pictures, once the list that drew them is recorded over; the SVG program's
 * bitmap goes back to the pool the same way.
 */
function releaseIfUnowned(record: RuntimeImage): void {
  if (record.cached || record.owners > 0 || record.pins > 0) return;
  if (records.get(record.path) === record) records.delete(record.path);
  for (let k = 0; k < record.ids.length; k++) {
    const id = record.ids[k]!;
    record.ids[k] = -1;
    if (id < 0 || recordOfId.get(id) !== record) continue;
    recordOfId.delete(id);
    // The size read for it belongs to this picture, not to the next one the host gives the id.
    byId.delete(id);
    waiting.delete(id);
    // The frame that drew it may still name it: the host takes the id back once a later full paint
    // has recorded over that list (see deferred-release.ts), so it can't draw another picture in
    // this one's place.
    releaseLater(() => hostImageRelease(id));
  }
  sizes.delete(cacheKey(record.path, true));
  sizes.delete(cacheKey(record.path, false));
  if (record.parsed !== null) releaseSvgProgram(record.parsed);
  record.parsed = null;
  for (let k = 0; k < record.reserved.length; k++) {
    reservedBytes -= record.reserved[k]!;
    record.reserved[k] = 0;
  }
  reservedBytes -= record.bitmapBytes;
  record.bitmapBytes = 0;
}

/** How many runtime pictures are alive (cached or shown): what a test reads. */
export function liveRuntimeImages(): number {
  return records.size;
}

// SVG files the build compiled into draw programs (SVG_IMAGE_FILES and SVG_IMAGE_PROGRAMS, same
// order): an entry names its IMAGE_FILES index. The programs are parsed on first use.
let svgFileIndices: number[] = [];
let svgPrograms: string[] = [];
const parsedPrograms: Map<number, SvgProgram | null> = new Map();

// The page's own directory (IMAGE_BASE): a URL a script sets at runtime (an Image's src) is a
// page-relative file the compiler never saw, so it resolves here the way the build resolves a
// markup <img src> — against the page, which is a directory of unwrapped files. A bundled app
// leaves the base empty, so a URL resolves to the bundle-relative path the build would have
// written into its tables, and the bundle root a host call reports supplies the directory. A
// page-root URL ("/cover.png") names the public directory in a dev build (SITE_BASE), whose files
// a bundled app has in the bundle's root.
let baseDir = "";
/** True when a page-root URL ("/logo.png") names a file in the bundle. */
let rootUrls = false;
/** A dev build's public directory, which a page-root URL resolves against there. */
let siteDir = "";

/** Records the page directory runtime image URLs resolve against, and a dev build's public one. */
export function setImageBase(dir: string, bundled: boolean = false, site: string = ""): void {
  baseDir = dir;
  rootUrls = bundled;
  siteDir = site;
}

/**
 * The file a runtime image URL names, relative to the build's working directory like every
 * IMAGE_FILES entry; "" for an empty URL, a data: URL that doesn't decode, any other scheme, or a
 * network-path reference (`//host/…`, `\\host\…`): nothing fetches, and nothing names another
 * machine's files.
 */
export function resolveImageSource(url: string): string {
  const raw = url.trim();
  // A URL the build already resolved — a data: image written out to a file, or a url() an inline
  // style names — is found by the text the page wrote.
  const at = inlineUrls.indexOf(raw);
  if (at >= 0) {
    const file = inlineUrlFiles[at];
    if (file >= 0 && file < files.length) return files[file];
  }
  // A data: URL a script sets carries its own bytes: they are written out and read as a file. It
  // is decoded before any query or fragment is taken off, since a payload may contain either.
  if (/^data:/i.test(raw)) return runtimeDataFile(raw);
  // A URL parser reads a backslash as a slash, so `\\host\share\a.png` is the network-path
  // reference `//host/share/a.png`: refused below, like any URL that names another host, rather
  // than reaching the host as a Windows UNC path. Tabs and newlines inside a URL are dropped first,
  // as a URL parser drops them.
  let clean = raw.replace(/[\t\n\r]/g, "").replace(/\\/g, "/");
  const query = clean.indexOf("?");
  if (query >= 0) clean = clean.slice(0, query);
  const hash = clean.indexOf("#");
  if (hash >= 0) clean = clean.slice(0, hash);
  if (clean === "" || clean.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return "";
  // A "/" URL names the site root: the public directory in a dev build, and the bundle itself in
  // a bundled one, where "/x" is the bundle-relative "x".
  if (clean.startsWith("/")) {
    if (rootUrls) return normalizePath(clean).replace(/^\/+/, "");
    return siteDir === "" ? "" : normalizePath(siteDir + clean);
  }
  return normalizePath(baseDir === "" ? clean : baseDir + "/" + clean);
}

/** Collapses "." and ".." segments, the way a URL's path resolution does. */
function normalizePath(path: string): string {
  const out: string[] = [];
  const parts = path.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(part);
  }
  return (path.startsWith("/") ? "/" : "") + out.join("/");
}

/** The host's id for an image file, or -1 if it can't be decoded (or there is no path). */
export function imageId(path: string, oriented: boolean): number {
  if (path === "") return -1;
  const record = records.get(path);
  if (record !== undefined) return recordId(record, oriented);
  const key = cacheKey(path, oriented);
  const hit = ids.get(key);
  if (hit !== undefined) return hit;
  const file = assetPath(path);
  const id = file === "" ? -1 : hostImageLoad(file, oriented ? 1 : 0);
  ids.set(key, id);
  return id;
}

/** The id of an image whose pixels the host already has, or -1: no decode left to wait for. A host
 *  that decodes on the thread that asks answers a file it has opened complete at once, so a
 *  texture uploaded in the same turn as a markup <img> sees the picture; a host that decodes on a
 *  thread of its own answers -1 here until its decode lands. */
export function decodedImageNow(path: string): number {
  const id = imageId(path, true);
  return id >= 0 && hostImageReady(id) !== 0 && hostImageFailed(id) === 0 ? id : -1;
}

// The host makes an image's pixels on a thread of its own, so an id exists a turn or more before
// the picture does. A load, and decode(), wait here for it; when a decode lands the page repaints
// the pictures it makes drawable. A file the host can't open at all has no id, and settles now.

const waiting: Map<number, Array<(ok: boolean) => void>> = new Map();

/**
 * Settles the callbacks already waiting on an image whose pixels have landed, in the order they
 * asked: the poll's own delivery, for a host whose decode finished before the poll ran. False
 * when the pixels aren't there yet. A background or mask image is drawn straight from its file,
 * with no element to mark, so the whole page is painted once more for it.
 */
function settleWaiters(id: number): boolean {
  if (hostImageReady(id) === 0) return false;
  const list = waiting.get(id);
  if (list === undefined) return true;
  waiting.delete(id);
  const ok = hostImageFailed(id) === 0;
  for (const done of list) done(ok);
  invalidatePaint();
  return true;
}

/**
 * Calls `done` once the image's pixels are ready (true) or its decode failed (false). An image
 * whose decode is already over answers on a later turn of the loop, as a load does.
 *
 * The callbacks that asked before this one answer first, in the order they asked. An element's
 * own load is one of them, and it is what makes the element drawable; decode() waits for the same
 * picture, so resolving it ahead of that load would hand a page an image whose naturalWidth is 0
 * and whose drawImage paints nothing, while the host already holds the pixels. They answer on a
 * timer rather than here, so a load still never fires from inside the call that asked for it.
 */
export function whenImageReady(id: number, asked: (ok: boolean) => void): () => void {
  // Answers once, or not at all once cancelled: a load a newer source replaced stops waiting at
  // once, so the picture it pinned can go (a decode still running for it is cancelled).
  let settled = false;
  if (id < 0) {
    setTimeout(() => {
      if (!settled) asked(false);
      settled = true;
    }, 0);
    return () => { settled = true; };
  }
  // A runtime picture stays pinned until the callback has run, timer included, so the host can't
  // release the id (and hand it to another picture) in between; and the callback still checks the
  // id belongs to the same picture when it runs.
  const record = recordOfId.get(id);
  const done = (ok: boolean): void => {
    if (settled) return;
    settled = true;
    if (record === undefined) {
      asked(ok);
      return;
    }
    record.pins--;
    asked(ok && recordOfId.get(id) === record);
    releaseIfUnowned(record);
  };
  if (record !== undefined) record.pins++;
  const cancel = (): void => {
    if (settled) return;
    settled = true;
    const list = waiting.get(id);
    if (list !== undefined) {
      const at = list.indexOf(done);
      if (at >= 0) list.splice(at, 1);
      if (list.length === 0) waiting.delete(id);
    }
    if (record !== undefined) {
      record.pins--;
      releaseIfUnowned(record);
    }
  };
  if (hostImageReady(id) !== 0) {
    const ok = hostImageFailed(id) === 0;
    const list = waiting.get(id);
    if (list !== undefined) {
      waiting.delete(id);
      for (const earlier of list) setTimeout(() => earlier(ok), 0);
      invalidatePaint();
    }
    setTimeout(() => done(ok), 0);
    return cancel;
  }
  const list = waiting.get(id);
  if (list === undefined) waiting.set(id, [done]);
  else list.push(done);
  return cancel;
}

/** Delivers the decodes that landed since the last call, and repaints for them. */
export function pumpImages(): void {
  if (waiting.size === 0) return;
  for (const id of waiting.keys()) settleWaiters(id);
}

/** Whether an image is still decoding: a headless run paints only once none is. */
export function imagesDecoding(): boolean {
  return waiting.size > 0;
}

/** Intrinsic [width, height] in px; [0, 0] for a missing or broken image, or one with no size. */
export function imageSize(path: string, oriented: boolean): number[] {
  const svg = svgProgramForPath(path);
  // A file that only has a viewBox has a ratio and no size of its own: its auto width fills the
  // space it is given (see imageNaturalRatio for the ratio that gives it a height).
  if (svg !== null) return svg.has === 3 ? [svg.w, svg.h] : [0, 0];
  const key = cacheKey(path, oriented);
  const hit = sizes.get(key);
  if (hit !== undefined) return hit;
  const id = imageId(path, oriented);
  const size = id < 0 ? [0, 0] : [hostImageWidth(id), hostImageHeight(id)];
  sizes.set(key, size);
  return size;
}

/** Whether an image has a size of its own: a viewBox-only SVG file has a ratio and no size. */
export function imageHasSize(path: string): boolean {
  const svg = svgProgramForPath(path);
  return svg === null || svg.has === 3;
}

/** What an image's file says about its own size: the px it defaults to, which axes are the file's
 *  own (1 height, 2 width, 3 both, 0 neither) and its intrinsic ratio, or 0 for none. */
export interface ImageAxes { w: number; h: number; has: number; ratio: number }

/** The sizing axes of the image a handle names, as a background layer needs them. */
export function imageFileAxes(handle: number, oriented: boolean): ImageAxes {
  const index = fileSlot(handle);
  const svg = svgProgramAt(index);
  if (svg !== null) {
    // Only a viewBox (or both attributes) gives a ratio; the 300 by 150 default is no ratio.
    const ratio = svg.has === 3 || svg.view !== null ? (svg.h > 0 ? svg.w / svg.h : 0) : 0;
    return { w: svg.w, h: svg.h, has: svg.has, ratio };
  }
  const size = imageFileSizeAt(index, oriented);
  return { w: size[0], h: size[1], has: 3, ratio: size[1] > 0 ? size[0] / size[1] : 0 };
}

/** The size an image is fitted into a box at: its default object size, which is its own size, or
 *  300 by 150 fitted to its ratio when that is all it has (CSS Images 3 §5.3.2). */
export function imageObjectSize(path: string, oriented: boolean): number[] {
  const svg = svgProgramForPath(path);
  return svg !== null ? [svg.w, svg.h] : imageSize(path, oriented);
}

/** An image's own width / height ratio, or 0 when it has none. An SVG has one from its viewBox, or
 *  from both of its attributes; a percentage attribute gives no ratio, only the 300 by 150
 *  default to fill in for what the file leaves out. */
export function imageRatio(path: string): number {
  const svg = svgProgramForPath(path);
  if (svg === null) return 0;
  return svg.has === 3 || svg.view !== null ? (svg.h > 0 ? svg.w / svg.h : 0) : 0;
}

/** Records the SVG images the build compiled: IMAGE_FILES indices and their programs. */
export function setSvgImages(indices: number[], programs: string[]): void {
  svgFileIndices = indices;
  svgPrograms = programs;
  // The programs of the table this replaces give their bitmaps back for the new ones to use.
  for (const p of parsedPrograms.values()) if (p !== null) releaseSvgProgram(p);
  parsedPrograms.clear();
}

/** The compiled program for the image a handle names, or null when that file isn't an SVG. */
export function svgProgramFor(handle: number): SvgProgram | null {
  return svgProgramAt(fileSlot(handle));
}

/** The compiled program for IMAGE_FILES[index], or null when that file isn't an SVG. */
function svgProgramAt(index: number): SvgProgram | null {
  if (index < 0) return null;
  const record = index < files.length ? records.get(files[index]) : undefined;
  if (record !== undefined) return recordProgram(record);
  let at = -1;
  for (let i = 0; i < svgFileIndices.length; i++) {
    if (svgFileIndices[i] === index) { at = i; break; }
  }
  if (at < 0) return null;
  const hit = parsedPrograms.get(index);
  if (hit !== undefined) return hit;
  const p = parseSvgProgram(svgPrograms[at]);
  parsedPrograms.set(index, p);
  return p;
}

/** The compiled program for a build-time image path, or null when that file isn't an SVG. */
export function svgProgramForPath(path: string): SvgProgram | null {
  if (path === "") return null;
  const record = records.get(path);
  if (record !== undefined) return recordProgram(record);
  const i = files.indexOf(path);
  return i < 0 ? null : svgProgramAt(i);
}

/** Draws the image a handle names into the rect; false when it can't be decoded. */
export function drawImageFile(handle: number, oriented: boolean, x: number, y: number, w: number, h: number,
  alpha: number, smooth: number): boolean {
  const index = fileSlot(handle);
  const svg = svgProgramAt(index);
  if (svg !== null) {
    drawSvgProgram(svg, x, y, w, h, alpha, smooth);
    return true;
  }
  const id = imageFileIdAt(index, oriented);
  if (id < 0) return false;
  hostImageDraw(id, x, y, w, h, alpha, smooth);
  return true;
}

/**
 * Draws the part of IMAGE_FILES[index] inside a source rect, in image pixels, into the rect: one
 * slice of a picture fitted round a border. False for an image with no pixels to cut (an SVG
 * program, which the caller draws whole under a clip) or one that can't be decoded.
 */
export function drawImageFilePart(handle: number, oriented: boolean, sx: number, sy: number,
  sw: number, sh: number, x: number, y: number, w: number, h: number,
  alpha: number, smooth: number): boolean {
  const index = fileSlot(handle);
  if (svgProgramAt(index) !== null) return false;
  const id = imageFileIdAt(index, oriented);
  if (id < 0) return false;
  hostImageDrawPart(id, x, y, w, h, sx, sy, sw, sh, alpha, smooth);
  return true;
}

/**
 * Draws one slice of an SVG border image: the part of the picture of an imageW × imageH image
 * within the source rect (sx, sy, sw, sh) as the destination. False when IMAGE_FILES[index] isn't
 * an SVG.
 */
export function drawSvgImageSlice(handle: number, imageW: number, imageH: number,
  sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number,
  alpha: number, smooth: number): boolean {
  const p = svgProgramFor(handle);
  if (p === null) return false;
  drawSvgPart(p, imageW, imageH, sx, sy, sw, sh, dx, dy, dw, dh, alpha, smooth);
  return true;
}

/**
 * Draws the part of IMAGE_FILES[index] inside a window of the size w × h it is drawn at, into that
 * same rect on the page; false when IMAGE_FILES[index] isn't an SVG.
 */
export function drawSvgImageWindow(handle: number, w: number, h: number, wx: number, wy: number,
  ww: number, wh: number, x: number, y: number, alpha: number, smooth: number): boolean {
  const p = svgProgramFor(handle);
  if (p === null) return false;
  drawSvgWindow(p, w, h, wx, wy, ww, wh, x, y, alpha, smooth);
  return true;
}

/** Draws the image a build-time path names into the rect; false when it can't be decoded. */
export function drawImagePath(path: string, oriented: boolean, x: number, y: number, w: number, h: number,
  alpha: number, smooth: number): boolean {
  const svg = svgProgramForPath(path);
  if (svg !== null) {
    drawSvgProgram(svg, x, y, w, h, alpha, smooth);
    return true;
  }
  const id = imageId(path, oriented);
  if (id < 0) return false;
  hostImageDraw(id, x, y, w, h, alpha, smooth);
  return true;
}

/** Records the compiled image file table; host ids are loaded lazily, one per file. */
export function setImageFiles(list: string[]): void {
  // The data: URLs set into the old table are dropped first, while its host ids are still known,
  // so their files and decodes are released rather than kept for the life of the app.
  runtimeData.clear(files);
  files = list;
  fileHostIds.clear();
}

/** Records the URLs style="" attributes name, which the runtime resolves at mount. */
export function setInlineImages(urls: string[], urlFiles: number[]): void {
  inlineUrls = urls;
  inlineUrlFiles = urlFiles;
}

/**
 * Writes out a data: URL a script set and makes it an IMAGE_FILES entry, so both an element's src
 * and a background or border image resolve it like a build-time file. An SVG is compiled into a
 * draw program here, since the host has no SVG decoder; the program joins SVG_IMAGE_FILES.
 * Answers the file path, "" when the URL can't be decoded.
 */
function runtimeDataFile(url: string): string {
  const known = runtimeData.get(url);
  if (known !== undefined) return known.path;
  const path = dataImagePath(url);
  if (path === "") return "";
  runtimeData.add(url, path, files);
  // The same URL set again after it was dropped has the same file name: a record an owner kept
  // alive since is the same picture, cached again.
  const kept = records.get(path);
  if (kept !== undefined) {
    kept.cached = true;
    return path;
  }
  const program = /\.svg$/i.test(path) ? compileRuntimeSvg(path) : null;
  records.set(path, {
    path, ids: [NOT_LOADED, NOT_LOADED], program, parsed: null, cached: true, owners: 0, pins: 0,
    decodeBytes: dataImageWeight(path), reserved: [0, 0], bitmapBytes: 0,
  });
  return path;
}

/**
 * Takes a data: URL the cache dropped out of the image tables: its file is removed, and its
 * picture is released at once unless something still shows it or waits on it (see RuntimeImage).
 * A page that sets the URL again writes it out afresh.
 */
function dropRuntimeDataFile(url: string, entry: RuntimeDataFile): void {
  forgetDataImagePath(url);
  const record = records.get(entry.path);
  if (record === undefined) return;
  record.cached = false;
  releaseIfUnowned(record);
}

/** IMAGE_FILES index for an image URL a style="" attribute names, or -1 if it has none. A data:
 *  URL a script built is written out here and added to the table, so a background a script sets
 *  paints like one the build resolved. */
export function inlineImageId(url: string): number {
  for (let i = 0; i < inlineUrls.length; i++) if (inlineUrls[i] === url) return inlineUrlFiles[i];
  const known = runtimeData.get(url);
  if (known !== undefined) return known.handle;
  if (!/^data:/i.test(url)) return -1;
  const path = runtimeDataFile(url);
  if (path === "") return -1;
  return runtimeData.get(url)!.handle;
}

/** The host's id for the image a handle names, or -1 if that file can't be decoded. */
export function imageFileId(handle: number, oriented: boolean): number {
  return imageFileIdAt(fileSlot(handle), oriented);
}

/** The host's id for IMAGE_FILES[index], or -1 if that file can't be decoded. */
function imageFileIdAt(index: number, oriented: boolean): number {
  if (index < 0 || index >= files.length || files[index] === "") return -1;
  const record = records.get(files[index]);
  if (record !== undefined) return recordId(record, oriented);
  const key = cacheKey(String(index), oriented);
  const hit = fileHostIds.get(key);
  if (hit !== undefined) return hit;
  const file = assetPath(files[index]);
  const id = file === "" ? -1 : hostImageLoad(file, oriented ? 1 : 0);
  fileHostIds.set(key, id);
  return id;
}

/** Default object size [width, height] of the image a handle names in px, which a
 *  background-image sizes from; [0, 0] for a missing or broken image. */
export function imageFileSize(handle: number, oriented: boolean): number[] {
  return imageFileSizeAt(fileSlot(handle), oriented);
}

/** Default object size [width, height] of IMAGE_FILES[index] in px. */
function imageFileSizeAt(index: number, oriented: boolean): number[] {
  const svg = svgProgramAt(index);
  if (svg !== null) return [svg.w, svg.h];
  const id = imageFileIdAt(index, oriented);
  const hit = byId.get(id);
  if (hit !== undefined) return hit;
  const size = id < 0 ? [0, 0] : [hostImageWidth(id), hostImageHeight(id)];
  byId.set(id, size);
  return size;
}

/** Intrinsic [width, height] of an image the host already loaded, by its id. */
export function imageSizeById(id: number): number[] {
  const hit = byId.get(id);
  if (hit !== undefined) return hit;
  const size = id < 0 ? [0, 0] : [hostImageWidth(id), hostImageHeight(id)];
  byId.set(id, size);
  return size;
}
