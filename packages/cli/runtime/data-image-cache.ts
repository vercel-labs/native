// The `data:` image files a page sets after the build, kept the way a browser keeps its image
// cache: the most recently used ones, up to a bound, and nothing past it.
//
// The decoder (data-image-url.ts) writes each URL's bytes into the private directory, and the
// image tables (images.ts) give the file an IMAGE_FILES entry so a src, a background-image or a
// border image paints it. Both would otherwise grow for the life of the app on a page that sets a
// fresh data: URL every frame — the table entry, the draw program of an SVG among them, the host
// ids read for the file, and the file itself. Past the bound the least recently used URL is
// dropped: the owner of the tables is told, so it can forget what it made of the file, the entry
// is emptied for the next URL to reuse, and a page that sets that URL again decodes and writes it
// once more.

/** What the image tables keep for one data: URL: its IMAGE_FILES index, the handle a style holds
 *  for it, and the file written for it. */
export interface RuntimeDataFile {
  /** The IMAGE_FILES entry, which a later URL may take once this one is dropped. */
  index: number;
  /** What a style that names the URL holds instead of the index: the index and the generation of
   *  the entry (see HANDLE_STRIDE), so it names this URL's file and no later one's. */
  handle: number;
  path: string;
}

/**
 * The span of IMAGE_FILES entries a handle can name. A handle is `index + generation *
 * HANDLE_STRIDE`: every time a runtime entry is given to a URL its generation goes up, so a style
 * still holding the handle of a URL that was dropped names an entry whose generation has moved on
 * and resolves to nothing, rather than to whatever URL took the entry next. A build-time entry is
 * named by its bare index (generation 0), which no runtime entry ever has.
 */
export const HANDLE_STRIDE = 2 ** 20;

/** Distinct data: URLs a page may set at run time and keep. Kept below the decoder's own bound
 *  (WRITTEN_LIMIT in data-image-url.ts), so a file this cache names is still in the decoder's
 *  table, which is what makes a dropped URL's entry removable without a second decode. */
export const RUNTIME_DATA_LIMIT = 64;

/** The most a page's data: pictures may hold, in bytes: every host decode of them and every SVG
 *  bitmap, reserved before it is made (see reserve in images.ts). The count alone would let 64 of
 *  the largest pictures a URL may carry hold 8 GiB. */
export const RUNTIME_DATA_BYTES = 256 * 1024 * 1024;
/**
 * The data: URLs a page set at run time, least recently used first, holding at most `limit` of
 * them. `drop` is called for each URL that falls off the end, after its IMAGE_FILES entry has been
 * emptied, so the owner can remove the file and forget the derived state it kept for it.
 */
export class RuntimeDataCache {
  private readonly entries: Map<string, RuntimeDataFile> = new Map();
  /** The URLs, least recently used first. */
  private readonly order: string[] = [];
  /** IMAGE_FILES entries a dropped URL gave back, so the table neither grows nor leaves a hole
   *  nothing can use. */
  private readonly slots: number[] = [];
  /** The generation of the URL that holds each entry now. */
  private readonly live: Map<number, number> = new Map();
  /** Every entry of the current table this cache has handed out, held or given back: their bare
   *  indices name nothing. */
  private readonly runtimeSlots: Set<number> = new Set();
  /** The generation the next URL gets. It only goes up, across table replacements too, so no two
   *  URLs the cache ever held share a handle. */
  private nextGeneration = 1;
  private readonly limit: number;
  private readonly drop: (url: string, entry: RuntimeDataFile) => void;

  constructor(limit: number, drop: (url: string, entry: RuntimeDataFile) => void) {
    this.limit = limit;
    this.drop = drop;
  }

  /** Drops the least recently used URL whose file isn't `path`, as making room for that file's
   *  picture does; false when there is none to drop. */
  dropOldestExcept(path: string, files: string[]): boolean {
    for (const url of this.order) {
      const entry = this.entries.get(url);
      if (entry === undefined || entry.path === path) continue;
      this.remove(url, files);
      return true;
    }
    return false;
  }

