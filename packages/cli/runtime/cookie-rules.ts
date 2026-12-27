// The rules of RFC 6265bis a cookie jar needs, without the jar: URL matching, the Set-Cookie
// grammar, the Domain/Path/Secure/SameSite/prefix rules, and the Public Suffix List check that
// keeps a server from setting a cookie on a suffix it doesn't own (Chrome refuses those).
//
// Everything here is pure — no host calls, no files — so the rules are tested on their own, and
// only an app that uses the network links this module (and the compact list it reads).

import { PSL_EXCEPTION, PSL_EXACT, PSL_WILDCARD } from "./psl-data.ts";

/** One cookie as a server set it. `expires` is milliseconds since the epoch, or 0 for a session
 *  cookie; `domain` is lowercase, without a leading dot. */
export interface CookieRecord {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  /** "strict", "lax" or "none". */
  sameSite: string;
  expires: number;
  created: number;
}

/** A URL split into what cookie matching needs. */
export interface CookieUrl {
  secure: boolean;
  host: string;
  path: string;
  /** scheme://host, the site a SameSite test compares (a port doesn't make a new site). */
  site: string;
}

/** The longest a cookie's name and value may be together, as Chrome limits them. */
export const MAX_COOKIE_BYTES = 4096;

/** How many cookies one domain may keep, as Chrome limits them. */
export const MAX_PER_DOMAIN = 180;

/** How many cookies the whole jar may keep, as Chrome limits a profile's jar: the per-domain limit
 *  alone leaves a hostile site free to add 180 cookies under each of a wildcard's many names, so
 *  the jar would grow without bound and every request would scan it. */
export const MAX_TOTAL = 3300;

/** The parts of a parsed URL that cookie matching needs. The runtime parses a request's URL once
 *  and gives the same object to the cookie rules and to the client, so they can never disagree
 *  about the host a request connects to (`new URL`). */
export interface CookieUrlParts {
  protocol: string;
  hostname: string;
  pathname: string;
  port: string;
}

/** The cookie URL of a parsed URL: the host lowercase and without a trailing dot, as Chrome
 *  canonicalizes it, and the site without the port. */
export function cookieUrlFromUrl(parts: CookieUrlParts): CookieUrl {
  const protocol = parts.protocol.toLowerCase();
  let host = parts.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  const secure = protocol === "https:" || protocol === "wss:";
  return { secure, host, path: parts.pathname === "" ? "/" : parts.pathname, site: protocol + "//" + host };
}

/** The origin a parsed URL names — scheme, host and port — which Fetch compares before it
 *  forwards an Authorization header. */
export function originOfUrl(parts: CookieUrlParts): string {
  const protocol = parts.protocol.toLowerCase();
  const host = parts.hostname.toLowerCase();
  const port = parts.port !== "" ? parts.port : protocol === "https:" || protocol === "wss:" ? "443" : "80";
  return protocol + "//" + host + ":" + port;
}

/** Whether a Set-Cookie may be stored beside the cookies the jar holds, as RFC 6265bis §5.6 says:
 *  a cookie from a non-secure origin can neither replace nor expire a cookie held with Secure,
 *  nor shadow one whose domain and path overlap it, since a longer path or a wider domain would
 *  otherwise stand in front of the Secure one on every later request. */
export function mayStoreCookie(next: CookieRecord, held: readonly CookieRecord[], url: CookieUrl): boolean {
  if (isSecureForCookies(url)) return true;
  for (let i = 0; i < held.length; i++) {
    if (held[i].secure && cookiesOverlap(next, held[i])) return false;
  }
  return true;
}

/** Splits an http(s)/ws(s) URL string the way the jar reads one. The runtime parses a request
 *  with URL once and builds the jar's URL from that object (`cookieUrlFromUrl`), so the two can't
 *  disagree; this string form is for callers and tests that only have the text. Null for
 *  anything else. */
