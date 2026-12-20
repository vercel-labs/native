// The directories a page-relative URL resolves against. They are set when the page mounts and
// read by fetch() and by the media elements' loader; they live here, apart from fetch(), because
// an app may not link fetch() at all — and because the mount runs before the app's modules, which
// is when fetch() would otherwise record them.

/** The directory the page was built from: what a page-relative URL resolves against. */
let appDir = "";

/** A dev build's public directory: what a site-root URL ("/cover.png") resolves against. A
 *  bundled build leaves it empty, since the public files are in the bundle's own root. */
let siteDir = "";

/** Records the directory page-relative URLs resolve against, and a dev build's public one. */
export function setFetchBase(dir: string, site: string = ""): void {
  appDir = dir;
  siteDir = site;
}

export function fetchAppDir(): string { return appDir; }

export function fetchSiteDir(): string { return siteDir; }
