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

/** What the image tables keep for one data: URL: its IMAGE_FILES index and the file written for
 *  it. */
export interface RuntimeDataFile {
  index: number;
  path: string;
}

/** Distinct data: URLs a page may set at run time and keep. Kept below the decoder's own bound
 *  (WRITTEN_LIMIT in data-image-url.ts), so a file this cache names is still in the decoder's
 *  table, which is what makes a dropped URL's entry removable without a second decode. */
export const RUNTIME_DATA_LIMIT = 64;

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
  private readonly limit: number;
  private readonly drop: (url: string, entry: RuntimeDataFile) => void;

  constructor(limit: number, drop: (url: string, entry: RuntimeDataFile) => void) {
    this.limit = limit;
    this.drop = drop;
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
    const entry: RuntimeDataFile = { index, path };
    this.entries.set(url, entry);
    this.order.push(url);
    return entry;
  }

  /** Drops every entry, as a table that replaces the old one starts. */
  clear(): void {
    this.entries.clear();
    this.order.length = 0;
    this.slots.length = 0;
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
    this.slots.push(entry.index);
    this.drop(url, entry);
  }
}