export function parseCookieUrl(input: string): CookieUrl | null {
  const m = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)/i.exec(input.trim());
  if (m === null) return null;
  const scheme = m[1].toLowerCase();
  if (scheme !== "http:" && scheme !== "https:" && scheme !== "ws:" && scheme !== "wss:") return null;
  let authority = m[2];
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  let host = authority;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) return null;
    host = authority.slice(0, close + 1);
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon >= 0) host = authority.slice(0, colon);
  }
  host = host.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  const path = m[3] === "" ? "/" : m[3];
  const secure = scheme === "https:" || scheme === "wss:";
  return { secure: secure, host: host, path: path, site: scheme + "//" + host };
}

/** Whether a host is a potentially trustworthy one over plain http, as Chrome treats localhost. */
function isTrustworthyHost(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/** True when the URL is a secure context for cookies: https/wss, or localhost over http. */
export function isSecureForCookies(url: CookieUrl): boolean {
  return url.secure || isTrustworthyHost(url.host);
}

// ---------------------------------------------------------------------------
// The Public Suffix List

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

/** The alphabet index a front-coded entry's first character names. */
function sharedOf(ch: string): number {
  const at = ALPHABET.indexOf(ch);
  return at < 0 ? 0 : at;
}

/** Decodes a front-coded rule list into the reversed rules it holds. A rule is stored with its
 *  labels reversed ("uk.co" for "co.uk"), so the entries under one suffix share their prefix. */
function decode(data: string): Set<string> {
  const out = new Set<string>();
  let previous = "";
  const lines = data.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === "") continue;
    const entry = previous.slice(0, sharedOf(line[0])) + line.slice(1);
    out.add(entry);
    previous = entry;
  }
  return out;
}

let exact: Set<string> | null = null;
let wildcard: Set<string> | null = null;
let exception: Set<string> | null = null;

/** The list, decoded once: the first cookie that needs it pays for it, and an app that never
 *  sets or sends one never does. */
function lists(): { exact: Set<string>; wildcard: Set<string>; exception: Set<string> } {
  if (exact === null || wildcard === null || exception === null) {
    exact = decode(PSL_EXACT);
    wildcard = decode(PSL_WILDCARD);
    exception = decode(PSL_EXCEPTION);
  }
  return { exact: exact, wildcard: wildcard, exception: exception };
}

/** True when `host` is itself a public suffix: an exact rule, or one label above a wildcard rule
 *  (`*.ck` makes `foo.ck` a suffix), unless an exception rule names it. A single label is always
 *  a public suffix (every top-level label is one), which the list's own entries needn't say. */
export function isPublicSuffix(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name.indexOf(".") < 0) return true;
  const reversed = name.split(".").reverse().join(".");
  const list = lists();
  if (list.exception.has(reversed)) return false;
  if (list.exact.has(reversed)) return true;
  const dot = reversed.lastIndexOf(".");
  if (dot < 0) return true;
  // `*.ck`: the host is one label above a wildcard suffix, and the suffix's reversed form is the
  // part before the last dot ("ck" for "ck.foo").
  return list.wildcard.has(reversed.slice(0, dot));
}

// ---------------------------------------------------------------------------
// The jar's bounds

/** The cookie a jar over `max` drops next: its oldest, or null for an empty jar. The per-domain
 *  limit keeps one site small, and a total limit keeps the jar itself small: a wildcard's many
 *  names would otherwise add 180 cookies each, and every request would scan an ever-growing jar.
 *  A scan rather than a sort, since a response can name many cookies and each store drops one. */
export function oldestCookie(held: readonly CookieRecord[]): CookieRecord | null {
  if (held.length === 0) return null;
  let oldest = held[0];
  for (let i = 1; i < held.length; i++) {
    if (held[i].created < oldest.created) oldest = held[i];
  }
  return oldest;
}

// ---------------------------------------------------------------------------
// Matching

/** True when `host` domain-matches `domain` (RFC 6265bis §5.1.3): equal, or a subdomain of a
 *  domain that isn't an IP address. */
