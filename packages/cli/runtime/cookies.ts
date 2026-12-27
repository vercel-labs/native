// The page's cookie jar: a per-app, persistent cookie store following RFC 6265bis the way Chrome
// does, kept in the app's own data directory as `cookies.sqlite` (a file only the user can read).
//
// The app is a desktop program with no document origin, so `document.cookie` stays empty, as it
// does for a file: page; the jar belongs to the network, not to the script. A fetch(),
// XMLHttpRequest, EventSource or WebSocket handshake sends the cookies its URL matches and stores
// what the server sets, so a ported web app's session works without rewriting its calls.
// `credentials: "omit"` neither sends nor stores; "same-origin" (the default) and "include" both
// take part, because a desktop app has no origin for them to differ on.
//
// Only an app that uses one of those APIs links this module (the build's network installer
// imports it), so an app that makes no requests pays nothing for it. The jar is opened lazily on
// the first request that could carry a cookie. Session cookies live only in memory, so quitting
// the app ends them as closing a browser does. NATIVE_COOKIES names the database for a test, or
// "off" to keep the jar in memory only.

import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostStorageDir, hostStorageOpen } from "./host.ts";
import { SqliteDb, SqliteStmt, SQLITE_ROW } from "./sqlite.ts";
import { appDataName } from "./app-data.ts";
import {
  MAX_PER_DOMAIN, MAX_TOTAL, cookieAllowedFor, mayStoreCookie, oldestCookie, parseSetCookie,
  type CookieRecord, type CookieUrl,
} from "./cookie-rules.ts";

/** The jar's cookies, loaded once; null until the first request that could carry one. */
let cookies: CookieRecord[] | null = null;
/** The persistent store, or null for a session-only jar. */
let db: SqliteDb | null = null;

/** The app's data directory, with storage opened on it so its name is the bundle identifier. */
function dataDirectory(): string {
  let dir = "";
  hostStorageDir((value) => { dir = value; });
  if (dir === "") {
    // Storage not opened yet: its name picks the same directory, and opening it here keeps the
    // jar in the app's directory rather than a second one.
    hostStorageOpen(appDataName());
    hostStorageDir((value) => { dir = value; });
  }
  return dir;
}

/** Opens the jar: the database, its schema, and the cookies a previous run left. */
function ensureOpen(): void {
  if (cookies !== null) return;
  cookies = [];
  const override = process.env["NATIVE_COOKIES"];
  if (override === "off") return;
  let path = override === undefined || override === "" ? "" : override;
  if (path === "") {
    const dir = dataDirectory();
    if (dir === "") return; // no data directory: session-only
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (e) { /* the open below reports it */ }
    path = join(dir, "cookies.sqlite");
  } else {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    } catch (e) { /* the open below reports it */ }
  }
  const opened = SqliteDb.open(path);
  if (opened === null) return;
  db = opened;
  // Only the user may read the jar. Windows has no POSIX mode, and its profile directory already
  // belongs to the user; a failed chmod there changes nothing.
  try {
    chmodSync(path, 0o600);
  } catch (e) { /* not POSIX, or the file vanished */ }
  try {
    db.exec("CREATE TABLE IF NOT EXISTS cookies (name TEXT NOT NULL, value TEXT NOT NULL, " +
      "domain TEXT NOT NULL, host_only INTEGER NOT NULL, path TEXT NOT NULL, secure INTEGER NOT NULL, " +
      "http_only INTEGER NOT NULL, same_site TEXT NOT NULL, expires INTEGER NOT NULL, created INTEGER NOT NULL, " +
      "PRIMARY KEY (domain, path, name));");
  } catch (e) {
    db.close();
    db = null;
    return;
  }
  loadPersisted();
}

/** Reads the stored cookies into memory, dropping rows that expired while the app was closed. */
function loadPersisted(): void {
  if (db === null || cookies === null) return;
  const now = Date.now();
  const expired: CookieRecord[] = [];
  const id = db.prepare("SELECT name, value, domain, host_only, path, secure, http_only, same_site, expires, created FROM cookies");
  if (id === 0) return;
  const stmt = new SqliteStmt(id);
  while (stmt.step() === SQLITE_ROW) {
    const cookie: CookieRecord = {
      name: stmt.columnText(0),
      value: stmt.columnText(1),
      domain: stmt.columnText(2),
      hostOnly: Number(stmt.columnDouble(3)) !== 0,
      path: stmt.columnText(4),
      secure: Number(stmt.columnDouble(5)) !== 0,
      httpOnly: Number(stmt.columnDouble(6)) !== 0,
      sameSite: stmt.columnText(7),
      expires: Number(stmt.columnDouble(8)),
      created: Number(stmt.columnDouble(9)),
    };
    if (cookie.expires !== 0 && cookie.expires <= now) expired.push(cookie);
    else cookies.push(cookie);
  }
  stmt.finalize();
  for (let i = 0; i < expired.length; i++) removeStored(expired[i]);
  enforceTotal();
}

/** Forgets a cookie in memory and in the database. */
function removeStored(cookie: CookieRecord): void {
  if (cookies === null) return;
  for (let i = 0; i < cookies.length; i++) {
    const held = cookies[i];
    if (held.name === cookie.name && held.domain === cookie.domain && held.path === cookie.path) {
      cookies.splice(i, 1);
      break;
    }
  }
  if (db === null) return;
  const id = db.prepare("DELETE FROM cookies WHERE domain = ? AND path = ? AND name = ?");
  if (id === 0) return;
  const stmt = new SqliteStmt(id);
  stmt.bindText(1, cookie.domain);
  stmt.bindText(2, cookie.path);
  stmt.bindText(3, cookie.name);
  stmt.step();
  stmt.finalize();
}