  /** What the tables hold for a URL, which becomes the most recently used one, or undefined. */
  get(url: string): RuntimeDataFile | undefined {
    const entry = this.entries.get(url);
    if (entry === undefined) return undefined;
    this.touch(url);
    return entry;
  }

  /**
   * Records a URL's file as an entry of the IMAGE_FILES table `files`, reusing an entry a dropped
   * URL gave back rather than growing the table, and drops the least recently used URLs to stay
   * within the limit. Answers the entry the URL got.
   */
  add(url: string, path: string, files: string[]): RuntimeDataFile {
    // A URL set again keeps one entry, which is now the most recently used one.
    if (this.entries.has(url)) this.remove(url, files);
    // Room is made before the entry is taken, so the entry a dropped URL gives back is the one this
    // URL takes: the table stays the size it was however many URLs a page sets.
    while (this.limit > 0 && this.order.length >= this.limit) this.dropOldest(files);
    let index = this.slots.pop();
    if (index === undefined) {
      index = files.length;
      files.push(path);
    } else {
      files[index] = path;
    }
    // Past HANDLE_STRIDE entries an index can't be told apart from a generation: such a URL gets
    // no handle, and nothing draws it, rather than one that names some other entry.
    const generation = this.nextGeneration++;
    this.live.set(index, generation);
    this.runtimeSlots.add(index);
    const handle = index < HANDLE_STRIDE ? index + generation * HANDLE_STRIDE : -1;
    const entry: RuntimeDataFile = { index, handle, path };
    this.entries.set(url, entry);
    this.order.push(url);
    return entry;
  }

  /**
   * The IMAGE_FILES entry a handle names, or -1 when it names none: a runtime entry named by a
   * handle from before the entry was given back, or by its bare index. A bare index of an entry
   * this cache never handed out (one the build resolved) names that entry.
   */
  resolve(handle: number): number {
    if (!(handle >= 0) || !Number.isInteger(handle)) return -1;
    if (handle < HANDLE_STRIDE) return this.runtimeSlots.has(handle) ? -1 : handle;
    const index = handle % HANDLE_STRIDE;
    const generation = (handle - index) / HANDLE_STRIDE;
    return this.live.get(index) === generation ? index : -1;
  }

  /**
   * Drops every entry, as a table that replaces the old one starts. With the old table `files`,
   * each URL is dropped through the owner as eviction drops it, so what was made of it is released
   * too. The generations go on from where they were: a style that still holds a handle from the
   * old table names nothing in the new one, even where a new URL takes the same entry.
   */
  clear(files: string[] | null = null): void {
    if (files !== null) {
      for (const url of [...this.order]) this.remove(url, files);
    }
    this.entries.clear();
    this.order.length = 0;
    this.slots.length = 0;
    this.live.clear();
    this.runtimeSlots.clear();
  }

  /** The number of URLs held: what a test reads, and what the bound is about. */
  get size(): number {
    return this.entries.size;
  }

  private touch(url: string): void {
    const at = this.order.indexOf(url);
    if (at >= 0) this.order.splice(at, 1);
    this.order.push(url);
  }

  private dropOldest(files: string[]): void {
    const url = this.order.shift();
    if (url !== undefined) this.remove(url, files);
  }

  /** Drops one URL: its entry is emptied in the table, the entry is kept for the next URL to take,
   *  and the owner is told so it can remove the file and what it derived from it. */
  private remove(url: string, files: string[]): void {
    const at = this.order.indexOf(url);
    if (at >= 0) this.order.splice(at, 1);
    const entry = this.entries.get(url);
    this.entries.delete(url);
    if (entry === undefined) return;
    if (files[entry.index] === entry.path) files[entry.index] = "";
    // The entry's handle names nothing from now on, even before another URL takes the entry.
    this.live.delete(entry.index);
    this.slots.push(entry.index);
    this.drop(url, entry);
  }
}