export function domainMatches(host: string, domain: string): boolean {
  if (host === domain) return true;
  // An IP address has no subdomains: a suffix match would let "0.0.1" name "127.0.0.1".
  if (host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  return host.endsWith("." + domain);
}

/** The path a cookie without a Path attribute takes: the request path's directory. */
export function defaultPath(urlPath: string): string {
  if (urlPath === "" || urlPath[0] !== "/") return "/";
  const slash = urlPath.lastIndexOf("/");
  return slash <= 0 ? "/" : urlPath.slice(0, slash);
}

/** Whether a request path matches a cookie's path (RFC 6265bis §5.1.4). */
export function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath[cookiePath.length] === "/";
}

/** Whether a cookie `url` may send, as RFC 6265bis §5.4 and SameSite say. `crossSite` is a
 *  request a cross-site redirect made, and `topLevel` says the request is a top-level navigation:
 *  Strict cookies are held back on a cross-site hop, and Lax ones go only on a top-level
 *  navigation with a safe method. A script's fetch, XHR or EventSource request is no top-level
 *  navigation whatever its method, so its Lax cookies stay behind on that hop. */
export function cookieAllowedFor(cookie: CookieRecord, url: CookieUrl, crossSite: boolean,
  method: string, topLevel: boolean, now: number): boolean {
  if (cookie.expires !== 0 && cookie.expires <= now) return false;
  if (cookie.hostOnly ? url.host !== cookie.domain : !domainMatches(url.host, cookie.domain)) return false;
  if (!pathMatches(url.path, cookie.path)) return false;
  if (cookie.secure && !isSecureForCookies(url)) return false;
  if (crossSite) {
    if (cookie.sameSite === "strict") return false;
    const safe = method === "GET" || method === "HEAD";
    if (cookie.sameSite === "lax" && !(topLevel && safe)) return false;
  }
  return true;
}

/** Whether two cookies' names, domains and paths overlap, so one shadows the other: the domains
 *  domain-match one another and the paths match one another, in either direction. This is the
 *  test RFC 6265bis §5.6 uses to keep a plain-http response from shadowing a Secure cookie it
 *  doesn't name exactly. */
export function cookiesOverlap(a: CookieRecord, b: CookieRecord): boolean {
  if (a.name !== b.name) return false;
  if (!domainMatches(a.domain, b.domain) && !domainMatches(b.domain, a.domain)) return false;
  return pathMatches(a.path, b.path) || pathMatches(b.path, a.path);
}

// ---------------------------------------------------------------------------
// Set-Cookie

/** Parses a cookie date ("Wed, 21 Oct 2015 07:28:00 GMT") to milliseconds, or 0 when it doesn't
 *  parse. The formats RFC 6265 names are all accepted. */
export function parseCookieDate(text: string): number {
  const value = text.trim();
  // `NaN` means "no date here"; the epoch itself is a real date (`0`) a deletion cookie uses.
  if (value === "") return Number.NaN;
  // RFC 6265 §5.1.1 parses the individual tokens rather than the whole string, so a date without
  // its weekday, or with the fields reordered, still parses.
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  let day = 0, month = -1, year = 0;
  const re = /([0-9]{1,4})|([A-Za-z]{3,})/g;
  let matched = re.exec(value);
  while (matched !== null) {
    if (matched[1] !== undefined) {
      const n = Number(matched[1]);
      if (day === 0 && n >= 1 && n <= 31) day = n;
      else if (year === 0 && n >= 70) year = n < 100 ? 1900 + n : n;
    } else {
      const word = matched[2].toLowerCase();
      const index = months.indexOf(word.slice(0, 3));
      if (month < 0 && index >= 0) month = index;
    }
    matched = re.exec(value);
  }
  let hour = 0, minute = 0, second = 0;
  const time = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(value);
  if (time !== null) {
    hour = Number(time[1]);
    minute = Number(time[2]);
    second = time[3] === undefined ? 0 : Number(time[3]);
  }
  if (day === 0 || month < 0 || year === 0) {
    // A form Date parses but the token scan missed (an ISO date an app wrote, say).
    const fallback = Date.parse(value);
    return isNaN(fallback) ? Number.NaN : fallback;
  }
  const utc = Date.UTC(year, month, day, hour, minute, second);
  return isNaN(utc) ? Number.NaN : utc;
}