/** Writes a persistent cookie to the database, replacing what it replaces. */
function writeStored(cookie: CookieRecord): void {
  if (db === null || cookie.expires === 0) return;
  const id = db.prepare("INSERT INTO cookies (name, value, domain, host_only, path, secure, http_only, same_site, expires, created) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain, path, name) DO UPDATE SET " +
    "value = excluded.value, host_only = excluded.host_only, secure = excluded.secure, " +
    "http_only = excluded.http_only, same_site = excluded.same_site, expires = excluded.expires");
  if (id === 0) return;
  const stmt = new SqliteStmt(id);
  stmt.bindText(1, cookie.name);
  stmt.bindText(2, cookie.value);
  stmt.bindText(3, cookie.domain);
  stmt.bindInt(4, cookie.hostOnly ? 1 : 0);
  stmt.bindText(5, cookie.path);
  stmt.bindInt(6, cookie.secure ? 1 : 0);
  stmt.bindInt(7, cookie.httpOnly ? 1 : 0);
  stmt.bindText(8, cookie.sameSite);
  stmt.bindDouble(9, cookie.expires);
  stmt.bindDouble(10, cookie.created);
  stmt.step();
  stmt.finalize();
}

/** The stored cookie with this name, domain and path, or null. */
function findStored(name: string, domain: string, path: string): CookieRecord | null {
  if (cookies === null) return null;
  for (let i = 0; i < cookies.length; i++) {
    const held = cookies[i];
    if (held.name === name && held.domain === domain && held.path === path) return held;
  }
  return null;
}

/** Keeps at most MAX_PER_DOMAIN cookies for a domain, dropping the oldest. */
function enforcePerDomain(domain: string): void {
  if (cookies === null) return;
  const held: CookieRecord[] = [];
  for (let i = 0; i < cookies.length; i++) {
    if (cookies[i].domain === domain) held.push(cookies[i]);
  }
  if (held.length <= MAX_PER_DOMAIN) return;
  held.sort((a, b) => a.created - b.created);
  const drop = held.length - MAX_PER_DOMAIN;
  for (let i = 0; i < drop; i++) removeStored(held[i]);
}

/** Keeps the whole jar at MAX_TOTAL cookies, dropping the oldest. One domain's limit alone would
 *  let a wildcard's many names hold 180 each, so a hostile site could grow the jar, and the work
 *  every request does scanning it, without bound. */
function enforceTotal(): void {
  if (cookies === null) return;
  while (cookies.length > MAX_TOTAL) {
    const oldest = oldestCookie(cookies);
    if (oldest === null) return;
    removeStored(oldest);
  }
}

/** Stores one Set-Cookie header from a response to `urlText`, as RFC 6265bis §5.6 says. */
export function storeSetCookie(url: CookieUrl, header: string): void {
  ensureOpen();
  if (cookies === null) return;
  const parsed = parseSetCookie(url, header, Date.now());
  if (parsed === null) return;
  const previous = findStored(parsed.name, parsed.domain, parsed.path);
  // A plain-http response can neither replace nor expire a cookie that was set Secure, nor shadow
  // one with an overlapping name, domain and path (RFC 6265bis §5.6).
  if (!mayStoreCookie(parsed, cookies, url)) return;
  if (previous !== null) removeStored(previous);
  if (parsed.expires !== 0 && parsed.expires <= Date.now()) {
    // An expiry in the past deletes: nothing is stored.
    return;
  }
  const cookie: CookieRecord = {
    name: parsed.name,
    value: parsed.value,
    domain: parsed.domain,
    hostOnly: parsed.hostOnly,
    path: parsed.path,
    secure: parsed.secure,
    httpOnly: parsed.httpOnly,
    sameSite: parsed.sameSite,
    expires: parsed.expires,
    created: previous === null ? parsed.created : previous.created,
  };
  cookies.push(cookie);
  // A session cookie never reaches the file, so relaunching the app ends it.
  if (cookie.expires !== 0) writeStored(cookie);
  enforcePerDomain(cookie.domain);
  enforceTotal();
}

/** Stores every Set-Cookie header a response carried. */
export function storeSetCookies(url: CookieUrl, headers: readonly string[]): void {
  for (let i = 0; i < headers.length; i++) storeSetCookie(url, headers[i]);
}

/** The Cookie request header for `urlText`, or "" when no cookie matches. `crossSite` is true for
 *  a request a cross-site redirect made, where SameSite=Strict cookies are withheld and
 *  SameSite=Lax ones go only on a top-level navigation with a safe method, as Chrome sends them.
 *  Every request this jar serves is script-made, so `topLevel` is false at each of them today;
 *  the parameter is what the rule reads. */
export function cookieHeader(url: CookieUrl, credentials: string, crossSite: boolean, method: string,
  topLevel: boolean): string {
  if (credentials === "omit") return "";
  ensureOpen();
  if (cookies === null) return "";
  const now = Date.now();
  const chosen: CookieRecord[] = [];
  for (let i = 0; i < cookies.length; i++) {
    if (cookieAllowedFor(cookies[i], url, crossSite, method, topLevel, now)) chosen.push(cookies[i]);
  }
  if (chosen.length === 0) return "";
  // RFC 6265bis §5.4: longer paths first, then older cookies first.
  chosen.sort((a, b) => (b.path.length - a.path.length) || (a.created - b.created));
  const pairs: string[] = [];
  for (let i = 0; i < chosen.length; i++) pairs.push(chosen[i].name + "=" + chosen[i].value);
  return pairs.join("; ");
}