/**
 * Parses one Set-Cookie header a response to `url` carried, as RFC 6265bis §5.6 says. A rule the
 * request fails — a Domain the host doesn't match, a public suffix the host doesn't own, a
 * __Secure-/__Host- prefix without its guarantees, SameSite=None without Secure, Secure over an
 * insecure connection — refuses the cookie whole: null.
 */
export function parseSetCookie(url: CookieUrl, header: string, now: number): CookieRecord | null {
  const parts = header.split(";");
  const pair = parts[0];
  const eq = pair.indexOf("=");
  if (eq < 0) return null;
  const name = pair.slice(0, eq).trim();
  let value = pair.slice(eq + 1).trim();
  // RFC 6265bis §5.6: an empty name aborts, and so does a control character in either half.
  if (name === "" || /[\u0000-\u001f\u007f]/.test(name) || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.length > 1 && value[0] === "\"" && value[value.length - 1] === "\"") value = value.slice(1, -1);
  const lowerName = name.toLowerCase();

  let domain = url.host;
  let hostOnly = true;
  let path = defaultPath(url.path);
  let secure = false;
  let httpOnly = false;
  let sameSite = "lax";
  let expires = 0;
  let maxAge: number | null = null;
  let domainAttr = false;

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    const split = part.indexOf("=");
    const attr = (split < 0 ? part : part.slice(0, split)).trim().toLowerCase();
    const attrValue = split < 0 ? "" : part.slice(split + 1).trim();
    if (attr === "expires") {
      const at = parseCookieDate(attrValue);
      // `expires === 0` is this record's "session cookie", so an expiry at the epoch keeps a
      // non-zero value: a deletion cookie (`Expires=Thu, 01 Jan 1970 00:00:00 GMT`) must expire
      // at once instead of turning into a cookie for the rest of the session.
      if (!Number.isNaN(at)) expires = Math.max(at, 1);
    } else if (attr === "max-age") {
      // Max-Age wins over Expires, whichever comes first, and only an integer is a Max-Age.
      if (/^-?\d+$/.test(attrValue)) maxAge = Number(attrValue);
    } else if (attr === "domain") {
      const domainValue = attrValue.toLowerCase().replace(/^\./, "");
      if (domainValue === "") continue; // an empty Domain is ignored, as a browser ignores it
      domainAttr = true;
      // A domain the request doesn't match can't set the cookie.
      if (!domainMatches(url.host, domainValue)) return null;
      if (isPublicSuffix(domainValue)) {
        // A server may not set a cookie for a suffix it doesn't own. A public suffix that *is*
        // the host is the host's own name, taken as a host-only cookie, as Chrome does.
        if (domainValue !== url.host) return null;
        hostOnly = true;
        domain = url.host;
      } else {
        domain = domainValue;
        hostOnly = false;
      }
    } else if (attr === "path") {
      path = attrValue.startsWith("/") ? attrValue : defaultPath(url.path);
    } else if (attr === "secure") {
      secure = true;
    } else if (attr === "httponly") {
      httpOnly = true;
    } else if (attr === "samesite") {
      const mode = attrValue.toLowerCase();
      if (mode === "strict" || mode === "lax" || mode === "none") sameSite = mode;
    }
  }

  if (maxAge !== null) expires = now + maxAge * 1000;
  // A Secure cookie can only be set over a secure connection (https, or localhost over http).
  if (secure && !isSecureForCookies(url)) return null;
  // SameSite=None only exists on a secure cookie (RFC 6265bis §5.4.7).
  if (sameSite === "none" && !secure) return null;
  // Cookie prefixes (RFC 6265bis §4.1.3): __Secure- needs Secure; __Host- needs Secure, no
  // Domain attribute, and Path=/.
  if (lowerName.startsWith("__secure-") && !secure) return null;
  if (lowerName.startsWith("__host-") && (!secure || domainAttr || path !== "/")) return null;
  if (name.length + value.length > MAX_COOKIE_BYTES) return null;

  return {
    name: name,
    value: value,
    domain: domain,
    hostOnly: hostOnly,
    path: path,
    secure: secure,
    httpOnly: httpOnly,
    sameSite: sameSite,
    expires: expires,
    created: now,
  };
}
